import {
  applyBloom,
  chooseExposure,
  DEFAULT_MATERIALS,
  defaultSceneState,
  defaultView,
  denoise,
  MATERIAL_PRESETS,
  modelFrame,
  OBJECTS,
  TEAPOT_SHAPE,
  teapotCurves,
  tonemap,
  viewToCamera,
} from "./render.js";

const canvas = document.querySelector("#view");
const ctx = canvas.getContext("2d", { alpha: false });
const overlay = document.querySelector("#overlay");
const overlayCtx = overlay.getContext("2d");
const curvesCanvas = document.querySelector("#curves");
const curvesCtx = curvesCanvas.getContext("2d");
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

// 右上角那一列：机位、场景、选中物体的材质。
const stage = {
  shots: Array.from(document.querySelectorAll("#shots button")),
  tour: document.querySelector("#tour"),
  orbit: document.querySelector("#orbit"),
  model: document.querySelector("#model"),
  curveBox: document.querySelector("#curve-box"),
  curvesOn: document.querySelector("#curves-on"),
  detail: document.querySelector("#detail"),
  shapeReset: document.querySelector("#shape-reset"),
  time: document.querySelector("#time"),
  spin: document.querySelector("#spin"),
  dusk: document.querySelector("#dusk"),
  picked: document.querySelector("#picked"),
  box: document.querySelector("#material-box"),
  material: document.querySelector("#material"),
  rough: document.querySelector("#rough"),
  ior: document.querySelector("#ior"),
  tint: document.querySelector("#tint"),
  matReset: document.querySelector("#mat-reset"),
};

/**
 * 预设机位，数字键 1 到 5。第一个就是开场取景。
 * 立镜那一个眼睛还在开场的位置，只是转过去并把视场角收到 15 度，等于换了一支长焦：
 * 立镜的朝向是按开场的眼睛算的，站在这里镜子里才看得见窗外的天。
 */
const SHOTS = [
  { name: "全景", ...defaultView() },
  { name: "壶嘴", target: [-0.52, 0.74, -0.04], theta: -0.42, phi: 1.3, dist: 1.45, fov: 28 },
  { name: "水晶球", target: [-0.62, 0.3, 0.2], theta: -0.05, phi: 1.36, dist: 1.5, fov: 28 },
  { name: "立镜", target: [1.0, 0.55, -0.1], theta: -0.148, phi: 1.458, dist: 3.21, fov: 15 },
  { name: "俯视", target: [0, 0.4, 0.05], theta: 0.45, phi: 0.5, dist: 3.3, fov: 28 },
];

// 运动中的快预览：长边上限、块的边长、同时占用几个 worker。
const FAST_CAP = 240;
const FAST_TILE = 56;
const FAST_WORKERS = 6;

let view = defaultView();
// 页面当前的场景状态：主体用哪个模型、转盘角度、天色、改过的材质。每个任务都带着它发给 worker。
let scene = defaultSceneState();
// 正在进行的运动。tween 是一段有头有尾的机位过渡，orbit、spin、sky 是开着就一直走的。
const motion = { tween: null, orbit: false, spin: false, sky: 0, tour: -1, tourTimer: 0, last: 0 };
// 当前选中的物体，OBJECTS 里的 key。
let selected = null;
let generation = 0;
let running = true;
// 哪一轮 generation 已经出完整幅预览。只有对得上，累积缓冲才属于当前机位，才能接着精修。
let previewToken = -1;
// 用户按了「继续」。runLoop 看到它就接着 refine，不重出预览、不清累积。
let resumeWanted = false;
// 每暂停一次加一。正在收的那一遍采样看到序号变了就整遍作废，不会把半遍加进累积。
let passSerial = 0;
let dragging = false;
let scrubbing = false;
let fastWorkerLimit = 0;
// 一帧快预览正在算。这时候新的输入只记下「还要再出一帧」，不作废这一帧，否则连续拖动时每一帧都画不出来。
let fastInFlight = false;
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
// 每个像素打到的是 OBJECTS 里的第几个。和引导缓冲一起收，用来给选中的物体描边。
let ids = null;
let idsReady = false;
let spp = 0;
// 累积缓冲是按哪一组「机位 + 追踪参数 + 场景 + 尺寸」攒的。这一组没变，累积就留着接着用。
let accumKey = "";
// preview 里现在放着哪一组参数、哪种视图的完整预览。对得上就不必重出。
let previewKey = "";
let lastMode = "color";
let active = false;
let dirty = false;
let meshNote = "";
let paintQueued = false;
let paintWantsBloom = false;
let paintWantsDenoise = false;
let paintSerial = 0;
let fastFrames = 0;
let fastSince = 0;
let fastMs = 0;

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
          if (!meshNote && event.data.triangles) meshNote = `OBJ ${event.data.triangles}`;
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
  for (const preset of MATERIAL_PRESETS) {
    const option = document.createElement("option");
    option.value = preset.key;
    option.textContent = preset.label;
    stage.material.append(option);
  }
  bindControls();
  bindStage();
  bindPointer();
  syncLabels();
  syncStage();
  requestRender();
}

/**
 * 绑定底部参数条、暂停、复位和键盘。
 * 改变追踪参数会重新出图。曝光滑条只重做色调映射。降噪开关立刻重画当前累积。
 * R 和「回到取景」恢复开场：机位、所有滑条和开关、主体、材质、天色、转盘，正在放的动画也停掉。
 * 数字键 1 到 5 飞到预设机位，H 收起或放出面板，空格暂停。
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
    stopMotion();
    motion.spin = false;
    motion.sky = 0;
    view = defaultView();
    // rev 接着往上数。重新从 0 开始的话，worker 会以为还是它已经套用过的那一份。
    scene = { ...defaultSceneState(), rev: scene.rev + 1 };
    selected = null;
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
    syncStage();
    requestRender();
  });
  pauseBtn.addEventListener("click", () => {
    running = !running;
    pauseBtn.textContent = running ? "暂停" : "继续";
    if (running) {
      // 继续：从停下的那次采样接着算。早先这里调 requestRender，会重出预览并把累积清零。
      resumeWanted = true;
      runLoop();
    } else {
      // 暂停：正在收的这一遍作废，还没派出去的采样块撤掉，worker 算完手上那几块就停。
      passSerial += 1;
      dropQueuedSamples();
    }
    setStatus();
  });
  // 鼠标点过的按钮不留焦点。不然点完「导览」再按空格，触发的是那个按钮，而不是暂停。
  document.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    if (button && event.detail > 0) button.blur();
  });
  window.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    // 下拉框里打字是在选项里找，不抢。空格在复选框和按钮上有它自己的意思，也不抢。
    // 滑条上的 R、H 和数字键照常生效：拖过滑条以后焦点留在滑条上，快捷键不该因此失灵。
    if (target instanceof HTMLSelectElement) return;
    if (event.key === " " && (target instanceof HTMLInputElement || target instanceof HTMLButtonElement)) return;
    if (target instanceof HTMLInputElement && target.type !== "range" && target.type !== "checkbox") return;
    if (event.key === "r" || event.key === "R") {
      document.querySelector("#reset").click();
    } else if (event.key === " ") {
      event.preventDefault();
      pauseBtn.click();
    } else if (event.key === "h" || event.key === "H") {
      document.body.classList.toggle("bare");
    } else if (/^[1-5]$/.test(event.key)) {
      stopMotion();
      flyTo(SHOTS[Number(event.key) - 1]);
    }
  });

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => requestRender(), 160);
  });
}

/**
 * 绑定右上角那一列：机位、导览、环绕、主体、天色、转盘，以及选中物体的材质。
 * 改主体、天色和材质都是改 scene 再把 rev 加一，随下一批任务发给 worker。
 */
