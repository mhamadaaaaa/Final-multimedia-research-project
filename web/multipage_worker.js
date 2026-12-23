// Dedicated Off-Main-Thread ONNX WASM Worker for NB08 (v8 Final)
// Supports per-model forceReload (load_single_model) & WebAssembly.Memory tracking.
(function (scope) {
  if (scope.__wasmMemoryTracker || typeof WebAssembly === "undefined" || typeof WebAssembly.Memory !== "function") return;
  const OrigMemory = WebAssembly.Memory;
  const hasWeakRef = typeof WeakRef === "function";
  const tracker = {
    _refs: [], liveBytes: 0, peakBytes: 0, baselineBytes: 0, growCount: 0, totalGrowBytes: 0, createCount: 0,
    _seen: new WeakSet(),
    _register(mem) {
      if (!mem || typeof mem !== "object" || this._seen.has(mem)) return;
      this._seen.add(mem); this._refs.push(hasWeakRef ? new WeakRef(mem) : mem);
    },
    _byteLen(mem) { try { return mem && mem.buffer ? mem.buffer.byteLength : 0; } catch (_) { return 0; } },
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
  const origGrow = OrigMemory.prototype.grow;
  OrigMemory.prototype.grow = function (delta) {
    const prev = tracker._byteLen(this); const res = origGrow.call(this, delta); const next = tracker._byteLen(this);
    tracker.growCount++; tracker.totalGrowBytes += Math.max(0, next - prev);
    tracker._register(this); tracker.sample(); return res;
  };
  WebAssembly.Memory = TrackedMemory;
  function scanExports(inst) {
    if (!inst || !inst.exports) return;
    for (const k of Object.keys(inst.exports)) { if (inst.exports[k] instanceof OrigMemory) tracker._register(inst.exports[k]); }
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
})(self);

importScripts("https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.1/dist/ort.min.js");

if (typeof ort !== "undefined") {
  ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.1/dist/";
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
}

const workerSessions = {};
const workerScratch = {};
const wTracker = self.__wasmMemoryTracker;

function _getWorkerBuffers(lrW, lrH, outW, outH) {
  const k = `${lrW}x${lrH}_${outW}x${outH}`;
  if (!workerScratch[k]) {
    const numPixels = lrW * lrH;
    const obj = { yPlane: new Float32Array(numPixels), cbPlane: new Float32Array(numPixels), crPlane: new Float32Array(numPixels), cCanvas: null, cCtx: null, cImg: null, upCanvas: null, upCtx: null };
    if (typeof OffscreenCanvas !== "undefined") {
      obj.cCanvas = new OffscreenCanvas(lrW, lrH); obj.cCtx = obj.cCanvas.getContext("2d", { willReadFrequently: true }); obj.cImg = obj.cCtx.createImageData(lrW, lrH);
      obj.upCanvas = new OffscreenCanvas(outW, outH); obj.upCtx = obj.upCanvas.getContext("2d", { willReadFrequently: true });
      obj.upCtx.imageSmoothingEnabled = true; obj.upCtx.imageSmoothingQuality = "high";
    }
    workerScratch[k] = obj;
  }
  return workerScratch[k];
}

async function loadSingleWorkerModel(name, scale, forceReload = false) {
  const key = `${name}_${scale}`;
  if (forceReload && workerSessions[key]) {
    if (typeof workerSessions[key].release === "function") {
      await workerSessions[key].release();
    }
    delete workerSessions[key];
  }
  let loadMs = 0.0;
  if (!workerSessions[key]) {
    self.postMessage({ type: "progress", msg: `Worker loading ONNX model: ${name} x${scale}${forceReload ? " (cold reload)" : ""}...` });
    const t0 = performance.now();
    const url = `/models/${name.toLowerCase()}_x${scale}.onnx?t=${Date.now()}`;
    workerSessions[key] = await ort.InferenceSession.create(url, { executionProviders: ["wasm"] });
    loadMs = +(performance.now() - t0).toFixed(2);
    if (wTracker) wTracker.sample();
  }
  return loadMs;
}

async function warmupSingleWorkerModel(name, scale, rounds = 2) {
  const sess = workerSessions[`${name}_${scale}`];
  if (!sess) return;
  const dim = 512 / scale;
  const tensor = new ort.Tensor("float32", new Float32Array(dim * dim), [1, 1, dim, dim]);
  for (let r = 0; r < rounds; r++) {
    await sess.run({ input: tensor });
  }
  if (wTracker) wTracker.sample();
}

self.onmessage = async (ev) => {
  const msg = ev.data || {}; const id = msg.id;
  try {
    if (msg.type === "load_single_model") {
      const loadMs = await loadSingleWorkerModel(msg.modelName, msg.scale, !!msg.forceReload);
      self.postMessage({ id, ok: true, loadMs, offscreenSupported: typeof OffscreenCanvas !== "undefined", wasmStats: wTracker ? wTracker.sample() : null });
      return;
    }
    if (msg.type === "warmup_single_model") {
      await warmupSingleWorkerModel(msg.modelName, msg.scale, msg.rounds || 2);
      self.postMessage({ id, ok: true, wasmStats: wTracker ? wTracker.sample() : null });
      return;
    }
    if (msg.type === "load_models") {
      const specs = [["ESPCN", 2], ["ESPCN", 4], ["FSRCNN", 2], ["FSRCNN", 4]];
      for (const [n, s] of specs) await loadSingleWorkerModel(n, s, false);
      self.postMessage({ id, ok: true, offscreenSupported: typeof OffscreenCanvas !== "undefined", wasmStats: wTracker ? wTracker.sample() : null });
      return;
    }
    if (msg.type === "warmup") {
      for (const k of Object.keys(workerSessions)) {
        const [n, s] = k.split("_");
        await warmupSingleWorkerModel(n, parseInt(s, 10), msg.rounds || 2);
      }
      self.postMessage({ id, ok: true, wasmStats: wTracker ? wTracker.sample() : null });
      return;
    }
    if (msg.type === "set_wasm_baseline") {
      if (wTracker) wTracker.setBaseline();
      self.postMessage({ id, ok: true, wasmStats: wTracker ? wTracker.sample() : null });
      return;
    }
    if (msg.type === "reset_wasm_peak") {
      if (wTracker) wTracker.resetPeak();
      self.postMessage({ id, ok: true, wasmStats: wTracker ? wTracker.sample() : null });
      return;
    }
    if (msg.type === "get_wasm_stats") {
      self.postMessage({ id, ok: true, wasmStats: wTracker ? wTracker.sample() : null });
      return;
    }
    if (msg.type === "upscale_rgba") {
      const { modelName, scale, srcW, srcH, rgbaBuffer } = msg;
      const outW = srcW * scale, outH = srcH * scale;
      if (srcW < 16 || srcH < 16 || srcW > 1024 || srcH > 1024 || (outW * outH) > 1048576) {
        throw new Error(`Worker Guard BLOCKED dimensions: ${srcW}x${srcH} x${scale}`);
      }
      const sess = workerSessions[`${modelName}_${scale}`];
      if (!sess) throw new Error(`Worker session ${modelName} x${scale} not loaded.`);
      const t0 = performance.now();
      const buf = _getWorkerBuffers(srcW, srcH, outW, outH);
      const rgba = new Uint8ClampedArray(rgbaBuffer);
      const numPixels = srcW * srcH, outPixels = outW * outH;
      const { yPlane, cbPlane, crPlane } = buf;
      for (let i = 0; i < numPixels; i++) {
        const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
        yPlane[i] = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
        cbPlane[i] = -0.168736 * r - 0.331264 * g + 0.5 * b + 128.0;
        crPlane[i] = 0.5 * r - 0.418688 * g - 0.081312 * b + 128.0;
      }
      const outputs = await sess.run({ input: new ort.Tensor("float32", yPlane, [1, 1, srcH, srcW]) });
      const srY = outputs.output.data;
      if (srY.length !== outPixels) throw new Error(`Worker ONNX mismatch ${modelName} x${scale}: expected ${outPixels}, got ${srY.length}`);
      if (buf.upCtx && buf.cCtx && buf.cImg) {
        for (let i = 0; i < numPixels; i++) {
          buf.cImg.data[i * 4] = cbPlane[i]; buf.cImg.data[i * 4 + 1] = crPlane[i]; buf.cImg.data[i * 4 + 2] = 0; buf.cImg.data[i * 4 + 3] = 255;
        }
        buf.cCtx.putImageData(buf.cImg, 0, 0);
        buf.upCtx.drawImage(buf.cCanvas, 0, 0, outW, outH);
        const upChroma = buf.upCtx.getImageData(0, 0, outW, outH).data;
        const outRgba = new Uint8ClampedArray(outPixels * 4);
        for (let i = 0; i < outPixels; i++) {
          const yVal = Math.min(255, Math.max(0, srY[i] * 255.0));
          const cbVal = upChroma[i * 4] - 128.0, crVal = upChroma[i * 4 + 1] - 128.0;
          outRgba[i * 4] = Math.min(255, Math.max(0, yVal + 1.402 * crVal));
          outRgba[i * 4 + 1] = Math.min(255, Math.max(0, yVal - 0.344136 * cbVal - 0.714136 * crVal));
          outRgba[i * 4 + 2] = Math.min(255, Math.max(0, yVal + 1.772 * cbVal));
          outRgba[i * 4 + 3] = 255;
        }
        self.postMessage({ id, ok: true, mode: "rgba", outW, outH, outRgbaBuffer: outRgba.buffer, workerInferMs: performance.now() - t0, wasmStats: wTracker ? wTracker.sample() : null }, [outRgba.buffer]);
      } else {
        const yCopy = new Float32Array(srY.length); yCopy.set(srY);
        self.postMessage({ id, ok: true, mode: "y_only", outW, outH, outYBuffer: yCopy.buffer, workerInferMs: performance.now() - t0, wasmStats: wTracker ? wTracker.sample() : null }, [yCopy.buffer]);
      }
      return;
    }
    throw new Error(`Unknown worker message type: ${msg.type}`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
