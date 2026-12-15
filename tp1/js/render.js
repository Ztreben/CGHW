/**
 * 夜窗 · CPU 光线追踪器
 *
 * 积分器是 Whitted 递归（反射、折射、全内反射、色散）加上直接光的 Blinn–Phong。
 * 预览每像素一条确定光线，硬阴影，立刻能看。
 * 精修在此之上累积：抖动抗锯齿、面积光软阴影、粗糙反射、一次漫反射间接光、薄透镜景深。
 * 金属不再叠加 Blinn 高光，避免和“反射到光源”算两次能量。
 * 暗部只留很少的环境，免得反射到暗墙时变成纯黑。
 * 漫反射间接线如果直接打到灯或窗户，不再加发光；直接光只走阴影射线。
 * 陶瓷、石材、墙和地面保留 Blinn–Phong 的漫反射与高光。
 * 曝光、泛光和降噪在 image.js。网格、BVH 和茶壶在 mesh.js。页面仍从这里引入。
 */

import {
  applyBloom,
  chooseExposure,
  clamp01,
  denoise,
  exposureForKey,
  logAverage,
  tonemap,
} from "./image.js";
import { buildBVH, buildTeapot, hitMesh, parseOBJ, TEAPOT_SHAPE, teapotCurves, teapotToOBJ } from "./mesh.js";

export {
  applyBloom,
  buildBVH,
  buildTeapot,
  chooseExposure,
  denoise,
  exposureForKey,
  hitMesh,
  logAverage,
  parseOBJ,
  TEAPOT_SHAPE,
  teapotCurves,
  teapotToOBJ,
  tonemap,
};

// 水晶进入空气时的折射率差。±0.05 在轮廓上分得开，球心仍是同一条光路。
const DISPERSION_SHIFTS = [-0.05, 0, 0.05];

// 一条光线对像素最多还能贡献多少，低于这个比例就不再往下追。
// 每反射或折射一次，后面的光都要先乘上这一次的系数。墙面的反射只有 1% 左右，
// 反射里再看到的反射就只剩万分之一，追它要多打一条光线和三条阴影射线，画面上却看不出来。
// 取千分之一：被丢掉的那一支就算正好看见灯（亮度 7.5），到像素上也不到 0.0075。
// 和不截断相比，屏幕上最多差 4、5 级（满级 255），而且只有零星几个像素；每次采样快到原来的 2.5 倍。
// 取到千分之四还能再快两成，但金球旁边会有一小片差到十几级，所以没有取那么大。
const RAY_CUTOFF = 0.001;

/**
 * 画面里能被点中的东西。下标就是写进物体编号缓冲的数，0 留给没打中。
 * editable 为真的可以在页面上换材质。球按位置起名，不按材质起名：金球换成玻璃以后还叫金球就不对了。
 */
export const OBJECTS = [
  { key: "none", label: "", editable: false },
  { key: "teapot", label: "主体", editable: true },
  { key: "crystal", label: "左侧大球", editable: true },
  { key: "ruby", label: "前方小球", editable: true },
  { key: "gold", label: "右侧球", editable: true },
  { key: "pedestal", label: "石座", editable: true },
  { key: "floor", label: "地砖", editable: false },
  { key: "wall", label: "墙", editable: false },
  { key: "window", label: "窗", editable: false },
  { key: "frame", label: "窗框", editable: false },
  { key: "mirror", label: "立镜", editable: false },
  { key: "wallmirror", label: "墙上的镜子", editable: false },
  { key: "lamp", label: "灯", editable: false },
];

const OBJECT_INDEX = {};
for (let i = 0; i < OBJECTS.length; i++) OBJECT_INDEX[OBJECTS[i].key] = i;

/**
 * 页面上可选的材质预设。kind 决定走哪条着色分支：opaque 是 Blinn–Phong，metal 是 Schlick 反射，glass 是折射。
 * color 是线性 RGB，roughness 和 ior 是这个预设的粗糙度或折射率。这三项只给页面上的控件当初始值，着色用的数值在 presetMaterial 里。
 */
export const MATERIAL_PRESETS = [
  { key: "clay", label: "紫砂陶", kind: "opaque", color: [0.36, 0.16, 0.11], roughness: 0.38 },
  { key: "glaze", label: "釉面瓷", kind: "opaque", color: [0.78, 0.8, 0.78], roughness: 0.05 },
  { key: "stone", label: "石材", kind: "opaque", color: [0.45, 0.42, 0.37], roughness: 0.55 },
  { key: "gold", label: "黄金", kind: "metal", color: [1, 0.72, 0.28], roughness: 0.07 },
  { key: "silver", label: "镜面银", kind: "metal", color: [0.97, 0.97, 0.96], roughness: 0.015 },
  { key: "copper", label: "磨砂铜", kind: "metal", color: [0.95, 0.55, 0.38], roughness: 0.3 },
  { key: "crystal", label: "水晶", kind: "glass", color: [0.97, 0.98, 0.99], ior: 1.52 },
  { key: "ruby", label: "红宝石", kind: "glass", color: [0.95, 0.05, 0.09], ior: 1.76 },
  { key: "jade", label: "翡翠", kind: "glass", color: [0.25, 0.9, 0.47], ior: 1.62 },
];

/** 开场时每个可换材质的物体用哪个预设。 */
export const DEFAULT_MATERIALS = {
  teapot: "clay",
  crystal: "crystal",
  ruby: "ruby",
  gold: "gold",
  pedestal: "stone",
};

/**
 * 页面交给追踪器的场景状态。每个任务都带一份，worker 不自己记状态，旧任务和新任务不会串。
 * rev 每改一次加一，追踪器看到没变就不重新套用。
 * model 是 "scan"、"procedural" 或 "bunny"。spin 是主体绕石座竖直轴转过的弧度。time 是天色，0 黄昏，1 深夜。
 * materials 里只放改过的物体：{ preset, color, roughness, ior }，后三项可以没有。
 * shape 只对曲线生成的壶有用：{ spout, handle, detail }，是改过的 Bézier 控制点和细分疏密，没改过就是 null。
 * @returns {{rev:number,model:string,spin:number,time:number,materials:object,shape:object|null}}
 */
export function defaultSceneState() {
  return { rev: 0, model: "scan", spin: 0, time: 0, materials: {}, shape: null };
}

/**
 * 主体摆在石座上用的那组数：石座轴线和顶面的位置、缩放、绕竖直轴转过的角度（含转盘）。
 * 页面拿它把曲线生成的壶的控制点从壶自己的坐标系换到世界里画出来，拖动时再换回去。
 * 壶自己的点 (x, y, z) 到世界：先绕 Y 轴转 angle，再乘 scale，再平移到 origin。
 * @param {number} [spin=0] 转盘角度
 * @returns {{origin:number[],scale:number,angle:number}}
 */
export function modelFrame(spin = 0) {
  return { origin: [PIVOT_X, PED_Y, PIVOT_Z], scale: MODEL_SCALE, angle: MODEL_TURN + spin };
}


/**
 * 默认取景。目标在静物中心附近，俯仰和距离同时看见窗、壶和三颗球。
 * theta 是绕竖直轴的水平角，phi 是从正上方量下来的极角，fov 是垂直视场角，单位是度。
 * 光圈 0 表示针孔。
 * @returns {{target:number[],theta:number,phi:number,dist:number,fov:number,aperture:number}}
 */
export function defaultView() {
  return {
    target: [0.02, 0.46, -0.02],
    theta: 0.16,
    phi: 1.43,
    dist: 3.2,
    fov: 28,
    aperture: 0,
  };
}

/**
 * 把轨道取景换成相机。眼睛放在以 target 为球心的球面上。
 * focus 等于视线距离，薄透镜的焦平面就落在这组静物上。
 * @param {{target:number[],theta:number,phi:number,dist:number,fov:number,aperture:number}} view
 * @returns {{eye:number[],target:number[],fov:number,aperture:number,focus:number}}
 */
export function viewToCamera(view) {
  const { target, theta, phi, dist, fov, aperture } = view;
  const st = Math.sin(phi);
  const eye = [
    target[0] + dist * st * Math.sin(theta),
    target[1] + dist * Math.cos(phi),
    target[2] + dist * st * Math.cos(theta),
  ];
  return {
    eye,
    target: target.slice(),
    fov,
    aperture: aperture || 0,
    focus: dist,
  };
}

/**
 * 建好夜窗场景，返回这块画面专用的追踪器。
 * 两份命中记录和 Halton 状态都关在闭包里。一个 worker 一次只算一块，不能让两次追踪共用一份采样状态。
 * @param {string|null} objText teapot.obj 全文。读失败时传 null，改用程序生成的壶
 * @returns {{traceTile:Function,traceGuides:Function,probe:Function,stats:object}}
 */
