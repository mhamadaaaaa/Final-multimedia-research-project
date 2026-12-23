if (typeof ort !== "undefined") {
  ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.1/dist/";
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
}

function installWasmMemoryTracker(scope) {
  if (!scope) scope = globalThis;
  if (scope.__wasmMemoryTracker) return scope.__wasmMemoryTracker;
  if (typeof WebAssembly === "undefined" || typeof WebAssembly.Memory !== "function") {
    const noop = {
      liveBytes: 0, peakBytes: 0, baselineBytes: 0, growCount: 0, totalGrowBytes: 0, createCount: 0,
      sample() {
        return { wasm_mem_mb: 0, wasm_peak_mb: 0, wasm_mem_delta_mb: 0, wasm_grow_count: 0, wasm_grow_mb: 0, wasm_instances: 0 };
      },
      setBaseline() {},
      resetPeak() {}
    };
    scope.__wasmMemoryTracker = noop;
    return noop;
  }

  const OrigMemory = WebAssembly.Memory;
  const hasWeakRef = typeof WeakRef === "function";
  const tracker = {
    _refs: [], liveBytes: 0, peakBytes: 0, baselineBytes: 0, growCount: 0, totalGrowBytes: 0, createCount: 0,
    _seen: new WeakSet(),
    _register(mem) {
      if (!mem || typeof mem !== "object" || this._seen.has(mem)) return;
      this._seen.add(mem); this._refs.push(hasWeakRef ? new WeakRef(mem) : mem);
    },
    _byteLen(mem) {
      try { return mem && mem.buffer ? mem.buffer.byteLength : 0; } catch (_) { return 0; }
    },
    sample() {
      let sum = 0; let count = 0; const alive = [];
      for (const ref of this._refs) {
        const mem = hasWeakRef ? ref.deref() : ref;
        if (!mem) continue;
        sum += this._byteLen(mem); count++; alive.push(ref);
      }
      this._refs = alive; this.liveBytes = sum;
      if (sum > this.peakBytes) this.peakBytes = sum;
      return {
        wasm_mem_mb: +(sum / (1024 * 1024)).toFixed(2),
        wasm_peak_mb: +(this.peakBytes / (1024 * 1024)).toFixed(2),
        wasm_mem_delta_mb: +((sum - this.baselineBytes) / (1024 * 1024)).toFixed(2),
        wasm_grow_count: this.growCount,
        wasm_grow_mb: +(this.totalGrowBytes / (1024 * 1024)).toFixed(2),
        wasm_instances: count
      };
    },
    setBaseline() { this.sample(); this.baselineBytes = this.liveBytes; this.peakBytes = this.liveBytes; },
    resetPeak() { this.sample(); this.peakBytes = this.liveBytes; }
  };

  function TrackedMemory(descriptor) {
    const mem = new OrigMemory(descriptor);
    tracker.createCount++; tracker._register(mem); tracker.sample(); return mem;
  }
  TrackedMemory.prototype = OrigMemory.prototype;
  try { Object.setPrototypeOf(TrackedMemory, OrigMemory); } catch (_) {}
  try { Object.defineProperty(TrackedMemory, "name", { value: "Memory" }); } catch (_) {}

  const origGrow = OrigMemory.prototype.grow;
  OrigMemory.prototype.grow = function (delta) {
    const prev = tracker._byteLen(this);
    const res = origGrow.call(this, delta);
    const next = tracker._byteLen(this);
    tracker.growCount++; tracker.totalGrowBytes += Math.max(0, next - prev);
    tracker._register(this); tracker.sample(); return res;
  };
  WebAssembly.Memory = TrackedMemory;

  function scanExports(inst) {
    if (!inst || !inst.exports) return;
    for (const k of Object.keys(inst.exports)) {
      if (inst.exports[k] instanceof OrigMemory) tracker._register(inst.exports[k]);
    }
    tracker.sample();
  }
  if (typeof WebAssembly.instantiate === "function") {
    const origInst = WebAssembly.instantiate;
    WebAssembly.instantiate = function () {
      return origInst.apply(WebAssembly, arguments).then((res) => { if (res) scanExports(res.instance || res); return res; });
    };
  }
  if (typeof WebAssembly.instantiateStreaming === "function") {
    const origStream = WebAssembly.instantiateStreaming;
    WebAssembly.instantiateStreaming = function () {
      return origStream.apply(WebAssembly, arguments).then((res) => { if (res) scanExports(res.instance || res); return res; });
    };
  }

  scope.__wasmMemoryTracker = tracker;
  return tracker;
}

