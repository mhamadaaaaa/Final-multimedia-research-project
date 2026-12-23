let benchmarkRecords = [];
let benchmarkRepeatRecords = [];
let directHrRecords = [];
let directHrRepeatRecords = [];
let stopRequested = false;

let srWorker = null;
let _workerSeq = 1;
const _workerPending = new Map();
let _workerReady = false;
let _workerOffscreen = false;

const MAX_VISIBLE_ROWS = 150;
let deviceInfo = null;
let capturedCount = 0;

window.addEventListener("DOMContentLoaded", async () => {
  const inp = document.getElementById("deviceLabel");
  if (inp) {
    const saved = localStorage.getItem("sr_bench_device_label");
    if (saved) inp.value = saved;
    inp.addEventListener("change", () => {
      localStorage.setItem("sr_bench_device_label", inp.value.trim());
      refreshDeviceBadge();
    });
  }
  await refreshDeviceBadge();
  updateWasmBadge(wasmTracker.sample(), null);
});

async function refreshDeviceBadge() {
  const inp = document.getElementById("deviceLabel");
  deviceInfo = await getDeviceAndBrowserInfo(inp ? inp.value : "");
  const badge = document.getElementById("engineBadge");
  if (badge) {
    const cores = deviceInfo.cpu_cores !== null ? `${deviceInfo.cpu_cores}c` : "?c";
    const ram = deviceInfo.device_memory_gb !== null ? `${deviceInfo.device_memory_gb}GB` : "?GB";
    badge.innerText = `${deviceInfo.device_label} | ${deviceInfo.browser_name} ${deviceInfo.browser_version} | ${deviceInfo.os_platform} | ${cores}/${ram} | ORT ${deviceInfo.ort_web_version} | COOP/COEP: ${deviceInfo.cross_origin_isolated ? "ON" : "OFF"}`;
  }
  return deviceInfo;
}

function updateWasmBadge(mainStats, workerStats) {
  const badge = document.getElementById("memBadge");
  if (!badge) return;
  const jsMB = (performance.memory && performance.memory.usedJSHeapSize)
    ? +(performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2) : 0;
  const wMain = mainStats ? `${mainStats.wasm_mem_mb}/${mainStats.wasm_peak_mb}` : "0/0";
  const wWork = workerStats ? ` | Worker WASM: ${workerStats.wasm_mem_mb}/${workerStats.wasm_peak_mb} MB` : "";
  badge.innerText = `JS Heap: ${jsMB} MB | Main WASM: ${wMain} MB${wWork}`;
}

function requestStop() {
  stopRequested = true;
  const statusText = document.getElementById("statusText");
  statusText.style.color = "#b45309";
  statusText.innerText = "Status: Stop requested — finishing current batch and saving partial results...";
}

function _csvEscape(val) {
  const s = val === null || val === undefined ? "" : String(val);
  if (s.includes('"') || s.includes(",") || s.includes("\n") || s.includes("\r")) {
    return '"' + s.replaceAll('"', '""') + '"';
  }
  return s;
}

function _exportRecordsToCSV(records, filename) {
  if (!records.length) return alert("Run benchmark first.");
  const headers = Object.keys(records[0]);
  const lines = [headers.join(",")];
  for (const r of records) lines.push(headers.map((h) => _csvEscape(r[h])).join(","));
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = filename; a.click();
}

function _prependRowCapped(tbody, html) {
  tbody.insertAdjacentHTML("afterbegin", html);
  while (tbody.rows.length > MAX_VISIBLE_ROWS) tbody.deleteRow(tbody.rows.length - 1);
}

function ensureWorker(onProgress) {
  if (!srWorker) {
    srWorker = new Worker("sr_worker.js?v=7.1");
    srWorker.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.type === "progress") { if (onProgress) onProgress(msg.msg); return; }
      const p = _workerPending.get(msg.id);
      if (p) {
        _workerPending.delete(msg.id);
        if (msg.ok) p.resolve(msg); else p.reject(new Error(msg.error || "Worker error"));
      }
    };
    srWorker.onerror = (err) => {
      for (const [, p] of _workerPending.entries()) p.reject(new Error(err.message || "Worker runtime error"));
      _workerPending.clear();
    };
  }
  return srWorker;
}

function workerCall(payload, transferables = []) {
  return new Promise((resolve, reject) => {
    const id = _workerSeq++;
    _workerPending.set(id, { resolve, reject });
    srWorker.postMessage({ ...payload, id }, transferables);
  });
}

async function initWorkerSessions(onProgress) {
  ensureWorker(onProgress);
  if (!_workerReady) {
    const res = await workerCall({ type: "load_models" });
    _workerOffscreen = !!res.offscreenSupported;
    await workerCall({ type: "warmup", rounds: 2 });
    _workerReady = true;
    return res.wasmStats;
  }
  const s = await workerCall({ type: "get_wasm_stats" });
  return s.wasmStats;
}

function _parseRepeatCount(val) {
  if (val === "all") return 5;
  return Math.max(1, parseInt(val, 10) || 1);
}