function bindStage() {
  for (const button of stage.shots) {
    button.addEventListener("click", () => {
      stopMotion();
      flyTo(SHOTS[Number(button.dataset.shot)]);
    });
  }
  stage.tour.addEventListener("click", () => {
    if (motion.tour >= 0) stopMotion();
    else startTour();
  });
  stage.orbit.addEventListener("click", () => {
    const on = !motion.orbit;
    stopMotion();
    motion.orbit = on;
    syncStage();
    requestRender();
  });
  stage.spin.addEventListener("click", () => {
    motion.spin = !motion.spin;
    syncStage();
    requestRender();
  });
  stage.dusk.addEventListener("click", () => {
    // 正在走就停下。停着的时候，离黄昏近就往深夜走，离深夜近就往回走。
    if (motion.sky !== 0) motion.sky = 0;
    else motion.sky = scene.time < 0.5 ? 1 : -1;
    syncStage();
    requestRender();
  });
  stage.time.addEventListener("input", () => {
    motion.sky = 0;
    scene.time = Number(stage.time.value);
    touchScene(true);
  });
  stage.model.addEventListener("input", () => {
    scene.model = stage.model.value;
    meshNote = "正在载入模型";
    setStatus();
    touchScene(false);
  });
  stage.curvesOn.addEventListener("input", () => drawCurves());
  stage.detail.addEventListener("input", () => {
    editableShape().detail = Number(stage.detail.value);
    touchScene(true);
  });
  stage.shapeReset.addEventListener("click", () => {
    scene.shape = null;
    touchScene(false);
  });
  stage.material.addEventListener("input", () => {
    if (!selected) return;
    // 换预设时把这个物体改过的颜色、粗糙度、折射率一起丢掉，看到的就是预设本来的样子。
    if (stage.material.value === DEFAULT_MATERIALS[selected]) delete scene.materials[selected];
    else scene.materials[selected] = { preset: stage.material.value };
    touchScene(false);
  });
  /** 改选中物体的某一项参数。物体还没改过时，先从它开场的预设起一份。 */
  const tweak = (name, value) => {
    if (!selected) return;
    const spec = scene.materials[selected] || { preset: DEFAULT_MATERIALS[selected] };
    spec[name] = value;
    scene.materials[selected] = spec;
    touchScene(true);
  };
  stage.rough.addEventListener("input", () => tweak("roughness", Number(stage.rough.value)));
  stage.ior.addEventListener("input", () => tweak("ior", Number(stage.ior.value)));
  stage.tint.addEventListener("input", () => tweak("color", hexToLinear(stage.tint.value)));
  stage.matReset.addEventListener("click", () => {
    if (!selected) return;
    delete scene.materials[selected];
    touchScene(false);
  });
}

/**
 * 场景状态改过了：rev 加一，界面跟上，重新出图。
 * @param {boolean} debounce 滑条和颜色框连续拖动时攒 90 毫秒再出图
 */
function touchScene(debounce) {
  scene.rev += 1;
  syncStage();
  window.clearTimeout(controlTimer);
  if (debounce) controlTimer = window.setTimeout(() => requestRender(), 90);
  else requestRender();
}

/**
 * 绑定画面上的指针。左键拖动环视，右键或 Shift 拖动平移，滚轮推拉。
 * 按下没怎么动就松开算单击：选中点到的物体，并把焦点对到那里。双击是转过去正对着它。
 * 拖动期间走快预览，松手后再精修。只是点了一下、机位没变时，累积留着接着算。
 * 俯仰不再卡死在一个区间里，改成只要眼睛不钻到地面以下就行，可以从很低的角度往上看。
 */
function bindPointer() {
  let pointerId = null;
  let lastX = 0;
  let lastY = 0;
  let downX = 0;
  let downY = 0;
  let button = 0;
  let moved = false;
  // 正拖着的那个 Bézier 控制点，没有就是 null。
  let grabbed = null;
  canvas.addEventListener("pointerdown", (event) => {
    pointerId = event.pointerId;
    canvas.setPointerCapture(pointerId);
    stopMotion();
    grabbed = event.button === 0 ? curvePointAt(event.clientX, event.clientY) : null;
    dragging = true;
    moved = false;
    button = event.button;
    lastX = downX = event.clientX;
    lastY = downY = event.clientY;
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!dragging) {
      // 没按着的时候，指针停在控制点上就换成抓手，告诉人这里能拖。
      canvas.style.cursor = curvePointAt(event.clientX, event.clientY) ? "grab" : "";
      return;
    }
    if (event.pointerId !== pointerId) return;
    if (grabbed) {
      moved = true;
      moveCurvePoint(grabbed, event.clientX, event.clientY);
      requestRender();
      return;
    }
    // 手抖的那一两个像素不算拖动，否则单击也会把机位带歪。
    if (!moved && Math.hypot(event.clientX - downX, event.clientY - downY) < 4) return;
    moved = true;
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    if (button === 2 || event.shiftKey) pan(dx, dy);
    else {
      view.theta -= dx * 0.0055;
      view.phi = clampPhi(view.phi + dy * 0.004);
    }
    requestRender();
  });
  const endDrag = (event) => {
    if (!dragging) return;
    if (event && pointerId !== null && event.pointerId !== pointerId) return;
    dragging = false;
    pointerId = null;
    const wasGrab = grabbed;
    grabbed = null;
    if (moved) {
      requestRender();
      return;
    }
    if (wasGrab) {
      // 按在控制点上又没拖：既不算选物体，也不改形状，精修接着算。
      resumeWanted = true;
      runLoop();
      return;
    }
    // 没拖动：机位没变，精修从刚才被按下打断的地方接着算。
    resumeWanted = true;
    runLoop();
    if (event && event.type === "pointerup" && button === 0 && !event.shiftKey) pickAt(event.clientX, event.clientY, false);
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("dblclick", (event) => pickAt(event.clientX, event.clientY, true));
  canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    stopMotion();
    view.dist = Math.min(9, Math.max(0.5, view.dist * Math.exp(event.deltaY * 0.0011)));
    view.phi = clampPhi(view.phi);
    scrubbing = true;
    window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      scrubbing = false;
      requestRender();
    }, 160);
    requestRender();
  }, { passive: false });
}