export function createTracer(objText) {
  const scene = buildScene(objText);
  const hitA = makeHit();
  const hitB = makeHit();
  // 每个追踪器自己的低差异序列。不能放在模块顶上，否则同一线程里两次追踪会互相改采样。
  const qmc = { on: false, light: 0, u: new Float64Array(10) };
  let appliedRev = null;

  /**
   * 把任务带来的场景状态套到这份场景上：选模型、给物体换材质、记下转盘角度和天色。
   * 没带状态（静帧工具、自检）就按开场来，材质用建场景时的那几份，出图和以前逐数值相同。
   * rev 没变就直接返回。同一帧里几十块任务带的是同一份状态，不必每块重套一遍。
   * @param {object|undefined} state 见 defaultSceneState
   */
  function useScene(state) {
    if (state && state.rev === appliedRev) return;
    appliedRev = state ? state.rev : null;
    const s = state || DEFAULT_SCENE;
    if (s.model === "procedural") {
      // 曲线生成的壶：控制点或细分变了就重新生成网格、重建 BVH。五千来个三角形，拖控制点时每一帧重建也来得及。
      const key = s.shape ? JSON.stringify(s.shape) : "";
      if (key !== scene.shapeKey || !scene.models.procedural) {
        addModel(scene, "procedural", null, s.shape);
        scene.shapeKey = key;
        scene.model = "";
      }
    }
    selectModel(scene, s.model || "scan");
    for (const key in DEFAULT_MATERIALS) {
      const spec = s.materials && s.materials[key];
      setSlot(scene, key, spec ? materialFromSpec(spec, DEFAULT_MATERIALS[key]) : scene.defaults[key]);
    }
    scene.spin = s.spin || 0;
    scene.spinCos = Math.cos(scene.spin);
    scene.spinSin = Math.sin(scene.spin);
    scene.time = clamp01(s.time || 0);
  }

  /**
   * 追踪一块像素，返回线性 RGB，长度是 w*h*3。
   * preview 不抖动、不用光圈、不算间接光，阴影打向灯心。
   * sample 才做 Halton 抖动、软阴影、粗糙反射和一次间接光。
   * fast 把反射压到最多 2 层并关掉色散和间接光。三盏灯仍然都算，避免松手后窗户光突然出现。
   * 法线、材质、深度三种检查图只做一次求交，不着色。法线会翻到朝向相机的一侧再映射到 0–1。
   * @param {object} job 像素范围、整图尺寸、相机、settings、kind、sampleIndex
   * @returns {Float32Array}
   */
  function traceTile(job) {
    const { x, y, w, h, imageW, imageH, kind, sampleIndex } = job;
    let settings = job.settings;
    useScene(settings.scene);
    if (settings.fast) {
      settings = {
        ...settings,
        maxDepth: Math.min(settings.maxDepth, 2),
        dispersion: false,
        indirect: 0,
      };
    }
    const cam = cameraFromJob(job);
    const out = new Float32Array(w * h * 3);
    const mode = settings.mode || "color";
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const px = x + i;
        const py = y + j;
        const rng = mulberry32(hashSeed(px, py, sampleIndex || 0, kind === "preview" ? 1 : 2));
        if (kind !== "preview") armQmc(sampleIndex || 0, px, py, qmc);
        else qmc.on = false;
        let jitterX = 0;
        let jitterY = 0;
        if (qmc.on) {
          jitterX = qmc.u[0] - 0.5;
          jitterY = qmc.u[1] - 0.5;
        }
        const ray = cameraRay(px, py, imageW, imageH, cam, kind === "preview" ? 0 : cam.aperture, rng, jitterX, jitterY);
        let r = 0;
        let g = 0;
        let b = 0;
        if (mode === "color") {
          const c = trace(ray, 0, null, kind, rng, settings, false, hitA, false);
          r = c[0];
          g = c[1];
          b = c[2];
        } else {
          const ok = hitScene(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, 1e-4, 1e9, hitA);
          if (!ok) {
            r = g = b = mode === "depth" ? 0 : 0.02;
          } else if (mode === "normal") {
            let nx = hitA.nx;
            let ny = hitA.ny;
            let nz = hitA.nz;
            if (nx * ray.dx + ny * ray.dy + nz * ray.dz > 0) {
              nx = -nx;
              ny = -ny;
              nz = -nz;
            }
            r = nx * 0.5 + 0.5;
            g = ny * 0.5 + 0.5;
            b = nz * 0.5 + 0.5;
          } else if (mode === "albedo") {
            const a = albedoOf(hitA, settings);
            r = a[0];
            g = a[1];
            b = a[2];
          } else {
            const t = Math.min(1, hitA.t / 5.5);
            r = 0.08 + 0.9 * t;
            g = 0.07 + 0.45 * t;
            b = 0.05 + 0.18 * (1 - t);
          }
        }
        const o = (j * w + i) * 3;
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = b;
      }
    }
    return out;
  }

  /**
   * 从画面中心打一条针孔射线，返回命中距离。
   * 页面的焦点跟轨道距离走，不调用它。留着是为了以后把焦点改成「画面中心那一点」。
   * @param {object} job
   * @returns {number}
   */
  function probe(job) {
    useScene(job.settings && job.settings.scene);
    const cam = cameraFromJob(job);
    const ray = cameraRay(job.imageW * 0.5, job.imageH * 0.5, job.imageW, job.imageH, cam, 0, null, 0, 0);
    const ok = hitScene(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, 1e-4, 1e9, hitA);
    return ok ? hitA.t : job.focus || 2.5;
  }

  /**
   * 拾取。从相机穿过像素 (px, py) 的中心打一条针孔射线，返回它最先打到的物体。
   * 这就是一条主射线，和成图用的是同一个 cameraRay 和 hitScene，所以点中的一定是画面上看到的那个。
   * @param {object} job 相机参数，加上 px、py、imageW、imageH
   * @returns {{hit:boolean,key:string,t?:number,point?:number[]}} key 对应 OBJECTS 里的一项
   */
  function pick(job) {
    useScene(job.settings && job.settings.scene);
    const cam = cameraFromJob(job);
    const ray = cameraRay(job.px, job.py, job.imageW, job.imageH, cam, 0, null, 0, 0);
    const ok = hitScene(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, 1e-4, 1e9, hitA);
    if (!ok) return { hit: false, key: "none" };
    return {
      hit: true,
      key: OBJECTS[objectId(hitA)].key,
      t: hitA.t,
      point: [hitA.px, hitA.py, hitA.pz],
    };
  }

  /**
   * Whitted 积分器。沿这条射线找到最近的表面，再按材质决定反射、折射和直接光。
   *
   * 玻璃用精确菲涅尔把能量分成反射和折射。折射方向由 Snell 定律给出，超过临界角就只留反射。
   * 水晶在从空气进入的那一次，用三条固定折射率各追一个颜色通道；已经拆过，或是从玻璃里出来，就不再拆。
   * 人在吸收介质里时，整段路程乘 Beer–Lambert：exp(−σ t)。
   *
   * 金属只留大约 6% 反照率的环境，再加上 Schlick 反射。不加 Blinn，否则灯既被反射线看见，又被高光加一次。
   * 陶瓷、石材、墙和地面保留环境、Lambert 漫反射和 Blinn 高光。半角向量是 H = normalize(L − D)：
   * D 从相机指向表面，视线是 −D，所以 L + V = L − D。然后再按缩小过的菲涅尔混进一条镜面反射。
   *
   * 间接光只在深度 0、非预览、非导体上追一条。方向按余弦加权取样。
   * missLight 为真时，这条线直接看见灯或窗户就返回黑色，直接光只走阴影射线。
   *
   * 递归除了受层数限制，还按贡献截断：weight 记着这条光线到像素上最多还剩几成，见 RAY_CUTOFF。
   *
   * 递归会改写同一份 rec。往下追之前，交点、法线和材质已经抄进局部变量。
   *
   * @param {{ox:number,oy:number,oz:number,dx:number,dy:number,dz:number}} ray 原点与单位方向
   * @param {number} depth 主射线是 0。大于 settings.maxDepth 时返回黑色
   * @param {number[]|null} medium 当前介质的吸收系数，空气中为 null
   * @param {string} kind "preview" 或 "sample"
   * @param {Function} rng 属于这一个像素、这一次采样
   * @param {object} settings 反射率、层数、间接光、色散、软阴影、fast
   * @param {boolean} splitUsed 这条路径已经为色散拆过一次
   * @param {object} rec 可复用的命中记录
   * @param {boolean} missLight 为真时，直接看见发光体返回黑色
   * @param {number} [weight=1] 这条光线算出来的颜色，到像素上最多还剩几成。主射线是 1，
   *   每往下追一层就乘上那一层的反射或透射系数，乘到 RAY_CUTOFF 以下的那一支不再追
   * @returns {number[]} 线性 RGB
   */
  function trace(ray, depth, medium, kind, rng, settings, splitUsed, rec, missLight, weight = 1) {
    if (depth > settings.maxDepth) return [0, 0, 0];
    const ok = hitScene(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, 1e-4, 1e9, rec);
    if (!ok) {
      if (medium) return [0, 0, 0];
      return skyColor(ray.dx, ray.dy, ray.dz, scene.time);
    }

    let br = 1;
    let bg = 1;
    let bb = 1;
    if (medium) {
      br = Math.exp(-medium[0] * rec.t);
      bg = Math.exp(-medium[1] * rec.t);
      bb = Math.exp(-medium[2] * rec.t);
    }

    if (rec.role === "back") {
      const win = windowView(rec.px, rec.py, scene.time);
      if (win) {
        // 漫反射间接线直接看见窗户时，这份光已经由阴影射线算过。
        if (missLight) return [0, 0, 0];
        return [win[0] * br, win[1] * bg, win[2] * bb];
      }
    }
    if (rec.emissive) {
      if (missLight) return [0, 0, 0];
      const e = emissionOf(rec, scene.time);
      return [e[0] * br, e[1] * bg, e[2] * bb];
    }

    let nx = rec.nx;
    let ny = rec.ny;
    let nz = rec.nz;
    const ndotd = nx * ray.dx + ny * ray.dy + nz * ray.dz;
    if (ndotd > 0) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    const ndotv = clamp01(-(nx * ray.dx + ny * ray.dy + nz * ray.dz));
    const px = rec.px;
    const py = rec.py;
    const pz = rec.pz;
    let mat = rec.mat;
    if (rec.role === "left" && mirrorInterior(py, pz)) mat = scene.mirror;

    if (mat.kind === "glass") {
      const ior = mat.ior;
      const outside = !medium;
      const etaI = outside ? 1 : mat.ior;
      const etaT = outside ? mat.ior : 1;
      const F = fresnel(ndotv, etaI, etaT) * settings.reflectivity;
      const Fr = clamp01(F);
      const Ft = 1 - Fr;
      const rd = reflectDir(ray.dx, ray.dy, ray.dz, nx, ny, nz);
      const ro = offset(px, py, pz, nx, ny, nz, 1);
      const reflectRay = { ox: ro[0], oy: ro[1], oz: ro[2], dx: rd[0], dy: rd[1], dz: rd[2] };
      const rc = Fr * weight > RAY_CUTOFF && depth < settings.maxDepth
        ? trace(reflectRay, depth + 1, medium, kind, rng, settings, splitUsed, rec, false, weight * Fr)
        : [0, 0, 0];

      if (mat.disperse && settings.dispersion && !splitUsed && outside) {
        const shifts = DISPERSION_SHIFTS;
        const out = [0, 0, 0];
        for (let c = 0; c < 3; c++) {
          const refr = refractDir(ray.dx, ray.dy, ray.dz, nx, ny, nz, 1, ior + shifts[c]);
          let tc = 0;
          if (refr && Ft * weight > RAY_CUTOFF) {
            const to = offset(px, py, pz, nx, ny, nz, -1);
            const next = mat.absorption;
            const col = trace(
              { ox: to[0], oy: to[1], oz: to[2], dx: refr[0], dy: refr[1], dz: refr[2] },
              depth + 1,
              next,
              kind,
              rng,
              settings,
              true,
              rec,
              false,
              weight * Ft
            );
            tc = col[c];
          } else {
            tc = rc[c];
          }
          out[c] = (Fr * rc[c] + Ft * tc) * (c === 0 ? br : c === 1 ? bg : bb);
        }
        return out;
      }

      let tc = [0, 0, 0];
      const refr = refractDir(ray.dx, ray.dy, ray.dz, nx, ny, nz, etaI, etaT);
      if (refr && Ft * weight > RAY_CUTOFF && depth < settings.maxDepth) {
        const to = offset(px, py, pz, nx, ny, nz, -1);
        const nextMed = outside ? mat.absorption : null;
        tc = trace(
          { ox: to[0], oy: to[1], oz: to[2], dx: refr[0], dy: refr[1], dz: refr[2] },
          depth + 1,
          nextMed,
          kind,
          rng,
          settings,
          splitUsed,
          rec,
          false,
          weight * Ft
        );
      } else if (!refr) {
        return [rc[0] * br, rc[1] * bg, rc[2] * bb];
      }
      return [
        (Fr * rc[0] + Ft * tc[0]) * br,
        (Fr * rc[1] + Ft * tc[1]) * bg,
        (Fr * rc[2] + Ft * tc[2]) * bb,
      ];
    }

    const albedo = albedoOf(rec, settings);
    let lr = 0;
    let lg = 0;
    let lb = 0;
    const metal = mat.metal;

    if (metal) {
      // 大约反照率的 6%。比反射小一个量级，只把死黑抬成暗金或暗银。
      const amb = 0.06;
      lr = albedo[0] * amb;
      lg = albedo[1] * amb;
      lb = albedo[2] * amb;
    } else {
      lr = albedo[0] * mat.ka * 0.45;
      lg = albedo[1] * mat.ka * 0.5;
      lb = albedo[2] * mat.ka * 0.7;
    }

    // 快预览已经砍了分辨率、反射层数、色散和间接光。灯如果只留吊灯，松手后窗户光会突然出现。
    const lightLimit = scene.lights.length;
    for (let li = 0; li < lightLimit; li++) {
      const light = scene.lights[li];
      const sample = sampleLight(light, kind, rng, settings, qmc, scene.time);
      const lx = sample.x - px;
      const ly = sample.y - py;
      const lz = sample.z - pz;
      const dist2 = lx * lx + ly * ly + lz * lz;
      const dist = Math.sqrt(dist2);
      if (dist < 1e-4) continue;
      const inv = 1 / dist;
      const Lx = lx * inv;
      const Ly = ly * inv;
      const Lz = lz * inv;
      const ndotl = nx * Lx + ny * Ly + nz * Lz;
      if (ndotl <= 0) continue;
      const lcos = -(sample.nx * Lx + sample.ny * Ly + sample.nz * Lz);
      if (lcos <= 0) continue;
      const basis = shadowBasis(nx, ny, nz, rec);
      const shadowOrigin = offset(px, py, pz, basis.nx, basis.ny, basis.nz, 1, basis.bias);
      const vis = shadow(shadowOrigin[0], shadowOrigin[1], shadowOrigin[2], Lx, Ly, Lz, dist, hitB);
      if (vis[0] + vis[1] + vis[2] <= 0) continue;
      const geom = (ndotl * lcos * sample.area) / (dist2 + 0.12);
      let er = sample.er * geom;
      let eg = sample.eg * geom;
      let eb = sample.eb * geom;
      const cap = 6;
      er = Math.min(er, cap);
      eg = Math.min(eg, cap);
      eb = Math.min(eb, cap);
      if (!metal && mat.kd > 0) {
        lr += albedo[0] * mat.kd * er * vis[0];
        lg += albedo[1] * mat.kd * eg * vis[1];
        lb += albedo[2] * mat.kd * eb * vis[2];
      }
      if (!metal && mat.ks > 0) {
        const Hx = Lx - ray.dx;
        const Hy = Ly - ray.dy;
        const Hz = Lz - ray.dz;
        const hl = Math.hypot(Hx, Hy, Hz) || 1;
        const ndoth = Math.max(0, (nx * Hx + ny * Hy + nz * Hz) / hl);
        const spec = Math.pow(ndoth, mat.shininess) * mat.ks;
        lr += spec * er * vis[0];
        lg += spec * eg * vis[1];
        lb += spec * eb * vis[2];
      }
    }

    let kr = 0;
    let fr = 0;
    let fg = 0;
    let fb = 0;
    if (metal) {
      const m = (1 - ndotv) ** 5;
      fr = albedo[0] + (1 - albedo[0]) * m;
      fg = albedo[1] + (1 - albedo[1]) * m;
      fb = albedo[2] + (1 - albedo[2]) * m;
      kr = settings.reflectivity;
    } else {
      kr = fresnel(ndotv, 1, 1.5) * settings.reflectivity * mat.reflect;
    }

    if (kr * weight > RAY_CUTOFF && depth < settings.maxDepth) {
      let rdx = ray.dx - 2 * (ray.dx * nx + ray.dy * ny + ray.dz * nz) * nx;
      let rdy = ray.dy - 2 * (ray.dx * nx + ray.dy * ny + ray.dz * nz) * ny;
      let rdz = ray.dz - 2 * (ray.dx * nx + ray.dy * ny + ray.dz * nz) * nz;
      if (kind !== "preview" && !settings.fast && mat.roughness > 0.02) {
        const u1 = qmc.on ? (qmc.u[8] + depth * 0.173) % 1 : rng();
        const u2 = qmc.on ? (qmc.u[9] + depth * 0.291) % 1 : rng();
        const g = sampleGGXReflection(nx, ny, nz, -ray.dx, -ray.dy, -ray.dz, mat.roughness * mat.roughness, u1, u2);
        if (g) {
          rdx = g[0];
          rdy = g[1];
          rdz = g[2];
        } else {
          const rx0 = reflectDir(ray.dx, ray.dy, ray.dz, nx, ny, nz);
          rdx = rx0[0];
          rdy = rx0[1];
          rdz = rx0[2];
        }
      } else {
        const rl = Math.hypot(rdx, rdy, rdz) || 1;
        rdx /= rl;
        rdy /= rl;
        rdz /= rl;
      }
      const ro = offset(px, py, pz, nx, ny, nz, 1);
      const rc = trace(
        { ox: ro[0], oy: ro[1], oz: ro[2], dx: rdx, dy: rdy, dz: rdz },
        depth + 1,
        null,
        kind,
        rng,
        settings,
        splitUsed,
        rec,
        false,
        weight * kr
      );
      if (metal) {
        lr += rc[0] * fr * kr;
        lg += rc[1] * fg * kr;
        lb += rc[2] * fb * kr;
      } else {
        lr = lr * (1 - kr) + rc[0] * kr;
        lg = lg * (1 - kr) + rc[1] * kr;
        lb = lb * (1 - kr) + rc[2] * kr;
      }
    }

    if (
      kind !== "preview" &&
      settings.indirect > 0 &&
      depth === 0 &&
      !metal &&
      mat.kd > 0
    ) {
      const dir = cosineDir(nx, ny, nz, rng);
      const ro = offset(px, py, pz, nx, ny, nz, 1);
      const ic = trace(
        { ox: ro[0], oy: ro[1], oz: ro[2], dx: dir[0], dy: dir[1], dz: dir[2] },
        depth + 1,
        null,
        kind,
        rng,
        settings,
        splitUsed,
        rec,
        true,
        // 间接光最后要乘反照率、kd 和间接光系数，这条线往下的反射按这个比例算还值不值得追。
        weight * settings.indirect * mat.kd * Math.max(albedo[0], albedo[1], albedo[2])
      );
      const cap = 3.5;
      lr += albedo[0] * mat.kd * Math.min(ic[0], cap) * settings.indirect;
      lg += albedo[1] * mat.kd * Math.min(ic[1], cap) * settings.indirect;
      lb += albedo[2] * mat.kd * Math.min(ic[2], cap) * settings.indirect;
    }

    return [lr * br, lg * bg, lb * bb];
  }

  /**
   * 阴影射线。从表面上一点沿直线走向灯上的采样点，看中间有没有挡住。
   * 不透明物体把可见度变成 0。玻璃不改变方向，只按玻璃内部的路程做 Beer–Lambert，所以红宝石的影子是红的。
   * 这不是焦散：焦散要光线弯折后再聚起来，这里的阴影射线是直的。
   * 打进窗户开口就当作没被墙挡住。发光片本身跳过。最多穿 8 次，避免重叠几何把循环跑死。
   * @param {number} maxT 到灯采样点的距离，更远的交点不算遮挡
   * @param {object} rec 与着色分开的命中记录
   * @returns {number[]} 三通道可见度，1 表示这盏灯完全看见
   */
  function shadow(ox, oy, oz, dx, dy, dz, maxT, rec) {
    let tMin = 0.002;
    const vis = [1, 1, 1];
    for (let guard = 0; guard < 8; guard++) {
      const ok = hitScene(ox, oy, oz, dx, dy, dz, tMin, maxT - 0.002, rec);
      if (!ok) return vis;
      if (rec.role === "back") {
        if (windowView(rec.px, rec.py)) return vis;
        return [0, 0, 0];
      }
      if (rec.emissive) {
        tMin = rec.t + 0.003;
        continue;
      }
      if (rec.mat.kind === "glass") {
        const enter = rec.t;
        const abs = rec.mat.absorption;
        const ok2 = hitScene(ox, oy, oz, dx, dy, dz, enter + 0.003, maxT - 0.002, rec);
        if (!ok2) {
          const dist = Math.max(0, maxT - enter);
          vis[0] *= Math.exp(-abs[0] * dist);
          vis[1] *= Math.exp(-abs[1] * dist);
          vis[2] *= Math.exp(-abs[2] * dist);
          return vis;
        }
        const dist = Math.max(0, rec.t - enter);
        vis[0] *= Math.exp(-abs[0] * dist);
        vis[1] *= Math.exp(-abs[1] * dist);
        vis[2] *= Math.exp(-abs[2] * dist);
        tMin = rec.t + 0.003;
        continue;
      }
      return [0, 0, 0];
    }
    return vis;
  }

  /**
   * 射线与整个场景求交，把最近的一次写进 rec。
   * 平面用 t = (w − N·O) / (N·D)，并且只接受从正面打来的射线，围墙的法线朝房间里面。
   * 球体解 t² + 2(OC·D)t + (OC·OC − r²) = 0，方向必须是单位向量，取最近的正根。
   * 圆柱、盒子、四边形和茶壶网格分别交给后面的函数。网格若更近，会盖掉前面写下的 rec。
   * @param {number} tMin 近处忽略。主射线用 1e-4，配合原点偏移躲开自交
   * @param {number} tMax 远处忽略，调用中会收成当前最近的 t
   * @param {object} rec 输出。字段有 t、交点、着色法线、几何法线、材质、role、prim
   * @returns {boolean}
   */
  function hitScene(ox, oy, oz, dx, dy, dz, tMin, tMax, rec) {
    let best = tMax;
    let any = false;
    const planes = scene.planes;
    for (let i = 0; i < planes.length; i++) {
      const p = planes[i];
      const denom = p.nx * dx + p.ny * dy + p.nz * dz;
      if (denom > -1e-7) continue;
      const t = (p.w - (p.nx * ox + p.ny * oy + p.nz * oz)) / denom;
      if (t > tMin && t < best) {
        best = t;
        any = true;
        rec.t = t;
        rec.px = ox + dx * t;
        rec.py = oy + dy * t;
        rec.pz = oz + dz * t;
        rec.nx = p.nx;
        rec.ny = p.ny;
        rec.nz = p.nz;
        rec.mat = p.mat;
        rec.role = p.role;
        rec.emissive = false;
        rec.prim = "plane";
      }
    }
    const spheres = scene.spheres;
    for (let i = 0; i < spheres.length; i++) {
      const s = spheres[i];
      const ocx = ox - s.x;
      const ocy = oy - s.y;
      const ocz = oz - s.z;
      const b = ocx * dx + ocy * dy + ocz * dz;
      const c = ocx * ocx + ocy * ocy + ocz * ocz - s.r * s.r;
      const disc = b * b - c;
      if (disc < 0) continue;
      const sdisc = Math.sqrt(disc);
      let t = -b - sdisc;
      if (t <= tMin) t = -b + sdisc;
      if (t > tMin && t < best) {
        best = t;
        any = true;
        rec.t = t;
        rec.px = ox + dx * t;
        rec.py = oy + dy * t;
        rec.pz = oz + dz * t;
        rec.nx = (rec.px - s.x) / s.r;
        rec.ny = (rec.py - s.y) / s.r;
        rec.nz = (rec.pz - s.z) / s.r;
        rec.mat = s.mat;
        rec.role = s.role;
        rec.emissive = false;
        rec.prim = "sphere";
      }
    }
    const cylinders = scene.cylinders;
    for (let i = 0; i < cylinders.length; i++) {
      if (hitCylinder(cylinders[i], ox, oy, oz, dx, dy, dz, tMin, best, rec)) {
        best = rec.t;
        any = true;
      }
    }
    // 四根窗框贴着后墙围成一圈。先测它们合起来的那个盒子，打不到就四根都不用测。
    // 大多数光线（射向灯的阴影射线、地面和球上的反射）根本不往窗那边去。
    if (hitsBounds(scene.boxBounds, ox, oy, oz, dx, dy, dz, tMin, best)) {
      const boxes = scene.boxes;
      for (let i = 0; i < boxes.length; i++) {
        if (hitBox(boxes[i], ox, oy, oz, dx, dy, dz, tMin, best, rec)) {
          best = rec.t;
          any = true;
        }
      }
    }
    const quads = scene.quads;
    for (let i = 0; i < quads.length; i++) {
      if (hitQuad(quads[i], ox, oy, oz, dx, dy, dz, tMin, best, rec)) {
        best = rec.t;
        any = true;
      }
    }
    if (!scene.spin) {
      if (hitMesh(scene.mesh, ox, oy, oz, dx, dy, dz, tMin, best, rec)) any = true;
      return any;
    }
    // 转盘。主体绕石座的竖直轴转了 spin，网格和 BVH 都不动，改成把射线反着转到主体自己的坐标系里去求交。
    // 旋转不改变长度，所以 t 在两个坐标系里是同一个数。交点用世界里的射线重算，法线再正着转回来。
    const c = scene.spinCos;
    const s = scene.spinSin;
    const lx = ox - PIVOT_X;
    const lz = oz - PIVOT_Z;
    const lox = PIVOT_X + lx * c - lz * s;
    const loz = PIVOT_Z + lx * s + lz * c;
    const ldx = dx * c - dz * s;
    const ldz = dx * s + dz * c;
    if (hitMesh(scene.mesh, lox, oy, loz, ldx, dy, ldz, tMin, best, rec)) {
      any = true;
      rec.px = ox + dx * rec.t;
      rec.py = oy + dy * rec.t;
      rec.pz = oz + dz * rec.t;
      const nx = rec.nx;
      const nz = rec.nz;
      rec.nx = nx * c + nz * s;
      rec.nz = -nx * s + nz * c;
      const gx = rec.gnx;
      const gz = rec.gnz;
      rec.gnx = gx * c + gz * s;
      rec.gnz = -gx * s + gz * c;
    }
    return any;
  }

  /**
   * 为降噪写引导缓冲。每个像素 8 个数：反照率、朝向相机的法线、距离、是否光滑。
   * 玻璃和金属标成光滑。降噪时这些像素原样保留，也不借给邻居，折射像和倒影不会被抹平。
   * 这里一律用针孔，和光圈无关。光圈拉开后，降噪侧会放宽法线和深度的门槛。
   * ids 给了就顺手写下每个像素打到的是 OBJECTS 里的第几个。页面用它给选中的物体描边，不必再追一遍。
   * @param {object} job
   * @param {Uint8Array} [ids] 长度 w*h，没打中的像素保持 0
   * @returns {Float32Array}
   */
  function traceGuides(job, ids) {
    const { x, y, w, h, imageW, imageH } = job;
    useScene(job.settings && job.settings.scene);
    const cam = cameraFromJob(job);
    const out = new Float32Array(w * h * 8);
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const px = x + i;
        const py = y + j;
        const ray = cameraRay(px, py, imageW, imageH, cam, 0, null, 0, 0);
        const o = (j * w + i) * 8;
        const ok = hitScene(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, 1e-4, 1e9, hitA);
        if (!ok) {
          out[o + 6] = 80;
          continue;
        }
        if (ids) ids[j * w + i] = objectId(hitA);
        let nx = hitA.nx;
        let ny = hitA.ny;
        let nz = hitA.nz;
        if (nx * ray.dx + ny * ray.dy + nz * ray.dz > 0) {
          nx = -nx;
          ny = -ny;
          nz = -nz;
        }
        let ar = 0.5;
        let ag = 0.5;
        let ab = 0.5;
        if (hitA.role === "back" && windowView(hitA.px, hitA.py)) {
          ar = 0.72;
          ag = 0.78;
          ab = 0.92;
        } else if (hitA.mat && hitA.mat.kind === "glass") {
          // 玻璃没有反照率，给一个大致的颜色，只为了让降噪认得出这是另一种表面。
          const tint = hitA.mat.tint;
          ar = tint ? tint[0] : hitA.mat.disperse ? 0.78 : 0.62;
          ag = tint ? tint[1] : hitA.mat.disperse ? 0.86 : 0.1;
          ab = tint ? tint[2] : hitA.mat.disperse ? 0.94 : 0.1;
        } else {
          const albedo = albedoOf(hitA, job.settings || { reflectivity: 1 });
          ar = albedo[0];
          ag = albedo[1];
          ab = albedo[2];
        }
        out[o] = ar;
        out[o + 1] = ag;
        out[o + 2] = ab;
        out[o + 3] = nx;
        out[o + 4] = ny;
        out[o + 5] = nz;
        out[o + 6] = hitA.t;
        const mirror = hitA.role === "left" && mirrorInterior(hitA.py, hitA.pz);
        const shiny = (hitA.mat && (hitA.mat.kind === "glass" || hitA.mat.metal)) || mirror;
        out[o + 7] = shiny ? 1 : 0;
      }
    }
    return out;
  }

  return {
    traceTile,
    traceGuides,
    probe,
    pick,
    /** 这个名字的模型是否已经建好 BVH。 */
    hasModel: (name) => !!scene.models[name],
    /** 再装一个 OBJ 模型，摆到石座上并建 BVH。三角形太少（解析失败）时返回 false。 */
    addModel: (name, text) => addModel(scene, name, text),
    stats: scene.stats,
  };
}

