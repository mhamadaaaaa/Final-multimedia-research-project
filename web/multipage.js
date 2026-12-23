let lastMultiImageRecords = [];
let lastMultiImageRepeats = [];
let lastMultiPageRecords = [];
let lastMultiPageRepeats = [];
let stopRequested = false;

let mpWorker = null;
let _wSeq = 1;
const _wPending = new Map();
let _workerLoadedKeys = new Set();
let _mainLoadedKey = null;

let deviceInfo = null;
let capturedCount = 0;

const ALL_FORMATS = ["AVIF", "WebP", "JPEG"];
const ALL_QUALITIES = [50, 80];
const ALL_SCALES = [2, 4];
const ALL_METHODS = ["Direct_HR", "Bicubic", "ESPCN", "FSRCNN"];
const SR3_METHODS = ["Bicubic", "ESPCN", "FSRCNN"];
const ALL_NETWORKS = ["4g", "3g", "wifi"];

const PAGES_SPEC = [
  { page_id: 1, page_name: "P1_Landing_Hero", count: 2 },
  { page_id: 2, page_name: "P2_Article_Blog", count: 6 },
  { page_id: 3, page_name: "P3_Catalog_Grid", count: 24 },
  { page_id: 4, page_name: "P4_Product_Gallery", count: 12 },
  { page_id: 5, page_name: "P5_Social_Feed", count: 56 }
];

const workCanvas = document.createElement("canvas");
workCanvas.width = 512;
workCanvas.height = 512;
const workCtx = workCanvas.getContext("2d", { willReadFrequently: true });
const _mpScratch = {};

function _getLocalWasmTracker() {
  if (typeof wasmTracker !== "undefined" && wasmTracker) return wasmTracker;
  if (globalThis.__wasmMemoryTracker) return globalThis.__wasmMemoryTracker;
  return {
    sample() { return { wasm_mem_mb: 0, wasm_peak_mb: 0, wasm_mem_delta_mb: 0, wasm_grow_count: 0, wasm_grow_mb: 0, wasm_instances: 0 }; },
    setBaseline() {},
    resetPeak() {}
  };
}

function _median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function _mean(values) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

function _std(values) {
  if (values.length < 2) return 0;
  const mu = _mean(values);
  return Math.sqrt(values.reduce((acc, v) => acc + (v - mu) * (v - mu), 0) / (values.length - 1));
}

function _round(v, d = 2) {
  const f = Math.pow(10, d);
  return Math.round((Number(v) || 0) * f) / f;
}

function detectEngineFallback() {
  if (typeof getBrowserEngine === "function") return getBrowserEngine();
  const ua = navigator.userAgent || "";
  if (ua.includes("Edg/")) return "Blink/Edge";
  if (ua.includes("OPR/") || ua.includes("Opera")) return "Blink/Opera";
  if (ua.includes("Chrome/")) return "Blink/Chrome";
  if (ua.includes("Firefox/")) return "Gecko/Firefox";
  if (ua.includes("Safari/") && !ua.includes("Chrome/")) return "WebKit/Safari";
  return "Unknown";
}

async function detectDeviceAndBrowser(customLabel) {
  if (typeof getDeviceAndBrowserInfo === "function") {
    return await getDeviceAndBrowserInfo(customLabel);
  }
  const ua = navigator.userAgent || "";
  const engine = detectEngineFallback();
  let browserName = "Unknown", browserVersion = "Unknown", m;
  const rxEdge = new RegExp("Edg/([\\d.]+)");
  const rxOpera = new RegExp("OPR/([\\d.]+)");
  const rxChrome = new RegExp("Chrome/([\\d.]+)");
  const rxFirefox = new RegExp("Firefox/([\\d.]+)");
  const rxSafari = new RegExp("Version/([\\d.]+).*Safari/");
  if ((m = ua.match(rxEdge))) { browserName = "Edge"; browserVersion = m[1]; }
  else if ((m = ua.match(rxOpera))) { browserName = "Opera"; browserVersion = m[1]; }
  else if ((m = ua.match(rxChrome))) { browserName = "Chrome"; browserVersion = m[1]; }
  else if ((m = ua.match(rxFirefox))) { browserName = "Firefox"; browserVersion = m[1]; }
  else if ((m = ua.match(rxSafari))) { browserName = "Safari"; browserVersion = m[1]; }

  let osPlatform = navigator.platform || "Unknown";
  if (ua.includes("Windows NT 10.0")) osPlatform = "Windows 10/11";
  else if (ua.includes("Mac OS X")) osPlatform = "macOS";
  else if (ua.includes("Android")) osPlatform = "Android";
  else if (ua.includes("Linux")) osPlatform = "Linux";

  const cpuCores = Number.isFinite(navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : null;
  const deviceMemGB = Number.isFinite(navigator.deviceMemory) ? navigator.deviceMemory : null;
  const screenRes = (typeof screen !== "undefined") ? `${screen.width}x${screen.height}@${window.devicePixelRatio || 1}x` : "Unknown";
  const label = (customLabel || "").trim() || `${osPlatform.split(" ")[0]}_${cpuCores || "x"}c_${deviceMemGB || "x"}GB`;
  const ortVer = (typeof ort !== "undefined" && ort.env && ort.env.versions && ort.env.versions.web) ? ort.env.versions.web : "1.17.1";
  return {
    device_label: label, browser_name: browserName, browser_version: browserVersion,
    browser_engine: engine, os_platform: osPlatform, cpu_cores: cpuCores,
    device_memory_gb: deviceMemGB, screen_res: screenRes,
    cross_origin_isolated: !!globalThis.crossOriginIsolated, ort_web_version: ortVer, user_agent: ua
  };
}

async function refreshDeviceBadge() {
  const inp = document.getElementById("deviceLabel");
  deviceInfo = await detectDeviceAndBrowser(inp ? inp.value : "");
  const badge = document.getElementById("engineBadge");
  if (badge) {
    const cores = deviceInfo.cpu_cores !== null ? `${deviceInfo.cpu_cores}c` : "?c";
    const ram = deviceInfo.device_memory_gb !== null ? `${deviceInfo.device_memory_gb}GB` : "?GB";
    badge.innerText = `${deviceInfo.device_label} | ${deviceInfo.browser_name} ${deviceInfo.browser_version} | ${deviceInfo.os_platform} | ${cores}/${ram} | COOP/COEP: ${deviceInfo.cross_origin_isolated ? "ON" : "OFF"}`;
  }
  return deviceInfo;
}

function updateMemBadge(mainStats, workerStats) {
  const badge = document.getElementById("memBadge");
  if (!badge) return;
  const jsMB = (performance.memory && performance.memory.usedJSHeapSize)
    ? +(performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2) : 0;
  const wMain = mainStats ? `${mainStats.wasm_mem_mb}/${mainStats.wasm_peak_mb}` : "0/0";
  const wWork = workerStats ? ` | Worker WASM: ${workerStats.wasm_mem_mb}/${workerStats.wasm_peak_mb} MB` : "";
  badge.innerText = `JS Heap: ${jsMB} MB | Main WASM: ${wMain} MB${wWork}`;
}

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
  updateMemBadge(_getLocalWasmTracker().sample(), null);
  onModeOrFilterChange();
});

