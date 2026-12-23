let concurrencyRecords = [];
let stopRequested = false;

const CHECKPOINT_COUNTS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 25, 30, 40, 50, 60, 75, 100];
const ALL_FORMATS = ["AVIF", "WebP", "JPEG"];
const ALL_QUALITIES = [50, 80];
const ALL_SCALES = [2, 4];
const ALL_METHODS = ["Direct_HR", "Bicubic", "ESPCN", "FSRCNN"];
const ALL_NETWORKS = ["4g", "wifi", "3g"];

const workCanvas = document.createElement("canvas");
workCanvas.width = 512;
workCanvas.height = 512;
const workCtx = workCanvas.getContext("2d", { willReadFrequently: true });

window.addEventListener("DOMContentLoaded", () => {
  const badge = document.getElementById("engineBadge");
  if (badge) badge.innerText = "Engine: " + detectEngine();
  updateMatrixSummary();
});

function requestStop() {
  stopRequested = true;
  const statusText = document.getElementById("statusText");
  statusText.style.color = "#b45309";
  statusText.innerText = "Status: Stop requested — finishing current batch and saving partial results...";
}

function getBatchCounts(mode) {
  if (mode === "dense_20") return Array.from({ length: 20 }, (_, i) => i + 1);
  if (mode === "dense_50") return Array.from({ length: 50 }, (_, i) => i + 1);
  if (mode === "dense_100") return Array.from({ length: 100 }, (_, i) => i + 1);
  return [...CHECKPOINT_COUNTS];
}

function expandSelectValues(val, allList, parser = (x) => x) {
  if (val === "ALL") return [...allList];
  return [parser(val)];
}

function buildComboPlan(mode, fmtVal, qVal, scaleVal, methodVal, netVal) {
  const formats = expandSelectValues(fmtVal, ALL_FORMATS, (x) => x);
  const qualities = expandSelectValues(qVal, ALL_QUALITIES, (x) => parseInt(x, 10));
  const scales = expandSelectValues(scaleVal, ALL_SCALES, (x) => parseInt(x, 10));
  const networks = expandSelectValues(netVal, ALL_NETWORKS, (x) => x);

  let methods;
  if (mode === "all4_checkpoints" && methodVal !== "Direct_HR" && methodVal !== "Bicubic" && methodVal !== "ESPCN" && methodVal !== "FSRCNN") {
    methods = [...ALL_METHODS];
  } else {
    methods = expandSelectValues(methodVal, ALL_METHODS, (x) => x);
  }

  const seen = new Set();
  const plan = [];
  for (const net of networks) {
    for (const fmt of formats) {
      for (const q of qualities) {
        for (const method of methods) {
          const comboScales = method === "Direct_HR" ? [1] : scales;
          for (const sc of comboScales) {
            const key = `${net}|${fmt}|${q}|${method}|${sc}`;
            if (seen.has(key)) continue;
            seen.add(key);
            plan.push({ net, fmt, q, method, scale: sc });
          }
        }
      }
    }
  }
  return plan;
}

function updateMatrixSummary() {
  const badge = document.getElementById("matrixBadge");
  if (!badge) return;
  const mode = document.getElementById("runMode").value;
  const fmtVal = document.getElementById("imgFormat").value;
  const qVal = document.getElementById("imgQuality").value;
  const scaleVal = document.getElementById("lrScale").value;
  const methodVal = document.getElementById("srMethod").value;
  const netVal = document.getElementById("netProfile").value;

  const plan = buildComboPlan(mode, fmtVal, qVal, scaleVal, methodVal, netVal);
  const counts = getBatchCounts(mode);
  const imgsPerCombo = counts.reduce((a, b) => a + b, 0);
  badge.innerText = `Matrix: ${plan.length} combos × ${counts.length} batches (${(plan.length * imgsPerCombo).toLocaleString()} imgs)`;
}