/**
 * 不打开页面也能核对的不变量：菲涅尔正入射、全内反射、OBJ 拆面、缺法线、壶钮注释、曝光、泛光、降噪、取样，
 * 以及拾取、转盘、天色和材质。
 * 返回中文原因数组。空数组表示通过。出静帧前会先跑它。
 * @returns {string[]}
 */
export function selfTest() {
  const errors = [];
  const f0 = fresnel(1, 1, 1.5);
  if (Math.abs(f0 - 0.04) > 0.004) errors.push("fresnel 正入射应为 0.04，得到 " + f0.toFixed(4));
  // 从玻璃内部水平擦过法线朝外的情形另测：法线 +Z，射线几乎平行表面
  const grazing = refractDir(1, 0, 0.1, 0, 0, -1, 1.5, 1);
  if (grazing) {
    const len = Math.hypot(grazing[0], grazing[1], grazing[2]);
    if (!Number.isFinite(len)) errors.push("折射结果不是有限数");
  }
  // 入射角很大、从玻璃到空气，应全内反射。归一化一下再测。
  const dx = 0.95;
  const dz = -Math.sqrt(1 - dx * dx);
  const tir2 = refractDir(dx, 0, dz, 0, 0, 1, 1.5, 1);
  if (tir2 !== null) errors.push("掠射从玻璃射出时应全内反射");
  const straight = refractDir(0, 0, -1, 0, 0, 1, 1, 1.5);
  if (!straight || straight[2] > -0.99) errors.push("正入射折射应继续向前");
  const tracer = createTracer();
  const view = defaultView();
  const cam = viewToCamera(view);
  const tile = tracer.traceTile({
    x: 0,
    y: 0,
    w: 2,
    h: 2,
    imageW: 2,
    imageH: 2,
    kind: "preview",
    sampleIndex: 0,
    eye: cam.eye,
    target: cam.target,
    fov: cam.fov,
    aperture: 0,
    focus: cam.focus,
    settings: {
      maxDepth: 4,
      reflectivity: 1,
      indirect: 0,
      dispersion: false,
      mode: "color",
    },
  });
  let bright = 0;
  for (let i = 0; i < tile.length; i++) if (tile[i] > 0.01) bright++;
  if (bright === 0) errors.push("默认相机的 2×2 预览全黑");
  const parsed = parseOBJ("v 0 0 0\nv 1 0 0\nv 0 1 0\nvn 0 0 1\nf 1//1 2//1 3//1\n");
  if (parsed.count !== 1) errors.push("OBJ 三角面解析失败");
  const quad = parseOBJ("v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nvn 0 0 1\nf 1//1 2//1 3//1 4//1\n");
  if (quad.count !== 2) errors.push("OBJ 四边面应拆成两个三角形");
  const bare = parseOBJ("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  if (bare.count !== 1) errors.push("无 vn 的三角面应保留");
  for (let i = 0; i < 3; i++) {
    const x = bare.normals[i * 3];
    const y = bare.normals[i * 3 + 1];
    const z = bare.normals[i * 3 + 2];
    const len = Math.hypot(x, y, z);
    if (Math.abs(len - 1) > 1e-6) errors.push("无 vn 的法线不是单位向量");
    if (Math.abs(x) > 1e-5 || Math.abs(y) > 1e-5 || Math.abs(z - 1) > 1e-5) {
      errors.push("无 vn 的法线应等于面法线 (0,0,1)");
    }
  }
  let threw = false;
  let broken = null;
  try {
    broken = parseOBJ("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 99\nf 1 2 3\n");
  } catch (error) {
    threw = true;
  }
  if (threw || !broken || !(broken.count < 2)) errors.push("越界索引应跳过且不抛异常");
  const finiteSource = broken || bare;
  for (let i = 0; i < finiteSource.normals.length; i++) {
    if (!Number.isFinite(finiteSource.normals[i])) errors.push("法线出现非有限数");
  }
  if (tracer.stats.triangles < 1000) errors.push("茶壶网格过少");
  const noKnob = parseOBJ("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  if (noKnob.knobLocal) errors.push("没有 knob 注释时不应生成壶钮");
  const withKnob = parseOBJ("# knob 0 1.34 0\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  if (!withKnob.knobLocal || Math.abs(withKnob.knobLocal[1] - 1.34) > 1e-6) {
    errors.push("knob 注释应被读出");
  }
  const lum = new Float32Array([2, 2, 2, 20, 20, 20, 0.25, 0.25, 0.25]);
  const avg = logAverage(lum);
  const expectAvg = Math.exp((Math.log(2) + Math.log(0.25)) / 2);
  if (Math.abs(avg - expectAvg) > 1e-3) {
    errors.push("自动曝光应保留壶身亮度、丢掉月亮，得到 " + avg.toFixed(3));
  }
  const spike = new Float32Array(24 * 24 * 3);
  spike[(12 * 24 + 12) * 3] = 30;
  spike[(12 * 24 + 12) * 3 + 1] = 30;
  spike[(12 * 24 + 12) * 3 + 2] = 30;
  const bloomed = applyBloom(spike, 24, 24, 1);
  for (let i = 0; i < bloomed.length; i++) {
    if (!Number.isFinite(bloomed[i])) {
      errors.push("泛光出现非有限数");
      break;
    }
  }
  let maxB = 0;
  let minB = 1e9;
  for (let y = 10; y <= 14; y++) {
    for (let x = 10; x <= 14; x++) {
      const v = bloomed[(y * 24 + x) * 3];
      if (v > maxB) maxB = v;
      if (v < minB) minB = v;
    }
  }
  if (!(maxB > minB + 1e-4)) errors.push("泛光贴回应随距离变化，不应是同一色块");
  if (!(bloomed[(2 * 24 + 2) * 3] < minB)) errors.push("泛光应集中在高光附近");
  if (Math.abs(DISPERSION_SHIFTS[2] - DISPERSION_SHIFTS[0]) < 0.08) {
    errors.push("色散折射率差太小，轮廓上分不开");
  }
  const sheet = parseOBJ("v 0 0 0\nv 1 0 0\nv 0 1 0\nvn 0 0 1\nf 1//1 2//1 3//1\nf 1//1 3//1 2//1\n");
  if (sheet.count !== 2) errors.push("薄壁两面都应保留");
  if (sheet.positions.length < 18) errors.push("薄壁两侧的顶点应拆开，避免法线被平均");
  let front = 0;
  let back = 0;
  for (let t = 0; t < 2; t++) {
    const a = sheet.indices[t * 3];
    const nz = sheet.normals[a * 3 + 2];
    if (t === 0) front = nz;
    else back = nz;
  }
  if (!(front > 0.9 && back < -0.9)) {
    errors.push("薄壁两侧法线应分别朝外，得到 " + front.toFixed(2) + " / " + back.toFixed(2));
  }
  const subject = new Float32Array(120 * 3);
  for (let i = 0; i < 100; i++) subject[i * 3] = subject[i * 3 + 1] = subject[i * 3 + 2] = 0.08;
  for (let i = 100; i < 120; i++) subject[i * 3] = subject[i * 3 + 1] = subject[i * 3 + 2] = 1.8;
  const shown = 1.8 * chooseExposure(subject);
  if (shown > 1.05) errors.push("亮部乘曝光后仍超过 1.05，壶身会被压平，得到 " + shown.toFixed(2));
  // 降噪：左半是光滑面，上面画一幅对比很低的暗格子，这正是水晶球里被抹掉过的那种细节。右半是带噪声的漫反射。
  const dw = 16;
  const dh = 8;
  const noisy = new Float32Array(dw * dh * 3);
  const flags = new Float32Array(dw * dh * 8);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const i = y * dw + x;
      const glossy = x < 8;
      const odd = (x + y) & 1;
      const value = glossy ? (odd ? 0.16 : 0.1) : (odd ? 0.4 : 0.2);
      noisy[i * 3] = noisy[i * 3 + 1] = noisy[i * 3 + 2] = value;
      flags[i * 8] = flags[i * 8 + 1] = flags[i * 8 + 2] = 0.5;
      flags[i * 8 + 5] = 1;
      flags[i * 8 + 6] = 2;
      flags[i * 8 + 7] = glossy ? 1 : 0;
    }
  }
  const smooth = denoise(noisy, flags, dw, dh, 0);
  let glossyKept = true;
  let rimKept = true;
  let flatMin = 1e9;
  let flatMax = -1e9;
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const o = (y * dw + x) * 3;
      if (x < 8 && smooth[o] !== noisy[o]) glossyKept = false;
      if (x === 8 && smooth[o] !== noisy[o]) rimKept = false;
      if (x >= 11 && x <= 13 && y >= 2 && y <= 5) {
        flatMin = Math.min(flatMin, smooth[o]);
        flatMax = Math.max(flatMax, smooth[o]);
      }
    }
  }
  if (!glossyKept) errors.push("降噪不应改动玻璃和金属上的像素");
  if (!rimKept) errors.push("紧挨光滑面的轮廓像素应原样保留");
  if (!(flatMax - flatMin < 0.1)) {
    errors.push("平整漫反射上的噪声应被抹平，剩余起伏 " + (flatMax - flatMin).toFixed(3));
  }
  // 取样：置换表必须是 0 到 b−1 的一个排列，并且 0 映到 0。
  for (let d = 0; d < QMC_PRIMES.length; d++) {
    const base = QMC_PRIMES[d];
    const perm = QMC_PERMS[d];
    const seen = new Set(perm);
    if (perm.length !== base || seen.size !== base || perm[0] !== 0 || Math.max(...perm) !== base - 1) {
      errors.push("底 " + base + " 的置换表不是 0 到 " + (base - 1) + " 的排列，或 0 没有映到 0");
    }
  }
  // 默认 12 次采样时，每一对维度的两个坐标不能连成一条线。不加扰时底 17、19 和底 23、29 的相关系数都是 1。
  for (let pair = 0; pair < 5; pair++) {
    const a = pair * 2;
    const b = a + 1;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (let k = 1; k <= 12; k++) {
      const x = radicalInverse(QMC_PRIMES[a], k, QMC_PERMS[a]);
      const y = radicalInverse(QMC_PRIMES[b], k, QMC_PERMS[b]);
      sx += x;
      sy += y;
      sxx += x * x;
      syy += y * y;
      sxy += x * y;
    }
    const cov = sxy / 12 - (sx / 12) * (sy / 12);
    const corr = cov / Math.sqrt((sxx / 12 - (sx / 12) ** 2) * (syy / 12 - (sy / 12) ** 2));
    if (!(Math.abs(corr) < 0.5)) {
      errors.push("底 " + QMC_PRIMES[a] + "、" + QMC_PRIMES[b] + " 的前 12 个点相关系数 " + corr.toFixed(2) + "，两维连成了一条线");
    }
  }
  // 同一个像素里，各维的偏移要各算各的。共用一个偏移时，相邻像素的误差会排成斜条纹。
  const probeQmc = { on: false, light: 0, u: new Float64Array(10) };
  armQmc(0, 7, 11, probeQmc);
  const shifts = new Set();
  for (let d = 0; d < 10; d++) {
    const shift = (probeQmc.u[d] - radicalInverse(QMC_PRIMES[d], 1, QMC_PERMS[d]) + 1) % 1;
    shifts.add(shift.toFixed(6));
  }
  if (shifts.size < 10) errors.push("10 个取样维度的像素偏移应各不相同，只有 " + shifts.size + " 个不同的值");
  // 拾取：开场机位的画面正中是主体。
  const pickJob = { px: 1, py: 1, imageW: 3, imageH: 3, eye: cam.eye, target: cam.target, fov: cam.fov };
  const center = tracer.pick(pickJob);
  if (!center.hit || center.key !== "teapot") errors.push("画面正中应该点中主体，得到 " + center.key);
  // 转盘：转满一圈和没转一样。这里的壶身是绕石座轴线的旋转曲面，转任意角度，正中那条射线的交点距离都应该几乎不变；
  // 轴线取错或者射线转反了，这个距离会明显变。
  const spun = (angle, rev) => tracer.pick({ ...pickJob, settings: { scene: { ...defaultSceneState(), rev, spin: angle } } });
  const fullTurn = spun(Math.PI * 2, 901);
  const partTurn = spun(1.1, 902);
  if (!fullTurn.hit || Math.abs(fullTurn.t - center.t) > 1e-6) errors.push("转盘转满一圈应该和没转一样");
  if (!partTurn.hit || partTurn.key !== "teapot" || Math.abs(partTurn.t - center.t) > 0.01) {
    errors.push("转盘转过一个角度后，正中的交点距离不该变，差了 " + (partTurn.hit ? Math.abs(partTurn.t - center.t).toFixed(4) : "没打中"));
  }
  // 天色：不传和传 0 逐数值相同，深夜的天比黄昏暗。取窗里远离月亮和星星的一点。
  const dusk = windowView(0.6, 0.8);
  const duskZero = windowView(0.6, 0.8, 0);
  const night = windowView(0.6, 0.8, 1);
  if (dusk[0] !== duskZero[0] || dusk[1] !== duskZero[1] || dusk[2] !== duskZero[2]) errors.push("天色为 0 时应和原来的黄昏逐数值相同");
  if (!(night[0] + night[1] + night[2] < (dusk[0] + dusk[1] + dusk[2]) * 0.5)) errors.push("深夜的天应该比黄昏暗一半以上");
  // 材质：折射率只改玻璃，粗糙度越小 Blinn 指数越大，没改过的预设和建场景时的数值一致。
  const hardGlass = materialFromSpec({ preset: "crystal", ior: 1.9 }, "clay");
  if (hardGlass.kind !== "glass" || hardGlass.ior !== 1.9) errors.push("玻璃的折射率应能改写");
  const smoothClay = materialFromSpec({ roughness: 0.1 }, "clay");
  const roughClay = materialFromSpec({ roughness: 0.6 }, "clay");
  if (!(smoothClay.shininess > roughClay.shininess) || smoothClay.kind !== "opaque") errors.push("粗糙度越小，高光指数应该越大");
  if (materialFromSpec({ ior: 2 }, "clay").ior !== undefined) errors.push("陶没有折射率，不该被写上");
  return errors;
}