function _pickManifest(items, sampleLimitVal) {
  if (!items || !items.length) return [];
  if (sampleLimitVal === "all") {
    const uniqueImages = new Set(items.map((m) => m.image)).size;
    const stratified = selectStratifiedManifest(items, uniqueImages);
    return stratified.length === items.length ? stratified : items;
  }
  const limit = parseInt(sampleLimitVal, 10);
  if (!Number.isFinite(limit) || limit <= 0) return items;
  return selectStratifiedManifest(items, limit);
}

function shouldCapture(scope, item, firstProfile, profile, seenCaptureKeys, firstImageName) {
  if (scope === "none" || profile !== firstProfile) return false;
  if (scope === "q50_one_per_cat") {
    if (parseInt(item.quality, 10) !== 50) return false;
    return !seenCaptureKeys.has(`${item.category}|${item.scale}|${item.format}|${item.quality}`);
  }
  if (scope === "first_image_all") return item.image === firstImageName;
  return true; // "all" or "all_unique"
}

async function uploadCapturedCanvasPNG(canvas, meta) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) return false;
  const qs = new URLSearchParams({
    comp_filename: meta.comp_filename, image: meta.image, category: meta.category,
    scale: String(meta.scale), format: meta.format, quality: String(meta.quality),
    method: meta.method, execution_mode: meta.execution_mode,
    device_label: meta.device_label, browser_name: meta.browser_name
  });
  const res = await fetch(`/api/save_browser_output?${qs.toString()}`, {
    method: "POST", headers: { "Content-Type": "image/png" }, body: blob
  });
  if (!res.ok) throw new Error(`Capture upload failed (${res.status})`);
  return true;
}

function _fallbackChromaOnMainThread(bitmap, srcW, srcH, outW, outH, srY, ctx) {
  const { lr, up } = _getScratch(srcW, srcH, outW, outH);
  lr.tmpCtx.drawImage(bitmap, 0, 0, srcW, srcH);
  const rgba = lr.tmpCtx.getImageData(0, 0, srcW, srcH).data;
  const numPixels = srcW * srcH;
  for (let i = 0; i < numPixels; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    lr.cImg.data[i * 4] = -0.168736 * r - 0.331264 * g + 0.5 * b + 128.0;
    lr.cImg.data[i * 4 + 1] = 0.5 * r - 0.418688 * g - 0.081312 * b + 128.0;
    lr.cImg.data[i * 4 + 2] = 0; lr.cImg.data[i * 4 + 3] = 255;
  }
  lr.cCtx.putImageData(lr.cImg, 0, 0);
  up.upCtx.drawImage(lr.cCanvas, 0, 0, outW, outH);
  const upChroma = up.upCtx.getImageData(0, 0, outW, outH).data;
  mergeYcbcrToRgba(srY, upChroma, outW * outH, up.outImg.data);
  if (ctx.canvas.width !== outW || ctx.canvas.height !== outH) { ctx.canvas.width = outW; ctx.canvas.height = outH; }
  ctx.putImageData(up.outImg, 0, 0);
}

async function runOrtSmokeTest() {
  const smokeBtn = document.getElementById("smokeBtn");
  const runBtn = document.getElementById("runBtn");
  const statusText = document.getElementById("statusText");
  const box = document.getElementById("smokeResults");

  smokeBtn.disabled = true; runBtn.disabled = true;
  box.style.display = "block";
  box.innerHTML = "<em>Running ONNX Runtime Web smoke test (square + dynamic 80x64 + WASM memory)...</em>";
  statusText.style.color = "#1e3a8a";

  try {
    const results = await runDynamicSmokeTest((msg) => { statusText.innerText = "Smoke Test: " + msg; });
    updateWasmBadge(wasmTracker.sample(), null);

    const anyFail = results.some((r) => r.status === "FAIL");
    const anySlow = results.some((r) => r.status === "SLOW (>50ms)");
    const validTimes = results.filter((r) => r.squareMedianMs !== null);
    const avgMs = validTimes.reduce((a, b) => a + b.squareMedianMs, 0) / Math.max(1, validTimes.length);
    const R = _parseRepeatCount(document.getElementById("repeatCount").value);
    const est648Min = ((432 * R * avgMs) / 60000).toFixed(1);
    const est2592Min = ((1728 * R * avgMs) / 60000).toFixed(1);

    const rowsHtml = results.map((r) => {
      const color = r.status === "OK" ? "#0f766e" : (r.status.startsWith("SLOW") ? "#b45309" : "#dc2626");
      return `<tr>
        <td><strong>${r.model}</strong></td><td>${r.squareDim}</td>
        <td>${r.squareMedianMs !== null ? r.squareMedianMs + " ± " + r.squareStdMs + " ms" : "ERR"}</td>
        <td>${r.dynamicTest}</td><td>${r.nanCount !== null ? r.nanCount : "-"}</td>
        <td>${r.memMB} MB</td><td>${r.wasmMemMB} MB</td>
        <td style="color:${color}; font-weight:700;">${r.status}${r.error ? " - " + r.error : ""}</td>
      </tr>`;
    }).join("");

    const note = anyFail
      ? `<div style="margin-top:8px; color:#dc2626; font-weight:600;">Error detected! Check Resize/cubic support or CDN connectivity.</div>`
      : `<div style="margin-top:8px; color:${anySlow ? "#b45309" : "#0f766e"}; font-weight:600;">All 4 models passed! At R=${R} repeats, inference-only estimate per mode: ~${est648Min}m (Quick 6 imgs) | ~${est2592Min}m (Full 24 imgs).</div>`;

    box.innerHTML = `<table><thead><tr><th>Model</th><th>Square Input</th><th>Median ± Std</th><th>Dynamic 80x64</th><th>NaNs</th><th>Est. Tensor Peak</th><th>WASM Live</th><th>Status</th></tr></thead><tbody>${rowsHtml}</tbody></table>${note}`;
    statusText.style.color = anyFail ? "#dc2626" : (anySlow ? "#b45309" : "#0f766e");
    statusText.innerText = anyFail
      ? "Smoke Test Failed — inspect details below."
      : `Smoke Test Complete (avg ${avgMs.toFixed(1)} ms/infer, WASM ${wasmTracker.sample().wasm_mem_mb} MB).`;
  } catch (err) {
    console.error(err);
    box.innerHTML = `<span style="color:#dc2626; font-weight:600;">Fatal Smoke Test Error: ${err.message}</span>`;
    statusText.style.color = "#dc2626";
    statusText.innerText = "Smoke Test Error: " + err.message;
  } finally {
    smokeBtn.disabled = false; runBtn.disabled = false;
  }
}

