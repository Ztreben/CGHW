import {
  applyBloom,
  chooseExposure,
  defaultView,
  denoise,
  tonemap,
  viewToCamera,
} from "./render.js";

const canvas = document.querySelector("#view");
const ctx = canvas.getContext("2d", { alpha: false });
const statusEl = document.querySelector("#status");
const progressEl = document.querySelector("#progress");
const pauseBtn = document.querySelector("#pause");

const fields = {
  reflectivity: document.querySelector("#reflectivity"),
  depth: document.querySelector("#depth"),
  samples: document.querySelector("#samples"),
  aperture: document.querySelector("#aperture"),
  ev: document.querySelector("#ev"),
  indirect: document.querySelector("#indirect"),
  dispersion: document.querySelector("#dispersion"),
  denoise: document.querySelector("#denoise"),
  hard: document.querySelector("#hard"),
  mode: document.querySelector("#mode"),
};

let view = defaultView();
let generation = 0;
let running = true;
let dragging = false;
let scrubbing = false;
let dragDownAt = 0;
let dragLoggedFirst = false;
let fastWorkerLimit = 0;
let lastPreviewPaint = 0;
let settleTimer = 0;
let controlTimer = 0;
let baseExposure = 1.15;
let width = 0;
let height = 0;
let preview = null;
let accum = null;
let scratch = null;
let display = null;
let guide = null;
let guideReady = false;
let spp = 0;
let active = false;
let dirty = false;
let meshNote = "";
let paintQueued = false;
let paintWantsBloom = false;
let paintWantsDenoise = false;

const workers = [];
const queue = [];

boot();

function boot() {
  const cores = navigator.hardwareConcurrency || 4;
  // 6 个线程加池内降噪时，12 次采样约 43 秒，超过 34.9 秒的 10%。改回 7 个追踪线程，降噪仍走这个池，不再另开一条。
  const count = Math.max(2, Math.min(cores - 1, 7));
  console.log(`workers ${count} hardwareConcurrency ${cores}`);
  for (let i = 0; i < count; i++) {
    const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    const slot = { worker, busy: false, fast: false, resolve: null };
    worker.onmessage = (event) => {
      if (event.data && event.data.kind === "ready") {
        if (!boot.reported) {
          boot.reported = true;
          meshNote = event.data.source === "teapot.obj"
            ? `OBJ ${event.data.triangles}`
            : "";
          setStatus();
        }
        return;
      }
      const resolve = slot.resolve;
      slot.busy = false;
      slot.resolve = null;
      if (resolve) resolve(event.data);
      pump();
    };
    worker.onerror = (event) => {
      const message = event?.message || "未知错误";
      console.error(`worker 出错：${message}`);
      const loadFailed = /module|Failed to fetch/i.test(message);
      statusEl.textContent = loadFailed
        ? "请用本地服务器打开这个页面"
        : `worker 出错：${message}`;
      slot.busy = false;
      if (slot.resolve) slot.resolve(null);
      slot.resolve = null;
    };
    workers.push(slot);
    worker.postMessage({ kind: "ping" });
  }
  document.querySelector("#dock").addEventListener("submit", (event) => event.preventDefault());
  bindControls();
  syncLabels();
  requestRender();
}