/**
 * 由眼睛和注视点搭相机坐标系。
 * forward 指向目标。right 用世界上方向和后向量叉乘，up 再由后向量和 right 叉乘，俯仰时不会翻滚。
 * tan 是垂直半视场角的正切，像素偏移会乘上它。
 * @param {object} job 含 eye、target、fov、aperture、focus
 * @returns {object} eye、right、up、forward、tan、aperture、focus
 */
function cameraFromJob(job) {
  const eye = job.eye;
  const target = job.target;
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  const zl = Math.hypot(zx, zy, zz) || 1;
  zx /= zl;
  zy /= zl;
  zz /= zl;
  let ux = zz;
  let uy = 0;
  let uz = -zx;
  const ul = Math.hypot(ux, uy, uz) || 1;
  ux /= ul;
  uy /= ul;
  uz /= ul;
  const vx = zy * uz - zz * uy;
  const vy = zz * ux - zx * uz;
  const vz = zx * uy - zy * ux;
  return {
    eye,
    right: [ux, uy, uz],
    up: [vx, vy, vz],
    forward: [-zx, -zy, -zz],
    tan: Math.tan((job.fov * Math.PI) / 180 / 2),
    aperture: job.aperture || 0,
    focus: job.focus || zl,
  };
}

/**
 * 生成一条主射线。像素中心是 (px+0.5, py+0.5)，屏幕 y 向下。
 * jx、jy 是像素内偏移，大约在 ±0.5，精修时来自 Halton，用来抖动抗锯齿。
 * 光圈为 0 时原点就在眼睛，方向穿过该像素，这是针孔相机。
 * 光圈拉开后，在透镜圆盘上按面积均匀取样（半径取随机数的平方根），射线改去打焦平面上的同一个点。
 * 焦平面沿光轴的距离是 focus，所以静物仍清楚，近处和后墙变虚。
 * @param {number} aperture 透镜半径。预览传入 0
 * @param {Function|null} rng 只在薄透镜取样时使用
 * @param {number} jx 像素内水平抖动
 * @param {number} jy 像素内垂直抖动
 * @returns {{ox:number,oy:number,oz:number,dx:number,dy:number,dz:number}}
 */
function cameraRay(px, py, imageW, imageH, cam, aperture, rng, jx, jy) {
  const aspect = imageW / imageH;
  const u = ((px + 0.5 + jx) / imageW) * 2 - 1;
  const v = 1 - ((py + 0.5 + jy) / imageH) * 2;
  const sx = u * aspect * cam.tan;
  const sy = v * cam.tan;
  let dx = cam.forward[0] + cam.right[0] * sx + cam.up[0] * sy;
  let dy = cam.forward[1] + cam.right[1] * sx + cam.up[1] * sy;
  let dz = cam.forward[2] + cam.right[2] * sx + cam.up[2] * sy;
  const dl = Math.hypot(dx, dy, dz) || 1;
  dx /= dl;
  dy /= dl;
  dz /= dl;
  let ox = cam.eye[0];
  let oy = cam.eye[1];
  let oz = cam.eye[2];
  if (aperture > 1e-6 && rng) {
    const cos = dx * cam.forward[0] + dy * cam.forward[1] + dz * cam.forward[2];
    const t = cam.focus / Math.max(0.05, cos);
    const fx = ox + dx * t;
    const fy = oy + dy * t;
    const fz = oz + dz * t;
    const rr = Math.sqrt(rng()) * aperture;
    const ang = rng() * Math.PI * 2;
    const lu = Math.cos(ang) * rr;
    const lv = Math.sin(ang) * rr;
    ox += cam.right[0] * lu + cam.up[0] * lv;
    oy += cam.right[1] * lu + cam.up[1] * lv;
    oz += cam.right[2] * lu + cam.up[2] * lv;
    dx = fx - ox;
    dy = fy - oy;
    dz = fz - oz;
    const l = Math.hypot(dx, dy, dz) || 1;
    dx /= l;
    dy /= l;
    dz /= l;
  }
  return { ox, oy, oz, dx, dy, dz };
}

/**
 * 镜面反射方向 R = I − 2 (I·N) N。
 * I 是射向表面的单位方向，N 要朝向入射的那一侧。返回前再归一化一次，避免斜向时的舍入误差。
 * @returns {number[]} 单位方向
 */
function reflectDir(dx, dy, dz, nx, ny, nz) {
  const d = dx * nx + dy * ny + dz * nz;
  const rx = dx - 2 * d * nx;
  const ry = dy - 2 * d * ny;
  const rz = dz - 2 * d * nz;
  const l = Math.hypot(rx, ry, rz) || 1;
  return [rx / l, ry / l, rz / l];
}

/**
 * 按 Snell 定律求透射方向。η = ηi / ηt，k = 1 − η² (1 − cos²θ)。
 * k < 0 表示入射角已经超过临界角，返回 null。调用方看到 null 就只保留反射，这是全内反射。
 * 若法线背对射线，这里同时翻转法线和两侧折射率，避免漏翻一次就进错介质。
 * 透射方向 T = η I + (η cosθi − cosθt) N。
 * @param {number} etaI 入射侧折射率
 * @param {number} etaT 透射侧折射率
 * @returns {number[]|null} 单位透射方向。全内反射时为 null
 */
function refractDir(dx, dy, dz, nx, ny, nz, etaI, etaT) {
  let cosi = -(dx * nx + dy * ny + dz * nz);
  let nnx = nx;
  let nny = ny;
  let nnz = nz;
  let etai = etaI;
  let etat = etaT;
  if (cosi < 0) {
    cosi = -cosi;
    nnx = -nx;
    nny = -ny;
    nnz = -nz;
    etai = etaT;
    etat = etaI;
  }
  const eta = etai / etat;
  const k = 1 - eta * eta * (1 - cosi * cosi);
  if (k < 0) return null;
  const c = eta * cosi - Math.sqrt(k);
  const rx = eta * dx + c * nnx;
  const ry = eta * dy + c * nny;
  const rz = eta * dz + c * nnz;
  const l = Math.hypot(rx, ry, rz) || 1;
  return [rx / l, ry / l, rz / l];
}

/**
 * 电介质的菲涅尔反射比。由入射角余弦和两侧折射率计算 Rs、Rp，再取平均。
 * 空气射向折射率 1.5 的玻璃，正入射大约是 0.04。透射角的 sin² 达到 1 时返回 1，与全内反射一致。
 * 金属不走这里，金属用 Schlick，基底颜色就是反照率。
 * @param {number} cosi 法线与视线夹角的余弦，范围折到 0–1
 * @param {number} etaI 入射侧折射率
 * @param {number} etaT 透射侧折射率
 * @returns {number} 反射比，0 到 1
 */