const wasmTracker = installWasmMemoryTracker(globalThis);
const onnxSessions = {};
const _scratchCache = {};

function getBrowserEngine() {
  const ua = navigator.userAgent || "";
  if (ua.includes("Edg/")) return "Blink/Edge";
  if (ua.includes("OPR/") || ua.includes("Opera")) return "Blink/Opera";
  if (ua.includes("Chrome/")) return "Blink/Chrome";
  if (ua.includes("Firefox/")) return "Gecko/Firefox";
  if (ua.includes("Safari/") && !ua.includes("Chrome/")) return "WebKit/Safari";
  return "Unknown";
}

async function getDeviceAndBrowserInfo(customDeviceLabel = "") {
  const ua = navigator.userAgent || "";
  const engine = getBrowserEngine();
  let browserName = "Unknown";
  let browserVersion = "Unknown";
  let m;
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
  let detectedModel = "";
  if (navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === "function") {
    try {
      const he = await navigator.userAgentData.getHighEntropyValues(["platform", "platformVersion", "architecture", "bitness", "model"]);
      if (he.platform) {
        const arch = he.architecture ? ` (${he.architecture}${he.bitness ? "-" + he.bitness : ""})` : "";
        osPlatform = `${he.platform}${he.platformVersion ? " " + he.platformVersion : ""}${arch}`;
      }
      if (he.model) detectedModel = he.model;
    } catch (_) {}
  } else {
    if (ua.includes("Windows NT 10.0")) osPlatform = "Windows 10/11";
    else if (ua.includes("Mac OS X")) osPlatform = "macOS";
    else if (ua.includes("Android")) osPlatform = "Android";
    else if (ua.includes("Linux")) osPlatform = "Linux";
  }

  const cpuCores = Number.isFinite(navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : null;
  const deviceMemGB = Number.isFinite(navigator.deviceMemory) ? navigator.deviceMemory : null;
  const screenRes = (typeof screen !== "undefined")
    ? `${screen.width}x${screen.height}@${window.devicePixelRatio || 1}x` : "Unknown";
  const label = (customDeviceLabel || "").trim() || detectedModel || `${osPlatform.split(" ")[0]}_${cpuCores || "x"}c_${deviceMemGB || "x"}GB`;
  const ortVer = (typeof ort !== "undefined" && ort.env && ort.env.versions && ort.env.versions.web)
    ? ort.env.versions.web : "1.17.1";

  return {
    device_label: label, browser_name: browserName, browser_version: browserVersion,
    browser_engine: engine, os_platform: osPlatform, cpu_cores: cpuCores,
    device_memory_gb: deviceMemGB, screen_res: screenRes,
    cross_origin_isolated: !!globalThis.crossOriginIsolated, ort_web_version: ortVer, user_agent: ua
  };
}

async function measureUserAgentMemoryMB() {
  if (globalThis.crossOriginIsolated && typeof performance !== "undefined" &&
      typeof performance.measureUserAgentSpecificMemory === "function") {
    try {
      const res = await performance.measureUserAgentSpecificMemory();
      return +(res.bytes / (1024 * 1024)).toFixed(2);
    } catch (_) { return null; }
  }
  return null;
}

function formatEta(seconds) {
  if (!isFinite(seconds) || seconds < 0) return "--";
  const s = Math.round(seconds);
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return mins > 0 ? `${mins}m ${rem}s` : `${rem}s`;
}

function interleavePoolByCategory(items) {
  const groups = new Map();
  for (const item of items) {
    const cat = item.category || "Unknown";
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(item);
  }
  const keys = Array.from(groups.keys()).sort();
  const out = []; let idx = 0; let added = true;
  while (added) {
    added = false;
    for (const k of keys) {
      const arr = groups.get(k);
      if (idx < arr.length) { out.push(arr[idx]); added = true; }
    }
    idx++;
  }
  return out;
}

function selectStratifiedManifest(manifest, imageCount) {
  const byImage = new Map();
  for (const item of manifest) {
    if (!byImage.has(item.image)) byImage.set(item.image, { image: item.image, category: item.category, items: [] });
    byImage.get(item.image).items.push(item);
  }
  const byCat = new Map();
  for (const entry of byImage.values()) {
    if (!byCat.has(entry.category)) byCat.set(entry.category, []);
    byCat.get(entry.category).push(entry);
  }
  const cats = Array.from(byCat.keys()).sort();
  const targetImages = Math.min(imageCount, byImage.size);
  const perCat = Math.max(1, Math.floor(targetImages / Math.max(1, cats.length)));
  const selectedEntries = [];
  for (let i = 0; i < perCat; i++) {
    for (const cat of cats) {
      const arr = byCat.get(cat);
      if (i < arr.length && selectedEntries.length < targetImages) selectedEntries.push(arr[i]);
    }
  }
  const out = [];
  const maxVariants = Math.max(...selectedEntries.map((e) => e.items.length), 0);
  for (let v = 0; v < maxVariants; v++) {
    for (const entry of selectedEntries) {
      if (v < entry.items.length) out.push(entry.items[v]);
    }
  }
  return out;
}

const ClientResourceGuard = {
  SUPPORTED_FORMATS: new Set(["JPEG", "WebP", "AVIF", "PNG"]),
  SUPPORTED_SCALES: new Set([2, 4]),
  MIN_INPUT_DIM: 16, MAX_INPUT_DIM: 1024, MAX_OUTPUT_PIXELS: 1048576, MAX_TENSOR_MB: 16.0,
  checkMagicBytes(bytes, declaredFormat) {
    if (!bytes || bytes.length < 12) return false;
    if (declaredFormat === "JPEG") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (declaredFormat === "PNG") return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    if (declaredFormat === "WebP") {
      return String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === "RIFF" &&
             String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === "WEBP";
    }
    if (declaredFormat === "AVIF") {
      return String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) === "ftyp" &&
             ["avif", "avis", "mif1", "msf1", "miaf"].includes(String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]));
    }
    return false;
  },
  estimatePeakMemMB(width, height, scale, modelName = "ESPCN") {
    const outPixels = (width * scale) * (height * scale);
    const ycbcrBytes = width * height * 3 * 4;
    const peakChannels = modelName === "FSRCNN" ? (32 + 8) : (32 + 16);
    const intermediateBytes = width * height * peakChannels * 4;
    return (ycbcrBytes + intermediateBytes + outPixels * 4) / (1024 * 1024);
  },
  validate(width, height, scale, format = "PNG", magicBytes = null, modelName = "ESPCN") {
    if (!this.SUPPORTED_FORMATS.has(format)) throw new Error(`ClientResourceGuard BLOCKED: Unsupported MIME format '${format}'`);
    if (magicBytes && !this.checkMagicBytes(magicBytes, format)) throw new Error(`ClientResourceGuard BLOCKED: Magic Bytes mismatch for '${format}'`);
    if (!this.SUPPORTED_SCALES.has(scale)) throw new Error(`ClientResourceGuard BLOCKED: Unsupported scale x${scale}`);
    if (!Number.isInteger(width) || !Number.isInteger(height) ||
        width < this.MIN_INPUT_DIM || height < this.MIN_INPUT_DIM ||
        width > this.MAX_INPUT_DIM || height > this.MAX_INPUT_DIM) {
      throw new Error(`ClientResourceGuard BLOCKED: Input ${width}x${height} outside allowed bounds [${this.MIN_INPUT_DIM}, ${this.MAX_INPUT_DIM}]`);
    }
    const outW = width * scale, outH = height * scale, outPixels = outW * outH;
    const estMemMB = this.estimatePeakMemMB(width, height, scale, modelName);
    if (outPixels > this.MAX_OUTPUT_PIXELS || estMemMB > this.MAX_TENSOR_MB) {
      throw new Error(`ClientResourceGuard BLOCKED: ${width}x${height} (x${scale}, ${modelName}) needs ${estMemMB.toFixed(2)} MB / ${outPixels} px (limit: ${this.MAX_TENSOR_MB} MB / ${this.MAX_OUTPUT_PIXELS} px)`);
    }
    return { allowed: true, estMemMB: +estMemMB.toFixed(2), inputDim: `${width}x${height}`, outputDim: `${outW}x${outH}` };
  }
};

