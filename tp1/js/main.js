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
let exposureTuned = false;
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
let paintSerial = 0;

const workers = [];
const queue = [];

boot();

/**
 * 启动页面。按 min(7, 核数 − 1) 开 worker，至少 2 个。降噪也走这个池，不再另开一条线程。
 * 每个 worker 先发 ping。模型没读完时消息会在 worker 里排队，不会丢。
 * 然后绑定控件并请求第一帧。
 */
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
          meshNote = event.data.triangles ? `OBJ ${event.data.triangles}` : "";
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

/**
 * 绑定滑条、复选框、暂停、复位、键盘和指针。
 * 改变追踪参数会重新出图。曝光滑条只重做色调映射。降噪开关立刻重画当前累积。
 * 左键环视，滚轮推拉，右键或 Shift 平移。拖动和滚轮期间走快预览，松手后再精修。
 * R 和「回到取景」恢复开场：机位、光圈、曝光、反射率、递归、采样、间接光、色散、硬阴影、降噪和成图视图。
 * 暂停也会被清掉。phi 限制在 0.55 到 1.52，避免相机翻过天顶。
 */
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
    fields.samples.value = "12";
    fields.indirect.checked = true;
    fields.dispersion.checked = true;
    fields.hard.checked = false;
    fields.denoise.checked = true;
    fields.mode.value = "color";
    running = true;
    pauseBtn.textContent = "暂停";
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

/**
 * 把滑条当前值写到旁边的 output 上。光圈为 0 时显示「针孔」。
 */
function syncLabels() {
  document.querySelector("#reflectivity-out").textContent = Number(fields.reflectivity.value).toFixed(2);
  document.querySelector("#depth-out").textContent = fields.depth.value;
  document.querySelector("#samples-out").textContent = fields.samples.value;
  const aperture = Number(fields.aperture.value);
  document.querySelector("#aperture-out").textContent = aperture === 0 ? "针孔" : aperture.toFixed(3);
  const ev = Number(fields.ev.value);
  document.querySelector("#ev-out").textContent = `${ev > 0 ? "+" : ""}${ev.toFixed(2)}`;
}

/**
 * 读取页面控件，整理成追踪器要的设置。
 * 间接光勾上时系数是 0.55，和静帧一致。硬阴影勾上时 softShadow 为 false。
 * @returns {{maxDepth:number,reflectivity:number,indirect:number,dispersion:boolean,softShadow:boolean,mode:string}}
 */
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

/**
 * 当前轨道相机。光圈以页面滑条为准，不使用 defaultView 里写死的 0。
 * @returns {{eye:number[],target:number[],fov:number,aperture:number,focus:number}}
 */
function currentCamera() {
  const camera = viewToCamera(view);
  camera.aperture = Number(fields.aperture.value);
  return camera;
}

/**
 * 正在拖动或滚轮尚未停稳。此时只出低分辨率预览，不累积精修。
 * @returns {boolean}
 */
function isFast() {
  return dragging || scrubbing;
}

/**
 * 作废正在排队的块，开始新一轮预览。generation 每调用一次加一，旧结果回来时对不上号就丢掉。
 * 拖动时最多把 3 个 worker 拨给快预览，其余的把已经发出的精修块算完后空着。
 */
function requestRender() {
  generation += 1;
  while (queue.length) queue.shift().resolve(null);
  // 拖动和滚轮只占用前 3 个 worker。其余的把手上的精修瓦片跑完后就空着。
  fastWorkerLimit = isFast() ? 3 : 0;
  dirty = true;
  runLoop();
}

/**
 * 串行跑预览和精修。新的 requestRender 只把 dirty 设上，不重入。
 * 当前轮结束后若期间又拖动过，再开一轮。快预览期间不进入精修。
 */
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

/**
 * 出一张不抖动的预览，并把它画上去。非拖动时用这张图定第一次自动曝光，同时收集降噪引导。
 * 块从画面中心往外排，所以静物先出现。token 对不上说明用户又动了，结果作废。
 * @param {number} token 开始这一轮时的 generation
 * @param {number} cap 长边像素上限。拖动约 180，停下约 768
 * @param {boolean} fast 是否处于拖动或滚轮
 */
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