function fallbackInterleave(items) {
  const groups = new Map();
  for (const it of items) {
    const k = it.category || "Unknown";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const keys = Array.from(groups.keys()).sort();
  const out = [];
  let idx = 0;
  let more = true;
  while (more) {
    more = false;
    for (const k of keys) {
      const arr = groups.get(k);
      if (idx < arr.length) {
        out.push(arr[idx]);
        more = true;
      }
    }
    idx++;
  }
  return out;
}

function detectEngine() {
  if (typeof getBrowserEngine === "function") return getBrowserEngine();
  const ua = navigator.userAgent || "";
  if (ua.includes("Edg/")) return "Blink/Edge";
  if (ua.includes("OPR/") || ua.includes("Opera")) return "Blink/Opera";
  if (ua.includes("Chrome/")) return "Blink/Chrome";
  if (ua.includes("Firefox/")) return "Gecko/Firefox";
  if (ua.includes("Safari/") && !ua.includes("Chrome/")) return "WebKit/Safari";
  return "Unknown";
}

function fmtEta(sec) {
  if (typeof formatEta === "function") return formatEta(sec);
  if (!isFinite(sec) || sec < 0) return "--";
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m`;
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

async function saveRecordsToServer(records, isFinal) {
  if (!records.length) return;
  const res = await fetch("/api/save_concurrency", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rows: records, is_final: !!isFinal })
  });
  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Server save failed (${res.status}): ${msg}`);
  }
  return res.json();
}

async function ensureMethodModelReady(method, scale, statusText) {
  if (method !== "ESPCN" && method !== "FSRCNN") return;
  const key = `${method}_x${scale}`;
  if (window.__nb07LoadedModelKey === key) return;
  if (typeof loadSingleOnnxModel === "function") {
    await loadSingleOnnxModel(method, scale, (msg) => { statusText.innerText = "Status: " + msg; });
  } else if (typeof loadOnnxModels === "function") {
    await loadOnnxModels((msg) => { statusText.innerText = "Status: " + msg; });
  }
  if (typeof warmupOnnxModels === "function") {
    await warmupOnnxModels((msg) => { statusText.innerText = "Status: " + msg; }, 2);
  }
  window.__nb07LoadedModelKey = key;
}