function _getScratch(lrW, lrH, outW, outH) {
  const lrKey = `lr_${lrW}x${lrH}`;
  if (!_scratchCache[lrKey]) {
    const tmpCanvas = document.createElement("canvas");
    tmpCanvas.width = lrW; tmpCanvas.height = lrH;
    const tmpCtx = tmpCanvas.getContext("2d", { willReadFrequently: true });
    const cCanvas = document.createElement("canvas");
    cCanvas.width = lrW; cCanvas.height = lrH;
    const cCtx = cCanvas.getContext("2d", { willReadFrequently: true });
    const numPixels = lrW * lrH;
    _scratchCache[lrKey] = {
      tmpCanvas, tmpCtx, cCanvas, cCtx,
      yPlane: new Float32Array(numPixels), cbPlane: new Float32Array(numPixels),
      crPlane: new Float32Array(numPixels), cImg: cCtx.createImageData(lrW, lrH)
    };
  }
  const upKey = `up_${outW}x${outH}`;
  if (!_scratchCache[upKey]) {
    const upCanvas = document.createElement("canvas");
    upCanvas.width = outW; upCanvas.height = outH;
    const upCtx = upCanvas.getContext("2d", { willReadFrequently: true });
    upCtx.imageSmoothingEnabled = true; upCtx.imageSmoothingQuality = "high";
    _scratchCache[upKey] = { upCanvas, upCtx, outImg: upCtx.createImageData(outW, outH) };
  }
  return { lr: _scratchCache[lrKey], up: _scratchCache[upKey] };
}