/**
 * 把俯仰角夹在能用的范围里。phi 是从正上方量下来的角：接近 0 是从头顶往下看，超过 90 度是从低处往上看。
 * 上限由眼睛的高度决定：眼睛不能低于地面上方 5 厘米。
 * @param {number} phi
 * @returns {number}
 */
function clampPhi(phi) {
  let max = 3.0;
  const lowest = (0.05 - view.target[1]) / view.dist;
  if (lowest > -1 && lowest < 1) max = Math.min(max, Math.acos(lowest));
  return Math.min(max, Math.max(0.12, phi));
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
 * 让右上角那一列和当前状态对上：开着的开关、天色、主体，以及选中物体的名字和材质。
 * 选中的物体不能换材质（墙、窗、灯这些）时只显示名字。
 * 粗糙度只对陶和金属有用，折射率只对玻璃有用，用不上的那个滑条置灰。
 */
function syncStage() {
  stage.tour.setAttribute("aria-pressed", String(motion.tour >= 0));
  stage.orbit.setAttribute("aria-pressed", String(motion.orbit));
  stage.spin.setAttribute("aria-pressed", String(motion.spin));
  stage.dusk.setAttribute("aria-pressed", String(motion.sky !== 0));
  stage.dusk.textContent = scene.time < 0.5 ? "入夜" : "回到黄昏";
  stage.time.value = String(scene.time);
  const time = scene.time;
  document.querySelector("#time-out").textContent = time < 0.15 ? "黄昏" : time > 0.85 ? "深夜" : "入夜";
  stage.model.value = scene.model;
  stage.curveBox.hidden = scene.model !== "procedural";
  stage.detail.value = String((scene.shape && scene.shape.detail) || 1);
  document.querySelector("#detail-out").textContent = `${Math.round(Number(stage.detail.value) * 100)}%`;
  drawCurves();

  const info = OBJECTS.find((item) => item.key === selected);
  if (!info || !selected) {
    stage.picked.textContent = "点一下画面里的物体，可以换它的材质";
    stage.box.hidden = true;
    return;
  }
  stage.box.hidden = !info.editable;
  if (!info.editable) {
    stage.picked.textContent = `选中：${info.label}`;
    return;
  }
  const spec = scene.materials[selected] || {};
  const preset = MATERIAL_PRESETS.find((item) => item.key === (spec.preset || DEFAULT_MATERIALS[selected]));
  stage.picked.textContent = `选中：${info.label}，${preset.label}`;
  stage.material.value = preset.key;
  const glass = preset.kind === "glass";
  stage.rough.disabled = glass;
  stage.ior.disabled = !glass;
  if (!glass) stage.rough.value = String(spec.roughness ?? preset.roughness);
  if (glass) stage.ior.value = String(spec.ior ?? preset.ior);
  document.querySelector("#rough-out").textContent = glass ? "" : Number(stage.rough.value).toFixed(2);
  document.querySelector("#ior-out").textContent = glass ? Number(stage.ior.value).toFixed(2) : "";
  stage.tint.value = linearToHex(spec.color || preset.color);
}

/**
 * 颜色框里的 #rrggbb 换成线性 RGB。追踪器里的颜色都是线性的，直接用屏幕上的数会偏亮。
 * @param {string} hex
 * @returns {number[]}
 */
function hexToLinear(hex) {
  const out = [];
  for (let i = 0; i < 3; i++) {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    out.push(c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }
  return out;
}

/**
 * 线性 RGB 换回 #rrggbb，给颜色框显示。
 * @param {number[]} rgb
 * @returns {string}
 */
function linearToHex(rgb) {
  let hex = "#";
  for (let i = 0; i < 3; i++) {
    const c = Math.min(1, Math.max(0, rgb[i]));
    const s = c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
    hex += Math.round(s * 255).toString(16).padStart(2, "0");
  }
  return hex;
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
 * 当前轨道相机。光圈以页面滑条为准。焦点平时等于到注视点的距离；单击对过焦以后用对到的那个距离。
 * @returns {{eye:number[],target:number[],fov:number,aperture:number,focus:number}}
 */
function currentCamera() {
  const camera = viewToCamera(view);
  camera.aperture = Number(fields.aperture.value);
  if (view.focus != null) camera.focus = view.focus;
  return camera;
}

/**
 * 有没有正在走的动画：机位过渡、环绕、转盘、天色。
 * @returns {boolean}
 */
function animating() {
  return !!motion.tween || motion.orbit || motion.spin || motion.sky !== 0;
}

/**
 * 画面正在动：拖动、滚轮尚未停稳，或者有动画在走。此时只出低分辨率预览，不累积精修。
 * @returns {boolean}
 */
function isFast() {
  return dragging || scrubbing || animating();
}

/**
 * 按墙上的钟把动画往前推一步，每出一帧快预览之前调一次。
 * 走多远只看离上一帧过了多久，所以帧率高低不影响快慢：机器慢只是帧少，不会变成慢动作。
 * 机位过渡用先慢后快再慢的曲线。环绕每秒转 0.35 弧度，大约 18 秒一圈。
 * 转盘每秒 0.5 弧度。天色从黄昏到深夜走 10 秒，到头自己停。
 * @param {number} now performance.now()
 */
function advanceMotion(now) {
  const dt = motion.last ? Math.min(0.1, (now - motion.last) / 1000) : 0;
  motion.last = now;
  const tween = motion.tween;
  if (tween) {
    const u = (now - tween.start) / tween.duration;
    if (u >= 1) {
      tween.apply(1);
      motion.tween = null;
      if (tween.done) tween.done();
    } else {
      // 五次的平滑阶跃：两头的速度和加速度都是 0，起步和停下都不顿。
      tween.apply(u * u * u * (u * (u * 6 - 15) + 10));
    }
  }
  if (motion.orbit) view.theta += 0.35 * dt;
  if (motion.spin) {
    scene.spin = (scene.spin + 0.5 * dt) % (Math.PI * 2);
    scene.rev += 1;
  }
  if (motion.sky !== 0) {
    scene.time = Math.min(1, Math.max(0, scene.time + (motion.sky * dt) / 10));
    scene.rev += 1;
    // 走到头才停，而且只看前进方向的那一头。起点本身就在另一头上，两头都查的话一步都迈不出去。
    if ((motion.sky > 0 && scene.time >= 1) || (motion.sky < 0 && scene.time <= 0)) motion.sky = 0;
    syncStage();
  }
  if (!animating()) motion.last = 0;
}

/**
 * 开始一段机位过渡。apply 收到 0 到 1 的进度，把 view 改到那一刻的样子。
 * @param {Function} apply
 * @param {number} duration 毫秒
 * @param {Function} [done] 走完时调用
 */
function startTween(apply, duration, done) {
  motion.tween = { start: performance.now(), duration, apply, done };
  requestRender();
}

/**
 * 飞到一个预设机位。注视点、俯仰、视场角线性过渡，水平角走近的那一边，距离在对数上过渡，推拉的手感是匀的。
 * @param {object} shot SHOTS 里的一项
 * @param {number} [duration=1600]
 * @param {Function} [done]
 */
function flyTo(shot, duration = 1600, done) {
  const from = { target: view.target.slice(), theta: view.theta, phi: view.phi, dist: view.dist, fov: view.fov };
  let turn = (shot.theta - from.theta) % (Math.PI * 2);
  if (turn > Math.PI) turn -= Math.PI * 2;
  if (turn < -Math.PI) turn += Math.PI * 2;
  view.focus = null;
  startTween((e) => {
    for (let a = 0; a < 3; a++) view.target[a] = from.target[a] + (shot.target[a] - from.target[a]) * e;
    view.theta = from.theta + turn * e;
    view.phi = from.phi + (shot.phi - from.phi) * e;
    view.dist = Math.exp(Math.log(from.dist) + (Math.log(shot.dist) - Math.log(from.dist)) * e);
    view.fov = from.fov + (shot.fov - from.fov) * e;
  }, duration, done);
  for (const button of stage.shots) button.classList.toggle("here", SHOTS[Number(button.dataset.shot)] === shot);
}

/**
 * 眼睛不动，转过去正对着一个点。注视点从原处线性移到那个点，每一步由眼睛和注视点反推轨道参数。
 * 走完以后轨道就绕着这个点转，焦点也跟着它。
 * @param {number[]} point 世界坐标
 */
function aimAt(point) {
  const eye = viewToCamera(view).eye;
  const from = view.target.slice();
  view.focus = null;
  startTween((e) => {
    const target = [0, 0, 0];
    for (let a = 0; a < 3; a++) target[a] = from[a] + (point[a] - from[a]) * e;
    const dx = eye[0] - target[0];
    const dy = eye[1] - target[1];
    const dz = eye[2] - target[2];
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.05) return;
    view.target = target;
    view.dist = dist;
    view.phi = Math.acos(Math.min(1, Math.max(-1, dy / dist)));
    view.theta = Math.atan2(dx, dz);
  }, 900);
}

/**
 * 把焦点对到一个点上。焦平面垂直于视线，所以焦距是这个点沿视线方向的深度，不是直线距离。
 * 光圈关着的时候焦点不影响画面，只记下来，不为它重新出图。光圈开着就用半秒把焦点移过去。
 * @param {number[]} point 世界坐标
 */
function focusOn(point) {
  const camera = currentCamera();
  let fx = camera.target[0] - camera.eye[0];
  let fy = camera.target[1] - camera.eye[1];
  let fz = camera.target[2] - camera.eye[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl;
  fy /= fl;
  fz /= fl;
  const depth = (point[0] - camera.eye[0]) * fx + (point[1] - camera.eye[1]) * fy + (point[2] - camera.eye[2]) * fz;
  if (!(depth > 0.05)) return;
  if (camera.aperture <= 0) {
    view.focus = depth;
    return;
  }
  const from = camera.focus;
  startTween((e) => {
    view.focus = from + (depth - from) * e;
  }, 500);
}

/**
 * 导览：从下一个机位开始，飞过去，停 3.5 秒让画面清楚起来，再飞下一个，一直轮下去。
 * 任何一次手动操作都会把它停掉。
 */
function startTour() {
  stopMotion();
  motion.tour = 0;
  syncStage();
  /** 飞到下一个机位，到了以后定一个 3.5 秒的闹钟。 */
  const step = () => {
    if (motion.tour < 0) return;
    motion.tour = (motion.tour + 1) % SHOTS.length;
    flyTo(SHOTS[motion.tour], 2200, () => {
      if (motion.tour < 0) return;
      motion.tourTimer = window.setTimeout(step, 3500);
    });
  };
  step();
}

/**
 * 停掉和机位有关的动画：过渡、导览、环绕。转盘和天色不归它管，那两个是场景自己在动。
 * 拖动、滚轮、点机位按钮之前都先调它，手动操作优先。
 */
function stopMotion() {
  window.clearTimeout(motion.tourTimer);
  const was = motion.tween || motion.orbit || motion.tour >= 0;
  motion.tween = null;
  motion.tour = -1;
  motion.orbit = false;
  for (const button of stage.shots) button.classList.remove("here");
  syncStage();
  if (was) requestRender();
}

/**
 * 拾取。把点击位置换成画面像素，让一个 worker 从相机穿过那个像素打一条主射线，看最先打到谁。
 * 任务插到队列最前面，不排在几百块采样后面。
 * @param {number} clientX
 * @param {number} clientY
 * @param {boolean} aim 为真是双击：转过去正对着它。为假是单击：选中并对焦
 */
async function pickAt(clientX, clientY, aim) {
  if (!width || !height) return;
  const rect = canvas.getBoundingClientRect();
  const px = Math.min(width - 1, Math.max(0, Math.floor(((clientX - rect.left) / rect.width) * width)));
  const py = Math.min(height - 1, Math.max(0, Math.floor(((clientY - rect.top) / rect.height) * height)));
  const camera = currentCamera();
  const reply = await submit({
    kind: "pick",
    px,
    py,
    imageW: width,
    imageH: height,
    eye: camera.eye,
    target: camera.target,
    fov: camera.fov,
    settings: { scene },
  }, undefined, true);
  if (!reply || reply.kind !== "pick") return;
  selected = reply.hit ? reply.key : null;
  syncStage();
  drawOutline();
  if (!reply.hit) return;
  if (aim) aimAt(reply.point);
  else focusOn(reply.point);
}

/**
 * 当前相机的坐标系，和 render.js 里 cameraFromJob 算的是同一组向量。
 * 画曲线要把世界里的点投到屏幕上，拖控制点要把屏幕上的点反投成一条射线，两头都用它。
 * @returns {{eye:number[],right:number[],up:number[],forward:number[],tan:number,aspect:number}}
 */
function cameraBasis() {
  const camera = currentCamera();
  const eye = camera.eye;
  let zx = eye[0] - camera.target[0];
  let zy = eye[1] - camera.target[1];
  let zz = eye[2] - camera.target[2];
  const zl = Math.hypot(zx, zy, zz) || 1;
  zx /= zl;
  zy /= zl;
  zz /= zl;
  let ux = zz;
  let uz = -zx;
  const ul = Math.hypot(ux, uz) || 1;
  ux /= ul;
  uz /= ul;
  return {
    eye,
    right: [ux, 0, uz],
    up: [zy * uz, zz * ux - zx * uz, -zy * ux],
    forward: [-zx, -zy, -zz],
    tan: Math.tan((camera.fov * Math.PI) / 360),
    aspect: width && height ? width / height : 1,
  };
}

/**
 * 曲线生成的壶自己的平面上的一点 (x, y)，换到世界里。壶嘴、壶把和剖面都在壶的 z = 0 平面里。
 * @param {number[]} p [x, y]
 * @param {{origin:number[],scale:number,angle:number}} frame modelFrame 的结果，已含转盘角度
 * @returns {number[]}
 */
function shapeToWorld(p, frame) {
  const c = Math.cos(frame.angle);
  const s = Math.sin(frame.angle);
  return [
    frame.origin[0] + p[0] * c * frame.scale,
    frame.origin[1] + p[1] * frame.scale,
    frame.origin[2] - p[0] * s * frame.scale,
  ];
}

/**
 * 世界里的一点投到页面上，单位是 CSS 像素。点在相机后面时返回 null。
 * @returns {number[]|null}
 */
function projectToPage(world, basis, rect) {
  const dx = world[0] - basis.eye[0];
  const dy = world[1] - basis.eye[1];
  const dz = world[2] - basis.eye[2];
  const depth = dx * basis.forward[0] + dy * basis.forward[1] + dz * basis.forward[2];
  if (depth < 0.05) return null;
  const x = (dx * basis.right[0] + dy * basis.right[1] + dz * basis.right[2]) / (depth * basis.tan * basis.aspect);
  const y = (dx * basis.up[0] + dy * basis.up[1] + dz * basis.up[2]) / (depth * basis.tan);
  return [rect.left + (x * 0.5 + 0.5) * rect.width, rect.top + (0.5 - y * 0.5) * rect.height];
}

/**
 * 曲线和控制点现在该不该画：主体是曲线生成的壶，并且勾着「显示曲线和控制点」。
 * @returns {boolean}
 */
function curvesShown() {
  return scene.model === "procedural" && stage.curvesOn.checked && width > 0;
}

/**
 * 壶嘴和壶把的八个 Bézier 控制点在页面上的位置。画控制点和判断指针点没点中都用它。
 * @returns {{name:string,index:number,x:number,y:number}[]}
 */
function curveHandles() {
  if (!curvesShown()) return [];
  const rect = canvas.getBoundingClientRect();
  const basis = cameraBasis();
  const frame = modelFrame(scene.spin);
  const out = [];
  for (const name of ["spout", "handle"]) {
    const points = (scene.shape && scene.shape[name]) || TEAPOT_SHAPE[name];
    for (let i = 0; i < points.length; i++) {
      const page = projectToPage(shapeToWorld(points[i], frame), basis, rect);
      if (page) out.push({ name, index: i, x: page[0], y: page[1] });
    }
  }
  return out;
}

/**
 * 指针底下是哪个控制点。离得最近、并且在 11 个像素以内的那个；都不够近就是 null。
 * @returns {{name:string,index:number}|null}
 */
function curvePointAt(clientX, clientY) {
  let best = null;
  let bestDist = 11;
  for (const handle of curveHandles()) {
    const dist = Math.hypot(handle.x - clientX, handle.y - clientY);
    if (dist < bestDist) {
      bestDist = dist;
      best = handle;
    }
  }
  return best;
}

/**
 * 取出可以改的那份形状。还没改过时，从默认控制点抄一份出来，不去动 TEAPOT_SHAPE 本身。
 * @returns {{spout:number[][],handle:number[][],detail:number}}
 */
function editableShape() {
  if (!scene.shape) {
    scene.shape = {
      spout: TEAPOT_SHAPE.spout.map((p) => p.slice()),
      handle: TEAPOT_SHAPE.handle.map((p) => p.slice()),
      detail: 1,
    };
  }
  return scene.shape;
}

/**
 * 把一个控制点拖到指针所在的位置。
 * 屏幕上的一点只定出一条射线，定不出深度。控制点本来就都在壶的 z = 0 平面里，
 * 所以取这条射线和那个平面的交点，再换回壶自己的坐标，控制点始终留在平面上。
 * 位置夹在一个范围里：太低会插进石座，太远会把壶撑得超出取景。
 * @param {{name:string,index:number}} grab
 */
function moveCurvePoint(grab, clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const basis = cameraBasis();
  const frame = modelFrame(scene.spin);
  const u = ((clientX - rect.left) / rect.width) * 2 - 1;
  const v = 1 - ((clientY - rect.top) / rect.height) * 2;
  const sx = u * basis.aspect * basis.tan;
  const sy = v * basis.tan;
  const dir = [0, 0, 0];
  for (let a = 0; a < 3; a++) dir[a] = basis.forward[a] + basis.right[a] * sx + basis.up[a] * sy;
  const c = Math.cos(frame.angle);
  const s = Math.sin(frame.angle);
  // 壶的 z 轴在世界里的方向，也就是那个平面的法线。
  const nx = s;
  const nz = c;
  const denom = dir[0] * nx + dir[2] * nz;
  if (Math.abs(denom) < 1e-4) return;
  const t = ((frame.origin[0] - basis.eye[0]) * nx + (frame.origin[2] - basis.eye[2]) * nz) / denom;
  if (!(t > 0)) return;
  const wx = basis.eye[0] + dir[0] * t - frame.origin[0];
  const wy = basis.eye[1] + dir[1] * t - frame.origin[1];
  const wz = basis.eye[2] + dir[2] * t - frame.origin[2];
  const x = Math.min(1.9, Math.max(-1.9, (wx * c - wz * s) / frame.scale));
  const y = Math.min(1.6, Math.max(0.1, wy / frame.scale));
  editableShape()[grab.name][grab.index] = [x, y, 0];
  scene.rev += 1;
  drawCurves();
}

/**
 * 把生成这只壶的曲线画在画面上：壶身和壶盖的剖面曲线连同它穿过的点，
 * 壶嘴和壶把的三次 Bézier 曲线、控制多边形和四个控制点。
 * 这一层按屏幕的真实像素画，线是清楚的，不跟着追踪分辨率变糊。它不做遮挡，曲线总是看得见。
 * 剖面是淡色细线，表示它只是给人看的；Bézier 的控制点是实心金点，可以拖。
 */
function drawCurves() {
  const rect = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const w = Math.round(rect.width * ratio);
  const h = Math.round(rect.height * ratio);
  if (curvesCanvas.width !== w || curvesCanvas.height !== h) {
    curvesCanvas.width = w;
    curvesCanvas.height = h;
  }
  curvesCtx.setTransform(ratio, 0, 0, ratio, -rect.left * ratio, -rect.top * ratio);
  curvesCtx.clearRect(rect.left, rect.top, rect.width, rect.height);
  if (!curvesShown()) return;
  const basis = cameraBasis();
  const frame = modelFrame(scene.spin);
  // 壶身和壶盖是旋转曲面，过轴线的任何一个竖直平面切出来都是同一条剖面。
  // 画的时候挑正对着相机的那一个，剖面曲线就落在看到的轮廓上；画在壶嘴所在的平面里的话，它会斜着从壶身中间穿过去。
  const facing = { origin: frame.origin, scale: frame.scale, angle: Math.atan2(basis.eye[0] - frame.origin[0], basis.eye[2] - frame.origin[2]) };
  const curves = teapotCurves(scene.shape);
  /** 把壶平面里的一串点连成线。mirror 为真时把 x 取反，画出剖面的另一半。plane 是这些点所在的平面。 */
  const line = (points, mirror, plane = frame) => {
    curvesCtx.beginPath();
    let started = false;
    for (const p of points) {
      const page = projectToPage(shapeToWorld(mirror ? [-p[0], p[1]] : p, plane), basis, rect);
      if (!page) continue;
      if (started) curvesCtx.lineTo(page[0], page[1]);
      else curvesCtx.moveTo(page[0], page[1]);
      started = true;
    }
    curvesCtx.stroke();
  };
  /** 在壶平面里的一点上画一个圆点。 */
  const dot = (p, radius, fill, plane = frame) => {
    const page = projectToPage(shapeToWorld(p, plane), basis, rect);
    if (!page) return;
    curvesCtx.beginPath();
    curvesCtx.arc(page[0], page[1], radius, 0, Math.PI * 2);
    if (fill) curvesCtx.fill();
    curvesCtx.stroke();
  };
  curvesCtx.lineJoin = "round";
  // 旋转轴。
  curvesCtx.setLineDash([2, 5]);
  curvesCtx.lineWidth = 1;
  curvesCtx.strokeStyle = "rgba(246, 239, 228, 0.5)";
  line([[0, 0], [0, 1.45]], false);
  // 壶身和壶盖的剖面：Catmull–Rom 曲线和它穿过的点。
  curvesCtx.setLineDash([]);
  curvesCtx.lineWidth = 1.25;
  curvesCtx.strokeStyle = "rgba(246, 239, 228, 0.85)";
  for (const profile of [curves.body, curves.lid]) {
    line(profile, false, facing);
    line(profile, true, facing);
  }
  curvesCtx.fillStyle = "rgba(22, 19, 15, 0.9)";
  for (const p of curves.bodyPoints.concat(curves.lidPoints)) dot(p, 2.5, true, facing);
  // 壶嘴和壶把：控制多边形是虚线，曲线是实线，控制点是能拖的金点。
  for (const bezier of [curves.spout, curves.handle]) {
    curvesCtx.setLineDash([4, 4]);
    curvesCtx.lineWidth = 1;
    curvesCtx.strokeStyle = "rgba(215, 181, 106, 0.8)";
    line(bezier.points, false);
    curvesCtx.setLineDash([]);
    curvesCtx.lineWidth = 2;
    curvesCtx.strokeStyle = "#d7b56a";
    line(bezier.curve, false);
    curvesCtx.lineWidth = 1.5;
    curvesCtx.strokeStyle = "#16130f";
    curvesCtx.fillStyle = "#d7b56a";
    for (const p of bezier.points) dot(p, 5, true);
  }
}

/**
 * 给选中的物体描一圈金边。编号缓冲里，一个像素和上下左右任一邻居「是不是选中的物体」不一样，它就在轮廓上。
 * 画面在动、编号还没收齐，或者什么都没选的时候，这一层是空的。
 */
function drawOutline() {
  if (overlay.width !== width || overlay.height !== height) {
    overlay.width = width;
    overlay.height = height;
  }
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  const index = OBJECTS.findIndex((item) => item.key === selected);
  if (index <= 0 || !idsReady || !ids || isFast() || currentSettings().mode !== "color") return;
  const image = overlayCtx.createImageData(width, height);
  const data = image.data;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const inside = ids[i] === index;
      const edge =
        (x > 0 && (ids[i - 1] === index) !== inside) ||
        (x < width - 1 && (ids[i + 1] === index) !== inside) ||
        (y > 0 && (ids[i - width] === index) !== inside) ||
        (y < height - 1 && (ids[i + width] === index) !== inside);
      if (!edge) continue;
      data[i * 4] = 215;
      data[i * 4 + 1] = 181;
      data[i * 4 + 2] = 106;
      data[i * 4 + 3] = 235;
    }
  }
  overlayCtx.putImageData(image, 0, 0);
}

/**
 * 作废手上所有按旧状态算的东西：generation 加一，队列里还没派出去的画面任务全部撤掉。
 * 旧结果回来时对不上号就丢掉。
 */
function invalidate() {
  generation += 1;
  for (let i = queue.length - 1; i >= 0; i--) {
    // 拾取问的是「现在这个像素后面是谁」，不属于哪一帧，留着。
    if (queue[i].job.kind === "pick") continue;
    const [entry] = queue.splice(i, 1);
    entry.resolve(null);
  }
}

/**
 * 机位或参数变了，要重新出图。
 * 平时立刻作废旧任务。唯独一帧快预览正在算的时候不作废它，只记下还要再出一帧：
 * 拖动时指针事件来得比出一帧快，每来一次就作废的话，连续拖动期间一帧也画不出来。
 */
function requestRender() {
  dirty = true;
  if (!fastInFlight) invalidate();
  runLoop();
}

/**
 * 把队列里还没派出去的采样块撤掉，按作废处理。暂停时用。
 * 只撤采样块。引导缓冲和降噪也在同一个队列里，撤掉它们会留下缺块的引导，或者让降噪退回主线程去算。
 */
function dropQueuedSamples() {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].job.kind !== "sample") continue;
    const [entry] = queue.splice(i, 1);
    entry.resolve(null);
  }
}