function bindControls() {
  const retrace = [fields.reflectivity, fields.depth, fields.samples, fields.aperture, fields.indirect, fields.dispersion, fields.hard, fields.mode];
  for (const el of retrace) {
    el.addEventListener("input", () => {
      syncLabels();
      window.clearTimeout(controlTimer);
      controlTimer = window.setTimeout(() => requestRender(), 90);
    });
  }
  fields.ev.addEventListener("input", () => {
    syncLabels();
    schedulePaint(true);
  });
  fields.denoise.addEventListener("input", () => schedulePaint(true, true));
  document.querySelector("#reset").addEventListener("click", () => {
    view = defaultView();
    fields.aperture.value = "0";
    fields.ev.value = "0";
    fields.reflectivity.value = "1";
    fields.depth.value = "5";
    syncLabels();
    requestRender();
  });
  pauseBtn.addEventListener("click", () => {
    running = !running;
    pauseBtn.textContent = running ? "暂停" : "继续";
    if (running) requestRender();
  });
  window.addEventListener("keydown", (event) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
    if (event.key === "r" || event.key === "R") {
      document.querySelector("#reset").click();
    } else if (event.key === " ") {
      event.preventDefault();
      pauseBtn.click();
    }
  });

  let pointerId = null;
  let lastX = 0;
  let lastY = 0;
  let button = 0;
  canvas.addEventListener("pointerdown", (event) => {
    pointerId = event.pointerId;
    canvas.setPointerCapture(pointerId);
    dragging = true;
    dragDownAt = performance.now();
    dragLoggedFirst = false;
    button = event.button;
    lastX = event.clientX;
    lastY = event.clientY;
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!dragging || event.pointerId !== pointerId) return;
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    if (button === 2 || event.shiftKey) pan(dx, dy);
    else {
      view.theta -= dx * 0.0055;
      view.phi = Math.min(1.52, Math.max(0.55, view.phi + dy * 0.004));
    }
    requestRender();
  });
  const endDrag = (event) => {
    if (!dragging) return;
    if (event && pointerId !== null && event.pointerId !== pointerId) return;
    dragging = false;
    pointerId = null;
    requestRender();
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    view.dist = Math.min(7.5, Math.max(1.35, view.dist * Math.exp(event.deltaY * 0.0011)));
    scrubbing = true;
    window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      scrubbing = false;
      requestRender();
    }, 160);
    requestRender();
  }, { passive: false });

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => requestRender(), 160);
  });
}

function syncLabels() {
  document.querySelector("#reflectivity-out").textContent = Number(fields.reflectivity.value).toFixed(2);
  document.querySelector("#depth-out").textContent = fields.depth.value;
  document.querySelector("#samples-out").textContent = fields.samples.value;
  const aperture = Number(fields.aperture.value);
  document.querySelector("#aperture-out").textContent = aperture === 0 ? "针孔" : aperture.toFixed(3);
  const ev = Number(fields.ev.value);
  document.querySelector("#ev-out").textContent = `${ev > 0 ? "+" : ""}${ev.toFixed(2)}`;
}

function currentSettings() {
  return {
    maxDepth: Number(fields.depth.value),
    reflectivity: Number(fields.reflectivity.value),
    indirect: fields.indirect.checked ? 0.55 : 0,
    dispersion: fields.dispersion.checked,
    softShadow: !fields.hard.checked,
    mode: fields.mode.value,
  };
}

function currentCamera() {
  const camera = viewToCamera(view);
  camera.aperture = Number(fields.aperture.value);
  return camera;
}

function isFast() {
  return dragging || scrubbing;
}

function requestRender() {
  generation += 1;
  while (queue.length) queue.shift().resolve(null);
  // 拖动和滚轮只占用前 3 个 worker。其余的把手上的精修瓦片跑完后就空着。
  fastWorkerLimit = isFast() ? 3 : 0;
  dirty = true;
  runLoop();
}

async function runLoop() {
  if (active) return;
  active = true;
  try {
    while (dirty) {
      dirty = false;
      const token = generation;
      const fast = isFast();
      const cap = fast ? 180 : 768;
      await renderPreview(token, cap, fast);
      if (token !== generation || isFast()) continue;
      if (running && currentSettings().mode === "color") await refine(token);
    }
  } finally {
    active = false;
    if (dirty) runLoop();
  }
}