function fresnel(cosi, etaI, etaT) {
  const c = clamp01(cosi);
  const sin2 = (etaI / etaT) * (etaI / etaT) * (1 - c * c);
  if (sin2 >= 1) return 1;
  const cost = Math.sqrt(1 - sin2);
  const rs = (etaI * c - etaT * cost) / (etaI * c + etaT * cost);
  const rp = (etaT * c - etaI * cost) / (etaT * c + etaI * cost);
  return 0.5 * (rs * rs + rp * rp);
}

/**
 * 在法线这一侧按余弦加权取一个方向（Malley 方法）。
 * 先在单位圆盘上均匀取样，再投到半球上，概率密度是 cosθ / π。
 * Lambert 的 brdf 带 1/π，和这个密度、几何余弦约掉之后，间接光只乘反照率和 kd。
 * @param {Function} rng 返回 [0, 1)
 * @returns {number[]} 单位方向
 */
function cosineDir(nx, ny, nz, rng) {
  const r1 = rng();
  const r2 = rng();
  const phi = r1 * Math.PI * 2;
  const r = Math.sqrt(r2);
  const x = r * Math.cos(phi);
  const y = r * Math.sin(phi);
  const z = Math.sqrt(Math.max(0, 1 - r2));
  const frame = tangentFrame(nx, ny, nz);
  const dx = frame[0] * x + frame[3] * y + nx * z;
  const dy = frame[1] * x + frame[4] * y + ny * z;
  const dz = frame[2] * x + frame[5] * y + nz * z;
  const l = Math.hypot(dx, dy, dz) || 1;
  return [dx / l, dy / l, dz / l];
}

/**
 * 给单位法线配一对切线，组成右手系。法线接近世界 Y 轴时改用 X 轴做辅助，避免叉乘变成零。
 * @returns {number[]} [tx, ty, tz, bx, by, bz]
 */
function tangentFrame(nx, ny, nz) {
  const ax = Math.abs(ny) < 0.9 ? 0 : 1;
  const ay = Math.abs(ny) < 0.9 ? 1 : 0;
  const az = 0;
  let tx = ay * nz - az * ny;
  let ty = az * nx - ax * nz;
  let tz = ax * ny - ay * nx;
  const tl = Math.hypot(tx, ty, tz) || 1;
  tx /= tl;
  ty /= tl;
  tz /= tl;
  const bx = ny * tz - nz * ty;
  const by = nz * tx - nx * tz;
  const bz = nx * ty - ny * tx;
  return [tx, ty, tz, bx, by, bz];
}

/**
 * 把射线原点沿法线推出表面，避免下一步求交立刻命中自己。
 * sign 为正时朝法线方向，用于反射和阴影。为负时朝面内，用于折射进入介质。
 * @param {number} [eps=0.003] 推出距离。阴影在网格上会换成 shadowBasis 算出来的值
 * @returns {number[]} 新原点
 */
function offset(px, py, pz, nx, ny, nz, sign, eps = 0.003) {
  const e = eps * sign;
  return [px + nx * e, py + ny * e, pz + nz * e];
}

/**
 * 决定阴影射线沿哪条法线推、推多远。
 * 解析曲面（球、圆柱、盒）沿着色法线推 0.0045 就够。
 * 网格的着色法线是三个顶点插值来的，和三角面不在一个平面上。顺着着色法线推，起点常常仍在三角形内侧，
 * 下一次求交马上打到自己，壶身上就是一块黑斑。所以网格改沿叉乘得到的几何法线往外推。
 * 着色法线和几何法线越不一致，说明这里弯得越厉害，偏移从 0.0032 增加到至多 0.016。
 * 上限留在壶嘴末端半径以下，避免把细管整个推到自身外面，影子脱开。
 * @param {number} nx 已翻到朝向光线来向的着色法线
 * @param {object} rec 网格命中时带有 gnx、gny、gnz
 * @returns {{nx:number,ny:number,nz:number,bias:number}}
 */
function shadowBasis(nx, ny, nz, rec) {
  if (rec.prim !== "mesh") return { nx, ny, nz, bias: 0.0045 };
  let gx = rec.gnx;
  let gy = rec.gny;
  let gz = rec.gnz;
  const glen = gx * gx + gy * gy + gz * gz;
  if (!Number.isFinite(glen) || glen < 1e-8) return { nx, ny, nz, bias: 0.006 };
  if (gx * nx + gy * ny + gz * nz < 0) {
    gx = -gx;
    gy = -gy;
    gz = -gz;
  }
  const align = Math.min(1, Math.abs(gx * nx + gy * ny + gz * nz));
  const bias = Math.min(0.016, 0.0032 + 0.014 * (1 - align));
  return { nx: gx, ny: gy, nz: gz, bias };
}

/**
 * 由像素坐标、采样序号和盐值生成 32 位种子。同一个像素的同一次采样始终得到同一条随机序列，画面不会每帧乱跳。
 * @returns {number}
 */