/**
 * 串行跑预览和精修。新的 requestRender 只把 dirty 设上，不重入。
 * 画面在动（拖动、滚轮、动画）时，这个循环一帧接一帧地出快预览：每一帧开头先按时钟推进动画，
 * 等这一帧画完才开始下一帧，帧率由机器决定，不会攒下一堆来不及画的帧。
 * 动画走完或者松手以后，同一个循环接着出整幅预览，再进精修。
 * 「继续」只把 resumeWanted 设上：这一圈不重出预览，直接接着 refine，spp 和累积都留着。
 */
async function runLoop() {
  if (active) return;
  active = true;
  try {
    while (dirty || resumeWanted || animating()) {
      resumeWanted = false;
      if (dirty || animating()) {
        dirty = false;
        advanceMotion(performance.now());
        const fast = isFast();
        // 新的一帧快预览：上一轮排着的引导、降噪都按旧画面算的，先撤掉。
        if (fast) invalidate();
        const token = generation;
        fastWorkerLimit = fast ? FAST_WORKERS : 0;
        fastInFlight = fast;
        await renderPreview(token, fast ? FAST_CAP : 768, fast);
        fastInFlight = false;
        if (token !== generation || isFast()) continue;
        previewToken = fast ? -1 : token;
      }
      // 只有当前这一轮的完整预览已经出完，累积缓冲才对得上现在的机位。
      if (previewToken !== generation || isFast()) continue;
      if (running && currentSettings().mode === "color") await refine(generation);
    }
  } finally {
    active = false;
    fastInFlight = false;
    if (dirty || resumeWanted || animating()) runLoop();
  }
}