function requestStop() {
  stopRequested = true;
  const statusText = document.getElementById("statusText");
  statusText.style.color = "#b45309";
  statusText.innerText = "Status: Stop requested — finishing current batch/session and saving partial results...";
}

function fmtEta(sec) {
  if (typeof formatEta === "function") return formatEta(sec);
  if (!isFinite(sec) || sec < 0) return "--";
  const s = Math.round(sec), m = Math.floor(s / 60), h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m`;
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

function fallbackInterleave(items) {
  const groups = new Map();
  for (const it of items) {
    const k = it.category || "Unknown";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const keys = Array.from(groups.keys()).sort();
  const out = []; let idx = 0; let more = true;
  while (more) {
    more = false;
    for (const k of keys) {
      const arr = groups.get(k);
      if (idx < arr.length) { out.push(arr[idx]); more = true; }
    }
    idx++;
  }
  return out;
}

function getSelectedArrays() {
  const mode = document.getElementById("suiteMode").value;
  const execSel = document.getElementById("execMode").value;
  const R = Math.max(1, parseInt(document.getElementById("repeatCount").value, 10) || 1);
  const fmtVal = document.getElementById("imgFormat").value;
  const qVal = document.getElementById("imgQuality").value;
  const scaleVal = document.getElementById("lrScale").value;
  const methodVal = document.getElementById("srMethod").value;
  const netVal = document.getElementById("netProfile").value;

  const execModes = execSel === "both" ? ["main_thread", "web_worker"] : [execSel];
  const formats = fmtVal === "ALL" ? [...ALL_FORMATS] : [fmtVal];
  const qualities = qVal === "ALL" ? [...ALL_QUALITIES] : [parseInt(qVal, 10)];
  const scales = scaleVal === "ALL" ? [...ALL_SCALES] : [parseInt(scaleVal, 10)];
  const methods = methodVal === "ALL" ? [...ALL_METHODS] : (methodVal === "SR3" ? [...SR3_METHODS] : [methodVal]);
  const networks = netVal === "ALL" ? [...ALL_NETWORKS] : (netVal === "4G_3G" ? ["4g", "3g"] : [netVal]);

  const imageCounts = mode === "quick" ? [1, 15, 100] : [1, 5, 15, 50, 100];
  const runPartA = mode !== "part_b_only";
  const runPartB = mode !== "part_a_only";

  const combos = [];
  const seen = new Set();
  for (const net of networks) {
    for (const fmt of formats) {
      for (const q of qualities) {
        for (const method of methods) {
          const comboScales = method === "Direct_HR" ? [1] : scales;
          for (const sc of comboScales) {
            const key = `${net}|${fmt}|${q}|${method}|${sc}`;
            if (seen.has(key)) continue;
            seen.add(key);
            combos.push({ net, fmt, q, method, scale: sc });
          }
        }
      }
    }
  }
  return { mode, execModes, R, formats, qualities, scales, methods, networks, imageCounts, runPartA, runPartB, combos };
}

function onModeOrFilterChange() {
  const badge = document.getElementById("matrixBadge");
  if (!badge) return;
  const sel = getSelectedArrays();
  const imgsA = sel.runPartA ? sel.imageCounts.reduce((a, b) => a + b, 0) : 0;
  const imgsB = sel.runPartB ? PAGES_SPEC.reduce((a, p) => a + p.count, 0) : 0;
  const mult = sel.execModes.length * sel.R;
  const totalImgs = sel.combos.length * (imgsA + imgsB) * mult;
  const rowsA = sel.runPartA ? sel.combos.length * sel.imageCounts.length * sel.execModes.length : 0;
  const rowsB = sel.runPartB ? sel.combos.length * PAGES_SPEC.length * sel.execModes.length : 0;
  badge.innerText = `Matrix: ${sel.execModes.length}m × R=${sel.R} × ${sel.combos.length}c (${rowsA} A + ${rowsB} B agg rows, ${totalImgs.toLocaleString()} imgs)`;
}

function ensureWorker(onProgress) {
  if (!mpWorker) {
    mpWorker = new Worker("multipage_worker.js?v=8");
    mpWorker.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.type === "progress") { if (onProgress) onProgress(msg.msg); return; }
      const p = _wPending.get(msg.id);
      if (p) {
        _wPending.delete(msg.id);
        if (msg.ok) p.resolve(msg); else p.reject(new Error(msg.error || "Worker error"));
      }
    };
    mpWorker.onerror = (err) => {
      for (const [, p] of _wPending.entries()) p.reject(new Error(err.message || "Worker runtime error"));
      _wPending.clear();
    };
  }
  return mpWorker;
}

function workerCall(payload, transferables = []) {
  return new Promise((resolve, reject) => {
    const id = _wSeq++;
    _wPending.set(id, { resolve, reject });
    mpWorker.postMessage({ ...payload, id }, transferables);
  });
}

function _getInputScratch(lrW, lrH, outW, outH) {
  const k = `${lrW}x${lrH}_${outW}x${outH}`;
  if (!_mpScratch[k]) {
    const lrC = document.createElement("canvas"); lrC.width = lrW; lrC.height = lrH;
    const lrCtx = lrC.getContext("2d", { willReadFrequently: true });
    const cC = document.createElement("canvas"); cC.width = lrW; cC.height = lrH;
    const cCtx = cC.getContext("2d", { willReadFrequently: true });
    const upC = document.createElement("canvas"); upC.width = outW; upC.height = outH;
    const upCtx = upC.getContext("2d", { willReadFrequently: true });
    upCtx.imageSmoothingEnabled = true; upCtx.imageSmoothingQuality = "high";
    _mpScratch[k] = { lrC, lrCtx, cC, cCtx, cImg: cCtx.createImageData(lrW, lrH), upC, upCtx, outImg: upCtx.createImageData(outW, outH) };
  }
  return _mpScratch[k];
}

function _fallbackChromaMerge(bitmap, srcW, srcH, outW, outH, srY, ctx) {
  const sc = _getInputScratch(srcW, srcH, outW, outH);
  sc.lrCtx.drawImage(bitmap, 0, 0, srcW, srcH);
  const rgba = sc.lrCtx.getImageData(0, 0, srcW, srcH).data;
  const numPixels = srcW * srcH;
  for (let i = 0; i < numPixels; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    sc.cImg.data[i * 4] = -0.168736 * r - 0.331264 * g + 0.5 * b + 128.0;
    sc.cImg.data[i * 4 + 1] = 0.5 * r - 0.418688 * g - 0.081312 * b + 128.0;
    sc.cImg.data[i * 4 + 2] = 0; sc.cImg.data[i * 4 + 3] = 255;
  }
  sc.cCtx.putImageData(sc.cImg, 0, 0);
  sc.upCtx.drawImage(sc.cC, 0, 0, outW, outH);
  const upChroma = sc.upCtx.getImageData(0, 0, outW, outH).data;
  const outPixels = outW * outH;
  for (let i = 0; i < outPixels; i++) {
    const yVal = Math.min(255, Math.max(0, srY[i] * 255.0));
    const cbVal = upChroma[i * 4] - 128.0, crVal = upChroma[i * 4 + 1] - 128.0;
    sc.outImg.data[i * 4] = Math.min(255, Math.max(0, yVal + 1.402 * crVal));
    sc.outImg.data[i * 4 + 1] = Math.min(255, Math.max(0, yVal - 0.344136 * cbVal - 0.714136 * crVal));
    sc.outImg.data[i * 4 + 2] = Math.min(255, Math.max(0, yVal + 1.772 * cbVal));
    sc.outImg.data[i * 4 + 3] = 255;
  }
  if (ctx.canvas.width !== outW || ctx.canvas.height !== outH) { ctx.canvas.width = outW; ctx.canvas.height = outH; }
  ctx.putImageData(sc.outImg, 0, 0);
}

async function ensureModelLoaded(execMode, method, scale, statusText, forceReload = false) {
  if (method !== "ESPCN" && method !== "FSRCNN") return 0.0;
  const key = `${method}_x${scale}`;
  if (execMode === "web_worker") {
    ensureWorker(statusText ? (msg) => { statusText.innerText = "Status: " + msg; } : null);
    if (!forceReload && _workerLoadedKeys.has(key)) return 0.0;
    const t0 = performance.now();
    const res = await workerCall({ type: "load_single_model", modelName: method, scale, forceReload });
    _workerLoadedKeys.add(key);
    return +(res.loadMs || (performance.now() - t0)).toFixed(2);
  } else {
    if (!forceReload && _mainLoadedKey === key) return 0.0;
    const t0 = performance.now();
    if (typeof loadSingleOnnxModel === "function") {
      await loadSingleOnnxModel(method, scale, statusText ? (msg) => { statusText.innerText = "Status: " + msg; } : null, forceReload);
    } else if (typeof loadOnnxModels === "function") {
      await loadOnnxModels(statusText ? (msg) => { statusText.innerText = "Status: " + msg; } : null);
    }
    _mainLoadedKey = key;
    return +(performance.now() - t0).toFixed(2);
  }
}

async function saveToServer(multiImg, multiImgRep, multiPage, multiPageRep, isFinal, replaceFiles) {
  if (!multiImg.length && !multiImgRep.length && !multiPage.length && !multiPageRep.length) return;
  const res = await fetch("/api/save_multipage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      multi_image: multiImg,
      multi_image_repeats: multiImgRep,
      multi_page: multiPage,
      multi_page_repeats: multiPageRep,
      is_final: !!isFinal,
      replace_files: !!replaceFiles
    })
  });
  if (!res.ok) throw new Error(`Server save failed (${res.status}): ${await res.text()}`);
  return res.json();
}

async function uploadCapturedCanvasPNG(canvas, meta) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) return false;
  const qs = new URLSearchParams({
    comp_filename: meta.comp_filename, image: meta.image, category: meta.category,
    scale: String(meta.scale), format: meta.format, quality: String(meta.quality),
    method: meta.method, execution_mode: meta.execution_mode,
    device_label: meta.device_label, browser_name: meta.browser_name,
    phase: meta.phase
  });
  const res = await fetch(`/api/save_browser_output?${qs.toString()}`, {
    method: "POST", headers: { "Content-Type": "image/png" }, body: blob
  });
  if (!res.ok) throw new Error(`PNG capture failed (${res.status})`);
  return true;
}

async function measureBatchWithRaf(fn) {
  const t0 = performance.now();
  let done = false, lastTick = t0, maxFrameGapMs = 0, frameCount = 0;
  let longTaskObsCount = 0, longTaskObsMaxMs = 0, obs = null;
  if (typeof PerformanceObserver !== "undefined") {
    try {
      obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTaskObsCount++;
          if (entry.duration > longTaskObsMaxMs) longTaskObsMaxMs = entry.duration;
        }
      });
      obs.observe({ type: "longtask", buffered: false });
    } catch (_) { obs = null; }
  }
  const loopPromise = new Promise((resolve) => {
    function tick(now) {
      const gap = Math.max(0, now - lastTick);
      if (gap > maxFrameGapMs) maxFrameGapMs = gap;
      if (now > lastTick) lastTick = now;
      frameCount++;
      if (done) resolve(now); else requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  });
  try { await fn(); } finally { done = true; }
  const tEndLoop = performance.now();
  const tRaf = await loopPromise;
  if (obs) {
    try {
      const recs = obs.takeRecords ? obs.takeRecords() : [];
      for (const entry of recs) {
        longTaskObsCount++;
        if (entry.duration > longTaskObsMaxMs) longTaskObsMaxMs = entry.duration;
      }
      obs.disconnect();
    } catch (_) {}
  }
  return {
    batchRafTailMs: Math.max(0, tRaf - tEndLoop),
    maxFrameGapMs: Math.max(maxFrameGapMs, longTaskObsMaxMs),
    rafFramesDuringBatch: frameCount,
    longTaskObsCount,
    longTaskObsMaxMs,
    obsActive: obs !== null
  };
}

async function processBatch(pool, count, format, method, scale, execMode, profile, tag, baselineHeapMB) {
  const isHR = method === "Direct_HR";
  const isWorker = (execMode === "web_worker") && (method === "ESPCN" || method === "FSRCNN");
  const sourceParam = isHR ? "hr_comp" : "comp";
  const items = [];
  let totalKB = 0;
  for (let i = 0; i < count; i++) {
    const it = pool[i % pool.length];
    items.push(it);
    totalKB += Number(it.comp_kb || (it.comp_bytes / 1024.0));
  }

  const tWall0 = performance.now();
  let bitmaps = [];
  let netMs = 0, decodeMs = 0, inferMs = 0, maxSingleFreezeMs = 0;
  let slowImagesGt50 = 0, workerInferTotalMs = 0, workerRtTotalMs = 0;
  let lastWorkerWasm = null;
  let chromaMode = (isHR ? "native_direct" : (method === "Bicubic" ? "canvas_native" : (isWorker ? "offscreen_canvas" : "main_canvas")));
  let rafInfo = { batchRafTailMs: 0, maxFrameGapMs: 0, rafFramesDuringBatch: 0, longTaskObsCount: 0, longTaskObsMaxMs: 0, obsActive: false };

  try {
    const tNet0 = performance.now();
    const blobs = await Promise.all(
      items.map((it, idx) =>
        fetch(`/api/image?file=${encodeURIComponent(it.comp_filename)}&profile=${profile}&source=${sourceParam}&tag=${tag}_${idx}`, { cache: "no-store" })
          .then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status} fetching ${it.comp_filename}`);
            return r.blob();
          })
      )
    );
    netMs = performance.now() - tNet0;

    const tDec0 = performance.now();
    bitmaps = await Promise.all(blobs.map((b) => createImageBitmap(b)));
    decodeMs = performance.now() - tDec0;

    rafInfo = await measureBatchWithRaf(async () => {
      for (let i = 0; i < count; i++) {
        const bm = bitmaps[i];
        const t0 = performance.now();
        if (isHR || method === "Bicubic") {
          if (workCanvas.width !== 512 || workCanvas.height !== 512) { workCanvas.width = 512; workCanvas.height = 512; }
          workCtx.imageSmoothingEnabled = true; workCtx.imageSmoothingQuality = "high";
          workCtx.drawImage(bm, 0, 0, 512, 512);
        } else if (isWorker) {
          const srcW = bm.width, srcH = bm.height;
          const outW = srcW * scale, outH = srcH * scale;
          if (typeof ClientResourceGuard !== "undefined") {
            ClientResourceGuard.validate(srcW, srcH, scale, format, null, method);
          }
          const sc = _getInputScratch(srcW, srcH, outW, outH);
          sc.lrCtx.drawImage(bm, 0, 0, srcW, srcH);
          const copy = new Uint8ClampedArray(sc.lrCtx.getImageData(0, 0, srcW, srcH).data);
          const tRt0 = performance.now();
          const wResp = await workerCall(
            { type: "upscale_rgba", modelName: method, scale, srcW, srcH, rgbaBuffer: copy.buffer },
            [copy.buffer]
          );
          workerRtTotalMs += (performance.now() - tRt0);
          workerInferTotalMs += Number(wResp.workerInferMs || 0);
          lastWorkerWasm = wResp.wasmStats;
          if (wResp.mode === "rgba") {
            if (workCanvas.width !== wResp.outW || workCanvas.height !== wResp.outH) { workCanvas.width = wResp.outW; workCanvas.height = wResp.outH; }
            workCtx.putImageData(new ImageData(new Uint8ClampedArray(wResp.outRgbaBuffer), wResp.outW, wResp.outH), 0, 0);
            chromaMode = "offscreen_canvas";
          } else {
            _fallbackChromaMerge(bm, srcW, srcH, wResp.outW, wResp.outH, new Float32Array(wResp.outYBuffer), workCtx);
            chromaMode = "main_canvas_fallback";
          }
        } else {
          await upscaleWithONNX(bm, scale, method, workCtx, format);
        }
        const dt = performance.now() - t0;
        inferMs += dt;
        if (dt > maxSingleFreezeMs) maxSingleFreezeMs = dt;
        if (dt > 50.0) slowImagesGt50++;
      }
    });
  } finally {
    for (const bm of bitmaps) {
      if (bm && typeof bm.close === "function") { try { bm.close(); } catch (_) {} }
    }
  }

  const wallBatchMs = performance.now() - tWall0;
  const totalE2E = netMs + decodeMs + inferMs;
  const memMB = (performance.memory && performance.memory.usedJSHeapSize)
    ? +(performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2) : 0;
  const heapDeltaMB = (performance.memory && performance.memory.usedJSHeapSize)
    ? +(memMB - baselineHeapMB).toFixed(2) : 0;
  const mainWasm = _getLocalWasmTracker().sample();
  const wasmStats = (isWorker && lastWorkerWasm) ? lastWorkerWasm : mainWasm;
  const trueLongTasks = rafInfo.obsActive ? rafInfo.longTaskObsCount : (rafInfo.maxFrameGapMs > 50.0 ? 1 : 0);

  return {
    total_kb: _round(totalKB, 2),
    parallel_net_ms: _round(netMs, 2),
    decode_ms: _round(decodeMs, 2),
    total_infer_ms: _round(inferMs, 2),
    worker_infer_ms: _round(workerInferTotalMs, 2),
    worker_roundtrip_ms: _round(workerRtTotalMs, 2),
    max_single_freeze_ms: _round(maxSingleFreezeMs, 2),
    max_frame_gap_ms: _round(rafInfo.maxFrameGapMs, 2),
    raf_frames_during_batch: rafInfo.rafFramesDuringBatch,
    batch_raf_tail_ms: _round(rafInfo.batchRafTailMs, 2),
    long_task_obs_max_ms: _round(rafInfo.longTaskObsMaxMs, 2),
    long_tasks_gt50ms: trueLongTasks,
    slow_images_gt50ms: slowImagesGt50,
    total_e2e_ms: _round(totalE2E, 2),
    wall_batch_ms: _round(wallBatchMs, 2),
    throughput_imgs_per_sec: totalE2E > 0 ? _round(count / (totalE2E / 1000.0), 2) : 0,
    js_heap_mb: memMB,
    heap_delta_mb: heapDeltaMB,
    wasm_mem_mb: wasmStats.wasm_mem_mb,
    wasm_peak_mb: wasmStats.wasm_peak_mb,
    wasm_mem_delta_mb: wasmStats.wasm_mem_delta_mb,
    wasm_grow_count: wasmStats.wasm_grow_count,
    wasm_grow_mb: wasmStats.wasm_grow_mb,
    wasm_instances: wasmStats.wasm_instances,
    chroma_mode: chromaMode,
    mem_source: isWorker ? "worker_wasm+main_js_heap" : "window_wasm+main_js_heap",
    last_item: items.length ? items[items.length - 1] : null,
    _mainWasm: mainWasm,
    _workerWasm: lastWorkerWasm
  };
}