async function renderPreview(token, cap, fast) {
  const started = performance.now();
  const size = pixelSize(cap);
  const resized = allocate(size.w, size.h);
  if (resized) {
    ctx.fillStyle = "#16130f";
    ctx.fillRect(0, 0, width, height);
  }
  // 180 的取景上限配 160 的块会合成一块，前 3 个 worker 用不上，所以取景也按 80 切。
  const tiles = tileList(width, height, 80);
  statusEl.textContent = fast ? "取景" : "预览";
  progressEl.style.transform = "scaleX(0)";
  let finished = 0;
  await Promise.all(tiles.map(async (tile) => {
    const result = await submit(makeJob(tile, "preview", 0));
    if (token !== generation || !result) return;
    blit(preview, result);
    finished += 1;
    if (!fast && finished % 8 === 0 && performance.now() - lastPreviewPaint >= 80) {
      lastPreviewPaint = performance.now();
      scratch.set(preview);
      schedulePaint(false);
    }
  }));
  if (token !== generation) return;
  if (!fast && currentSettings().mode === "color") {
    baseExposure = chooseExposure(preview);
    collectGuides(token);
  }
  scratch.set(preview);
  if (fast) paint(scratch, currentSettings().mode, false);
  else schedulePaint(currentSettings().mode === "color");
  setStatus();
  const frameMs = performance.now() - started;
  if (fast) {
    const sinceDown = dragDownAt ? performance.now() - dragDownAt : frameMs;
    if (!dragLoggedFirst) {
      dragLoggedFirst = true;
      console.log(`drag first ${width}x${height} frame ${frameMs.toFixed(1)} ms sinceDown ${sinceDown.toFixed(1)} ms`);
    } else {
      console.log(`drag frame ${width}x${height} ${frameMs.toFixed(1)} ms`);
    }
  }
  console.log(`preview ${width}x${height} fast=${fast} ${frameMs.toFixed(1)} ms`);
}

async function refine(token) {
  const target = Number(fields.samples.value);
  const tiles = tileList(width, height, 40);
  const started = performance.now();
  while (spp < target && token === generation && running && !isFast()) {
    const waiting = tiles.map((tile) => {
      const entry = { settled: false, value: null };
      entry.promise = submit(makeJob(tile, "sample", spp)).then((value) => {
        entry.settled = true;
        entry.value = value;
        return entry;
      });
      return entry;
    });
    const parts = [];
    while (parts.length < waiting.length) {
      if (token !== generation || !running || isFast()) return;
      const pending = waiting.filter((entry) => !entry.settled);
      const entry = await Promise.race([
        Promise.race(pending.map((item) => item.promise)),
        new Promise((resolve) => window.setTimeout(() => resolve(null), 16)),
      ]);
      if (!entry) continue;
      parts.push(entry.value);
    }
    if (token !== generation || isFast()) return;
    for (const part of parts) {
      if (part) addSample(part);
    }
    spp += 1;
    const fade = Math.min(1, spp / 6);
    const inv = 1 / spp;
    for (let i = 0; i < scratch.length; i++) {
      scratch[i] = preview[i] * (1 - fade) + accum[i] * inv * fade;
    }
    // 中间帧只重画。降噪留到最后一次，避免占着追踪线程。
    schedulePaint(spp % 4 === 0 || spp >= target, spp >= target);
    setStatus();
    if (spp === 4) console.log(`refine 4 samples ${(performance.now() - started).toFixed(1)} ms`);
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  if (token === generation && spp >= target) {
    console.log(`refine done ${spp} ${(performance.now() - started).toFixed(1)} ms`);
  }
}

function schedulePaint(bloom, denoiseNow = false) {
  paintWantsBloom = paintWantsBloom || bloom;
  paintWantsDenoise = paintWantsDenoise || denoiseNow;
  schedulePaint.token = generation;
  if (paintQueued) return;
  paintQueued = true;
  window.requestAnimationFrame(() => {
    paintQueued = false;
    const useBloom = paintWantsBloom;
    const useDenoise = paintWantsDenoise;
    paintWantsBloom = false;
    paintWantsDenoise = false;
    const token = schedulePaint.token;
    if (!scratch || token !== generation) return;
    const snapshot = new Float32Array(scratch);
    const guideSnap = guide && guideReady ? new Float32Array(guide) : null;
    paint(snapshot, currentSettings().mode, useBloom, guideSnap, token, useDenoise);
  });
}

let denoiseJob = 0;

function denoiseOffThread(color, guideBuffer, w, h) {
  const onMain = () => denoise(color, guideBuffer, w, h);
  if (!workers.length) return Promise.resolve(onMain());
  const jobId = ++denoiseJob;
  const colorCopy = new Float32Array(color);
  const guideCopy = new Float32Array(guideBuffer);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (buf) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(buf);
    };
    const timer = window.setTimeout(() => finish(onMain()), 8000);
    // 交给追踪池里空出来的那一个，不再另开线程。转出的是副本，scratch 仍可接着写。
    submit(
      { kind: "denoise", jobId, w, h, color: colorCopy, guide: guideCopy },
      [colorCopy.buffer, guideCopy.buffer]
    ).then((msg) => {
      if (msg && msg.kind === "denoise" && msg.jobId === jobId) finish(msg.buffer);
      else finish(onMain());
    });
  });
}