/**
 * 累积缓冲认的那一组参数：相机、会改变光路的追踪设置、场景状态、画面尺寸。
 * 视图、曝光、降噪和采样目标不在里面，改它们不必把已经攒下的采样丢掉。
 * @returns {string}
 */
function traceKey(w, h) {
  const camera = currentCamera();
  const s = currentSettings();
  // 针孔下焦点不影响画面，不算进去。否则点一下物体对个焦，攒好的采样就白丢了。
  const focus = camera.aperture > 0 ? camera.focus : 0;
  return JSON.stringify([w, h, camera.eye, camera.target, camera.fov, camera.aperture, focus, s.maxDepth, s.reflectivity, s.indirect, s.dispersion, s.softShadow, scene.rev]);
}

/**
 * 出一张不抖动的预览，并把它画上去。非拖动时用这张图定第一次自动曝光，同时收集降噪引导和物体编号。
 * 块从画面中心往外排，所以静物先出现。token 对不上说明用户又动了，结果作废。
 * 还没算到的块留着上一张画面，新块一块块盖上去，不会先黑一下再填回来。
 * 机位、参数和视图都没变时直接返回：比如只改了采样目标，或者在画面上点了一下。
 * @param {number} token 开始这一轮时的 generation
 * @param {number} cap 长边像素上限。拖动约 180，停下约 768
 * @param {boolean} fast 是否处于拖动、滚轮或动画
 */