function rgbToYcbcrPlanes(rgba, numPixels, yPlane, cbPlane, crPlane) {
  for (let i = 0; i < numPixels; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    yPlane[i] = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
    cbPlane[i] = -0.168736 * r - 0.331264 * g + 0.5 * b + 128.0;
    crPlane[i] = 0.5 * r - 0.418688 * g - 0.081312 * b + 128.0;
  }
}

function mergeYcbcrToRgba(srY, upChroma, outPixels, outData) {
  for (let i = 0; i < outPixels; i++) {
    const yVal = Math.min(255, Math.max(0, srY[i] * 255.0));
    const cbVal = upChroma[i * 4] - 128.0;
    const crVal = upChroma[i * 4 + 1] - 128.0;
    outData[i * 4] = Math.min(255, Math.max(0, yVal + 1.402 * crVal));
    outData[i * 4 + 1] = Math.min(255, Math.max(0, yVal - 0.344136 * cbVal - 0.714136 * crVal));
    outData[i * 4 + 2] = Math.min(255, Math.max(0, yVal + 1.772 * cbVal));
    outData[i * 4 + 3] = 255;
  }
}

async function loadSingleOnnxModel(name, scale, onProgress, forceReload = false) {
  if (typeof ort === "undefined") throw new Error("ONNX Runtime Web failed to load from CDN. Check internet connection.");
  const key = `${name}_${scale}`;
  const url = `/models/${name.toLowerCase()}_x${scale}.onnx`;
  if (forceReload && onnxSessions[key]) {
    if (typeof onnxSessions[key].release === "function") await onnxSessions[key].release();
    delete onnxSessions[key];
  }
  if (!onnxSessions[key]) {
    if (onProgress) onProgress(`Loading ONNX model: ${name} x${scale}...`);
    onnxSessions[key] = await ort.InferenceSession.create(`${url}?t=${Date.now()}`, { executionProviders: ["wasm"] });
    wasmTracker.sample();
  }
  return onnxSessions[key];
}