async function paint(hdr, mode, bloom, guideSnap = null, token = generation, denoiseNow = false) {
  let source = hdr;
  const target = Number(fields.samples.value);
  const finished = spp >= target;
  // 自动路径只在收尾降噪。denoiseNow 是用户拨了开关，勾上就立刻做，取消就立刻拿掉。
  const should = mode === "color" && guideSnap && spp >= 2 && fields.denoise.checked && (denoiseNow || finished);
  if (should) {
    const t0 = performance.now();
    source = await denoiseOffThread(hdr, guideSnap, width, height);
    console.log(`denoise ${(performance.now() - t0).toFixed(1)} ms ${width}x${height}`);
    if (token !== generation) return;
  }
  if (bloom && mode === "color") source = applyBloom(source, width, height, 0.18);
  display = tonemap(source, width, height, baseExposure * 2 ** Number(fields.ev.value), mode, display);
  if (!paint.frame || paint.frame.width !== width || paint.frame.height !== height) {
    paint.frame = new ImageData(width, height);
  }
  paint.frame.data.set(display);
  ctx.putImageData(paint.frame, 0, 0);
}

function setStatus() {
  const mode = fields.mode.value;
  const target = Number(fields.samples.value);
  let text = "预览";
  if (isFast()) text = "取景";
  else if (mode !== "color") text = "检查图";
  else if (!running && spp > 0) text = `暂停在 ${spp} / ${target}`;
  else if (spp > 0) text = `${spp} / ${target} 采样`;
  statusEl.textContent = meshNote ? `${text} · ${meshNote}` : text;
  progressEl.style.transform = `scaleX(${Math.min(1, spp / Math.max(1, target))})`;
}

function pixelSize(cap) {
  const rect = canvas.getBoundingClientRect();
  const aspect = rect.width / Math.max(1, rect.height);
  let w = Math.min(cap, Math.max(200, Math.round(rect.width)));
  let h = Math.max(120, Math.round(w / aspect));
  const hCap = Math.round(cap * 0.72);
  if (h > hCap) {
    h = hCap;
    w = Math.max(160, Math.round(h * aspect));
  }
  return { w, h };
}

function allocate(w, h) {
  const resized = w !== width || h !== height || !preview;
  if (resized) {
    width = w;
    height = h;
    canvas.width = w;
    canvas.height = h;
    preview = new Float32Array(w * h * 3);
    accum = new Float32Array(w * h * 3);
    scratch = new Float32Array(w * h * 3);
    display = null;
    guide = null;
    guideReady = false;
  }
  preview.fill(0);
  accum.fill(0);
  spp = 0;
  guideReady = false;
  return resized;
}

async function collectGuides(token) {
  guide = new Float32Array(width * height * 8);
  const tiles = tileList(width, height, 96);
  const mine = token;
  await Promise.all(tiles.map(async (tile) => {
    const result = await submit(makeJob(tile, "guide", 0));
    if (mine !== generation || !result) return;
    const buf = result.buffer;
    for (let row = 0; row < result.h; row++) {
      const dst = ((result.y + row) * width + result.x) * 8;
      const src = row * result.w * 8;
      guide.set(buf.subarray(src, src + result.w * 8), dst);
    }
  }));
  if (mine !== generation) return;
  guideReady = true;
  schedulePaint(true);
}