function hashSeed(x, y, s, salt) {
  let h = (Math.imul(x + 1, 374761393) + Math.imul(y + 1, 668265263) + Math.imul(s + 1, 1440672751) + salt * 17) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * Mulberry32。给一个整数种子，返回每次调用产生 [0, 1) 的函数。
 * 间接光和薄透镜用它。像素抖动和灯采样在精修时改走 Halton。
 * @param {number} a 种子
 * @returns {Function}
 */
function mulberry32(a) {
  /**
   * 闭包保住种子。每调用一次把状态推进一拍，返回 [0, 1)。
   * @returns {number}
   */
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 二维哈希，结果落在 [0, 1)。用于地砖的轻微色差，以及天空格点里星星的取舍和位置。
 * @returns {number}
 */
function hash2(x, y) {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

const QMC_PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29];

// 每个底一张数字置换表，进制反转时每一位先查表再倒过来。这是加扰 Halton。
// 不加扰时，底 b 的前 b−1 个点就是 1/b、2/b、3/b……页面默认只采 12 次，底 17、19、23、29 都还没走完第一圈，
// 窗户光的两维、GGX 的两维各自连成一条对角线，软阴影里是一道道斜纹，比纯随机还差。
// 0 固定映到 0，高位补出来的 0 不会被改成别的数字，序列仍然落在 [0, 1) 里。
// 表是离线挑的：每对底在 4000 组随机置换里，取前 8 到 48 个点对随机朝向的半平面估面积时误差最小的一组。
const QMC_PERMS = [
  [0, 1],
  [0, 1, 2],
  [0, 4, 3, 1, 2],
  [0, 5, 3, 1, 2, 6, 4],
  [0, 9, 3, 7, 4, 2, 6, 10, 1, 5, 8],
  [0, 2, 4, 10, 7, 12, 3, 5, 9, 8, 11, 1, 6],
  [0, 12, 10, 1, 15, 7, 2, 8, 4, 16, 3, 9, 14, 6, 13, 11, 5],
  [0, 1, 17, 15, 10, 4, 2, 12, 13, 5, 11, 9, 14, 18, 3, 16, 8, 7, 6],
  [0, 15, 19, 3, 10, 2, 20, 11, 9, 16, 21, 7, 6, 17, 8, 5, 22, 1, 13, 18, 4, 12, 14],
  [0, 25, 1, 3, 10, 14, 26, 13, 2, 5, 11, 23, 22, 15, 4, 8, 24, 17, 16, 20, 21, 18, 28, 9, 12, 27, 6, 19, 7],
];

/**
 * 进制反转。把 n 按 base 进制写下，每一位查置换表，再倒过来，得到加扰 Halton 序列的一维坐标。
 * 低差异序列比纯随机更均匀，同样 12 次采样时锯齿和软阴影噪声更小。
 * @param {number} base 互素的底，这里用前 10 个素数
 * @param {number} n 序号，从 1 起，避开全 0
 * @param {number[]} perm 这个底的数字置换表，perm[0] 必须是 0
 * @returns {number} [0, 1)
 */
function radicalInverse(base, n, perm) {
  let inv = 0;
  let digit = 1;
  while (n > 0) {
    digit /= base;
    inv += digit * perm[n % base];
    n = Math.floor(n / base);
  }
  return inv;
}

/**
 * 为这一个像素的这一次采样准备 10 个 Halton 维。
 * 前两维给像素内抖动，接着给三盏灯各两维，最后两维给 GGX。
 * 每一维再加一个由像素坐标和维号哈希出来的偏移（Cranley–Patterson），相邻像素不会取到序列里的同一个点。
 * 偏移必须每一维各算各的。早先前 4 维共用一个、后 6 维共用一个，而且偏移随像素坐标线性变化，
 * 相邻像素的误差就排成有规律的斜条纹，而不是散开的噪点。
 * 状态写进调用方传来的 qmc，不放在模块顶上。
 * @param {number} sample 从 0 开始的累积序号
 * @param {{on:boolean,light:number,u:Float64Array}} qmc
 */
function armQmc(sample, px, py, qmc) {
  qmc.on = true;
  qmc.light = 0;
  for (let d = 0; d < 10; d++) {
    const shift = hashSeed(px, py, d, 97) / 4294967296;
    qmc.u[d] = (radicalInverse(QMC_PRIMES[d], sample + 1, QMC_PERMS[d]) + shift) % 1;
  }
}

/**
 * 按 GGX 可见法线分布取一条反射方向。实现对应 Heitz 2018 的 VNDF 取样，不是在理想反射方向上均匀抖。
 *
 * 步骤：把视线按粗糙度拉进各向同性半球，在可见的单位圆盘上取样，再拉回原来的微表面法线，
 * 最后把视线对这条半角向量做反射，得到出射方向。背对宏观法线或背对视线的样本丢掉。
 * 调用方只乘菲涅尔。可见法线分布下，法线分布、几何项和采样密度大体相消，权重就是 F。
 * alpha 传入前已经做了粗糙度的平方，和 Disney 的感知粗糙度一致。
 *
 * @param {number} vx 视线方向，从表面指向相机，要和 nx 同侧
 * @param {number} alpha GGX 的 α，不是线性粗糙度
 * @param {number} u1 第一个 [0,1) 随机数
 * @param {number} u2 第二个 [0,1) 随机数
 * @returns {number[]|null} 单位出射方向。样本无效时为 null，调用方退回理想反射
 */
function sampleGGXReflection(nx, ny, nz, vx, vy, vz, alpha, u1, u2) {
  const frame = tangentFrame(nx, ny, nz);
  const vlx = vx * frame[0] + vy * frame[1] + vz * frame[2];
  const vly = vx * frame[3] + vy * frame[4] + vz * frame[5];
  const vlz = Math.max(1e-4, vx * nx + vy * ny + vz * nz);
  const a = Math.max(alpha, 1e-4);
  let hx = a * vlx;
  let hy = a * vly;
  let hz = vlz;
  const ihl = 1 / (Math.hypot(hx, hy, hz) || 1);
  hx *= ihl;
  hy *= ihl;
  hz *= ihl;
  let t1x = 1;
  let t1y = 0;
  let t1z = 0;
  if (hx * hx + hy * hy > 1e-8) {
    const il = 1 / Math.hypot(hy, hx);
    t1x = -hy * il;
    t1y = hx * il;
    t1z = 0;
  }
  const t2x = hy * t1z - hz * t1y;
  const t2y = hz * t1x - hx * t1z;
  const t2z = hx * t1y - hy * t1x;
  const r = Math.sqrt(u1);
  const phi = u2 * Math.PI * 2;
  const p1 = r * Math.cos(phi);
  let p2 = r * Math.sin(phi);
  const s = 0.5 * (1 + hz);
  p2 = (1 - s) * Math.sqrt(Math.max(0, 1 - p1 * p1)) + s * p2;
  const lift = Math.sqrt(Math.max(0, 1 - p1 * p1 - p2 * p2));
  const nhx = p1 * t1x + p2 * t2x + lift * hx;
  const nhy = p1 * t1y + p2 * t2y + lift * hy;
  const nhz = p1 * t1z + p2 * t2z + lift * hz;
  let lx = a * nhx;
  let ly = a * nhy;
  let lz = Math.max(0, nhz);
  const il = 1 / (Math.hypot(lx, ly, lz) || 1);
  lx *= il;
  ly *= il;
  lz *= il;
  const Hx = frame[0] * lx + frame[3] * ly + nx * lz;
  const Hy = frame[1] * lx + frame[4] * ly + ny * lz;
  const Hz = frame[2] * lx + frame[5] * ly + nz * lz;
  const vdoth = vx * Hx + vy * Hy + vz * Hz;
  if (vdoth <= 0) return null;
  const Lx = 2 * vdoth * Hx - vx;
  const Ly = 2 * vdoth * Hy - vy;
  const Lz = 2 * vdoth * Hz - vz;
  if (nx * Lx + ny * Ly + nz * Lz <= 0) return null;
  const len = Math.hypot(Lx, Ly, Lz) || 1;
  return [Lx / len, Ly / len, Lz / len];
}


/**
 * 在一盏灯上取一个点，并带上该点的法线、辐射亮度和面积。
 * 预览，或者勾了硬阴影时，取灯面中部的固定点，影子是硬边。窗户这一盏固定在纵向 0.55，不是几何正中。
 * 精修且软阴影打开时，用 Halton（没有则用随机数）铺满灯面。面积光的贡献在 trace 里按
 * (N·L)(−N灯·L) Area / (dist² + 0.12) 计算，分母里的 0.12 用来压住贴得很近时的火点。
 * 窗户这盏灯的颜色只随高度取天光，不把月盘算进去。月盘是眼睛看见的图案，不是单独的光源。
 * @param {object} light kind 为 "quad" 或 "window"
 * @param {{on:boolean,light:number,u:Float64Array}} qmc
 * @param {number} night 天色，0 黄昏，1 深夜。只影响窗户这盏灯
 * @returns {object} 位置、法线、er/eg/eb、area
 */
function sampleLight(light, kind, rng, settings, qmc, night) {
  let u = 0.5;
  let v = 0.5;
  if (light.kind !== "quad") v = 0.55;
  if (kind !== "preview" && settings.softShadow !== false) {
    if (qmc.on) {
      const slot = qmc.light % 3;
      qmc.light += 1;
      u = qmc.u[2 + slot * 2];
      v = qmc.u[3 + slot * 2];
    } else if (rng) {
      u = rng();
      v = rng();
    }
  }
  if (light.kind === "quad") {
    return {
      x: light.x0 + light.ux * u + light.vx * v,
      y: light.y0 + light.uy * u + light.vy * v,
      z: light.z0 + light.uz * u + light.vz * v,
      nx: light.nx,
      ny: light.ny,
      nz: light.nz,
      er: light.er,
      eg: light.eg,
      eb: light.eb,
      area: light.area,
    };
  }
  const x = light.x0 + (light.x1 - light.x0) * u;
  const y = light.y0 + (light.y1 - light.y0) * v;
  const e = windowDiffuse(u, v, night);
  return {
    x,
    y,
    z: light.z,
    nx: 0,
    ny: 0,
    nz: 1,
    er: e[0],
    eg: e[1],
    eb: e[2],
    area: light.area,
  };
}

/**
 * 射线直接打到发光体时返回的线性颜色。吊灯和补光板用材质上的辐射亮度，后墙开口用窗户图案。
 * 间接光那条线会在调用前被 missLight 截掉，不会走到这里再加一遍。
 * @param {object} rec
 * @returns {number[]|null}
 */
function emissionOf(rec, night) {
  // 吊灯和补光板都按自己的辐射亮度发光。补光板早先漏在这里，照亮了屋子，自己看上去却是一块黑板。
  if (rec.role === "lamp" || rec.role === "fill") return [rec.mat.er, rec.mat.eg, rec.mat.eb];
  if (rec.role === "back") return windowView(rec.px, rec.py, night);
  return [0, 0, 0];
}

/**
 * 眼睛（或反射、折射）看见窗户时的颜色。坐标落在窗框外返回 null，后墙就保持灰泥。
 * 里面是竖直的黄昏渐变、一轮有半径的月亮、月晕，以及位置固定的星。星用光滑衰减，抖动采样时不会整格跳亮。
 * @param {number} x 世界坐标
 * @param {number} y 世界坐标
 * @param {number} [night=0] 天色，0 黄昏，1 深夜。只想知道「是不是窗」的地方可以不传
 * @returns {number[]|null} 线性 RGB
 */
function windowView(x, y, night = 0) {
  const u = (x - WIN.x0) / (WIN.x1 - WIN.x0);
  const v = (y - WIN.y0) / (WIN.y1 - WIN.y0);
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  const sky = skyGradient(v, night);
  const mu = u - 0.46;
  const mv = v - 0.64;
  const md = Math.hypot(mu * 1.05, mv);
  let r = sky[0] * 2.6;
  let g = sky[1] * 2.6;
  let b = sky[2] * 2.6;
  // 入夜以后天暗下去，月亮和星星反过来更亮。night 为 0 时这几个系数都是 1，和原来的黄昏逐数值相同。
  const moonGain = 1 + 1.2 * night;
  const starGain = 1 + 0.6 * night;
  if (md < 0.02) {
    r += 1.85 * moonGain;
    g += 1.72 * moonGain;
    b += 1.58 * moonGain;
  }
  const corona = Math.exp(-md * md * 90) * (1 + 0.4 * night);
  r += corona * 1.30;
  g += corona * 1.12;
  b += corona * 0.95;
  const stars = [
    [0.18, 0.78],
    [0.3, 0.86],
    [0.48, 0.8],
    [0.82, 0.84],
    [0.22, 0.62],
    [0.74, 0.7],
  ];
  for (let i = 0; i < stars.length; i++) {
    const d = (u - stars[i][0]) ** 2 + (v - stars[i][1]) ** 2;
    const core = Math.exp(-d * 8000);
    const halo = Math.exp(-d * 900);
    r += (core * 6.5 + halo * 0.45) * starGain;
    g += (core * 7.0 + halo * 0.5) * starGain;
    b += (core * 8.2 + halo * 0.7) * starGain;
  }
  return [r, g, b];
}

/**
 * 窗户作为面积光时的辐射亮度。只用天光渐变，不包含月亮和星星。
 * 这样房间被整扇窗照亮，地上不会多出一个月盘形状的影子。
 * @param {number} u 窗面上的横向参数，0 到 1
 * @param {number} v 纵向参数，0 在窗台，1 在窗顶
 * @param {number} [night=0] 天色
 * @returns {number[]}
 */
function windowDiffuse(u, v, night = 0) {
  const sky = skyGradient(v, night);
  // 深夜天光几乎没有了，补一份很弱的冷色月光，屋里靠窗的一侧还留着一点蓝。
  return [sky[0] * 0.38 + 0.035 * night, sky[1] * 0.38 + 0.045 * night, sky[2] * 0.38 + 0.07 * night];
}

/**
 * 窗外天空的竖直渐变。v 靠近 0 是暖色地平线，靠近 1 是冷色天顶。
 * @param {number} v 0 到 1
 * @param {number} [night=0] 天色，0 黄昏，1 深夜
 * @returns {number[]}
 */
function skyGradient(v, night = 0) {
  const t = smoothstep(0.02, 0.62, v);
  // 黄昏的地平线是暖橙色，深夜收成一条很暗的蓝。两头之间按 night 线性过渡。
  const hr = 1.15 + (0.07 - 1.15) * night;
  const hg = 0.46 + (0.09 - 0.46) * night;
  const hb = 0.2 + (0.18 - 0.2) * night;
  const zr = 0.05 + (0.008 - 0.05) * night;
  const zg = 0.09 + (0.014 - 0.09) * night;
  const zb = 0.2 + (0.05 - 0.2) * night;
  return [hr + (zr - hr) * t, hg + (zg - hg) * t, hb + (zb - hb) * t];
}

/**
 * 射线没有打到任何几何时的颜色：地平线、天顶、一颗按方向摆放的月亮，以及稀疏的星。
 * 房间是封上的，主射线通常打到墙或窗户，很少走到这里。镜子和玻璃的反射线漏出房间时会看见它。
 * 窗户上的月亮是另一套，画在窗平面的 UV 上，两者不要混成同一盏灯。
 * @param {number} dx 单位方向
 * @returns {number[]}
 */
function skyColor(dx, dy, dz, night = 0) {
  const up = clamp01(dy * 0.5 + 0.5);
  const horizon = [0.55 + (0.04 - 0.55) * night, 0.28 + (0.05 - 0.28) * night, 0.16 + (0.1 - 0.16) * night];
  const zenith = [0.015 + (0.004 - 0.015) * night, 0.02 + (0.006 - 0.02) * night, 0.06 + (0.02 - 0.06) * night];
  const skyT = Math.pow(up, 0.75);
  let r = horizon[0] + (zenith[0] - horizon[0]) * skyT;
  let g = horizon[1] + (zenith[1] - horizon[1]) * skyT;
  let b = horizon[2] + (zenith[2] - horizon[2]) * skyT;
  const mx = 0.28;
  const my = 0.62;
  const mz = -0.73;
  const ml = Math.hypot(mx, my, mz);
  const moon = dx * mx / ml + dy * my / ml + dz * mz / ml;
  if (moon > 0.9982) {
    r += 22;
    g += 20;
    b += 16;
  } else if (moon > 0) {
    const corona = Math.exp(-(1 - moon) * 70);
    r += corona * 1.6;
    g += corona * 1.4;
    b += corona * 1.1;
  }
  if (dy > 0.15) {
    const s = skyStars(dx, dy, dz);
    r += s * 3.2 * (1 + night);
    g += s * 3.4 * (1 + night);
    b += s * 3.8 * (1 + night);
  }
  return [r, g, b];
}

/**
 * 在方向格点里放星星。每格最多一颗，位置由哈希固定，亮度随角距离光滑下降。
 * 抖动抗锯齿时同一颗星留在原地，不会因为样本落到格内不同位置而整格忽明忽暗。
 * @returns {number} 这一方向上要加的星光强度
 */
function skyStars(dx, dy, dz) {
  const scale = 36;
  const cx = Math.floor(dx * scale);
  const cy = Math.floor(dy * scale);
  const cz = Math.floor(dz * scale);
  let add = 0;
  for (let ix = -1; ix <= 1; ix++) {
    for (let iy = -1; iy <= 1; iy++) {
      for (let iz = -1; iz <= 1; iz++) {
        const hx = cx + ix;
        const hy = cy + iy;
        const hz = cz + iz;
        const chance = hash2(hx * 17.1 + hz * 0.7, hy * 13.3);
        if (chance < 0.992) continue;
        const jx = hash2(hx + 2.2, hy + hz);
        const jy = hash2(hy + 4.4, hz + hx);
        const jz = hash2(hz + 6.6, hx + hy);
        const px = (hx + jx) / scale;
        const py = (hy + jy) / scale;
        const pz = (hz + jz) / scale;
        const pl = Math.hypot(px, py, pz) || 1;
        const cos = (dx * px + dy * py + dz * pz) / pl;
        const ang = Math.max(0, 1 - cos);
        add += Math.exp(-ang * 12000) * (0.55 + chance);
      }
    }
  }
  return add;
}

/**
 * Hermite 平滑阶跃。x 在 a 以下为 0，b 以上为 1，中间是 3t² − 2t³。
 * @returns {number}
 */
function smoothstep(a, b, x) {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}

/**
 * 这个命中点的反照率。地面、左墙和后墙有自己的程序化图案，其余用材质颜色。
 * settings 目前不改变颜色，留在签名里是为了和调用点一致。
 * @param {object} rec
 * @returns {number[]}
 */
function albedoOf(rec, settings) {
  const mat = rec.mat;
  if (rec.role === "floor") return floorAlbedo(rec.px, rec.pz);
  if (rec.role === "left") return leftWall(rec.py, rec.pz, mat);
  if (rec.role === "back") return [0.16, 0.145, 0.13];
  return [mat.ar, mat.ag, mat.ab];
}

/**
 * 棋盘地砖。世界坐标按 0.96 分格，相邻格切换深浅石色，格边 0.018 是灰缝。
 * 每块砖再加一点哈希和正弦石纹，避免整块死色。
 * @returns {number[]}
 */
function floorAlbedo(x, z) {
  const S = 0.96;
  const gx = x / S;
  const gz = z / S;
  const ix = Math.floor(gx);
  const iz = Math.floor(gz);
  const fx = gx - ix;
  const fz = gz - iz;
  const grout = 0.018;
  if (fx < grout || fz < grout || fx > 1 - grout || fz > 1 - grout) return [0.035, 0.03, 0.026];
  const alt = (ix + iz) & 1;
  const h = hash2(ix, iz);
  const base = (alt ? 0.07 : 0.2) + (h - 0.5) * 0.012;
  const vein = Math.sin(x * 5.5 + z * 1.7 + h * 4) * 0.008;
  return [base + vein, base * 0.97 + vein, base * 0.9];
}

/**
 * 左墙那面嵌镜的玻璃区域，不含木框。命中左墙且落在这里时，trace 会把材质换成金属镜。
 * @returns {boolean}
 */
function mirrorInterior(y, z) {
  const z0 = 0.05;
  const z1 = 1.42;
  const y0 = 0.32;
  const y1 = 1.48;
  const border = 0.055;
  return z > z0 + border && z < z1 - border && y > y0 + border && y < y1 - border;
}

/**
 * 左墙的反照率：墙面、木框、镜面玻璃三块。镜面本身几乎是白的，反射行为由金属材质决定。
 * @param {object} mat 墙漆材质，框外的墙用它的颜色
 * @returns {number[]}
 */
function leftWall(y, z, mat) {
  const z0 = 0.05;
  const z1 = 1.42;
  const y0 = 0.32;
  const y1 = 1.48;
  const border = 0.055;
  const inside = z > z0 && z < z1 && y > y0 && y < y1;
  const frame =
    inside &&
    (z < z0 + border || z > z1 - border || y < y0 + border || y > y1 - border);
  if (inside && !frame) return [0.96, 0.96, 0.95];
  if (frame) return [0.28, 0.16, 0.09];
  return [mat.ar, mat.ag, mat.ab];
}

const WIN = { x0: -0.82, x1: 0.98, y0: 0.36, y1: 1.92, z: -1.62 };

/**
 * 组装夜窗。六面墙、三颗球、石座、窗框、吊灯、补光、立镜，再加上茶壶网格。
 * 场景由这些数字直接描述，不读外部场景文件。灯表的顺序是吊灯、补光、窗户。
 * 立镜的法线按默认机位算过，反射线指向窗上的月亮。轨道转开之后，镜子里看到的东西会跟着变，这是对的。
 * 主体模型按名字存在 scene.models 里，当前用的那个挂在 scene.mesh 上，由 selectModel 切换。
 * @param {string|null} objText
 * @returns {object} 图元数组、灯、网格、镜子材质和统计
 */
function buildScene(objText) {
  // 能在页面上换的五份材质从预设表里取，数值见 presetMaterial。
  const ceramic = presetMaterial("clay");
  const stone = presetMaterial("stone");
  const plasterL = matOpaque({
    ar: 0.32, ag: 0.24, ab: 0.19,
    kd: 0.92, ks: 0.04, ka: 0.03, shininess: 12, roughness: 0.7, reflect: 0.25,
  });
  const plasterR = matOpaque({
    ar: 0.16, ag: 0.17, ab: 0.2,
    kd: 0.92, ks: 0.04, ka: 0.03, shininess: 12, roughness: 0.7, reflect: 0.25,
  });
  const plasterB = matOpaque({
    ar: 0.15, ag: 0.14, ab: 0.13,
    kd: 0.9, ks: 0.05, ka: 0.03, shininess: 16, roughness: 0.62, reflect: 0.3,
  });
  const plasterC = matOpaque({
    ar: 0.1, ag: 0.1, ab: 0.11,
    kd: 0.95, ks: 0.02, ka: 0.02, shininess: 8, roughness: 0.8, reflect: 0.15,
  });
  const floor = matOpaque({
    ar: 0.1, ag: 0.1, ab: 0.1,
    kd: 0.7, ks: 0.28, ka: 0.025, shininess: 72, roughness: 0.2, reflect: 0.72,
  });
  const wood = matOpaque({
    ar: 0.32, ag: 0.17, ab: 0.08,
    kd: 0.8, ks: 0.12, ka: 0.03, shininess: 28, roughness: 0.38, reflect: 0.4,
  });
  const gold = presetMaterial("gold");
  const mirrorMat = presetMaterial("silver");
  const crystal = presetMaterial("crystal");
  const ruby = presetMaterial("ruby");
  const lampEmit = { er: 7.5, eg: 4.8, eb: 2.8 };

  const planes = [
    plane(0, 1, 0, 0, floor, "floor"),
    plane(0, -1, 0, -2.55, plasterC, "ceiling"),
    plane(0, 0, 1, WIN.z, plasterB, "back"),
    plane(0, 0, -1, -4.4, plasterB, "front"),
    plane(1, 0, 0, -2.25, plasterL, "left"),
    plane(-1, 0, 0, -2.25, plasterR, "right"),
  ];

  const baseSpheres = [
    sphere(-0.72, 0.27, 0.22, 0.26, crystal, "crystal"),
    sphere(0.34, 0.125, 0.58, 0.12, ruby, "ruby"),
    sphere(0.78, 0.19, -0.42, 0.18, gold, "gold"),
  ];
  const cylinders = [cylinder(PIVOT_X, PIVOT_Z, 0.42, 0, PED_Y, stone, "pedestal")];
  const boxes = windowFrames(wood);
  const lamp = makeLamp(lampEmit);
  const fillEmit = { er: 4.2, eg: 4.0, eb: 3.6 };
  const fill = makeQuad(0.15, 2.28, 1.55, 0.05, -0.86, -0.5, 0.85, 0.55, emissiveMat(fillEmit), "fill", true);
  // 法线是默认机位射到镜心、再反射向窗上月亮的角平分线。立镜里应看见天，而不是身后的暗墙。
  const standing = makeQuad(1.22, 0.82, 0.16, -0.86, 0.38, 0.34, 0.24, 0.38, mirrorMat, "mirror", false);
  const quads = [lamp.quad, fill.quad, standing.quad];
  const lights = [
    lamp.light,
    fill.light,
    {
      kind: "window",
      x0: WIN.x0,
      x1: WIN.x1,
      y0: WIN.y0,
      y1: WIN.y1,
      z: WIN.z + 0.001,
      area: (WIN.x1 - WIN.x0) * (WIN.y1 - WIN.y0),
    },
  ];

  // 左墙镜子在着色时改金属。把镜子材质挂到墙上：albedoOf 返回近白，
  // 但金属与否要在 trace 里知道。这里改 hit 的 mat 会更干净，在 hitScene 之后处理。
  const scene = {
    planes,
    baseSpheres,
    spheres: baseSpheres,
    cylinders,
    boxes,
    boxBounds: boundsOfBoxes(boxes),
    quads,
    lights,
    mesh: null,
    knob: null,
    model: "",
    models: {},
    // 现在这只曲线生成的壶是按哪一份形状建的。空串是默认形状。
    shapeKey: "",
    mirror: mirrorMat,
    // 开场的五份材质。页面没改过的物体一直用这几份，默认画面不受材质功能影响。
    defaults: { teapot: ceramic, crystal, ruby, gold, pedestal: stone },
    spin: 0,
    spinCos: 1,
    spinSin: 0,
    time: 0,
    stats: { triangles: 0, spheres: 0, planes: planes.length, source: "", model: "" },
  };
  if (objText) addModel(scene, "scan", objText);
  selectModel(scene, "scan");
  setSlot(scene, "teapot", ceramic);
  return scene;
}

// 石座的轴线和顶面高度。主体摆在这里，转盘也绕这条竖直轴转。
const PIVOT_X = -0.02;
const PIVOT_Z = -0.02;
const PED_Y = 0.14;
// 主体放上石座时的缩放，和绕竖直轴转过的角度。
const MODEL_SCALE = 0.64;
const MODEL_TURN = -0.35;
const DEFAULT_SCENE = defaultSceneState();

/**
 * 装一个主体模型：解析 OBJ（没给文本就用程序生成的壶），摆到石座上，建 BVH，按名字存进 scene.models。
 * 程序生成的壶另带一颗壶钮球，它在转盘的轴线上，转起来位置不变。
 * @param {object} scene
 * @param {string} name "scan"、"procedural" 或 "bunny"
 * @param {string|null} objText
 * @param {object|null} [shape] 只对程序生成的壶有用，见 buildTeapot
 * @returns {boolean} OBJ 解析出来的三角形太少时不装，返回 false
 */
function addModel(scene, name, objText, shape) {
  let data = null;
  let source = "程序生成";
  if (objText) {
    const loaded = parseOBJ(objText);
    if (loaded.count > 100) {
      data = loaded;
      source = loaded.knobLocal ? "teapot.obj" : "外部 OBJ";
    }
  } else {
    data = buildTeapot(shape);
  }
  if (!data) return false;
  placeMesh(data, MODEL_SCALE, PED_Y, PIVOT_X, PIVOT_Z, MODEL_TURN);
  scene.models[name] = {
    mesh: data.mesh,
    knob: data.knob ? sphere(data.knob[0], data.knob[1], data.knob[2], 0.046, null, "knob") : null,
    triangles: data.count,
    source,
  };
  return true;
}

/**
 * 把主体换成这个名字的模型。程序壶第一次用到时才生成。
 * 要的模型还没装（比如兔子没下载下来），退回扫描壶；扫描壶也没有，就用程序壶。
 * 换完以后主体的材质要重新挂，调用方接着会 setSlot。
 * @param {object} scene
 * @param {string} name
 */
function selectModel(scene, name) {
  if (name === "procedural" && !scene.models.procedural) addModel(scene, "procedural", null);
  if (!scene.models[name]) {
    name = scene.models.scan ? "scan" : "procedural";
    if (!scene.models[name]) addModel(scene, "procedural", null);
  }
  if (scene.model === name) return;
  const model = scene.models[name];
  scene.model = name;
  scene.mesh = model.mesh;
  scene.knob = model.knob;
  scene.spheres = model.knob ? scene.baseSpheres.concat([model.knob]) : scene.baseSpheres;
  scene.stats.triangles = model.triangles;
  scene.stats.spheres = scene.spheres.length;
  scene.stats.source = model.source;
  scene.stats.model = name;
}

/**
 * 给一个可换材质的物体挂上材质。主体连同壶钮球一起换。
 * @param {object} scene
 * @param {string} key DEFAULT_MATERIALS 里的键
 * @param {object} mat
 */
function setSlot(scene, key, mat) {
  if (key === "teapot") {
    scene.mesh.mat = mat;
    if (scene.knob) scene.knob.mat = mat;
  } else if (key === "pedestal") {
    scene.cylinders[0].mat = mat;
  } else {
    for (let i = 0; i < scene.baseSpheres.length; i++) {
      if (scene.baseSpheres[i].role === key) scene.baseSpheres[i].mat = mat;
    }
  }
}

/**
 * 预设材质的数值。每次调用都返回一份新的，调用方可以放心改。
 * 紫砂陶的指数 100 让肩上的 Blinn 高光比漫反射窄一圈，投影上指得出来。
 * 釉面瓷是亮白的底加很窄的高光，reflect 0.85 让它在掠射角映出屋子。
 * 镜面银和左墙的镜子、立镜是同一组数。水晶带色散，红宝石和翡翠靠吸收系数出颜色。
 * @param {string} key MATERIAL_PRESETS 里的键
 * @returns {object}
 */
function presetMaterial(key) {
  switch (key) {
    case "glaze":
      return matOpaque({
        ar: 0.78, ag: 0.8, ab: 0.78,
        kd: 0.8, ks: 0.9, ka: 0.05, shininess: 260, roughness: 0.05, reflect: 0.85,
      });
    case "stone":
      return matOpaque({
        ar: 0.45, ag: 0.42, ab: 0.37,
        kd: 0.9, ks: 0.06, ka: 0.04, shininess: 18, roughness: 0.55, reflect: 0.35,
      });
    case "gold":
      return matMetal({ ar: 1, ag: 0.72, ab: 0.28, roughness: 0.07 });
    case "silver":
      return matMetal({ ar: 0.97, ag: 0.97, ab: 0.96, roughness: 0.015 });
    case "copper":
      return matMetal({ ar: 0.95, ag: 0.55, ab: 0.38, roughness: 0.3 });
    case "crystal":
      return matGlass({ ior: 1.52, absorption: [0.18, 0.14, 0.1], disperse: true });
    case "ruby":
      return matGlass({ ior: 1.76, absorption: [0.35, 6.5, 6.2], disperse: false });
    case "jade": {
      const jade = matGlass({ ior: 1.62, absorption: [5.2, 0.7, 3.6], disperse: false });
      jade.tint = [0.25, 0.62, 0.36];
      return jade;
    }
    default:
      return matOpaque({
        ar: 0.36, ag: 0.16, ab: 0.11,
        kd: 0.82, ks: 0.42, ka: 0.06, shininess: 100, roughness: 0.38, reflect: 0.1,
      });
  }
}

/**
 * 按页面给的说明做一份材质：先取预设，再套上改过的颜色、粗糙度和折射率。
 * 颜色对陶和金属是反照率。对玻璃是透过去的颜色：越暗的通道吸收越强，系数 6.8 是照着红宝石那组吸收系数定的。
 * 粗糙度对金属和陶都决定反射瓣的宽窄；陶另外把 Blinn 指数换成 2/α² − 2（α 是粗糙度的平方），高光跟着一起变宽变窄。
 * 折射率只对玻璃有意义。
 * @param {{preset?:string,color?:number[],roughness?:number,ior?:number}} spec
 * @param {string} fallback 没写 preset 时用哪个预设
 * @returns {object}
 */
function materialFromSpec(spec, fallback) {
  const mat = presetMaterial(spec.preset || fallback);
  const glass = mat.kind === "glass";
  if (spec.color) {
    const c = [clamp01(spec.color[0]), clamp01(spec.color[1]), clamp01(spec.color[2])];
    if (glass) {
      mat.absorption = [(1 - c[0]) * 6.8, (1 - c[1]) * 6.8, (1 - c[2]) * 6.8];
      mat.tint = c;
    } else {
      mat.ar = c[0];
      mat.ag = c[1];
      mat.ab = c[2];
    }
  }
  if (spec.roughness != null && !glass) {
    const r = Math.min(1, Math.max(0.01, spec.roughness));
    mat.roughness = r;
    if (!mat.metal) mat.shininess = Math.min(400, Math.max(4, 2 / (r * r * r * r) - 2));
  }
  if (spec.ior != null && glass) mat.ior = Math.min(2.6, Math.max(1.01, spec.ior));
  return mat;
}

/**
 * 这个命中点属于 OBJECTS 里的第几个。后墙上落在窗口里的算窗，左墙上落在镜面里的算墙上的镜子，其余的墙和天花板都算墙。
 * @param {object} rec
 * @returns {number}
 */
function objectId(rec) {
  const role = rec.role;
  let key = "wall";
  if (role === "teapot" || role === "knob") key = "teapot";
  else if (role === "lamp" || role === "fill") key = "lamp";
  else if (role === "back") key = windowView(rec.px, rec.py) ? "window" : "wall";
  else if (role === "left") key = mirrorInterior(rec.py, rec.pz) ? "wallmirror" : "wall";
  else if (OBJECT_INDEX[role] !== undefined) key = role;
  return OBJECT_INDEX[key];
}

/**
 * 把网格绕 Y 轴旋转、缩放，再放到石座上，最后建 BVH。
 * 茶壶本地高度大约 1.3，scale 0.64 是按这个尺寸调的，夜窗取景不动。
 * 外部模型（例如兔子）包围盒差得很远时，才缩放到高度 1.3 并在水平方向居中。
 * 法线只做同样的旋转，均匀缩放不改变单位长度。壶钮若在 OBJ 注释里，用同一变换放到盖顶。
 * @param {object} teapot parseOBJ 或 buildTeapot 的结果，会被就地修改
 * @param {number} rot 绕 Y 轴的弧度
 */
function placeMesh(teapot, scale, y0, x, z, rot) {
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const pos = teapot.positions;
  const nrm = teapot.normals;
  let minX = 1e9;
  let maxX = -1e9;
  let minY0 = 1e9;
  let maxY0 = -1e9;
  let minZ = 1e9;
  let maxZ = -1e9;
  for (let i = 0; i < pos.length; i += 3) {
    minX = Math.min(minX, pos[i]);
    maxX = Math.max(maxX, pos[i]);
    minY0 = Math.min(minY0, pos[i + 1]);
    maxY0 = Math.max(maxY0, pos[i + 1]);
    minZ = Math.min(minZ, pos[i + 2]);
    maxZ = Math.max(maxZ, pos[i + 2]);
  }
  const height = maxY0 - minY0;
  // 茶壶本地高度大约 1.3，0.64 是按这个尺寸调的。外部网格差很远时才缩放到同一高度并居中，夜窗本身不动。
  const designed = 1.3;
  const fit = height > 1e-8 && (height < designed * 0.5 || height > designed * 2) ? designed / height : 1;
  const cx = fit === 1 ? 0 : (minX + maxX) * 0.5;
  const cz = fit === 1 ? 0 : (minZ + maxZ) * 0.5;
  const s = scale * fit;
  let minY = 1e9;
  const tmp = new Float32Array(pos.length);
  for (let i = 0; i < pos.length; i += 3) {
    const px = pos[i] - cx;
    const py = pos[i + 1];
    const pz = pos[i + 2] - cz;
    const rx = px * cos + pz * sin;
    const rz = -px * sin + pz * cos;
    tmp[i] = rx * s;
    tmp[i + 1] = py * s;
    tmp[i + 2] = rz * s;
    if (tmp[i + 1] < minY) minY = tmp[i + 1];
    const nx = nrm[i];
    const ny = nrm[i + 1];
    const nz = nrm[i + 2];
    const rnx = nx * cos + nz * sin;
    const rnz = -nx * sin + nz * cos;
    nrm[i] = rnx;
    nrm[i + 1] = ny;
    nrm[i + 2] = rnz;
  }
  for (let i = 0; i < pos.length; i += 3) {
    pos[i] = tmp[i] + x;
    pos[i + 1] = tmp[i + 1] - minY + y0;
    pos[i + 2] = tmp[i + 2] + z;
  }
  const k = teapot.knobLocal;
  if (k) {
    const kx = (k[0] - cx) * cos + (k[2] - cz) * sin;
    const kz = -(k[0] - cx) * sin + (k[2] - cz) * cos;
    teapot.knob = [kx * s + x, k[1] * s - minY + y0, kz * s + z];
  } else {
    teapot.knob = null;
  }
  teapot.mesh = buildBVH(teapot.positions, teapot.normals, teapot.indices, teapot.mat);
}

/**
 * 窗户四周的四根木框，每根是一个轴对齐盒子。开口本身不是几何，而是后墙平面上的一块发光区域。
 * @param {object} wood 木材材质
 * @returns {object[]}
 */
function windowFrames(wood) {
  const x0 = WIN.x0;
  const x1 = WIN.x1;
  const y0 = WIN.y0;
  const y1 = WIN.y1;
  const z0 = WIN.z;
  const z1 = WIN.z + 0.07;
  const t = 0.055;
  return [
    box(x0 - t, x1 + t, y0 - t, y0, z0, z1, wood, "frame"),
    box(x0 - t, x1 + t, y1, y1 + t, z0, z1, wood, "frame"),
    box(x0 - t, x0, y0, y1, z0, z1, wood, "frame"),
    box(x1, x1 + t, y0, y1, z0, z1, wood, "frame"),
  ];
}

/**
 * 几个轴对齐盒子合起来的包围盒。
 * @param {object[]} boxes
 * @returns {{x0:number,x1:number,y0:number,y1:number,z0:number,z1:number}}
 */
function boundsOfBoxes(boxes) {
  const b = { x0: 1e9, x1: -1e9, y0: 1e9, y1: -1e9, z0: 1e9, z1: -1e9 };
  for (const box of boxes) {
    b.x0 = Math.min(b.x0, box.x0);
    b.x1 = Math.max(b.x1, box.x1);
    b.y0 = Math.min(b.y0, box.y0);
    b.y1 = Math.max(b.y1, box.y1);
    b.z0 = Math.min(b.z0, box.z0);
    b.z1 = Math.max(b.z1, box.z1);
  }
  return b;
}

/**
 * 射线在 [tMin, tMax] 这一段里有没有穿过这个轴对齐的盒子。只回答有没有，不求交点和法线。
 * 方向某一分量接近 0 时不做除法，改成看原点在不在这一层里。
 * @returns {boolean}
 */
function hitsBounds(b, ox, oy, oz, dx, dy, dz, tMin, tMax) {
  let t0 = tMin;
  let t1 = tMax;
  if (Math.abs(dx) < 1e-12) {
    if (ox < b.x0 || ox > b.x1) return false;
  } else {
    const inv = 1 / dx;
    const ta = (b.x0 - ox) * inv;
    const tb = (b.x1 - ox) * inv;
    t0 = Math.max(t0, Math.min(ta, tb));
    t1 = Math.min(t1, Math.max(ta, tb));
    if (t0 > t1) return false;
  }
  if (Math.abs(dy) < 1e-12) {
    if (oy < b.y0 || oy > b.y1) return false;
  } else {
    const inv = 1 / dy;
    const ta = (b.y0 - oy) * inv;
    const tb = (b.y1 - oy) * inv;
    t0 = Math.max(t0, Math.min(ta, tb));
    t1 = Math.min(t1, Math.max(ta, tb));
    if (t0 > t1) return false;
  }
  if (Math.abs(dz) < 1e-12) {
    if (oz < b.z0 || oz > b.z1) return false;
  } else {
    const inv = 1 / dz;
    const ta = (b.z0 - oz) * inv;
    const tb = (b.z1 - oz) * inv;
    t0 = Math.max(t0, Math.min(ta, tb));
    t1 = Math.min(t1, Math.max(ta, tb));
    if (t0 > t1) return false;
  }
  return true;
}

/**
 * 发光材质。被射线直接看见时返回 er/eg/eb，不参与漫反射和高光。
 * @param {{er:number,eg:number,eb:number}} emit
 * @returns {object}
 */
function emissiveMat(emit) {
  return {
    kind: "emissive",
    er: emit.er,
    eg: emit.eg,
    eb: emit.eb,
    metal: false,
    kd: 0,
    ks: 0,
    ka: 0,
    roughness: 0,
    reflect: 0,
    shininess: 1,
    ar: 1,
    ag: 1,
    ab: 1,
  };
}

/**
 * 以中心、法线和半宽半高做一个四边形。切向在运行时由法线叉出来。
 * emissive 为真时同时生成一盏矩形面积光，采样点用角点加上两条边向量。
 * @param {number} hu 第一个切向的半长
 * @param {number} hv 第二个切向的半长
 * @param {boolean} emissive 既是可见发光片，也进灯表
 * @returns {{quad:object,light:object|null}}
 */
function makeQuad(cx, cy, cz, nx, ny, nz, hu, hv, mat, role, emissive) {
  const nl = Math.hypot(nx, ny, nz) || 1;
  const nxx = nx / nl;
  const nyy = ny / nl;
  const nzz = nz / nl;
  let hx = 0;
  let hy = 1;
  let hz = 0;
  if (Math.abs(nyy) > 0.85) {
    hx = 1;
    hy = 0;
    hz = 0;
  }
  const d = hx * nxx + hy * nyy + hz * nzz;
  hx -= nxx * d;
  hy -= nyy * d;
  hz -= nzz * d;
  const hl = Math.hypot(hx, hy, hz) || 1;
  hx /= hl;
  hy /= hl;
  hz /= hl;
  const vx = nyy * hz - nzz * hy;
  const vy = nzz * hx - nxx * hz;
  const vz = nxx * hy - nyy * hx;
  const quad = {
    cx, cy, cz,
    ux: hx, uy: hy, uz: hz,
    vx, vy, vz,
    hu, hv,
    nx: nxx, ny: nyy, nz: nzz,
    w: nxx * cx + nyy * cy + nzz * cz,
    mat,
    role,
    emissive,
  };
  if (!emissive) return { quad, light: null };
  const light = {
    kind: "quad",
    x0: cx - hx * hu - vx * hv,
    y0: cy - hy * hu - vy * hv,
    z0: cz - hz * hu - vz * hv,
    ux: hx * hu * 2,
    uy: hy * hu * 2,
    uz: hz * hu * 2,
    vx: vx * hv * 2,
    vy: vy * hv * 2,
    vz: vz * hv * 2,
    nx: nxx,
    ny: nyy,
    nz: nzz,
    er: mat.er,
    eg: mat.eg,
    eb: mat.eb,
    area: hu * hv * 4,
  };
  return { quad, light };
}

/**
 * 吊灯。位置在房间左前上方，法线朝下朝静物，是一块倾斜的矩形面积光。
 * 边向量由一条参考轴去掉法线分量得到，保证灯面矩形贴在法线平面上。
 * @param {{er:number,eg:number,eb:number}} emit
 * @returns {{quad:object,light:object}}
 */
function makeLamp(emit) {
  const cx = -1.05;
  const cy = 1.78;
  const cz = 1.2;
  const nx = 0.42;
  const ny = -0.78;
  const nz = -0.46;
  const nl = Math.hypot(nx, ny, nz);
  const nxx = nx / nl;
  const nyy = ny / nl;
  const nzz = nz / nl;
  let ux = 0;
  let uy = 0;
  let uz = 1;
  // 投影掉法线分量，得到面板的一条边
  const d = ux * nxx + uy * nyy + uz * nzz;
  ux -= nxx * d;
  uy -= nyy * d;
  uz -= nzz * d;
  let ul = Math.hypot(ux, uy, uz) || 1;
  ux /= ul;
  uy /= ul;
  uz /= ul;
  const vx = nyy * uz - nzz * uy;
  const vy = nzz * ux - nxx * uz;
  const vz = nxx * uy - nyy * ux;
  const hu = 0.62;
  const hv = 0.38;
  const mat = {
    kind: "emissive",
    er: emit.er,
    eg: emit.eg,
    eb: emit.eb,
    metal: false,
    kd: 0,
    ks: 0,
    ka: 0,
    roughness: 0,
    reflect: 0,
    shininess: 1,
    ar: 1,
    ag: 1,
    ab: 1,
  };
  const quad = {
    cx, cy, cz,
    ux, uy, uz,
    vx, vy, vz,
    hu, hv,
    nx: nxx, ny: nyy, nz: nzz,
    w: nxx * cx + nyy * cy + nzz * cz,
    mat,
    role: "lamp",
    emissive: true,
  };
  const light = {
    kind: "quad",
    x0: cx - ux * hu - vx * hv,
    y0: cy - uy * hu - vy * hv,
    z0: cz - uz * hu - vz * hv,
    ux: ux * hu * 2,
    uy: uy * hu * 2,
    uz: uz * hu * 2,
    vx: vx * hv * 2,
    vy: vy * hv * 2,
    vz: vz * hv * 2,
    nx: nxx,
    ny: nyy,
    nz: nzz,
    er: emit.er,
    eg: emit.eg,
    eb: emit.eb,
    area: hu * hv * 4,
  };
  return { quad, light };
}

/**
 * 平面 N·P = w。法线应朝向房间内侧，求交只打正面。
 * @returns {object}
 */
function plane(nx, ny, nz, w, mat, role) {
  return { nx, ny, nz, w, mat, role };
}

/**
 * 球心和半径。法线在求交时按 (P − C) / r 计算，朝外。
 * @returns {object}
 */
function sphere(x, y, z, r, mat, role) {
  return { x, y, z, r, mat, role };
}

/**
 * 竖直圆柱，含 y0 和 y1 两个盖。石座用它。
 * @returns {object}
 */
function cylinder(x, z, r, y0, y1, mat, role) {
  return { x, z, r, y0, y1, mat, role };
}

/**
 * 轴对齐盒子，六个面都参与求交。窗框用它。
 * @returns {object}
 */
function box(x0, x1, y0, y1, z0, z1, mat, role) {
  return { x0, x1, y0, y1, z0, z1, mat, role };
}

/**
 * 不透明绝缘体。保留 kd、ks、ka、shininess，供 Blinn–Phong 使用。
 * reflect 再乘到菲涅尔上，陶壶是 0.1，所以掠射也不会变成镜子。
 * @param {object} o 反照率、光照系数、粗糙度、reflect
 * @returns {object}
 */
function matOpaque(o) {
  return {
    kind: "opaque",
    metal: false,
    ...o,
  };
}

/**
 * 金属。kd 和 ks 都是 0，颜色只来自 Schlick 反射和很少的环境项。
 * roughness 会先平方再送进 GGX。
 * @param {{ar:number,ag:number,ab:number,roughness:number}} o
 * @returns {object}
 */
function matMetal(o) {
  return {
    kind: "opaque",
    metal: true,
    ar: o.ar,
    ag: o.ag,
    ab: o.ab,
    kd: 0,
    ks: 0,
    ka: 0,
    shininess: 1,
    roughness: o.roughness,
    reflect: 1,
  };
}

/**
 * 玻璃。ior 是折射率，absorption 是 RGB 吸收系数，disperse 为真时进入界面拆三条光线。
 * 水晶吸收很弱，红宝石的绿和蓝吸收强，所以透射和有色影子都偏红。
 * @param {{ior:number,absorption:number[],disperse:boolean}} o
 * @returns {object}
 */
function matGlass(o) {
  return {
    kind: "glass",
    metal: false,
    ior: o.ior,
    absorption: o.absorption,
    disperse: o.disperse,
    ar: 1,
    ag: 1,
    ab: 1,
    kd: 0,
    ks: 0,
    ka: 0,
    shininess: 1,
    roughness: 0,
    reflect: 1,
  };
}

/**
 * 一份可反复填写的命中记录。trace 用一份，shadow 用另一份，避免阴影求交冲掉正在着色的表面。
 * gnx/gny/gnz 只在三角网格上有意义，是三角形两条边的叉乘，未插值。
 * @returns {object}
 */
function makeHit() {
  return {
    t: 0, px: 0, py: 0, pz: 0, nx: 0, ny: 0, nz: 0,
    gnx: 0, gny: 0, gnz: 0,
    mat: null, role: "", emissive: false, prim: "",
  };
}

/**
 * 竖直圆柱求交，侧面和上下盖都测，取 tMin 与 tMax 之间最近的一次。
 * 侧面解 (dx²+dz²)t² + 2(ox xz·d xz)t + (|oxz|² − r²) = 0，再检查 y 是否夹在两盖之间。
 * 盖是两个水平圆盘。侧面法线水平朝外，上盖法线 +Y，下盖法线 −Y。
 * @returns {boolean}
 */
function hitCylinder(c, ox, oy, oz, dx, dy, dz, tMin, tMax, rec) {
  let best = tMax;
  let hit = false;
  let nx = 0;
  let ny = 0;
  let nz = 0;
  let tHit = 0;
  const a = dx * dx + dz * dz;
  if (a > 1e-10) {
    const oxc = ox - c.x;
    const ozc = oz - c.z;
    const b = 2 * (oxc * dx + ozc * dz);
    const cc = oxc * oxc + ozc * ozc - c.r * c.r;
    const disc = b * b - 4 * a * cc;
    if (disc >= 0) {
      const s = Math.sqrt(disc);
      const ts = [(-b - s) / (2 * a), (-b + s) / (2 * a)];
      for (let k = 0; k < 2; k++) {
        const t = ts[k];
        if (t > tMin && t < best) {
          const y = oy + dy * t;
          if (y >= c.y0 && y <= c.y1) {
            best = t;
            tHit = t;
            nx = (ox + dx * t - c.x) / c.r;
            ny = 0;
            nz = (oz + dz * t - c.z) / c.r;
            hit = true;
          }
        }
      }
    }
  }
  if (Math.abs(dy) > 1e-8) {
    const caps = [c.y0, c.y1];
    for (let k = 0; k < 2; k++) {
      const y = caps[k];
      const t = (y - oy) / dy;
      if (t > tMin && t < best) {
        const x = ox + dx * t - c.x;
        const z = oz + dz * t - c.z;
        if (x * x + z * z <= c.r * c.r) {
          best = t;
          tHit = t;
          nx = 0;
          ny = y === c.y1 ? 1 : -1;
          nz = 0;
          hit = true;
        }
      }
    }
  }
  if (!hit) return false;
  rec.t = tHit;
  rec.px = ox + dx * tHit;
  rec.py = oy + dy * tHit;
  rec.pz = oz + dz * tHit;
  rec.nx = nx;
  rec.ny = ny;
  rec.nz = nz;
  rec.mat = c.mat;
  rec.role = c.role;
  rec.emissive = false;
  rec.prim = "cylinder";
  return true;
}

/**
 * 轴对齐盒子的平板求交。每个轴上算进入和离开两个参数，三个轴的交集就是射线上的一段。
 * 记录最后一次把进入参数推大的那个面，法线指向盒外：打到最小面为负轴，打到最大面为正轴。
 * 射线起点在盒内时，若前方没有进入点，这里会错过。窗框从房间里看都是从外部打到的。
 * @returns {boolean}
 */
function hitBox(b, ox, oy, oz, dx, dy, dz, tMin, tMax, rec) {
  let t0 = tMin;
  let t1 = tMax;
  let axis = 0;
  let sign = 1;
  const o = [ox, oy, oz];
  const d = [dx, dy, dz];
  const mn = [b.x0, b.y0, b.z0];
  const mx = [b.x1, b.y1, b.z1];
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]) < 1e-12) {
      if (o[a] < mn[a] || o[a] > mx[a]) return false;
      continue;
    }
    const inv = 1 / d[a];
    let ta = (mn[a] - o[a]) * inv;
    let tb = (mx[a] - o[a]) * inv;
    let s = -1;
    if (ta > tb) {
      const tmp = ta;
      ta = tb;
      tb = tmp;
      s = 1;
    }
    if (ta > t0) {
      t0 = ta;
      axis = a;
      sign = s;
    }
    t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  if (t0 <= tMin || t0 >= tMax) return false;
  rec.t = t0;
  rec.px = ox + dx * t0;
  rec.py = oy + dy * t0;
  rec.pz = oz + dz * t0;
  rec.nx = axis === 0 ? sign : 0;
  rec.ny = axis === 1 ? sign : 0;
  rec.nz = axis === 2 ? sign : 0;
  rec.mat = b.mat;
  rec.role = b.role;
  rec.emissive = false;
  rec.prim = "box";
  return true;
}