async function loadOnnxModels(onProgress) {
  const specs = [["ESPCN", 2], ["ESPCN", 4], ["FSRCNN", 2], ["FSRCNN", 4]];
  for (let i = 0; i < specs.length; i++) {
    const [name, scale] = specs[i];
    if (onProgress) onProgress(`Loading ONNX model (${i + 1}/4): ${name} x${scale}...`);
    await loadSingleOnnxModel(name, scale);
  }
}

async function warmupOnnxModels(onProgress, rounds = 2) {
  const specs = [["ESPCN", 2], ["ESPCN", 4], ["FSRCNN", 2], ["FSRCNN", 4]];
  for (const [name, scale] of specs) {
    const sess = onnxSessions[`${name}_${scale}`];
    if (!sess) continue;
    const dim = 512 / scale;
    const tensor = new ort.Tensor("float32", new Float32Array(dim * dim), [1, 1, dim, dim]);
    if (onProgress) onProgress(`Warming up WASM session: ${name} x${scale} (${dim}x${dim})...`);
    for (let r = 0; r < rounds; r++) await sess.run({ input: tensor });
  }
  wasmTracker.sample();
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

async function runDynamicSmokeTest(onProgress) {
  await loadOnnxModels(onProgress);
  const specs = [["ESPCN", 2], ["ESPCN", 4], ["FSRCNN", 2], ["FSRCNN", 4]];
  const results = [];
  for (const [name, scale] of specs) {
    const sess = onnxSessions[`${name}_${scale}`];
    const sqDim = 512 / scale, rectH = 64, rectW = 80;
    const row = {
      model: `${name} x${scale}`, squareDim: `${sqDim}x${sqDim}`, squareMedianMs: null, squareStdMs: null,
      dynamicTest: "FAIL", nanCount: null, memMB: ClientResourceGuard.estimatePeakMemMB(sqDim, sqDim, scale, name).toFixed(2),
      wasmMemMB: 0, status: "FAIL", error: ""
    };
    try {
      if (onProgress) onProgress(`Smoke testing ${name} x${scale} (square ${sqDim}x${sqDim} & dynamic ${rectW}x${rectH})...`);
      const sqBuf = new Float32Array(sqDim * sqDim);
      for (let i = 0; i < sqBuf.length; i++) sqBuf[i] = (i % 255) / 255.0;
      const sqTensor = new ort.Tensor("float32", sqBuf, [1, 1, sqDim, sqDim]);
      await sess.run({ input: sqTensor });
      const times = []; let lastOut = null;
      for (let k = 0; k < 3; k++) {
        const t0 = performance.now(); lastOut = await sess.run({ input: sqTensor }); times.push(performance.now() - t0);
      }
      row.squareMedianMs = +_median(times).toFixed(2);
      row.squareStdMs = +_std(times).toFixed(2);
      row.wasmMemMB = wasmTracker.sample().wasm_mem_mb;
      const outData = lastOut.output.data; let nans = 0;
      for (let i = 0; i < outData.length; i++) { if (!Number.isFinite(outData[i])) nans++; }
      row.nanCount = nans;
      ClientResourceGuard.validate(rectW, rectH, scale, "PNG", null, name);
      const rectOut = await sess.run({ input: new ort.Tensor("float32", new Float32Array(rectH * rectW), [1, 1, rectH, rectW]) });
      const expectedDims = [1, 1, rectH * scale, rectW * scale];
      const gotDims = rectOut.output.dims;
      const shapeOk = gotDims.length === 4 && gotDims.every((d, idx) => d === expectedDims[idx]);
      row.dynamicTest = shapeOk ? `OK (${rectW * scale}x${rectH * scale})` : `MISMATCH (${gotDims.join("x")})`;
      if (shapeOk && nans === 0) row.status = row.squareMedianMs > 50 ? "SLOW (>50ms)" : "OK";
    } catch (err) {
      row.error = err && err.message ? err.message : String(err);
    }
    results.push(row);
  }
  return results;
}

async function measureWithRaf(fn) {
  const t0 = performance.now();
  await fn();
  const inferMs = performance.now() - t0;
  const tRaf = await new Promise((resolve) => requestAnimationFrame(() => resolve(performance.now())));
  const uiFreezeMs = tRaf - t0;
  return { inferMs, uiFreezeMs, longTaskGt50Ms: uiFreezeMs > 50.0 ? 1 : 0 };
}

async function measureWithRafDetailed(fn) {
  const t0 = performance.now();
  let done = false, lastTick = t0, maxFrameGapMs = 0, frameCount = 0, longTaskObsMaxMs = 0, obs = null;
  if (typeof PerformanceObserver !== "undefined") {
    try {
      obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) { if (entry.duration > longTaskObsMaxMs) longTaskObsMaxMs = entry.duration; }
      });
      obs.observe({ type: "longtask", buffered: false });
    } catch (_) { obs = null; }
  }
  const loopPromise = new Promise((resolve) => {
    function onFrame(now) {
      const gap = Math.max(0, now - lastTick);
      if (gap > maxFrameGapMs) maxFrameGapMs = gap;
      if (now > lastTick) lastTick = now;
      frameCount++;
      if (done) resolve(now); else requestAnimationFrame(onFrame);
    }
    requestAnimationFrame(onFrame);
  });
  let fnResult = null;
  try { fnResult = await fn(); } finally { done = true; }
  const inferMs = performance.now() - t0;
  const tRafEnd = await loopPromise;
  if (obs) {
    try {
      const recs = obs.takeRecords ? obs.takeRecords() : [];
      for (const entry of recs) { if (entry.duration > longTaskObsMaxMs) longTaskObsMaxMs = entry.duration; }
      obs.disconnect();
    } catch (_) {}
  }
  const uiFreezeMs = Math.max(0, tRafEnd - t0);
  const effectiveStall = Math.max(maxFrameGapMs, longTaskObsMaxMs);
  return { fnResult, inferMs, uiFreezeMs, maxFrameGapMs, rafFramesDuringInfer: frameCount, longTaskObsMaxMs, longTaskGt50Ms: effectiveStall > 50.0 ? 1 : 0 };
}