async function renderPreview(token, cap, fast) {
  const started = performance.now();
  const size = pixelSize(cap);
  const mode = currentSettings().mode;
  const key = fast ? "" : traceKey(size.w, size.h);
  if (!fast && previewKey === `${key}|${mode}`) {
    // 预览还是这一张。引导如果在收到一半时被作废过，这里补收一次，否则收尾的降噪和描边就没有依据。
    if (mode === "color" && !guideReady) collectGuides(token);
    drawOutline();
    drawCurves();
    setStatus();
    return;
  }
  previewKey = "";
  const resized = prepareBuffers(size.w, size.h, key, mode);
  drawOutline();
  if (!fast) drawCurves();
  if (resized) {
    // 尺寸变了，canvas 被清空。先把换算过来的旧画面垫上，新块算好再盖。
    scratch.set(preview);
    paint(scratch, mode, false);
  }
  const tiles = tileList(width, height, fast ? FAST_TILE : 80);
  statusEl.textContent = fast ? "取景" : "预览";
  if (!fast) progressEl.style.transform = "scaleX(0)";
  let finished = 0;
  await Promise.all(tiles.map(async (tile) => {
    const result = await submit(makeJob(tile, "preview", 0));
    if (token !== generation || !result) return;
    blit(preview, result);
    noteModel(result);
    finished += 1;
    if (!fast && finished % 8 === 0 && performance.now() - lastPreviewPaint >= 80) {
      lastPreviewPaint = performance.now();
      composeScratch();
      schedulePaint(false);
    }
  }));
  if (token !== generation) return;
  if (fast) {
    // 天色在走的时候曝光跟着慢慢变，像眼睛在适应。别的运动不动曝光，转动时画面不会忽明忽暗。
    if (motion.sky !== 0) baseExposure += (chooseExposure(preview) * exposureBias() - baseExposure) * 0.3;
    scratch.set(preview);
    paint(scratch, mode, false);
    // 曲线跟这一帧一起换，转盘和相机在动的时候它和画面里的壶对得上。
    drawCurves();
    noteFastFrame(performance.now() - started);
    setStatus();
    return;
  }
  previewKey = `${key}|${mode}`;
  if (mode === "color") {
    // 累积留着的时候，曝光已经按累积图定过，不再被这张没有间接光的预览改回去。
    if (!exposureTuned) baseExposure = chooseExposure(preview) * exposureBias();
    collectGuides(token);
  }
  composeScratch();
  schedulePaint(mode === "color", spp >= Number(fields.samples.value));
  setStatus();
  console.log(`preview ${width}x${height} fast=${fast} ${(performance.now() - started).toFixed(1)} ms`);
}