/**
 * 按采样滑条累积精修。每一轮把所有块都收回来再加进 accum，避免半张图多算了一次。
 * 显示上前 6 次从预览淡入累积平均，所以噪声是慢慢收的，不是第一张就跳变。
 * 第 4 次采样后用累积平均再定一次自动曝光。预览没有间接光，只靠它会让成图偏亮。
 * 降噪留到采样目标完成，或用户拨了降噪开关。中间帧只重画。
 * @param {number} token
 */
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
    // 预览没有间接光，用它定曝光会让精修偏亮。第 4 次采样后按累积平均再定一次，之后只跟滑条。
    if (!exposureTuned && spp >= 4) {
      const mean = new Float32Array(accum.length);
      for (let i = 0; i < mean.length; i++) mean[i] = accum[i] * inv;
      baseExposure = chooseExposure(mean);
      exposureTuned = true;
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

/**
 * 把当前 scratch 排进下一帧绘制。同一帧里多次调用会合并，泛光和降噪只要有一次要做就做。
 * paintSerial 每次调用都增加。较慢的一次绘制回来时序号已经落后，不能再 putImageData。
 * @param {boolean} bloom 这一帧是否做泛光
 * @param {boolean} [denoiseNow=false] 用户刚拨了降噪开关时立刻滤一次
 */
function schedulePaint(bloom, denoiseNow = false) {
  paintWantsBloom = paintWantsBloom || bloom;
  paintWantsDenoise = paintWantsDenoise || denoiseNow;
  schedulePaint.token = generation;
  paintSerial += 1;
  if (paintQueued) return;
  paintQueued = true;
  window.requestAnimationFrame(() => {
    paintQueued = false;
    const useBloom = paintWantsBloom;
    const useDenoise = paintWantsDenoise;
    paintWantsBloom = false;
    paintWantsDenoise = false;
    const token = schedulePaint.token;
    const serial = paintSerial;
    if (!scratch || token !== generation) return;
    const snapshot = new Float32Array(scratch);
    const guideSnap = guide && guideReady ? new Float32Array(guide) : null;
    paint(snapshot, currentSettings().mode, useBloom, guideSnap, token, useDenoise, serial);
  });
}

let denoiseJob = 0;

/**
 * 把降噪交给追踪池里空出来的 worker。传过去的是副本，主线程可以继续写 scratch。
 * 8 秒没回来就在主线程自己滤，避免页面一直停在未降噪的最后一帧。
 * @param {Float32Array} color
 * @param {Float32Array} guideBuffer
 * @returns {Promise<Float32Array>}
 */
function denoiseOffThread(color, guideBuffer, w, h, aperture) {
  /** 没有空闲 worker，或对方超时、回复对不上时，在主线程滤同一块缓冲。 */
  const onMain = () => denoise(color, guideBuffer, w, h, aperture);
  if (!workers.length) return Promise.resolve(onMain());
  const jobId = ++denoiseJob;
  const colorCopy = new Float32Array(color);
  const guideCopy = new Float32Array(guideBuffer);
  return new Promise((resolve) => {
    let settled = false;
    /** 只接受第一次结果。worker 和 8 秒超时谁先回来用谁，避免降噪做两次。 */
    const finish = (buf) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(buf);
    };
    const timer = window.setTimeout(() => finish(onMain()), 8000);
    // 交给追踪池里空出来的那一个，不再另开线程。转出的是副本，scratch 仍可接着写。
    submit(
      { kind: "denoise", jobId, w, h, aperture, color: colorCopy, guide: guideCopy },
      [colorCopy.buffer, guideCopy.buffer]
    ).then((msg) => {
      if (msg && msg.kind === "denoise" && msg.jobId === jobId) finish(msg.buffer);
      else finish(onMain());
    });
  });
}

/**
 * 色调映射并画到 canvas。成图在采样收尾或用户打开降噪时先滤波，再按 0.18 做泛光。
 * 曝光是自动值乘上滑条的 2^EV。检查图不滤波、不泛光。
 * await 之后若 generation 或 paintSerial 变了，说明有更新的一帧，这次结果丢弃。
 * @param {Float32Array} hdr 线性 RGB 的快照
 * @param {number} serial 排进队列时的绘制序号
 */
async function paint(hdr, mode, bloom, guideSnap = null, token = generation, denoiseNow = false, serial = paintSerial) {
  if (serial !== paintSerial) return;
  let source = hdr;
  const target = Number(fields.samples.value);
  const finished = spp >= target;
  // 自动路径只在收尾降噪。denoiseNow 是用户拨了开关，勾上就立刻做，取消就立刻拿掉。
  const should = mode === "color" && guideSnap && spp >= 2 && fields.denoise.checked && (denoiseNow || finished);
  if (should) {
    const t0 = performance.now();
    const aperture = Number(fields.aperture.value);
    source = await denoiseOffThread(hdr, guideSnap, width, height, aperture);
    console.log(`denoise ${(performance.now() - t0).toFixed(1)} ms ${width}x${height}`);
    if (token !== generation || serial !== paintSerial) return;
  }
  if (serial !== paintSerial || token !== generation) return;
  if (bloom && mode === "color") source = applyBloom(source, width, height, 0.18);
  display = tonemap(source, width, height, baseExposure * 2 ** Number(fields.ev.value), mode, display);
  if (serial !== paintSerial || token !== generation) return;
  if (!paint.frame || paint.frame.width !== width || paint.frame.height !== height) {
    paint.frame = new ImageData(width, height);
  }
  paint.frame.data.set(display);
  ctx.putImageData(paint.frame, 0, 0);
}