/**
 * 四边形求交。先与所在平面求 t，只接受从正面来的射线，再把交点投到两条切向上，超出半宽半高就丢弃。
 * 灯、补光和立镜都走这里。emissive 标记抄到 rec 上，trace 见到它就返回发光而不是着色。
 * @returns {boolean}
 */
function hitQuad(q, ox, oy, oz, dx, dy, dz, tMin, tMax, rec) {
  const denom = q.nx * dx + q.ny * dy + q.nz * dz;
  if (denom > -1e-6) return false;
  const t = (q.w - (q.nx * ox + q.ny * oy + q.nz * oz)) / denom;
  if (t <= tMin || t >= tMax) return false;
  const px = ox + dx * t;
  const py = oy + dy * t;
  const pz = oz + dz * t;
  const lx = px - q.cx;
  const ly = py - q.cy;
  const lz = pz - q.cz;
  const du = lx * q.ux + ly * q.uy + lz * q.uz;
  const dv = lx * q.vx + ly * q.vy + lz * q.vz;
  if (Math.abs(du) > q.hu || Math.abs(dv) > q.hv) return false;
  rec.t = t;
  rec.px = px;
  rec.py = py;
  rec.pz = pz;
  rec.nx = q.nx;
  rec.ny = q.ny;
  rec.nz = q.nz;
  rec.mat = q.mat;
  rec.role = q.role;
  rec.emissive = !!q.emissive;
  rec.prim = "quad";
  return true;
}