/**
 * 天越黑，自动曝光越要往下压。自动曝光只管把画面拉到同一个亮度，不压的话深夜会和黄昏一样亮。
 * 黄昏是 1，深夜是 0.5，也就是暗一档。
 * @returns {number}
 */
function exposureBias() {
  return 1 - 0.5 * scene.time;
}

/**
 * 每秒在控制台报一次快预览的平均耗时和帧率。一帧一行的话，动画期间会刷满控制台。
 * @param {number} ms 这一帧从开始到画上去用了多久
 */
function noteFastFrame(ms) {
  const now = performance.now();
  if (!fastSince || now - fastSince > 2000) {
    fastSince = now;
    fastFrames = 0;
    fastMs = 0;
  }
  fastFrames += 1;
  fastMs += ms;
  if (now - fastSince >= 1000) {
    console.log(`fast ${width}x${height} ${(fastMs / fastFrames).toFixed(1)} ms/frame ${((fastFrames * 1000) / (now - fastSince)).toFixed(1)} fps`);
    fastSince = now;
    fastFrames = 0;
    fastMs = 0;
  }
}

/**
 * 从一块画面的回复里记下实际用的模型和三角形数，显示在状态行上。
 * 要的模型和回来的不一样，说明那个文件没读到，worker 退回了扫描壶；扫描壶也没读到时退回曲线生成的壶。
 * @param {object} result worker 的回复
 */
function noteModel(result) {
  if (!result.triangles) return;
  let note = result.model === "procedural" ? `曲线生成 ${result.triangles}` : `OBJ ${result.triangles}`;
  if (result.model !== scene.model) note = result.model === "procedural" ? "模型没有读到，换成了曲线生成的壶" : "这个模型没有读到，仍是扫描壶";
  if (note === meshNote) return;
  meshNote = note;
  setStatus();
}

/**
 * 把预览和累积合成当前要显示的那张图，写进 scratch。
 * 前 6 次采样从预览淡入累积平均，所以噪声是慢慢收的，不是第一张就跳变。还没有采样时就是预览本身。
 */
function composeScratch() {
  if (spp === 0) {
    scratch.set(preview);
    return;
  }
  const fade = Math.min(1, spp / 6);
  const inv = 1 / spp;
  for (let i = 0; i < scratch.length; i++) {
    scratch[i] = preview[i] * (1 - fade) + accum[i] * inv * fade;
  }
}

/**
 * 按采样滑条累积精修。每一轮把所有块都收回来再加进 accum，避免半张图多算了一次。
 * 第 4 次采样后用累积平均再定一次自动曝光。预览没有间接光，只靠它会让成图偏亮。
 * 降噪留到采样目标完成，或用户拨了降噪开关。中间帧只重画。
 * 从当前的 spp 接着往上加，所以暂停后再进来不会从零开始。采样序号就是 spp，
 * 暂停时作废的那半遍会用同一个序号重算，每个序号只进累积一次。
 * @param {number} token
 */