/**
 * 更新状态文字和进度条。网格读完后会带上 `OBJ` 和三角形数。
 * 拖动时显示「取景」，检查图显示「检查图」，精修显示「已采样 / 目标」。
 */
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

/**
 * 按 canvas 的 CSS 尺寸和长边上限决定实际追踪分辨率，保持宽高比。
 * 高度再被压到 cap 的 0.72 倍，避免竖窗把像素数撑得太高。
 * @param {number} cap 长边上限
 * @returns {{w:number,h:number}}
 */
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

/**
 * 按分辨率准备预览、累积和显示缓冲。尺寸没变就清空复用，不把旧采样留到新机位。
 * 曝光「已经按累积图重定过」的标记也在这里清掉。
 * @returns {boolean} 尺寸是否变了。变了就要先涂一层底色，避免旧图画在新尺寸上
 */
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
  exposureTuned = false;
  return resized;
}

/**
 * 收集整幅降噪引导。和预览并行发出，不阻塞精修开始。
 * 收齐后若这轮还有效，再排一次绘制，让已经累积的帧用上引导。
 * @param {number} token
 */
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

/**
 * 把画面切成边长不超过 size 的块，并按到画面中心的距离排序。先返回的块先被画上，静物先出来。
 * @param {number} size 块的最大边
 * @returns {{x:number,y:number,w:number,h:number}[]}
 */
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

/**
 * 组装发给 worker 的一块任务。预览强制光圈为 0。fast 跟随当前是否在拖动。
 * @param {{x:number,y:number,w:number,h:number}} tile
 * @param {string} kind "preview"、"sample"、"guide" 或 "denoise"
 * @param {number} sampleIndex 累积序号，从 0 起
 * @returns {object}
 */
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

/**
 * 把任务放进队列。transfer 里的 ArrayBuffer 会在 postMessage 时移交所有权，调用后主线程不能再读。
 * @param {object} job
 * @param {ArrayBuffer[]} [transfer]
 * @returns {Promise<object|null>} worker 的回复。被新一轮渲染作废时是 null
 */
function submit(job, transfer) {
  return new Promise((resolve) => {
    queue.push({ job, resolve, transfer });
    pump();
  });
}

/**
 * 把队列头交给一个空闲 worker，并记下它的 resolve，回复到来时再唤醒。
 * @param {{worker:Worker,busy:boolean,fast:boolean,resolve:Function|null}} slot
 * @param {{job:object,resolve:Function,transfer:ArrayBuffer[]|undefined}} next
 */
function dispatch(slot, next) {
  slot.resolve = next.resolve;
  if (next.transfer) slot.worker.postMessage(next.job, next.transfer);
  else slot.worker.postMessage(next.job);
}

/**
 * 把队列里的任务派给空闲 worker。
 * 拖动时最多同时占用 fastWorkerLimit 个 worker，其余 worker 把手里的旧块算完就停，把核让给快预览。
 */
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

/**
 * 把一块预览结果抄进整幅缓冲。worker 传来的是这块自己的紧密数组，要按整图跨距摆好。
 * @param {Float32Array} dst
 * @param {{x:number,y:number,w:number,h:number,buffer:Float32Array}} tile
 */
function blit(dst, tile) {
  const buf = tile.buffer;
  for (let row = 0; row < tile.h; row++) {
    const dstOffset = ((tile.y + row) * width + tile.x) * 3;
    const srcOffset = row * tile.w * 3;
    dst.set(buf.subarray(srcOffset, srcOffset + tile.w * 3), dstOffset);
  }
}

/**
 * 把一次精修样本加进 accum。显示时再除以 spp，所以这里只做加法。
 * @param {{x:number,y:number,w:number,h:number,buffer:Float32Array}} tile
 */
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

/**
 * 在注视点所在的平面上平移目标。右方向和上方向按当前 theta、phi 算，和相机坐标系一致。
 * 位移量随 dist 放大，拉远之后同样的像素移动对应更大的场景位移。
 * @param {number} dx 屏幕像素，向右为正
 * @param {number} dy 屏幕像素，向下为正
 */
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