function tileList(w, h, size) {
  const tiles = [];
  for (let y = 0; y < h; y += size) {
    for (let x = 0; x < w; x += size) {
      tiles.push({
        x,
        y,
        w: Math.min(size, w - x),
        h: Math.min(size, h - y),
      });
    }
  }
  const cx = w / 2;
  const cy = h / 2;
  tiles.sort((a, b) => {
    const da = (a.x + a.w / 2 - cx) ** 2 + (a.y + a.h / 2 - cy) ** 2;
    const db = (b.x + b.w / 2 - cx) ** 2 + (b.y + b.h / 2 - cy) ** 2;
    return da - db;
  });
  return tiles;
}

function makeJob(tile, kind, sampleIndex) {
  const camera = currentCamera();
  return {
    ...tile,
    imageW: width,
    imageH: height,
    kind,
    sampleIndex,
    eye: camera.eye,
    target: camera.target,
    fov: camera.fov,
    aperture: kind === "preview" ? 0 : camera.aperture,
    focus: camera.focus,
    settings: { ...currentSettings(), fast: isFast() },
  };
}

function submit(job, transfer) {
  return new Promise((resolve) => {
    queue.push({ job, resolve, transfer });
    pump();
  });
}

function dispatch(slot, next) {
  slot.resolve = next.resolve;
  if (next.transfer) slot.worker.postMessage(next.job, next.transfer);
  else slot.worker.postMessage(next.job);
}

function pump() {
  if (fastWorkerLimit > 0) {
    let assigned = 0;
    for (const slot of workers) if (slot.busy && slot.fast) assigned++;
    for (const slot of workers) {
      if (assigned >= fastWorkerLimit) return;
      if (slot.busy) continue;
      const next = queue.shift();
      if (!next) return;
      slot.busy = true;
      slot.fast = true;
      assigned++;
      dispatch(slot, next);
    }
    return;
  }
  for (const slot of workers) {
    if (slot.busy) continue;
    const next = queue.shift();
    if (!next) return;
    slot.busy = true;
    slot.fast = false;
    dispatch(slot, next);
  }
}

function blit(dst, tile) {
  const buf = tile.buffer;
  for (let row = 0; row < tile.h; row++) {
    const dstOffset = ((tile.y + row) * width + tile.x) * 3;
    const srcOffset = row * tile.w * 3;
    dst.set(buf.subarray(srcOffset, srcOffset + tile.w * 3), dstOffset);
  }
}

function addSample(tile) {
  const buf = tile.buffer;
  for (let row = 0; row < tile.h; row++) {
    let dst = ((tile.y + row) * width + tile.x) * 3;
    let src = row * tile.w * 3;
    for (let col = 0; col < tile.w; col++) {
      accum[dst++] += buf[src++];
      accum[dst++] += buf[src++];
      accum[dst++] += buf[src++];
    }
  }
}

function pan(dx, dy) {
  const sinPhi = Math.sin(view.phi);
  const cosPhi = Math.cos(view.phi);
  const sinTheta = Math.sin(view.theta);
  const cosTheta = Math.cos(view.theta);
  const rightX = cosTheta;
  const rightZ = -sinTheta;
  const backX = sinPhi * sinTheta;
  const backY = cosPhi;
  const backZ = sinPhi * cosTheta;
  const upX = backY * rightZ;
  const upY = backZ * rightX - backX * rightZ;
  const upZ = -backY * rightX;
  const scale = view.dist * 0.0016;
  view.target[0] += (-rightX * dx + upX * dy) * scale;
  view.target[1] += upY * dy * scale;
  view.target[2] += (-rightZ * dx + upZ * dy) * scale;
}