async function _postJson(url, payload) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  if (!res.ok) throw new Error(`POST ${url} failed (${res.status}): ${await res.text()}`);
  return res.json();
}

async function _saveAllProgress(mergeExisting, isFinal) {
  if (benchmarkRecords.length) await _postJson("/api/save_results", { rows: benchmarkRecords, merge_existing: mergeExisting, is_final: isFinal });
  if (benchmarkRepeatRecords.length) await _postJson("/api/save_repeats", { rows: benchmarkRepeatRecords, kind: "lr", merge_existing: mergeExisting, is_final: isFinal });
  if (directHrRecords.length) await _postJson("/api/save_direct_hr", { rows: directHrRecords, merge_existing: mergeExisting, is_final: isFinal });
  if (directHrRepeatRecords.length) await _postJson("/api/save_repeats", { rows: directHrRepeatRecords, kind: "hr", merge_existing: mergeExisting, is_final: isFinal });
}

async function startAutomatedBenchmark() {
  const runBtn = document.getElementById("runBtn");
  const smokeBtn = document.getElementById("smokeBtn");
  const stopBtn = document.getElementById("stopBtn");
  const statusText = document.getElementById("statusText");
  const progressFill = document.getElementById("progressFill");
  const tbody = document.querySelector("#resTable tbody");
  const canvas = document.getElementById("outCanvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  const dev = await refreshDeviceBadge();
  const execSel = document.getElementById("execMode").value;
  const execModes = (execSel === "all" || execSel === "both") ? ["main_thread", "web_worker"] : [execSel];
  const R = _parseRepeatCount(document.getElementById("repeatCount").value);
  const repeatScopeRaw = document.getElementById("repeatScope").value;
  const repeatScope = (repeatScopeRaw === "all" || repeatScopeRaw === "e2e") ? "e2e" : "infer";
  const captureScope = document.getElementById("captureScope").value;
  const includeDirectHR = document.getElementById("includeDirectHR").checked;
  const mergeExisting = document.getElementById("mergeExisting").checked;

  stopRequested = false;
  runBtn.disabled = true; smokeBtn.disabled = true; stopBtn.disabled = false;
  tbody.innerHTML = "";
  benchmarkRecords = []; benchmarkRepeatRecords = []; directHrRecords = []; directHrRepeatRecords = [];
  capturedCount = 0; document.getElementById("statCaptures").innerText = "0";
  progressFill.style.width = "0%"; statusText.style.color = "#1e3a8a";

  try {
    if (execModes.includes("main_thread")) {
      await loadOnnxModels((msg) => { statusText.innerText = "Status: " + msg; });
      await warmupOnnxModels((msg) => { statusText.innerText = "Status: " + msg; }, 2);
      wasmTracker.setBaseline();
    }
    if (execModes.includes("web_worker")) {
      statusText.innerText = "Status: Initializing dedicated Web Worker (sr_worker.js)...";
      await initWorkerSessions((msg) => { statusText.innerText = "Status: " + msg; });
      await workerCall({ type: "set_wasm_baseline" });
    }

    const manifestRes = await fetch("/api/manifest", { cache: "no-store" });
    if (!manifestRes.ok) throw new Error("Failed to load /api/manifest");
    let fullManifest = await manifestRes.json();

    const scaleFilter = document.getElementById("scaleFilter").value;
    if (scaleFilter !== "all") {
      const targetScale = parseInt(scaleFilter, 10);
      fullManifest = fullManifest.filter((m) => parseInt(m.scale, 10) === targetScale);
    }

    const sampleLimitVal = document.getElementById("sampleLimit").value;
    const manifest = _pickManifest(fullManifest, sampleLimitVal);
    const firstLrImage = manifest.length ? manifest[0].image : "";

    const selectedNet = document.getElementById("netProfile").value;
    const profiles = selectedNet === "all" ? ["wifi", "4g", "3g"] : [selectedNet];
    const firstProfile = profiles[0];
    const methods = ["Bicubic", "ESPCN", "FSRCNN"];

    let hrManifest = [];
    if (includeDirectHR) {
      const hrRes = await fetch("/api/hr_manifest", { cache: "no-store" });
      if (hrRes.ok) hrManifest = _pickManifest(await hrRes.json(), sampleLimitVal);
    }
    const firstHrImage = hrManifest.length ? hrManifest[0].image : "";
    const baselineJsHeapMB = (performance.memory && performance.memory.usedJSHeapSize)
      ? performance.memory.usedJSHeapSize / (1024 * 1024) : 0;

    const totalSteps = (execModes.length * manifest.length * profiles.length * methods.length) +
      (hrManifest.length * profiles.length);
    let step = 0, sinceSave = 0;
    const tBenchStart = performance.now();

    for (const mode of execModes) {
      if (stopRequested) break;
      const isWorker = mode === "web_worker";
      const captureSeenKeys = new Set();
      if (isWorker) await workerCall({ type: "reset_wasm_peak" });
      else wasmTracker.resetPeak();

      for (const item of manifest) {
        if (stopRequested) break;
        for (const profile of profiles) {
          if (stopRequested) break;

          const fetchAndDecode = async (reqTag) => {
            const tNet0 = performance.now();
            const imgRes = await fetch(`/api/image?file=${encodeURIComponent(item.comp_filename)}&profile=${profile}&source=comp&t=${reqTag}`, { cache: "no-store" });
            if (!imgRes.ok) throw new Error(`HTTP ${imgRes.status} fetching ${item.comp_filename}`);
            const buf = await imgRes.arrayBuffer();
            const netMs = performance.now() - tNet0;
            const magicBytes = new Uint8Array(buf.slice(0, 12));
            if (!ClientResourceGuard.checkMagicBytes(magicBytes, item.format)) {
              throw new Error(`Magic Bytes validation failed for ${item.comp_filename}`);
            }
            const tDec0 = performance.now();
            const bitmap = await createImageBitmap(new Blob([buf]));
            return { bitmap, netMs, decodeMs: performance.now() - tDec0 };
          };

          let shared = repeatScope === "infer" ? await fetchAndDecode(`${mode}_${step}_0`) : null;
          try {
            for (const method of methods) {
              if (stopRequested) break;
              step++;
              const pct = ((step / totalSteps) * 100).toFixed(1);
              const elapsedS = (performance.now() - tBenchStart) / 1000.0;
              const etaS = step > 1 ? (elapsedS / step) * (totalSteps - step) : 0;
              progressFill.style.width = `${pct}%`;
              statusText.innerText = `[${step}/${totalSteps}] (${pct}% | ETA: ${formatEta(etaS)}) ${mode} | R=${R} | ${item.comp_filename} | ${profile.toUpperCase()} | ${method}`;

              const scaleNum = parseInt(item.scale, 10);
              const netArr = [], decArr = [], infArr = [], e2eArr = [], frzArr = [], gapArr = [], wrkInfArr = [], wrkRtArr = [], ltFlags = [];
              let lastSrcW = 0, lastSrcH = 0, lastOutW = 0, lastOutH = 0;
              let lastJsHeap = 0, lastWasm = wasmTracker.sample(), lastChromaMode = "main_canvas";

              for (let rIdx = 0; rIdx < R; rIdx++) {
                if (stopRequested) break;
                const ownsBitmap = repeatScope === "e2e";
                const runObj = ownsBitmap ? await fetchAndDecode(`${mode}_${step}_${method}_${rIdx}_${Date.now()}`) : shared;
                const { bitmap, netMs, decodeMs } = runObj;
                lastSrcW = bitmap.width; lastSrcH = bitmap.height;
                lastOutW = lastSrcW * scaleNum; lastOutH = lastSrcH * scaleNum;
                let workerInferMs = 0.0, workerRtMs = 0.0, workerWasmStats = null;

                try {
                  const resM = await measureWithRafDetailed(async () => {
                    if (method === "Bicubic") {
                      if (canvas.width !== lastOutW || canvas.height !== lastOutH) { canvas.width = lastOutW; canvas.height = lastOutH; }
                      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
                      ctx.drawImage(bitmap, 0, 0, lastOutW, lastOutH);
                      lastChromaMode = "canvas_native";
                    } else if (isWorker) {
                      ClientResourceGuard.validate(lastSrcW, lastSrcH, scaleNum, item.format, null, method);
                      const { lr } = _getScratch(lastSrcW, lastSrcH, lastOutW, lastOutH);
                      lr.tmpCtx.drawImage(bitmap, 0, 0, lastSrcW, lastSrcH);
                      const copy = new Uint8ClampedArray(lr.tmpCtx.getImageData(0, 0, lastSrcW, lastSrcH).data);
                      const tRt0 = performance.now();
                      const wResp = await workerCall(
                        { type: "upscale_rgba", modelName: method, scale: scaleNum, srcW: lastSrcW, srcH: lastSrcH, rgbaBuffer: copy.buffer },
                        [copy.buffer]
                      );
                      workerRtMs = performance.now() - tRt0;
                      workerInferMs = Number(wResp.workerInferMs || 0);
                      workerWasmStats = wResp.wasmStats;
                      if (wResp.mode === "rgba") {
                        if (canvas.width !== wResp.outW || canvas.height !== wResp.outH) { canvas.width = wResp.outW; canvas.height = wResp.outH; }
                        ctx.putImageData(new ImageData(new Uint8ClampedArray(wResp.outRgbaBuffer), wResp.outW, wResp.outH), 0, 0);
                        lastChromaMode = "offscreen_canvas";
                      } else {
                        _fallbackChromaOnMainThread(bitmap, lastSrcW, lastSrcH, wResp.outW, wResp.outH, new Float32Array(wResp.outYBuffer), ctx);
                        lastChromaMode = "main_canvas_fallback";
                      }
                    } else {
                      await upscaleWithONNX(bitmap, scaleNum, method, ctx, item.format);
                      lastChromaMode = "main_canvas";
                    }
                  });

                  const totalE2E = netMs + decodeMs + resM.inferMs;
                  lastJsHeap = (performance.memory && performance.memory.usedJSHeapSize)
                    ? +(performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2) : 0;
                  lastWasm = (isWorker && workerWasmStats) ? workerWasmStats : wasmTracker.sample();

                  netArr.push(netMs); decArr.push(decodeMs); infArr.push(resM.inferMs);
                  e2eArr.push(totalE2E); frzArr.push(resM.uiFreezeMs); gapArr.push(resM.maxFrameGapMs);
                  wrkInfArr.push(workerInferMs); wrkRtArr.push(workerRtMs); ltFlags.push(resM.longTaskGt50Ms);

                  benchmarkRepeatRecords.push({
                    device_label: dev.device_label, browser_name: dev.browser_name, browser_version: dev.browser_version,
                    browser_engine: dev.browser_engine, os_platform: dev.os_platform, cpu_cores: dev.cpu_cores,
                    device_memory_gb: dev.device_memory_gb, execution_mode: mode, repeat_scope: repeatScope,
                    repeat_idx: rIdx + 1, repeats_total: R, comp_filename: item.comp_filename, image: item.image,
                    category: item.category, scale: scaleNum, input_dim: `${lastSrcW}x${lastSrcH}`, output_dim: `${lastOutW}x${lastOutH}`,
                    format: item.format, quality: item.quality, network_profile: profile.toUpperCase(), method: method,
                    chroma_mode: lastChromaMode, comp_kb: item.comp_kb,
                    net_ms: +netMs.toFixed(2), decode_ms: +decodeMs.toFixed(2), browser_infer_ms: +resM.inferMs.toFixed(2),
                    worker_infer_ms: +workerInferMs.toFixed(2), worker_roundtrip_ms: +workerRtMs.toFixed(2),
                    total_e2e_ms: +totalE2E.toFixed(2), ui_freeze_ms: +resM.uiFreezeMs.toFixed(2),
                    max_frame_gap_ms: +resM.maxFrameGapMs.toFixed(2), raf_frames_during_infer: resM.rafFramesDuringInfer,
                    long_task_obs_max_ms: +resM.longTaskObsMaxMs.toFixed(2), long_task_gt50ms: resM.longTaskGt50Ms,
                    js_heap_mb: lastJsHeap, js_heap_delta_mb: +(lastJsHeap - baselineJsHeapMB).toFixed(2),
                    wasm_mem_mb: lastWasm.wasm_mem_mb, wasm_peak_mb: lastWasm.wasm_peak_mb,
                    wasm_mem_delta_mb: lastWasm.wasm_mem_delta_mb, wasm_grow_count: lastWasm.wasm_grow_count,
                    wasm_instances: lastWasm.wasm_instances
                  });
                } finally {
                  if (ownsBitmap && bitmap) { try { bitmap.close(); } catch (_) {} }
                }
              }

              if (!infArr.length) continue;

              if (shouldCapture(captureScope, item, firstProfile, profile, captureSeenKeys, firstLrImage)) {
                try {
                  const okCap = await uploadCapturedCanvasPNG(canvas, {
                    comp_filename: item.comp_filename, image: item.image, category: item.category,
                    scale: scaleNum, format: item.format, quality: item.quality, method: method,
                    execution_mode: mode, device_label: dev.device_label, browser_name: dev.browser_name
                  });
                  if (okCap) {
                    capturedCount++;
                    document.getElementById("statCaptures").innerText = String(capturedCount);
                    if (captureScope === "q50_one_per_cat" && method === methods[methods.length - 1]) {
                      captureSeenKeys.add(`${item.category}|${item.scale}|${item.format}|${item.quality}`);
                    }
                  }
                } catch (capErr) { console.warn("Capture skipped:", capErr.message); }
              }

              const netMed = _median(netArr), decMed = _median(decArr), infMed = _median(infArr);
              const e2eMed = netMed + decMed + infMed;
              const ltRate = _mean(ltFlags) * 100.0;
              updateWasmBadge(wasmTracker.sample(), isWorker ? lastWasm : null);

              const rec = {
                device_label: dev.device_label, browser_name: dev.browser_name, browser_version: dev.browser_version,
                browser_engine: dev.browser_engine, os_platform: dev.os_platform, cpu_cores: dev.cpu_cores,
                device_memory_gb: dev.device_memory_gb, screen_res: dev.screen_res, cross_origin_isolated: dev.cross_origin_isolated,
                ort_web_version: dev.ort_web_version, execution_mode: mode, chroma_mode: lastChromaMode,
                repeat_scope: repeatScope, repeats: infArr.length, comp_filename: item.comp_filename,
                image: item.image, category: item.category, scale: scaleNum, input_dim: `${lastSrcW}x${lastSrcH}`,
                output_dim: `${lastOutW}x${lastOutH}`, format: item.format, quality: item.quality,
                network_profile: profile.toUpperCase(), method: method, comp_kb: item.comp_kb,
                net_ms: +netMed.toFixed(2), net_mean_ms: +_mean(netArr).toFixed(2), net_std_ms: +_std(netArr).toFixed(2),
                decode_ms: +decMed.toFixed(2), decode_mean_ms: +_mean(decArr).toFixed(2), decode_std_ms: +_std(decArr).toFixed(2),
                browser_infer_ms: +infMed.toFixed(2), infer_mean_ms: +_mean(infArr).toFixed(2), infer_median_ms: +infMed.toFixed(2),
                infer_std_ms: +_std(infArr).toFixed(2), infer_min_ms: +Math.min(...infArr).toFixed(2), infer_max_ms: +Math.max(...infArr).toFixed(2),
                worker_infer_ms: +_median(wrkInfArr).toFixed(2), worker_roundtrip_ms: +_median(wrkRtArr).toFixed(2),
                total_e2e_ms: +e2eMed.toFixed(2), e2e_mean_ms: +_mean(e2eArr).toFixed(2),
                e2e_median_ms: +_median(e2eArr).toFixed(2), e2e_std_ms: +_std(e2eArr).toFixed(2),
                ui_freeze_ms: +_median(frzArr).toFixed(2), ui_freeze_mean_ms: +_mean(frzArr).toFixed(2), ui_freeze_std_ms: +_std(frzArr).toFixed(2),
                max_frame_gap_ms: +_median(gapArr).toFixed(2), max_frame_gap_std_ms: +_std(gapArr).toFixed(2),
                long_task_gt50ms: _median(gapArr) > 50.0 ? 1 : 0, long_task_rate_pct: +ltRate.toFixed(1),
                js_heap_mb: lastJsHeap, js_heap_delta_mb: +(lastJsHeap - baselineJsHeapMB).toFixed(2),
                wasm_mem_mb: lastWasm.wasm_mem_mb, wasm_peak_mb: lastWasm.wasm_peak_mb, wasm_mem_delta_mb: lastWasm.wasm_mem_delta_mb,
                wasm_grow_count: lastWasm.wasm_grow_count, wasm_instances: lastWasm.wasm_instances,
                mem_source: isWorker ? "worker_wasm+main_js_heap" : "window_wasm+main_js_heap"
              };
              benchmarkRecords.push(rec);

              document.getElementById("statModel").innerText = `${mode} | ${method} (x${rec.scale})`;
              document.getElementById("statSize").innerText = `${item.comp_kb} KB (${item.format})`;
              document.getElementById("statNet").innerText = `${rec.net_ms} + ${rec.decode_ms} ms`;
              document.getElementById("statInfer").innerText = `${rec.browser_infer_ms} ± ${rec.infer_std_ms} ms`;
              document.getElementById("statFreeze").innerText = `${rec.max_frame_gap_ms} ms`;
              document.getElementById("statLong").innerText = `${rec.long_task_rate_pct}%`;
              document.getElementById("statMem").innerText = `${rec.js_heap_mb} / ${rec.wasm_mem_mb} (${rec.wasm_peak_mb}) MB`;

              const mCls = isWorker ? "tag-ww" : "tag-mt";
              _prependRowCapped(tbody, `<tr>
                <td>${rec.device_label}</td><td><span class="${mCls}">${isWorker ? "WW" : "MT"}</span></td>
                <td>${rec.image}</td><td>${rec.category}</td><td>x${rec.scale}</td>
                <td>${rec.format} Q${rec.quality}</td><td>${rec.network_profile}</td>
                <td><strong>${rec.method}</strong></td><td>${rec.repeats}</td><td>${rec.comp_kb}</td>
                <td>${rec.net_ms}</td><td>${rec.decode_ms}</td><td>${rec.browser_infer_ms}&plusmn;${rec.infer_std_ms}</td>
                <td>${rec.worker_infer_ms}</td><td><strong>${rec.total_e2e_ms}</strong></td>
                <td>${rec.max_frame_gap_ms}</td><td>${rec.long_task_rate_pct}%</td>
                <td>${rec.js_heap_mb}</td><td>${rec.wasm_mem_mb} (${rec.wasm_peak_mb})</td>
              </tr>`);

              sinceSave++;
              if (sinceSave >= 20) { await _saveAllProgress(mergeExisting, false); sinceSave = 0; }
              await new Promise((r) => setTimeout(r, 2));
            }
          } finally {
            if (shared && shared.bitmap) { try { shared.bitmap.close(); } catch (_) {} }
          }
        }
      }
    }

    const hrSeenKeys = new Set();
    if (!stopRequested && hrManifest.length > 0) {
      for (const item of hrManifest) {
        if (stopRequested) break;
        for (const profile of profiles) {
          if (stopRequested) break;
          step++;
          const pct = ((step / totalSteps) * 100).toFixed(1);
          const elapsedS = (performance.now() - tBenchStart) / 1000.0;
          const etaS = step > 1 ? (elapsedS / step) * (totalSteps - step) : 0;
          progressFill.style.width = `${pct}%`;
          statusText.innerText = `Direct_HR [${step}/${totalSteps}] (${pct}% | ETA: ${formatEta(etaS)}): ${item.comp_filename} | ${profile.toUpperCase()}`;

          const netArr = [], decArr = [], infArr = [], e2eArr = [], frzArr = [], gapArr = [], ltFlags = [];
          let lastW = 0, lastH = 0, lastJsHeap = 0;

          const fetchHR = async (tag) => {
            const tNet0 = performance.now();
            const imgRes = await fetch(`/api/image?file=${encodeURIComponent(item.comp_filename)}&profile=${profile}&source=hr_comp&t=${tag}`, { cache: "no-store" });
            if (!imgRes.ok) throw new Error(`HTTP ${imgRes.status} fetching HR ${item.comp_filename}`);
            const buf = await imgRes.arrayBuffer();
            const netMs = performance.now() - tNet0;
            const magicBytes = new Uint8Array(buf.slice(0, 12));
            if (!ClientResourceGuard.checkMagicBytes(magicBytes, item.format)) {
              throw new Error(`Magic Bytes validation failed for Direct_HR ${item.comp_filename}`);
            }
            const tDec0 = performance.now();
            const bitmap = await createImageBitmap(new Blob([buf]));
            return { bitmap, netMs, decodeMs: performance.now() - tDec0 };
          };

          let sharedHR = repeatScope === "infer" ? await fetchHR(`hr_${step}_0`) : null;
          try {
            for (let rIdx = 0; rIdx < R; rIdx++) {
              if (stopRequested) break;
              const owns = repeatScope === "e2e";
              const runObj = owns ? await fetchHR(`hr_${step}_${rIdx}_${Date.now()}`) : sharedHR;
              const { bitmap, netMs, decodeMs } = runObj;
              lastW = bitmap.width; lastH = bitmap.height;
              try {
                const resM = await measureWithRafDetailed(async () => {
                  if (canvas.width !== lastW || canvas.height !== lastH) { canvas.width = lastW; canvas.height = lastH; }
                  ctx.drawImage(bitmap, 0, 0, lastW, lastH);
                });
                const totalE2E = netMs + decodeMs + resM.inferMs;
                lastJsHeap = (performance.memory && performance.memory.usedJSHeapSize)
                  ? +(performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2) : 0;
                netArr.push(netMs); decArr.push(decodeMs); infArr.push(resM.inferMs);
                e2eArr.push(totalE2E); frzArr.push(resM.uiFreezeMs); gapArr.push(resM.maxFrameGapMs); ltFlags.push(resM.longTaskGt50Ms);

                directHrRepeatRecords.push({
                  device_label: dev.device_label, browser_name: dev.browser_name, browser_version: dev.browser_version,
                  browser_engine: dev.browser_engine, execution_mode: "main_thread", repeat_idx: rIdx + 1, repeats_total: R,
                  comp_filename: item.comp_filename, image: item.image, category: item.category, scale: 1,
                  input_dim: `${lastW}x${lastH}`, output_dim: `${lastW}x${lastH}`, format: item.format, quality: item.quality,
                  network_profile: profile.toUpperCase(), method: "Direct_HR", comp_kb: item.comp_kb,
                  net_ms: +netMs.toFixed(2), decode_ms: +decodeMs.toFixed(2), browser_infer_ms: +resM.inferMs.toFixed(2),
                  total_e2e_ms: +totalE2E.toFixed(2), ui_freeze_ms: +resM.uiFreezeMs.toFixed(2),
                  max_frame_gap_ms: +resM.maxFrameGapMs.toFixed(2), long_task_gt50ms: resM.longTaskGt50Ms, js_heap_mb: lastJsHeap
                });
              } finally {
                if (owns && bitmap) { try { bitmap.close(); } catch (_) {} }
              }
            }

            if (infArr.length && shouldCapture(captureScope, item, firstProfile, profile, hrSeenKeys, firstHrImage)) {
              try {
                const okCap = await uploadCapturedCanvasPNG(canvas, {
                  comp_filename: item.comp_filename, image: item.image, category: item.category,
                  scale: 1, format: item.format, quality: item.quality, method: "Direct_HR",
                  execution_mode: "main_thread", device_label: dev.device_label, browser_name: dev.browser_name
                });
                if (okCap) {
                  capturedCount++;
                  document.getElementById("statCaptures").innerText = String(capturedCount);
                  if (captureScope === "q50_one_per_cat") hrSeenKeys.add(`${item.category}|${item.scale}|${item.format}|${item.quality}`);
                }
              } catch (capErr) { console.warn("HR capture skipped:", capErr.message); }
            }

            if (infArr.length) {
              const netMed = _median(netArr), decMed = _median(decArr), infMed = _median(infArr);
              const wNow = wasmTracker.sample();
              const rec = {
                device_label: dev.device_label, browser_name: dev.browser_name, browser_version: dev.browser_version,
                browser_engine: dev.browser_engine, os_platform: dev.os_platform, cpu_cores: dev.cpu_cores,
                device_memory_gb: dev.device_memory_gb, screen_res: dev.screen_res, cross_origin_isolated: dev.cross_origin_isolated,
                ort_web_version: dev.ort_web_version, execution_mode: "main_thread", chroma_mode: "native_direct",
                repeat_scope: repeatScope, repeats: infArr.length, comp_filename: item.comp_filename,
                image: item.image, category: item.category, scale: 1, input_dim: `${lastW}x${lastH}`,
                output_dim: `${lastW}x${lastH}`, format: item.format, quality: item.quality,
                network_profile: profile.toUpperCase(), method: "Direct_HR", comp_kb: item.comp_kb,
                net_ms: +netMed.toFixed(2), net_mean_ms: +_mean(netArr).toFixed(2), net_std_ms: +_std(netArr).toFixed(2),
                decode_ms: +decMed.toFixed(2), decode_mean_ms: +_mean(decArr).toFixed(2), decode_std_ms: +_std(decArr).toFixed(2),
                browser_infer_ms: +infMed.toFixed(2), infer_mean_ms: +_mean(infArr).toFixed(2), infer_median_ms: +infMed.toFixed(2),
                infer_std_ms: +_std(infArr).toFixed(2), infer_min_ms: +Math.min(...infArr).toFixed(2), infer_max_ms: +Math.max(...infArr).toFixed(2),
                worker_infer_ms: 0, worker_roundtrip_ms: 0,
                total_e2e_ms: +(netMed + decMed + infMed).toFixed(2), e2e_mean_ms: +_mean(e2eArr).toFixed(2),
                e2e_median_ms: +_median(e2eArr).toFixed(2), e2e_std_ms: +_std(e2eArr).toFixed(2),
                ui_freeze_ms: +_median(frzArr).toFixed(2), ui_freeze_mean_ms: +_mean(frzArr).toFixed(2), ui_freeze_std_ms: +_std(frzArr).toFixed(2),
                max_frame_gap_ms: +_median(gapArr).toFixed(2), max_frame_gap_std_ms: +_std(gapArr).toFixed(2),
                long_task_gt50ms: _median(gapArr) > 50.0 ? 1 : 0, long_task_rate_pct: +(_mean(ltFlags) * 100.0).toFixed(1),
                js_heap_mb: lastJsHeap, js_heap_delta_mb: +(lastJsHeap - baselineJsHeapMB).toFixed(2),
                wasm_mem_mb: wNow.wasm_mem_mb, wasm_peak_mb: wNow.wasm_peak_mb, wasm_mem_delta_mb: wNow.wasm_mem_delta_mb,
                wasm_grow_count: wNow.wasm_grow_count, wasm_instances: wNow.wasm_instances, mem_source: "window_wasm+main_js_heap"
              };
              directHrRecords.push(rec);
              _prependRowCapped(tbody, `<tr style="background:#f0fdf4;">
                <td>${rec.device_label}</td><td><span class="tag-hr">HR</span></td>
                <td>${rec.image}</td><td>${rec.category}</td><td>x1</td>
                <td>${rec.format} Q${rec.quality}</td><td>${rec.network_profile}</td>
                <td><strong>Direct_HR</strong></td><td>${rec.repeats}</td><td>${rec.comp_kb}</td>
                <td>${rec.net_ms}</td><td>${rec.decode_ms}</td><td>${rec.browser_infer_ms}&plusmn;${rec.infer_std_ms}</td>
                <td>0</td><td><strong>${rec.total_e2e_ms}</strong></td><td>${rec.max_frame_gap_ms}</td>
                <td>${rec.long_task_rate_pct}%</td><td>${rec.js_heap_mb}</td><td>${rec.wasm_mem_mb}</td>
              </tr>`);
            }
          } finally {
            if (sharedHR && sharedHR.bitmap) { try { sharedHR.bitmap.close(); } catch (_) {} }
          }
          await new Promise((r) => setTimeout(r, 2));
        }
      }
    }

    await _saveAllProgress(mergeExisting, true);
    const uaMem = await measureUserAgentMemoryMB();
    const uaNote = uaMem !== null ? ` | UA Specific Mem: ${uaMem} MB` : "";
    statusText.style.color = stopRequested ? "#b45309" : "#0f766e";
    statusText.innerText = `${stopRequested ? "Stopped early" : "Completed"}! Saved ${benchmarkRecords.length} LR (+${benchmarkRepeatRecords.length} raw repeats)` +
      (directHrRecords.length ? ` & ${directHrRecords.length} Direct_HR` : "") +
      ` | Captured PNGs: ${capturedCount}${uaNote}`;
  } catch (err) {
    console.error(err);
    statusText.style.color = "#dc2626";
    statusText.innerText = "Error: " + err.message;
  } finally {
    runBtn.disabled = false; smokeBtn.disabled = false; stopBtn.disabled = true;
  }
}

function downloadCSV() { _exportRecordsToCSV(benchmarkRecords, "browser_metrics.csv"); }
function downloadRepeatsCSV() { _exportRecordsToCSV(benchmarkRepeatRecords, "browser_metrics_repeats.csv"); }
function downloadDirectHrCSV() { _exportRecordsToCSV(directHrRecords, "browser_direct_hr_metrics.csv"); }