async function upscaleWithONNX(bitmap, scale, modelName, ctx, format = "PNG") {
  const srcW = bitmap.width, srcH = bitmap.height;
  if (!srcW || !srcH) throw new Error("upscaleWithONNX: Invalid bitmap dimensions.");
  ClientResourceGuard.validate(srcW, srcH, scale, format, null, modelName);
  const outW = srcW * scale, outH = srcH * scale;
  const { lr, up } = _getScratch(srcW, srcH, outW, outH);
  if (ctx.canvas.width !== outW || ctx.canvas.height !== outH) { ctx.canvas.width = outW; ctx.canvas.height = outH; }
  lr.tmpCtx.drawImage(bitmap, 0, 0, srcW, srcH);
  const rgba = lr.tmpCtx.getImageData(0, 0, srcW, srcH).data;
  const numPixels = srcW * srcH;
  const { yPlane, cbPlane, crPlane, cImg } = lr;
  rgbToYcbcrPlanes(rgba, numPixels, yPlane, cbPlane, crPlane);
  const sess = onnxSessions[`${modelName}_${scale}`];
  if (!sess) throw new Error(`ONNX session ${modelName} x${scale} is not loaded.`);
  const outputs = await sess.run({ input: new ort.Tensor("float32", yPlane, [1, 1, srcH, srcW]) });
  const srY = outputs.output.data;
  const outPixels = outW * outH;
  if (srY.length !== outPixels) throw new Error(`ONNX output mismatch for ${modelName} x${scale}: expected ${outPixels} elements, got ${srY.length}`);
  for (let i = 0; i < numPixels; i++) {
    cImg.data[i * 4] = cbPlane[i]; cImg.data[i * 4 + 1] = crPlane[i]; cImg.data[i * 4 + 2] = 0; cImg.data[i * 4 + 3] = 255;
  }
  lr.cCtx.putImageData(cImg, 0, 0);
  up.upCtx.drawImage(lr.cCanvas, 0, 0, outW, outH);
  const upChroma = up.upCtx.getImageData(0, 0, outW, outH).data;
  mergeYcbcrToRgba(srY, upChroma, outPixels, up.outImg.data);
  ctx.putImageData(up.outImg, 0, 0);
  wasmTracker.sample();
  return { inputDim: `${srcW}x${srcH}`, outputDim: `${outW}x${outH}` };
}