function getPool(manifest, hrManifest, fmt, q, method, scale, interleave) {
  const isHR = method === "Direct_HR";
  const rawPool = isHR
    ? hrManifest.filter((m) => m.format === fmt && m.quality === q)
    : manifest.filter((m) => m.format === fmt && m.scale === scale && m.quality === q);
  return interleave(rawPool);
}

function modelFileName(method, scale) {
  if (method === "ESPCN") return `espcn_x${scale}.onnx`;
  if (method === "FSRCNN") return `fsrcnn_x${scale}.onnx`;
  return "";
}

async function runFullMultiSuite() {
  const runBtn = document.getElementById("runAllBtn");
  const stopBtn = document.getElementById("stopBtn");
  const statusText = document.getElementById("statusText");
  const phaseBadge = document.getElementById("phaseBadge");
  const progressFill = document.getElementById("progressFill");
  const tbodyImg = document.querySelector("#multiImgTable tbody");
  const tbodyPage = document.querySelector("#multiPageTable tbody");
  const chkColdReload = document.getElementById("chkColdReload").checked;
  const chkReplaceFiles = document.getElementById("chkReplaceFiles").checked;
  const captureScope = document.getElementById("captureScope").value;

  const dev = await refreshDeviceBadge();
  const sel = getSelectedArrays();
  const R = sel.R;
  const runId = Date.now().toString(36);
  const firstNetUpper = (sel.networks[0] || "4g").toUpperCase();

  stopRequested = false;
  runBtn.disabled = true; stopBtn.disabled = false;
  tbodyImg.innerHTML = ""; tbodyPage.innerHTML = "";
  lastMultiImageRecords = []; lastMultiImageRepeats = [];
  lastMultiPageRecords = []; lastMultiPageRepeats = [];
  capturedCount = 0;
  progressFill.style.width = "0%";
  statusText.style.color = "#1e3a8a";

  try {
    phaseBadge.innerText = "Preparing Manifests";
    const lrRes = await fetch("/api/manifest", { cache: "no-store" });
    if (!lrRes.ok) throw new Error("Failed to load /api/manifest");
    const manifest = await lrRes.json();

    const needsHR = sel.combos.some((c) => c.method === "Direct_HR");
    let hrManifest = [];
    if (needsHR) {
      const hrRes = await fetch("/api/hr_manifest", { cache: "no-store" });
      if (!hrRes.ok) throw new Error("Failed to load /api/hr_manifest");
      hrManifest = await hrRes.json();
    }

    let modelSizesKB = {};
    try {
      const msRes = await fetch("/api/model_sizes", { cache: "no-store" });
      if (msRes.ok) modelSizesKB = await msRes.json();
    } catch (_) {}

    const interleave = typeof interleavePoolByCategory === "function" ? interleavePoolByCategory : fallbackInterleave;
    const netWeight = { "wifi": 0.65, "4g": 1.0, "3g": 3.5 };
    let totalWeight = 0;
    for (const em of sel.execModes) {
      for (const c of sel.combos) {
        const w = netWeight[c.net] || 1.0;
        const mW = (c.method === "Direct_HR" || c.method === "Bicubic") ? 0.25 : 1.0;
        if (sel.runPartA) totalWeight += R * w * mW * sel.imageCounts.reduce((s, n) => s + n, 0);
        if (sel.runPartB) totalWeight += R * w * mW * PAGES_SPEC.reduce((s, p) => s + p.count, 0);
      }
    }
    if (totalWeight <= 0) totalWeight = 1;

    let doneWeight = 0;
    const tSuiteStart = performance.now();
    const baselineHeapMB = (performance.memory && performance.memory.usedJSHeapSize)
      ? performance.memory.usedJSHeapSize / (1024 * 1024) : 0;

    let lastSaveA = 0, lastSaveB = 0;
    const coldStartSummary = {};
    const captureSeenA = new Set();
    const captureSeenB = new Set();

    const uniqueSR = new Map();
    for (const c of sel.combos) {
      if (c.method === "ESPCN" || c.method === "FSRCNN") uniqueSR.set(`${c.method}_x${c.scale}`, { method: c.method, scale: c.scale });
    }

    for (const execMode of sel.execModes) {
      if (stopRequested) break;
      const isWorkerMode = execMode === "web_worker";
      if (isWorkerMode) {
        ensureWorker((msg) => { statusText.innerText = "Status: " + msg; });
        await workerCall({ type: "set_wasm_baseline" });
        await workerCall({ type: "reset_wasm_peak" });
      } else {
        _getLocalWasmTracker().setBaseline();
        _getLocalWasmTracker().resetPeak();
      }

      // --- PART A: Multi-Image Density (with R Repeats) ---
      if (sel.runPartA && !stopRequested) {
        phaseBadge.innerText = `Part A (${isWorkerMode ? "Worker" : "Main"})`;
        document.getElementById("kpiPhase").innerText = `Part A | ${isWorkerMode ? "WW" : "MT"}`;

        // Pre-warm unique SR models before N=1
        for (const info of uniqueSR.values()) {
          if (stopRequested) break;
          await ensureModelLoaded(execMode, info.method, info.scale, statusText, false);
          if (isWorkerMode) {
            await workerCall({ type: "warmup_single_model", modelName: info.method, scale: info.scale, rounds: 2 });
          } else if (typeof warmupOnnxModels === "function") {
            await warmupOnnxModels((msg) => { statusText.innerText = "Status: " + msg; }, 2);
          }
        }
        if (isWorkerMode) await workerCall({ type: "reset_wasm_peak" });
        else _getLocalWasmTracker().resetPeak();

        for (const c of sel.combos) {
          if (stopRequested) break;
          const { net, fmt, q, method, scale } = c;
          const pool = getPool(manifest, hrManifest, fmt, q, method, scale, interleave);
          if (!pool.length) {
            doneWeight += R * (netWeight[net] || 1.0) * sel.imageCounts.reduce((s, n) => s + n, 0);
            continue;
          }
          await ensureModelLoaded(execMode, method, scale, statusText, false);
          const isHR = method === "Direct_HR";

          for (const n of sel.imageCounts) {
            if (stopRequested) break;
            const mW = (method === "Direct_HR" || method === "Bicubic") ? 0.25 : 1.0;
            const stepW = (netWeight[net] || 1.0) * mW * n;
            const repResults = [];

            for (let rIdx = 0; rIdx < R; rIdx++) {
              if (stopRequested) break;
              const pct = ((doneWeight / totalWeight) * 100).toFixed(1);
              const elapsedS = (performance.now() - tSuiteStart) / 1000.0;
              const etaS = doneWeight > 0 ? (elapsedS / doneWeight) * (totalWeight - doneWeight) : 0;
              progressFill.style.width = `${pct}%`;
              statusText.innerText = `[A ${pct}% | ETA ${fmtEta(etaS)}] ${isWorkerMode ? "WW" : "MT"} R${rIdx + 1}/${R} | N=${n} | ${fmt} Q${q} | ${method} x${scale} | ${net.toUpperCase()}`;

              const res = await processBatch(pool, n, fmt, method, scale, execMode, net, `${runId}_${execMode}_mimg_${net}_${fmt}_q${q}_${method}_x${scale}_${n}_r${rIdx}`, baselineHeapMB);
              doneWeight += stepW;
              repResults.push(res);

              lastMultiImageRepeats.push({
                device_label: dev.device_label, browser_name: dev.browser_name, browser_version: dev.browser_version,
                browser_engine: dev.browser_engine, os_platform: dev.os_platform, cpu_cores: dev.cpu_cores,
                device_memory_gb: dev.device_memory_gb, execution_mode: execMode, suite_mode: sel.mode,
                repeat_idx: rIdx + 1, repeats_total: R, concurrent_images: n, format: fmt, quality: q,
                scale: scale, method: method, network_profile: net.toUpperCase(),
                total_kb: res.total_kb, parallel_net_ms: res.parallel_net_ms, decode_ms: res.decode_ms,
                total_infer_ms: res.total_infer_ms, worker_infer_ms: res.worker_infer_ms, worker_roundtrip_ms: res.worker_roundtrip_ms,
                max_single_freeze_ms: res.max_single_freeze_ms, max_frame_gap_ms: res.max_frame_gap_ms,
                batch_raf_tail_ms: res.batch_raf_tail_ms, long_tasks_gt50ms: res.long_tasks_gt50ms,
                slow_images_gt50ms: res.slow_images_gt50ms, total_e2e_ms: res.total_e2e_ms,
                wall_batch_ms: res.wall_batch_ms, throughput_imgs_per_sec: res.throughput_imgs_per_sec,
                js_heap_mb: res.js_heap_mb, heap_delta_mb: res.heap_delta_mb,
                wasm_mem_mb: res.wasm_mem_mb, wasm_peak_mb: res.wasm_peak_mb, wasm_mem_delta_mb: res.wasm_mem_delta_mb,
                wasm_grow_count: res.wasm_grow_count, wasm_grow_mb: res.wasm_grow_mb, wasm_instances: res.wasm_instances,
                chroma_mode: res.chroma_mode, mem_source: res.mem_source
              });
              await new Promise((r) => setTimeout(r, 4));
            }

            if (!repResults.length) continue;

            // Optional lossless PNG capture AFTER batch timing completes
            const netUpper = net.toUpperCase();
            const capKeyA = `${execMode}|${fmt}|${q}|${scale}|${method}`;
            const doCapA = (captureScope === "sample_all_batches" && netUpper === firstNetUpper) ||
                           (captureScope === "sample_p1_n1" && netUpper === firstNetUpper && n === 1 && !captureSeenA.has(capKeyA));
            const lastItem = repResults[repResults.length - 1].last_item;
            if (doCapA && lastItem) {
              try {
                const ok = await uploadCapturedCanvasPNG(workCanvas, {
                  comp_filename: lastItem.comp_filename, image: lastItem.image, category: lastItem.category || "Unknown",
                  scale: scale, format: fmt, quality: q, method: method,
                  execution_mode: execMode, device_label: dev.device_label, browser_name: dev.browser_name, phase: `A_N${n}`
                });
                if (ok) { capturedCount++; captureSeenA.add(capKeyA); }
              } catch (capErr) { console.warn("Part A capture skipped:", capErr.message); }
            }

            const lastR = repResults[repResults.length - 1];
            const netA = repResults.map((x) => x.parallel_net_ms);
            const decA = repResults.map((x) => x.decode_ms);
            const infA = repResults.map((x) => x.total_infer_ms);
            const wInfA = repResults.map((x) => x.worker_infer_ms);
            const wRtA = repResults.map((x) => x.worker_roundtrip_ms);
            const e2eA = repResults.map((x) => x.total_e2e_ms);
            const wallA = repResults.map((x) => x.wall_batch_ms);
            const frzA = repResults.map((x) => x.max_single_freeze_ms);
            const gapA = repResults.map((x) => x.max_frame_gap_ms);
            const tailA = repResults.map((x) => x.batch_raf_tail_ms);
            const thrA = repResults.map((x) => x.throughput_imgs_per_sec);
            const ltA = repResults.map((x) => x.long_tasks_gt50ms);
            const slowA = repResults.map((x) => x.slow_images_gt50ms);
            const heapA = repResults.map((x) => x.js_heap_mb);
            const hDelA = repResults.map((x) => x.heap_delta_mb);
            const wMemA = repResults.map((x) => x.wasm_mem_mb);
            const wPeakA = repResults.map((x) => x.wasm_peak_mb);

            const rec = {
              device_label: dev.device_label, browser_name: dev.browser_name, browser_version: dev.browser_version,
              browser_engine: dev.browser_engine, os_platform: dev.os_platform, cpu_cores: dev.cpu_cores,
              device_memory_gb: dev.device_memory_gb, screen_res: dev.screen_res,
              cross_origin_isolated: dev.cross_origin_isolated, ort_web_version: dev.ort_web_version,
              execution_mode: execMode, chroma_mode: lastR.chroma_mode, mem_source: lastR.mem_source,
              suite_mode: sel.mode, repeats: repResults.length,
              concurrent_images: n, format: fmt, quality: q, scale: scale, method: method, network_profile: netUpper,
              total_kb: lastR.total_kb,
              parallel_net_ms: _round(_median(netA), 2), net_mean_ms: _round(_mean(netA), 2), net_std_ms: _round(_std(netA), 2),
              decode_ms: _round(_median(decA), 2), decode_mean_ms: _round(_mean(decA), 2), decode_std_ms: _round(_std(decA), 2),
              total_infer_ms: _round(_median(infA), 2), infer_mean_ms: _round(_mean(infA), 2), infer_std_ms: _round(_std(infA), 2),
              infer_min_ms: _round(Math.min(...infA), 2), infer_max_ms: _round(Math.max(...infA), 2),
              worker_infer_ms: _round(_median(wInfA), 2), worker_infer_mean_ms: _round(_mean(wInfA), 2), worker_infer_std_ms: _round(_std(wInfA), 2),
              worker_roundtrip_ms: _round(_median(wRtA), 2),
              max_single_freeze_ms: _round(_median(frzA), 2),
              max_frame_gap_ms: _round(_median(gapA), 2), max_frame_gap_mean_ms: _round(_mean(gapA), 2), max_frame_gap_std_ms: _round(_std(gapA), 2),
              batch_raf_tail_ms: _round(_median(tailA), 2),
              long_tasks_gt50ms: _round(_median(ltA), 2), long_tasks_mean: _round(_mean(ltA), 2),
              slow_images_gt50ms: _round(_median(slowA), 2),
              total_e2e_ms: _round(_median(e2eA), 2), e2e_mean_ms: _round(_mean(e2eA), 2), e2e_std_ms: _round(_std(e2eA), 2),
              e2e_min_ms: _round(Math.min(...e2eA), 2), e2e_max_ms: _round(Math.max(...e2eA), 2),
              wall_batch_ms: _round(_median(wallA), 2),
              throughput_imgs_per_sec: _round(_median(thrA), 2), throughput_mean: _round(_mean(thrA), 2), throughput_std: _round(_std(thrA), 2),
              js_heap_mb: _round(_median(heapA), 2), js_heap_max_mb: _round(Math.max(...heapA), 2),
              heap_delta_mb: _round(_median(hDelA), 2),
              wasm_mem_mb: _round(_median(wMemA), 2), wasm_peak_mb: _round(Math.max(...wPeakA), 2),
              wasm_mem_delta_mb: lastR.wasm_mem_delta_mb, wasm_grow_count: lastR.wasm_grow_count,
              wasm_grow_mb: lastR.wasm_grow_mb, wasm_instances: lastR.wasm_instances
            };
            lastMultiImageRecords.push(rec);
            updateMemBadge(lastR._mainWasm, isWorkerMode ? lastR._workerWasm : null);

            const etaNow = doneWeight > 0 ? ((performance.now() - tSuiteStart) / 1000.0 / doneWeight) * (totalWeight - doneWeight) : 0;
            document.getElementById("kpiCombo").innerText = `N=${n} ${fmt} ${method}`;
            document.getElementById("kpiE2E").innerText = `${rec.total_e2e_ms} ± ${rec.e2e_std_ms}`;
            document.getElementById("kpiGap").innerText = `${rec.max_frame_gap_ms}ms / ${rec.long_tasks_gt50ms}`;
            document.getElementById("kpiMem").innerText = `${rec.js_heap_mb} / ${rec.wasm_mem_mb} (${rec.wasm_peak_mb})`;
            document.getElementById("kpiCaps").innerText = `${capturedCount} | ${fmtEta(etaNow)}`;

            const mCls = isWorkerMode ? "tag-ww" : "tag-mt";
            const tCls = isHR ? "tag-hr" : "tag-sr";
            tbodyImg.insertAdjacentHTML("afterbegin", `<tr>
              <td><span class="${mCls}">${isWorkerMode ? "WW" : "MT"}</span></td>
              <td><strong>${rec.concurrent_images}</strong></td><td>${rec.format} Q${rec.quality}</td>
              <td><span class="${tCls}">${rec.method} x${rec.scale}</span></td><td>${rec.network_profile}</td>
              <td>${rec.repeats}</td><td>${rec.total_kb}</td><td>${rec.total_infer_ms}&plusmn;${rec.infer_std_ms}</td>
              <td>${rec.worker_infer_ms}</td><td><strong>${rec.total_e2e_ms}</strong></td>
              <td>${rec.max_frame_gap_ms}/${rec.long_tasks_gt50ms}</td><td>${rec.js_heap_mb}/${rec.wasm_mem_mb}</td>
            </tr>`);

            if (lastMultiImageRecords.length - lastSaveA >= 5) {
              await saveToServer(lastMultiImageRecords, lastMultiImageRepeats, lastMultiPageRecords, lastMultiPageRepeats, false, chkReplaceFiles);
              lastSaveA = lastMultiImageRecords.length;
            }
          }
        }
      }

      // --- PART B: Coherent 5-Page Session Repeated R Times ---
      if (sel.runPartB && !stopRequested) {
        phaseBadge.innerText = `Part B (${isWorkerMode ? "Worker" : "Main"})`;
        document.getElementById("kpiPhase").innerText = `Part B | ${isWorkerMode ? "WW" : "MT"}`;

        for (const c of sel.combos) {
          if (stopRequested) break;
          const { net, fmt, q, method, scale } = c;
          const pool = getPool(manifest, hrManifest, fmt, q, method, scale, interleave);
          if (!pool.length) {
            doneWeight += R * (netWeight[net] || 1.0) * PAGES_SPEC.reduce((s, p) => s + p.count, 0);
            continue;
          }

          const isHR = method === "Direct_HR";
          const isSR = method === "ESPCN" || method === "FSRCNN";
          const mFile = modelFileName(method, scale);
          const mSizeKB = isSR ? (modelSizesKB[mFile] || 0.0) : 0.0;
          const seenModelKey = `${execMode}_${method}_x${scale}`;

          const byPageId = new Map();
          for (const pg of PAGES_SPEC) byPageId.set(pg.page_id, []);

          for (let rIdx = 0; rIdx < R; rIdx++) {
            if (stopRequested) break;
            let cumKB = 0, cumE2E = 0, cumFreeze = 0;
            const sessBaseHeapMB = (performance.memory && performance.memory.usedJSHeapSize)
              ? performance.memory.usedJSHeapSize / (1024 * 1024) : baselineHeapMB;

            for (const pg of PAGES_SPEC) {
              if (stopRequested) break;
              const mW = (method === "Direct_HR" || method === "Bicubic") ? 0.25 : 1.0;
              const stepW = (netWeight[net] || 1.0) * mW * pg.count;
              const pct = ((doneWeight / totalWeight) * 100).toFixed(1);
              const elapsedS = (performance.now() - tSuiteStart) / 1000.0;
              const etaS = doneWeight > 0 ? (elapsedS / doneWeight) * (totalWeight - doneWeight) : 0;
              progressFill.style.width = `${pct}%`;
              statusText.innerText = `[B ${pct}% | ETA ${fmtEta(etaS)}] ${isWorkerMode ? "WW" : "MT"} R${rIdx + 1}/${R} | ${pg.page_name} | ${fmt} Q${q} | ${method} x${scale} | ${net.toUpperCase()}`;

              let modelInitMs = 0.0, modelDlKB = 0.0;
              if (pg.page_id === 1 && isSR) {
                const alreadyLoaded = isWorkerMode ? _workerLoadedKeys.has(`${method}_x${scale}`) : (_mainLoadedKey === `${method}_x${scale}`);
                const doReload = chkColdReload || !alreadyLoaded;
                modelInitMs = await ensureModelLoaded(execMode, method, scale, null, doReload);
                coldStartSummary[seenModelKey] = modelInitMs;
                modelDlKB = mSizeKB;
              }

              const res = await processBatch(pool, pg.count, fmt, method, scale, execMode, net, `${runId}_${execMode}_mpage_${net}_${fmt}_q${q}_${method}_x${scale}_p${pg.page_id}_r${rIdx}`, sessBaseHeapMB);
              doneWeight += stepW;
              const pageTotalE2E = _round(res.total_e2e_ms + modelInitMs, 2);
              const pageTotalKB = _round(res.total_kb + modelDlKB, 2);

              cumKB = _round(cumKB + pageTotalKB, 2);
              cumE2E = _round(cumE2E + pageTotalE2E, 2);
              cumFreeze = _round(cumFreeze + res.total_infer_ms, 2);

              const rRow = {
                device_label: dev.device_label, browser_name: dev.browser_name, browser_version: dev.browser_version,
                browser_engine: dev.browser_engine, os_platform: dev.os_platform, cpu_cores: dev.cpu_cores,
                device_memory_gb: dev.device_memory_gb, execution_mode: execMode, suite_mode: sel.mode,
                repeat_idx: rIdx + 1, repeats_total: R,
                page_id: pg.page_id, page_name: pg.page_name, page_images: pg.count,
                format: fmt, quality: q, scale: scale, method: method, network_profile: net.toUpperCase(),
                model_size_kb: modelDlKB, model_init_ms: modelInitMs,
                page_kb: res.total_kb, page_total_kb_with_model: pageTotalKB, cumulative_session_kb: cumKB,
                page_net_ms: res.parallel_net_ms, page_decode_ms: res.decode_ms, page_infer_ms: res.total_infer_ms,
                worker_infer_ms: res.worker_infer_ms, worker_roundtrip_ms: res.worker_roundtrip_ms,
                max_single_freeze_ms: res.max_single_freeze_ms, max_frame_gap_ms: res.max_frame_gap_ms,
                batch_raf_tail_ms: res.batch_raf_tail_ms, long_tasks_gt50ms: res.long_tasks_gt50ms,
                slow_images_gt50ms: res.slow_images_gt50ms, page_e2e_ms: pageTotalE2E, wall_batch_ms: res.wall_batch_ms,
                cumulative_session_e2e_ms: cumE2E, cumulative_session_freeze_ms: cumFreeze,
                js_heap_mb: res.js_heap_mb, heap_delta_mb: res.heap_delta_mb,
                wasm_mem_mb: res.wasm_mem_mb, wasm_peak_mb: res.wasm_peak_mb, wasm_mem_delta_mb: res.wasm_mem_delta_mb,
                wasm_grow_count: res.wasm_grow_count, wasm_grow_mb: res.wasm_grow_mb, wasm_instances: res.wasm_instances,
                chroma_mode: res.chroma_mode, mem_source: res.mem_source,
                _last_item: res.last_item, _mainWasm: res._mainWasm, _workerWasm: res._workerWasm
              };
              byPageId.get(pg.page_id).push(rRow);

              // Strip internal fields before saving repeat CSV
              const { _last_item, _mainWasm, _workerWasm, ...cleanRepeat } = rRow;
              lastMultiPageRepeats.push(cleanRepeat);

              // Capture P1 output once per (mode, fmt, q, scale, method) if enabled & not captured in Part A
              const netUpper = net.toUpperCase();
              const capKeyB = `${execMode}|${fmt}|${q}|${scale}|${method}`;
              const doCapB = rIdx === 0 && netUpper === firstNetUpper &&
                ((captureScope === "sample_all_batches") ||
                 (captureScope === "sample_p1_n1" && pg.page_id === 1 && !captureSeenA.has(capKeyB) && !captureSeenB.has(capKeyB)));
              if (doCapB && _last_item) {
                try {
                  const ok = await uploadCapturedCanvasPNG(workCanvas, {
                    comp_filename: _last_item.comp_filename, image: _last_item.image, category: _last_item.category || "Unknown",
                    scale: scale, format: fmt, quality: q, method: method,
                    execution_mode: execMode, device_label: dev.device_label, browser_name: dev.browser_name, phase: `B_P${pg.page_id}`
                  });
                  if (ok) { capturedCount++; captureSeenB.add(capKeyB); }
                } catch (capErr) { console.warn("Part B capture skipped:", capErr.message); }
              }
              await new Promise((r) => setTimeout(r, 4));
            }
          }

          // Aggregate per page across the R coherent sessions
          for (const pg of PAGES_SPEC) {
            const grp = byPageId.get(pg.page_id) || [];
            if (!grp.length) continue;
            const lastR = grp[grp.length - 1];
            const initA = grp.map((x) => x.model_init_ms);
            const pNetA = grp.map((x) => x.page_net_ms);
            const pDecA = grp.map((x) => x.page_decode_ms);
            const pInfA = grp.map((x) => x.page_infer_ms);
            const wInfA = grp.map((x) => x.worker_infer_ms);
            const wRtA = grp.map((x) => x.worker_roundtrip_ms);
            const pE2EA = grp.map((x) => x.page_e2e_ms);
            const cE2EA = grp.map((x) => x.cumulative_session_e2e_ms);
            const cFrzA = grp.map((x) => x.cumulative_session_freeze_ms);
            const gapA = grp.map((x) => x.max_frame_gap_ms);
            const ltA = grp.map((x) => x.long_tasks_gt50ms);
            const slowA = grp.map((x) => x.slow_images_gt50ms);
            const heapA = grp.map((x) => x.js_heap_mb);
            const hDelA = grp.map((x) => x.heap_delta_mb);
            const wMemA = grp.map((x) => x.wasm_mem_mb);
            const wPeakA = grp.map((x) => x.wasm_peak_mb);

            const rec = {
              device_label: dev.device_label, browser_name: dev.browser_name, browser_version: dev.browser_version,
              browser_engine: dev.browser_engine, os_platform: dev.os_platform, cpu_cores: dev.cpu_cores,
              device_memory_gb: dev.device_memory_gb, screen_res: dev.screen_res,
              cross_origin_isolated: dev.cross_origin_isolated, ort_web_version: dev.ort_web_version,
              execution_mode: execMode, chroma_mode: lastR.chroma_mode, mem_source: lastR.mem_source,
              suite_mode: sel.mode, repeats: grp.length,
              page_id: pg.page_id, page_name: pg.page_name, page_images: pg.count,
              format: fmt, quality: q, scale: scale, method: method, network_profile: net.toUpperCase(),
              model_size_kb: lastR.model_size_kb,
              model_init_ms: _round(_median(initA), 2), model_init_mean_ms: _round(_mean(initA), 2), model_init_std_ms: _round(_std(initA), 2),
              page_kb: lastR.page_kb, page_total_kb_with_model: lastR.page_total_kb_with_model, cumulative_session_kb: lastR.cumulative_session_kb,
              page_net_ms: _round(_median(pNetA), 2), page_decode_ms: _round(_median(pDecA), 2),
              page_infer_ms: _round(_median(pInfA), 2), page_infer_mean_ms: _round(_mean(pInfA), 2), page_infer_std_ms: _round(_std(pInfA), 2),
              worker_infer_ms: _round(_median(wInfA), 2), worker_roundtrip_ms: _round(_median(wRtA), 2),
              max_single_freeze_ms: _round(_median(grp.map((x) => x.max_single_freeze_ms)), 2),
              max_frame_gap_ms: _round(_median(gapA), 2), max_frame_gap_std_ms: _round(_std(gapA), 2),
              batch_raf_tail_ms: _round(_median(grp.map((x) => x.batch_raf_tail_ms)), 2),
              long_tasks_gt50ms: _round(_median(ltA), 2), slow_images_gt50ms: _round(_median(slowA), 2),
              page_e2e_ms: _round(_median(pE2EA), 2), page_e2e_mean_ms: _round(_mean(pE2EA), 2), page_e2e_std_ms: _round(_std(pE2EA), 2),
              wall_batch_ms: _round(_median(grp.map((x) => x.wall_batch_ms)), 2),
              cumulative_session_e2e_ms: _round(_median(cE2EA), 2), cum_e2e_mean_ms: _round(_mean(cE2EA), 2), cum_e2e_std_ms: _round(_std(cE2EA), 2),
              cumulative_session_freeze_ms: _round(_median(cFrzA), 2),
              js_heap_mb: _round(_median(heapA), 2), js_heap_max_mb: _round(Math.max(...heapA), 2),
              heap_delta_mb: _round(_median(hDelA), 2),
              wasm_mem_mb: _round(_median(wMemA), 2), wasm_peak_mb: _round(Math.max(...wPeakA), 2),
              wasm_mem_delta_mb: lastR.wasm_mem_delta_mb, wasm_grow_count: lastR.wasm_grow_count,
              wasm_grow_mb: lastR.wasm_grow_mb, wasm_instances: lastR.wasm_instances
            };
            lastMultiPageRecords.push(rec);
            updateMemBadge(lastR._mainWasm, isWorkerMode ? lastR._workerWasm : null);

            const mCls = isWorkerMode ? "tag-ww" : "tag-mt";
            const tCls = isHR ? "tag-hr" : "tag-sr";
            tbodyPage.insertAdjacentHTML("afterbegin", `<tr>
              <td><span class="${mCls}">${isWorkerMode ? "WW" : "MT"}</span></td>
              <td><strong>${rec.page_name}</strong></td><td>${rec.page_images}</td>
              <td>${rec.format} Q${rec.quality}</td><td><span class="${tCls}">${rec.method} x${rec.scale}</span></td>
              <td>${rec.network_profile}</td><td>${rec.repeats}</td>
              <td>${rec.model_size_kb}KB/${rec.model_init_ms}ms</td><td>${rec.page_e2e_ms}</td>
              <td><strong>${rec.cumulative_session_e2e_ms}&plusmn;${rec.cum_e2e_std_ms}</strong></td>
              <td>${rec.max_frame_gap_ms}</td><td>${rec.js_heap_mb}/${rec.wasm_mem_mb}</td>
            </tr>`);
          }

          if (lastMultiPageRecords.length - lastSaveB >= 5) {
            await saveToServer(lastMultiImageRecords, lastMultiImageRepeats, lastMultiPageRecords, lastMultiPageRepeats, false, chkReplaceFiles);
            lastSaveB = lastMultiPageRecords.length;
          }
        }
      }
    }

    await saveToServer(lastMultiImageRecords, lastMultiImageRepeats, lastMultiPageRecords, lastMultiPageRepeats, true, chkReplaceFiles);
    let uaNote = "";
    if (typeof measureUserAgentMemoryMB === "function") {
      const uaMem = await measureUserAgentMemoryMB();
      if (uaMem !== null) uaNote = ` | UA Mem: ${uaMem} MB`;
    }
    progressFill.style.width = stopRequested ? progressFill.style.width : "100%";
    phaseBadge.innerText = stopRequested ? "Stopped" : "Completed";
    statusText.style.color = stopRequested ? "#b45309" : "#0f766e";
    statusText.innerText = `${stopRequested ? "Stopped early" : "Completed"}! Saved ${lastMultiImageRecords.length} Part A (+${lastMultiImageRepeats.length} repeats) & ${lastMultiPageRecords.length} Part B (+${lastMultiPageRepeats.length} repeats) | PNGs: ${capturedCount}${uaNote}`;
  } catch (err) {
    console.error(err);
    phaseBadge.innerText = "Error";
    statusText.style.color = "#dc2626";
    statusText.innerText = "Error: " + err.message;
  } finally {
    runBtn.disabled = false; stopBtn.disabled = true;
  }
}

function _csvCell(v) {
  const s = (v === null || v === undefined) ? "" : String(v);
  if (s.includes('"') || s.includes(",") || s.includes("\n") || s.includes("\r")) {
    return '"' + s.replaceAll('"', '""') + '"';
  }
  return s;
}

function downloadCSV(records, filename) {
  if (!records.length) return alert("Run the benchmark first.");
  const headers = Object.keys(records[0]);
  const rows = records.map((r) => headers.map((h) => _csvCell(r[h])).join(",")).join("\n");
  const blob = new Blob([headers.join(",") + "\n" + rows], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = filename; a.click();
}