async function refine(token) {
  const target = Number(fields.samples.value);
  const tiles = tileList(width, height, 40);
  const started = performance.now();
  // 计时日志只在从零开始的那一趟打。暂停后接着算的耗时不是整段精修，打出来会被当成新的测量。
  const fromZero = spp === 0;
  while (spp < target && token === generation && running && !isFast()) {
    // 这一遍开始时的暂停序号。中途按过暂停，哪怕马上又按了继续，这一遍也已经被撤掉一部分块，不能再用。
    const serial = passSerial;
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
      if (token !== generation || !running || isFast() || serial !== passSerial) return;
      const pending = waiting.filter((entry) => !entry.settled);
      const entry = await Promise.race([
        Promise.race(pending.map((item) => item.promise)),
        new Promise((resolve) => window.setTimeout(() => resolve(null), 16)),
      ]);
      if (!entry) continue;
      parts.push(entry.value);
    }
    if (token !== generation || isFast() || serial !== passSerial) return;
    for (const part of parts) {
      if (part) addSample(part);
    }
    spp += 1;
    // 预览没有间接光，用它定曝光会让精修偏亮。第 4 次采样后按累积平均再定一次，之后只跟滑条。
    if (!exposureTuned && spp >= 4) {
      const inv = 1 / spp;
      const mean = new Float32Array(accum.length);
      for (let i = 0; i < mean.length; i++) mean[i] = accum[i] * inv;
      baseExposure = chooseExposure(mean) * exposureBias();
      exposureTuned = true;
    }
    composeScratch();
    // 中间帧只重画。降噪留到最后一次，避免占着追踪线程。
    schedulePaint(spp % 4 === 0 || spp >= target, spp >= target);
    setStatus();
    if (fromZero && spp === 4) console.log(`refine 4 samples ${(performance.now() - started).toFixed(1)} ms`);
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  if (fromZero && token === generation && spp >= target) {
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
      // 任务被新一轮渲染撤掉了。这张图反正不会再画，原样交回去，不在主线程白滤一遍把页面卡住。
      else if (!msg) finish(color);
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
  if (source.length !== width * height * 3) return;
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
 * 更新状态文字和进度条。模型读完后会带上 `OBJ` 和三角形数。
 * 画面在动时显示「取景」，检查图显示「检查图」，暂停显示「暂停在 已采样 / 目标」，精修显示「已采样 / 目标 采样」。
 */
function setStatus() {
  const mode = fields.mode.value;
  const target = Number(fields.samples.value);
  let text = "预览";
  if (isFast()) text = "取景";
  else if (mode !== "color") text = "检查图";
  else if (!running) text = `暂停在 ${spp} / ${target}`;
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
 * 按分辨率准备预览、累积和显示缓冲。
 * 尺寸变了就重新分配，并把上一张显示的画面按最近邻换算到新尺寸，垫在 preview 里。
 * 尺寸没变时 preview 原样留着，新块直接盖上去。只有换了视图才清空：成图的亮度和法线图的颜色不能混在一张里。
 * 累积只在 key 变了的时候清零。key 是机位、追踪参数、场景和尺寸，见 traceKey。
 * @param {string} key 快预览传空串，表示这一帧不留累积
 * @param {string} mode 当前视图
 * @returns {boolean} 尺寸是否变了
 */
function prepareBuffers(w, h, key, mode) {
  const resized = w !== width || h !== height || !preview;
  if (resized) {
    const old = scratch && lastMode === mode ? { buffer: scratch, w: width, h: height } : null;
    width = w;
    height = h;
    canvas.width = w;
    canvas.height = h;
    preview = new Float32Array(w * h * 3);
    accum = new Float32Array(w * h * 3);
    scratch = new Float32Array(w * h * 3);
    display = null;
    guide = null;
    ids = null;
    if (old) {
      for (let y = 0; y < h; y++) {
        const sy = Math.min(old.h - 1, Math.floor(((y + 0.5) / h) * old.h));
        for (let x = 0; x < w; x++) {
          const sx = Math.min(old.w - 1, Math.floor(((x + 0.5) / w) * old.w));
          const src = (sy * old.w + sx) * 3;
          const dst = (y * w + x) * 3;
          preview[dst] = old.buffer[src];
          preview[dst + 1] = old.buffer[src + 1];
          preview[dst + 2] = old.buffer[src + 2];
        }
      }
    }
  } else if (mode !== lastMode) {
    preview.fill(0);
  }
  lastMode = mode;
  if (resized || !key || key !== accumKey) {
    accum.fill(0);
    spp = 0;
    exposureTuned = false;
  }
  accumKey = key;
  guideReady = false;
  idsReady = false;
  return resized;
}

/**
 * 收集整幅降噪引导和物体编号。和预览并行发出，不阻塞精修开始。
 * 收齐后若这轮还有效，再排一次绘制，让已经累积的帧用上引导，并给选中的物体描边。
 * @param {number} token
 */
async function collectGuides(token) {
  guide = new Float32Array(width * height * 8);
  ids = new Uint8Array(width * height);
  const tiles = tileList(width, height, 96);
  const mine = token;
  await Promise.all(tiles.map(async (tile) => {
    const result = await submit(makeJob(tile, "guide", 0));
    if (mine !== generation || !result) return;
    const buf = result.buffer;
    for (let row = 0; row < result.h; row++) {
      const dst = (result.y + row) * width + result.x;
      const src = row * result.w;
      guide.set(buf.subarray(src * 8, (src + result.w) * 8), dst * 8);
      ids.set(result.ids.subarray(src, src + result.w), dst);
    }
  }));
  if (mine !== generation) return;
  guideReady = true;
  idsReady = true;
  drawOutline();
  schedulePaint(true, spp >= Number(fields.samples.value));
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
 * 组装发给 worker 的一块任务。预览强制光圈为 0。fast 跟随当前画面是否在动。
 * settings.scene 是页面当前的场景状态，postMessage 时会被整份复制过去。
 * @param {{x:number,y:number,w:number,h:number}} tile
 * @param {string} kind "preview"、"sample" 或 "guide"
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
    settings: { ...currentSettings(), fast: isFast(), scene },
  };
}

/**
 * 把任务放进队列。transfer 里的 ArrayBuffer 会在 postMessage 时移交所有权，调用后主线程不能再读。
 * @param {object} job
 * @param {ArrayBuffer[]} [transfer]
 * @param {boolean} [front=false] 插到队列最前面。拾取用，不必等前面几百块采样
 * @returns {Promise<object|null>} worker 的回复。被新一轮渲染作废时是 null
 */
function submit(job, transfer, front = false) {
  return new Promise((resolve) => {
    if (front) queue.unshift({ job, resolve, transfer });
    else queue.push({ job, resolve, transfer });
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
 * 画面在动时最多同时占用 fastWorkerLimit 个 worker，其余 worker 把手里的旧块算完就停，把核让给快预览。
 */
function pump() {
  // 拾取排在最前面，不占快预览的名额，谁空着谁接。
  while (queue.length && queue[0].job.kind === "pick") {
    const idle = workers.find((slot) => !slot.busy);
    if (!idle) return;
    idle.busy = true;
    idle.fast = false;
    dispatch(idle, queue.shift());
  }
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