async function startConcurrencyBenchmark() {
  const runBtn = document.getElementById("runBtn");
  const stopBtn = document.getElementById("stopBtn");
  const statusText = document.getElementById("statusText");
  const progressFill = document.getElementById("progressFill");
  const tbody = document.querySelector("#resTable tbody");
  const gallery = document.getElementById("liveGallery");

  const mode = document.getElementById("runMode").value;
  const fmtVal = document.getElementById("imgFormat").value;
  const qVal = document.getElementById("imgQuality").value;
  const scaleVal = document.getElementById("lrScale").value;
  const methodVal = document.getElementById("srMethod").value;
  const netVal = document.getElementById("netProfile").value;

  const comboPlan = buildComboPlan(mode, fmtVal, qVal, scaleVal, methodVal, netVal);
  const batchCounts = getBatchCounts(mode);
  const engineName = detectEngine();
  const runId = Date.now().toString(36);

  if (!comboPlan.length) {
    statusText.style.color = "#dc2626";
    statusText.innerText = "Error: Empty combination plan.";
    return;
  }

  stopRequested = false;
  runBtn.disabled = true;
  stopBtn.disabled = false;
  tbody.innerHTML = "";
  gallery.innerHTML = "";
  concurrencyRecords = [];
  progressFill.style.width = "0%";
  statusText.style.color = "#1e3a8a";

  try {
    const lrRes = await fetch("/api/manifest");
    if (!lrRes.ok) throw new Error("Failed to load /api/manifest");
    const lrManifest = await lrRes.json();

    const needsHR = comboPlan.some((c) => c.method === "Direct_HR");
    let hrManifest = [];
    if (needsHR) {
      const hrRes = await fetch("/api/hr_manifest");
      if (!hrRes.ok) throw new Error("Failed to load /api/hr_manifest");
      hrManifest = await hrRes.json();
    }

    const interleave = typeof interleavePoolByCategory === "function"
      ? interleavePoolByCategory
      : fallbackInterleave;

    const baselineHeapMB = (performance.memory && performance.memory.usedJSHeapSize)
      ? performance.memory.usedJSHeapSize / (1024 * 1024)
      : 0;

    const totalTasks = comboPlan.length * batchCounts.length;
    const imgsPerCombo = batchCounts.reduce((a, b) => a + b, 0);
    const plannedTotalImages = comboPlan.length * imgsPerCombo;

    let doneTasks = 0;
    let totalImagesProcessed = 0;
    let lastSaveCount = 0;
    const tRunStart = performance.now();

    for (let cIdx = 0; cIdx < comboPlan.length; cIdx++) {
      if (stopRequested) break;
      const combo = comboPlan[cIdx];
      const { net, fmt, q, method, scale } = combo;
      const isHR = method === "Direct_HR";
      const sourceParam = isHR ? "hr_comp" : "comp";

      const rawPool = isHR
        ? hrManifest.filter((it) => it.format === fmt && it.quality === q)
        : lrManifest.filter((it) => it.format === fmt && it.scale === scale && it.quality === q);

      if (!rawPool.length) {
        console.warn(`Skipping empty combo: ${net} ${fmt} Q=${q} ${method} x${scale}`);
        doneTasks += batchCounts.length;
        continue;
      }

      await ensureMethodModelReady(method, scale, statusText);
      const pool = interleave(rawPool);

      for (const n of batchCounts) {
        if (stopRequested) break;

        doneTasks++;
        const pct = ((doneTasks / totalTasks) * 100).toFixed(1);
        progressFill.style.width = `${pct}%`;
        statusText.innerText = `[Combo ${cIdx + 1}/${comboPlan.length} | Batch ${doneTasks}/${totalTasks}] ${net.toUpperCase()} | ${fmt} Q=${q} | ${method} x${scale} | N=${n}`;

        const batchItems = [];
        let totalKB = 0;
        for (let i = 0; i < n; i++) {
          const it = pool[i % pool.length];
          batchItems.push(it);
          totalKB += Number(it.comp_kb || (it.comp_bytes / 1024.0));
        }

        const tWall0 = performance.now();
        let bitmaps = [];
        let parallelNetMs = 0;
        let decodeMs = 0;
        let totalInferMs = 0;
        let maxSingleFreezeMs = 0;
        let longTasksGt50 = 0;
        let batchRafTailMs = 0;

        try {
          const tNet0 = performance.now();
          const blobs = await Promise.all(
            batchItems.map((it, idx) =>
              fetch(`/api/image?file=${encodeURIComponent(it.comp_filename)}&profile=${net}&source=${sourceParam}&req=${runId}_${cIdx}_${n}_${idx}`)
                .then((r) => {
                  if (!r.ok) throw new Error(`HTTP ${r.status} fetching ${it.comp_filename}`);
                  return r.blob();
                })
            )
          );
          parallelNetMs = performance.now() - tNet0;

          const tDec0 = performance.now();
          bitmaps = await Promise.all(blobs.map((b) => createImageBitmap(b)));
          decodeMs = performance.now() - tDec0;

          gallery.innerHTML = "";
          const previewCount = Math.min(n, 24);
          const previewContexts = [];
          for (let p = 0; p < previewCount; p++) {
            const c = document.createElement("canvas");
            c.width = 66;
            c.height = 66;
            gallery.appendChild(c);
            previewContexts.push(c.getContext("2d"));
          }

          if (workCanvas.width !== 512 || workCanvas.height !== 512) {
            workCanvas.width = 512;
            workCanvas.height = 512;
          }

          for (let i = 0; i < n; i++) {
            const tImg0 = performance.now();
            if (isHR || method === "Bicubic") {
              workCtx.imageSmoothingEnabled = true;
              workCtx.imageSmoothingQuality = "high";
              workCtx.drawImage(bitmaps[i], 0, 0, 512, 512);
            } else {
              await upscaleWithONNX(bitmaps[i], scale, method, workCtx, fmt);
            }
            const singleMs = performance.now() - tImg0;
            totalInferMs += singleMs;
            if (singleMs > maxSingleFreezeMs) maxSingleFreezeMs = singleMs;
            if (singleMs > 50.0) longTasksGt50++;

            if (i < previewCount) {
              previewContexts[i].drawImage(workCanvas, 0, 0, 66, 66);
            }
          }
          const tAfterLoop = performance.now();
          const tRaf = await new Promise((resolve) => requestAnimationFrame(() => resolve(performance.now())));
          batchRafTailMs = Math.max(0, tRaf - tAfterLoop);
        } finally {
          for (const bm of bitmaps) {
            if (bm && typeof bm.close === "function") {
              try { bm.close(); } catch (_) {}
            }
          }
        }

        const wallBatchMs = performance.now() - tWall0;
        const totalE2E = parallelNetMs + decodeMs + totalInferMs;
        const throughput = totalE2E > 0 ? (n / (totalE2E / 1000.0)) : 0;
        const memMB = (performance.memory && performance.memory.usedJSHeapSize)
          ? +(performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2)
          : 0;
        const heapDeltaMB = (performance.memory && performance.memory.usedJSHeapSize)
          ? +(memMB - baselineHeapMB).toFixed(2)
          : 0;

        totalImagesProcessed += n;
        const elapsedSec = (performance.now() - tRunStart) / 1000.0;
        const avgPerImgSec = totalImagesProcessed > 0 ? (elapsedSec / totalImagesProcessed) : 0;
        const etaSec = (plannedTotalImages - totalImagesProcessed) * avgPerImgSec;

        const rec = {
          concurrent_images: n,
          format: fmt,
          quality: q,
          scale: scale,
          method: method,
          network_profile: net.toUpperCase(),
          browser_engine: engineName,
          schedule_mode: mode,
          total_kb: +totalKB.toFixed(2),
          parallel_net_ms: +parallelNetMs.toFixed(2),
          decode_ms: +decodeMs.toFixed(2),
          total_infer_ms: +totalInferMs.toFixed(2),
          max_single_freeze_ms: +maxSingleFreezeMs.toFixed(2),
          batch_raf_tail_ms: +batchRafTailMs.toFixed(2),
          long_tasks_gt50ms: longTasksGt50,
          total_e2e_ms: +totalE2E.toFixed(2),
          wall_batch_ms: +wallBatchMs.toFixed(2),
          throughput_imgs_per_sec: +throughput.toFixed(2),
          js_heap_mb: memMB,
          heap_delta_mb: heapDeltaMB
        };
        concurrencyRecords.push(rec);

        document.getElementById("kpiCombo").innerText = `${cIdx + 1} / ${comboPlan.length}`;
        document.getElementById("kpiMethod").innerText = `${method} x${scale}`;
        document.getElementById("kpiN").innerText = `${n}`;
        document.getElementById("kpiE2E").innerText = `${rec.total_e2e_ms} / ${rec.wall_batch_ms}`;
        document.getElementById("kpiHeap").innerText = `${rec.js_heap_mb} (${rec.heap_delta_mb >= 0 ? "+" : ""}${rec.heap_delta_mb})`;
        document.getElementById("kpiEta").innerText = fmtEta(etaSec);

        const tagCls = isHR ? "tag-hr" : "tag-sr";
        tbody.insertAdjacentHTML("afterbegin", `
          <tr>
            <td><strong>${rec.concurrent_images}</strong></td>
            <td><span class="${tagCls}">${rec.method}</span></td>
            <td>x${rec.scale}</td>
            <td>${rec.format} Q${rec.quality}</td>
            <td>${rec.network_profile}</td>
            <td>${rec.total_kb}</td>
            <td>${rec.parallel_net_ms}</td>
            <td>${rec.decode_ms}</td>
            <td>${rec.total_infer_ms}</td>
            <td>${rec.max_single_freeze_ms}</td>
            <td>${rec.long_tasks_gt50ms}</td>
            <td><strong>${rec.total_e2e_ms}</strong></td>
            <td>${rec.wall_batch_ms}</td>
            <td>${rec.throughput_imgs_per_sec}</td>
            <td>${rec.js_heap_mb} (${rec.heap_delta_mb >= 0 ? "+" : ""}${rec.heap_delta_mb})</td>
          </tr>
        `);

        const saveStep = mode.includes("dense") ? 5 : 1;
        if ((concurrencyRecords.length - lastSaveCount) >= saveStep) {
          await saveRecordsToServer(concurrencyRecords, false);
          lastSaveCount = concurrencyRecords.length;
        }

        await new Promise((r) => setTimeout(r, 10));
      }
    }

    if (concurrencyRecords.length) {
      await saveRecordsToServer(concurrencyRecords, true);
    }

    statusText.style.color = stopRequested ? "#b45309" : "#0f766e";
    statusText.innerText = stopRequested
      ? `Stopped early. Saved ${concurrencyRecords.length} rows -> browser_concurrency_1_to_100.csv & browser_concurrency_all_runs.csv`
      : `Completed! Saved ${concurrencyRecords.length} rows -> browser_concurrency_1_to_100.csv & merged into browser_concurrency_all_runs.csv`;
  } catch (err) {
    console.error(err);
    statusText.style.color = "#dc2626";
    statusText.innerText = "Error: " + err.message;
  } finally {
    runBtn.disabled = false;
    stopBtn.disabled = true;
  }
}

function downloadConcurrencyCSV() {
  if (!concurrencyRecords.length) return alert("Run the benchmark first.");
  const headers = Object.keys(concurrencyRecords[0]).join(",");
  const rows = concurrencyRecords.map((r) =>
    Object.values(r).map((v) => (typeof v === "string" && v.includes(",")) ? `"${v}"` : v).join(",")
  ).join("\n");
  const blob = new Blob([headers + "\n" + rows], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "browser_concurrency_1_to_100.csv";
  a.click();
}
