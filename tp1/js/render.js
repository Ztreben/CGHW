/**
 * 夜窗 · CPU 光线追踪器
 *
 * 积分器是 Whitted 递归（反射、折射、全内反射、色散）加上直接光的 Blinn–Phong。
 * 预览每像素一条确定光线，硬阴影，立刻能看。
 * 精修在此之上累积：抖动抗锯齿、面积光软阴影、粗糙反射、一次漫反射间接光、薄透镜景深。
 * 金属不再叠加 Blinn 高光，避免和“反射到光源”算两次能量。
 * 陶瓷、石材、墙和地面保留 Blinn–Phong 的漫反射与高光。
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

export function createTracer(objText) {
  const scene = buildScene(objText);
  const hitA = makeHit();
  const hitB = makeHit();

  function traceTile(job) {
    const { x, y, w, h, imageW, imageH, kind, sampleIndex } = job;
    let settings = job.settings;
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
        if (kind !== "preview") armQmc(sampleIndex || 0, px, py);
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
          const c = trace(ray, 0, null, kind, rng, settings, false, hitA);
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

  function probe(job) {
    const cam = cameraFromJob(job);
    const ray = cameraRay(job.imageW * 0.5, job.imageH * 0.5, job.imageW, job.imageH, cam, 0, null, 0, 0);
    const ok = hitScene(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, 1e-4, 1e9, hitA);
    return ok ? hitA.t : job.focus || 2.5;
  }

  function trace(ray, depth, medium, kind, rng, settings, splitUsed, rec) {
    if (depth > settings.maxDepth) return [0, 0, 0];
    const ok = hitScene(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, 1e-4, 1e9, rec);
    if (!ok) {
      if (medium) return [0, 0, 0];
      return skyColor(ray.dx, ray.dy, ray.dz);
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
      const win = windowView(rec.px, rec.py);
      if (win) return [win[0] * br, win[1] * bg, win[2] * bb];
    }
    if (rec.emissive) {
      const e = emissionOf(rec);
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
      const rc = Fr > 0.004 && depth < settings.maxDepth
        ? trace(reflectRay, depth + 1, medium, kind, rng, settings, splitUsed, rec)
        : [0, 0, 0];

      if (mat.disperse && settings.dispersion && !splitUsed && outside) {
        const shifts = [-0.02, 0, 0.02];
        const out = [0, 0, 0];
        for (let c = 0; c < 3; c++) {
          const refr = refractDir(ray.dx, ray.dy, ray.dz, nx, ny, nz, 1, ior + shifts[c]);
          let tc = 0;
          if (refr && Ft > 0.004) {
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
              rec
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
      if (refr && Ft > 0.004 && depth < settings.maxDepth) {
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
          rec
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

    if (!metal) {
      lr = albedo[0] * mat.ka * 0.45;
      lg = albedo[1] * mat.ka * 0.5;
      lb = albedo[2] * mat.ka * 0.7;
    }

    const lightLimit = settings.fast ? 1 : scene.lights.length;
    for (let li = 0; li < lightLimit; li++) {
      const light = scene.lights[li];
      const sample = sampleLight(light, kind, rng, settings);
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
      const shadowBias = rec.prim === "mesh" ? 0.028 : 0.0045;
      const shadowOrigin = offset(px, py, pz, nx, ny, nz, 1, shadowBias);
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

    if (kr > 0.004 && depth < settings.maxDepth) {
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
        rec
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
        rec
      );
      const cap = 3.5;
      lr += albedo[0] * mat.kd * Math.min(ic[0], cap) * settings.indirect;
      lg += albedo[1] * mat.kd * Math.min(ic[1], cap) * settings.indirect;
      lb += albedo[2] * mat.kd * Math.min(ic[2], cap) * settings.indirect;
    }

    return [lr * br, lg * bg, lb * bb];
  }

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
    const boxes = scene.boxes;
    for (let i = 0; i < boxes.length; i++) {
      if (hitBox(boxes[i], ox, oy, oz, dx, dy, dz, tMin, best, rec)) {
        best = rec.t;
        any = true;
      }
    }
    const quads = scene.quads;
    for (let i = 0; i < quads.length; i++) {
      if (hitQuad(quads[i], ox, oy, oz, dx, dy, dz, tMin, best, rec)) {
        best = rec.t;
        any = true;
      }
    }
    if (hitMesh(scene.mesh, ox, oy, oz, dx, dy, dz, tMin, best, rec)) any = true;
    return any;
  }

  function traceGuides(job) {
    const { x, y, w, h, imageW, imageH } = job;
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
          ar = hitA.mat.disperse ? 0.78 : 0.62;
          ag = hitA.mat.disperse ? 0.86 : 0.1;
          ab = hitA.mat.disperse ? 0.94 : 0.1;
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
    stats: scene.stats,
  };
}

export function selfTest() {
  const errors = [];
  const f0 = fresnel(1, 1, 1.5);
  if (Math.abs(f0 - 0.04) > 0.004) errors.push("fresnel 正入射应为 0.04，得到 " + f0.toFixed(4));
  const tir = refractDir(0, 1, 0, 0, 0, 1, 1.5, 1);
  // 从玻璃内部水平擦过法线朝外的情形另测：法线 +Z，射线几乎平行表面
  const grazing = refractDir(1, 0, 0.1, 0, 0, -1, 1.5, 1);
  if (grazing) {
    const len = Math.hypot(grazing[0], grazing[1], grazing[2]);
    if (!Number.isFinite(len)) errors.push("折射结果不是有限数");
  }
  const tirRay = refractDir(0.98, 0, 0.199, 0, 0, -1, 1.5, 1);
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
  void tir;
  return errors;
}

export function logAverage(hdr) {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < hdr.length; i += 3) {
    const y = hdr[i] * 0.2126 + hdr[i + 1] * 0.7152 + hdr[i + 2] * 0.0722;
    if (y > 1e-4 && y < 1.25) {
      sum += Math.log(y);
      n++;
    }
  }
  if (!n) return 0.05;
  return Math.exp(sum / n);
}

export function exposureForKey(avg, key = 0.2) {
  return key / Math.max(avg, 1e-4);
}

export function chooseExposure(hdr) {
  const auto = exposureForKey(logAverage(hdr), 0.14);
  return Math.min(0.62, Math.max(0.42, auto));
}

export function applyBloom(hdr, w, h, strength = 0.28) {
  const dw = Math.max(8, w >> 2);
  const dh = Math.max(8, h >> 2);
  const small = new Float32Array(dw * dh * 3);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let c = 0;
      const x0 = (x * w) / dw | 0;
      const y0 = (y * h) / dh | 0;
      const x1 = Math.min(w, (((x + 1) * w) / dw) | 0);
      const y1 = Math.min(h, (((y + 1) * h) / dh) | 0);
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const o = (yy * w + xx) * 3;
          r += hdr[o];
          g += hdr[o + 1];
          b += hdr[o + 2];
          c++;
        }
      }
      const inv = 1 / Math.max(1, c);
      const o = (y * dw + x) * 3;
      const lr = r * inv;
      const lg = g * inv;
      const lb = b * inv;
      const lum = lr * 0.2126 + lg * 0.7152 + lb * 0.0722;
      const k = Math.max(0, lum - 0.85) / Math.max(lum, 1e-4);
      small[o] = lr * k;
      small[o + 1] = lg * k;
      small[o + 2] = lb * k;
    }
  }
  blur3(small, dw, dh);
  blur3(small, dw, dh);
  const out = new Float32Array(hdr.length);
  out.set(hdr);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(dh - 1, ((y * dh) / h) | 0);
    for (let x = 0; x < w; x++) {
      const sx = Math.min(dw - 1, ((x * dw) / w) | 0);
      const s = (sy * dw + sx) * 3;
      const o = (y * w + x) * 3;
      out[o] += small[s] * strength;
      out[o + 1] += small[s + 1] * strength;
      out[o + 2] += small[s + 2] * strength;
    }
  }
  return out;
}

// 均匀 4096 格直接取整，暗部会差到 5 级。按下标的平方存 8 位结果，暗部更密，量化后只差 0 或 1。
const GAMMA_LUT_N = 4096;
const gammaByte = new Uint8Array(GAMMA_LUT_N + 1);
{
  const gammaExp = 1 / 2.2;
  for (let i = 0; i <= GAMMA_LUT_N; i++) {
    const u = i / GAMMA_LUT_N;
    gammaByte[i] = clamp255(Math.pow(u * u, gammaExp) * 255);
  }
}

function gammaByteOf(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 255;
  const t = Math.sqrt(x) * GAMMA_LUT_N;
  return gammaByte[t < GAMMA_LUT_N ? t | 0 : GAMMA_LUT_N];
}

export function tonemap(hdr, w, h, exposure, mode, reuse) {
  const rgba = reuse && reuse.length === w * h * 4 ? reuse : new Uint8ClampedArray(w * h * 4);
  const debug = mode && mode !== "color";
  for (let y = 0; y < h; y++) {
    const v = (y / h - 0.5) * 2;
    for (let x = 0; x < w; x++) {
      const u = (x / w - 0.5) * 2;
      const vig = debug ? 1 : 1 - 0.18 * (u * u + v * v);
      const o = (y * w + x) * 3;
      const d = o + (y * w + x);
      let r = hdr[o];
      let g = hdr[o + 1];
      let b = hdr[o + 2];
      if (!debug) {
        r = aces(Math.max(0, r * exposure * vig));
        g = aces(Math.max(0, g * exposure * vig));
        b = aces(Math.max(0, b * exposure * vig));
        rgba[d] = gammaByteOf(r);
        rgba[d + 1] = gammaByteOf(g);
        rgba[d + 2] = gammaByteOf(b);
        rgba[d + 3] = 255;
        continue;
      }
      rgba[d] = clamp255(r * 255);
      rgba[d + 1] = clamp255(g * 255);
      rgba[d + 2] = clamp255(b * 255);
      rgba[d + 3] = 255;
    }
  }
  return rgba;
}

function blur3(buf, w, h) {
  const tmp = new Float32Array(buf.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = -1; k <= 1; k++) {
        const xx = Math.min(w - 1, Math.max(0, x + k));
        const o = (y * w + xx) * 3;
        const weight = k === 0 ? 0.5 : 0.25;
        r += buf[o] * weight;
        g += buf[o + 1] * weight;
        b += buf[o + 2] * weight;
      }
      const o = (y * w + x) * 3;
      tmp[o] = r;
      tmp[o + 1] = g;
      tmp[o + 2] = b;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = -1; k <= 1; k++) {
        const yy = Math.min(h - 1, Math.max(0, y + k));
        const o = (yy * w + x) * 3;
        const weight = k === 0 ? 0.5 : 0.25;
        r += tmp[o] * weight;
        g += tmp[o + 1] * weight;
        b += tmp[o + 2] * weight;
      }
      const o = (y * w + x) * 3;
      buf[o] = r;
      buf[o + 1] = g;
      buf[o + 2] = b;
    }
  }
}

function aces(x) {
  const a = 2.51;
  const b = 0.03;
  const c = 2.43;
  const d = 0.59;
  const e = 0.14;
  return clamp01((x * (a * x + b)) / (x * (c * x + d) + e));
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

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

function reflectDir(dx, dy, dz, nx, ny, nz) {
  const d = dx * nx + dy * ny + dz * nz;
  const rx = dx - 2 * d * nx;
  const ry = dy - 2 * d * ny;
  const rz = dz - 2 * d * nz;
  const l = Math.hypot(rx, ry, rz) || 1;
  return [rx / l, ry / l, rz / l];
}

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

function fresnel(cosi, etaI, etaT) {
  const c = clamp01(cosi);
  const sin2 = (etaI / etaT) * (etaI / etaT) * (1 - c * c);
  if (sin2 >= 1) return 1;
  const cost = Math.sqrt(1 - sin2);
  const rs = (etaI * c - etaT * cost) / (etaI * c + etaT * cost);
  const rp = (etaT * c - etaI * cost) / (etaT * c + etaI * cost);
  return 0.5 * (rs * rs + rp * rp);
}

function jitterCone(dx, dy, dz, roughness, rng) {
  const maxAngle = roughness * roughness * 1.4;
  const r1 = rng();
  const r2 = rng();
  const cosT = 1 - r1 * (1 - Math.cos(maxAngle));
  const sinT = Math.sqrt(Math.max(0, 1 - cosT * cosT));
  const phi = r2 * Math.PI * 2;
  const frame = tangentFrame(dx, dy, dz);
  const lx = Math.cos(phi) * sinT;
  const ly = Math.sin(phi) * sinT;
  const lz = cosT;
  const rx = frame[0] * lx + frame[3] * ly + dx * lz;
  const ry = frame[1] * lx + frame[4] * ly + dy * lz;
  const rz = frame[2] * lx + frame[5] * ly + dz * lz;
  const l = Math.hypot(rx, ry, rz) || 1;
  return [rx / l, ry / l, rz / l];
}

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

function offset(px, py, pz, nx, ny, nz, sign, eps = 0.003) {
  const e = eps * sign;
  return [px + nx * e, py + ny * e, pz + nz * e];
}

function hashSeed(x, y, s, salt) {
  let h = (Math.imul(x + 1, 374761393) + Math.imul(y + 1, 668265263) + Math.imul(s + 1, 1440672751) + salt * 17) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}

function mulberry32(a) {
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(x, y) {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

const QMC_PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29];
const qmc = { on: false, light: 0, u: new Float64Array(10) };

function radicalInverse(base, n) {
  let inv = 0;
  let digit = 1;
  while (n > 0) {
    digit /= base;
    inv += digit * (n % base);
    n = Math.floor(n / base);
  }
  return inv;
}

function armQmc(sample, px, py) {
  qmc.on = true;
  qmc.light = 0;
  const scramble = (px * 0.754877666 + py * 0.56984029) % 1;
  const scramble2 = (px * 0.56984029 + py * 0.414213562) % 1;
  for (let d = 0; d < 10; d++) {
    const shift = d < 4 ? scramble : scramble2;
    qmc.u[d] = (radicalInverse(QMC_PRIMES[d], sample + 1) + shift) % 1;
  }
}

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

export function denoise(color, guide, w, h) {
  const kernel = [1 / 16, 1 / 4, 3 / 8, 1 / 4, 1 / 16];
  let src = new Float32Array(color);
  let dst = new Float32Array(color.length);
  for (let pass = 0; pass < 4; pass++) {
    const step = 1 << pass;
    const sigmaColor = 1.6 / (1 << pass);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const g = i * 8;
        const cr = src[i * 3];
        const cg = src[i * 3 + 1];
        const cb = src[i * 3 + 2];
        const nr = guide[g + 3];
        const ng = guide[g + 4];
        const nb = guide[g + 5];
        const depth = guide[g + 6];
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let sw = 0;
        for (let ky = -2; ky <= 2; ky++) {
          const yy = y + ky * step;
          if (yy < 0 || yy >= h) continue;
          const kwy = kernel[ky + 2];
          for (let kx = -2; kx <= 2; kx++) {
            const xx = x + kx * step;
            if (xx < 0 || xx >= w) continue;
            const j = yy * w + xx;
            const q = j * 8;
            const dnx = nr - guide[q + 3];
            const dny = ng - guide[q + 4];
            const dnz = nb - guide[q + 5];
            const nd = dnx * dnx + dny * dny + dnz * dnz;
            if (nd > 0.35) continue;
            const dax = guide[g] - guide[q];
            const day = guide[g + 1] - guide[q + 1];
            const daz = guide[g + 2] - guide[q + 2];
            const ad = dax * dax + day * day + daz * daz;
            if (ad > 0.2) continue;
            const dd = depth - guide[q + 6];
            const depthScale = Math.max(0.08, depth * 0.12);
            const wn = Math.exp(-nd / 0.08);
            const wa = Math.exp(-ad / 0.04);
            const wd = Math.exp(-(dd * dd) / (depthScale * depthScale));
            let wc = 1;
            const dr = cr - src[j * 3];
            const dg = cg - src[j * 3 + 1];
            const db = cb - src[j * 3 + 2];
            const cd = dr * dr + dg * dg + db * db;
            const shiny = guide[g + 7] > 0.5 || guide[q + 7] > 0.5;
            if (shiny) wc = Math.exp(-cd / 0.015);
            else if (pass > 0) wc = Math.exp(-cd / (sigmaColor * sigmaColor));
            const weight = kwy * kernel[kx + 2] * wn * wa * wd * wc;
            sr += src[j * 3] * weight;
            sg += src[j * 3 + 1] * weight;
            sb += src[j * 3 + 2] * weight;
            sw += weight;
          }
        }
        const inv = sw > 1e-6 ? 1 / sw : 0;
        if (sw <= 1e-6) {
          dst[i * 3] = cr;
          dst[i * 3 + 1] = cg;
          dst[i * 3 + 2] = cb;
        } else {
          dst[i * 3] = sr * inv;
          dst[i * 3 + 1] = sg * inv;
          dst[i * 3 + 2] = sb * inv;
        }
      }
    }
    const swap = src;
    src = dst;
    dst = swap;
  }
  return new Float32Array(src);
}

function sampleLight(light, kind, rng, settings) {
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
  const e = windowDiffuse(u, v);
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

function emissionOf(rec) {
  if (rec.role === "lamp") return [rec.mat.er, rec.mat.eg, rec.mat.eb];
  if (rec.role === "back") return windowView(rec.px, rec.py);
  return [0, 0, 0];
}

function windowView(x, y) {
  const u = (x - WIN.x0) / (WIN.x1 - WIN.x0);
  const v = (y - WIN.y0) / (WIN.y1 - WIN.y0);
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  const sky = skyGradient(v);
  const mu = u - 0.46;
  const mv = v - 0.64;
  const md = Math.hypot(mu * 1.05, mv);
  let r = sky[0] * 2.6;
  let g = sky[1] * 2.6;
  let b = sky[2] * 2.6;
  if (md < 0.02) {
    r += 1.85;
    g += 1.72;
    b += 1.58;
  }
  const corona = Math.exp(-md * md * 90);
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
    const s = Math.exp(-d * 14000);
    r += s * 8;
    g += s * 8.5;
    b += s * 10;
  }
  return [r, g, b];
}

function windowDiffuse(u, v) {
  const sky = skyGradient(v);
  return [sky[0] * 0.38, sky[1] * 0.38, sky[2] * 0.38];
}

function skyGradient(v) {
  const t = smoothstep(0.02, 0.62, v);
  const hr = 1.15;
  const hg = 0.46;
  const hb = 0.2;
  const zr = 0.05;
  const zg = 0.09;
  const zb = 0.2;
  return [hr + (zr - hr) * t, hg + (zg - hg) * t, hb + (zb - hb) * t];
}

function skyColor(dx, dy, dz) {
  const up = clamp01(dy * 0.5 + 0.5);
  const horizon = [0.55, 0.28, 0.16];
  const zenith = [0.015, 0.02, 0.06];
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
  if (dy > 0.2) {
    const sx = Math.floor(dx * 48);
    const sy = Math.floor(dy * 48);
    const sz = Math.floor(dz * 48);
    if (hash2(sx * 17 + sz, sy * 13) > 0.993) {
      r += 2.4;
      g += 2.5;
      b += 2.8;
    }
  }
  return [r, g, b];
}

function smoothstep(a, b, x) {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}

function albedoOf(rec, settings) {
  const mat = rec.mat;
  if (rec.role === "floor") return floorAlbedo(rec.px, rec.pz);
  if (rec.role === "left") return leftWall(rec.py, rec.pz, mat);
  if (rec.role === "back") return [0.16, 0.145, 0.13];
  return [mat.ar, mat.ag, mat.ab];
}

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

function mirrorInterior(y, z) {
  const z0 = 0.05;
  const z1 = 1.42;
  const y0 = 0.32;
  const y1 = 1.48;
  const border = 0.055;
  return z > z0 + border && z < z1 - border && y > y0 + border && y < y1 - border;
}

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

function buildScene(objText) {
  const ceramic = matOpaque({
    ar: 0.74, ag: 0.71, ab: 0.64,
    kd: 0.94, ks: 0.26, ka: 0.04, shininess: 42, roughness: 0.38, reflect: 0.32,
  });
  const stone = matOpaque({
    ar: 0.45, ag: 0.42, ab: 0.37,
    kd: 0.9, ks: 0.06, ka: 0.04, shininess: 18, roughness: 0.55, reflect: 0.35,
  });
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
    kd: 0.7, ks: 0.12, ka: 0.02, shininess: 28, roughness: 0.28, reflect: 0.72,
  });
  const wood = matOpaque({
    ar: 0.32, ag: 0.17, ab: 0.08,
    kd: 0.8, ks: 0.12, ka: 0.03, shininess: 28, roughness: 0.38, reflect: 0.4,
  });
  const gold = matMetal({ ar: 1, ag: 0.72, ab: 0.28, roughness: 0.07 });
  const mirrorMat = matMetal({ ar: 0.97, ag: 0.97, ab: 0.96, roughness: 0.015 });
  const crystal = matGlass({
    ior: 1.52,
    absorption: [0.18, 0.14, 0.1],
    disperse: true,
  });
  const ruby = matGlass({
    ior: 1.76,
    absorption: [0.35, 6.5, 6.2],
    disperse: false,
  });
  const lampEmit = { er: 7.5, eg: 4.8, eb: 2.8 };

  const planes = [
    plane(0, 1, 0, 0, floor, "floor"),
    plane(0, -1, 0, -2.55, plasterC, "ceiling"),
    plane(0, 0, 1, WIN.z, plasterB, "back"),
    plane(0, 0, -1, -4.4, plasterB, "front"),
    plane(1, 0, 0, -2.25, plasterL, "left"),
    plane(-1, 0, 0, -2.25, plasterR, "right"),
  ];

  let teapot = null;
  let teapotSource = "程序生成";
  if (objText) {
    const loaded = parseOBJ(objText);
    if (loaded.count > 100) {
      teapot = loaded;
      teapotSource = "teapot.obj";
    }
  }
  if (!teapot) teapot = buildTeapot();
  const pedY = 0.14;
  placeMesh(teapot, 0.64, pedY, -0.02, -0.02, -0.35);

  const spheres = [
    sphere(-0.72, 0.27, 0.22, 0.26, crystal, "crystal"),
    sphere(0.34, 0.125, 0.58, 0.12, ruby, "ruby"),
    sphere(0.78, 0.19, -0.42, 0.18, gold, "gold"),
    sphere(teapot.knob[0], teapot.knob[1], teapot.knob[2], 0.046, ceramic, "knob"),
  ];
  const cylinders = [cylinder(-0.02, -0.02, 0.42, 0, pedY, stone, "pedestal")];
  const boxes = windowFrames(wood);
  const lamp = makeLamp(lampEmit);
  const fillEmit = { er: 4.2, eg: 4.0, eb: 3.6 };
  const fill = makeQuad(0.15, 2.28, 1.55, 0.05, -0.86, -0.5, 0.85, 0.55, emissiveMat(fillEmit), "fill", true);
  const standing = makeQuad(1.15, 0.58, 0.05, -0.72, 0.0, 0.69, 0.28, 0.48, mirrorMat, "mirror", false);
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
  const mesh = teapot.mesh;
  mesh.mat = ceramic;

  return {
    planes,
    spheres,
    cylinders,
    boxes,
    quads,
    lights,
    mesh,
    mirror: mirrorMat,
    stats: {
      triangles: teapot.count,
      spheres: spheres.length,
      planes: planes.length,
      source: teapotSource,
    },
    leftMirror: mirrorMat,
  };
}

function placeMesh(teapot, scale, y0, x, z, rot) {
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const pos = teapot.positions;
  const nrm = teapot.normals;
  let minY = 1e9;
  const tmp = new Float32Array(pos.length);
  for (let i = 0; i < pos.length; i += 3) {
    const px = pos[i];
    const py = pos[i + 1];
    const pz = pos[i + 2];
    const rx = px * cos + pz * sin;
    const rz = -px * sin + pz * cos;
    tmp[i] = rx * scale;
    tmp[i + 1] = py * scale;
    tmp[i + 2] = rz * scale;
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
  const kx = k[0] * cos + k[2] * sin;
  const kz = -k[0] * sin + k[2] * cos;
  teapot.knob = [kx * scale + x, k[1] * scale - minY + y0, kz * scale + z];
  teapot.mesh = buildBVH(teapot.positions, teapot.normals, teapot.indices, teapot.mat);
}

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
    cornerU: ux * hu * 2,
    cornerV: vx * hv * 2,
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

function plane(nx, ny, nz, w, mat, role) {
  return { nx, ny, nz, w, mat, role };
}

function sphere(x, y, z, r, mat, role) {
  return { x, y, z, r, mat, role };
}

function cylinder(x, z, r, y0, y1, mat, role) {
  return { x, z, r, y0, y1, mat, role };
}

function box(x0, x1, y0, y1, z0, z1, mat, role) {
  return { x0, x1, y0, y1, z0, z1, mat, role };
}

function matOpaque(o) {
  return {
    kind: "opaque",
    metal: false,
    ...o,
  };
}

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

function makeHit() {
  return {
    t: 0, px: 0, py: 0, pz: 0, nx: 0, ny: 0, nz: 0,
    mat: null, role: "", emissive: false, prim: "",
  };
}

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

function hitMesh(mesh, ox, oy, oz, dx, dy, dz, tMin, tMax, rec) {
  if (!mesh) return false;
  const stack = mesh.stack;
  let sp = 0;
  stack[sp++] = mesh.root;
  let hit = false;
  const tris = mesh.tris;
  const stride = 21;
  while (sp) {
    const node = stack[--sp];
    if (!aabbHit(node, ox, oy, oz, dx, dy, dz, tMin, tMax)) continue;
    if (node.leaf) {
      for (let i = 0; i < node.count; i++) {
        const o = (node.start + i) * stride;
        const ax = tris[o];
        const ay = tris[o + 1];
        const az = tris[o + 2];
        const e1x = tris[o + 3];
        const e1y = tris[o + 4];
        const e1z = tris[o + 5];
        const e2x = tris[o + 6];
        const e2y = tris[o + 7];
        const e2z = tris[o + 8];
        const pxv = dy * e2z - dz * e2y;
        const pyv = dz * e2x - dx * e2z;
        const pzv = dx * e2y - dy * e2x;
        const det = e1x * pxv + e1y * pyv + e1z * pzv;
        if (Math.abs(det) < 1e-9) continue;
        const inv = 1 / det;
        const tx = ox - ax;
        const ty = oy - ay;
        const tz = oz - az;
        const u = (tx * pxv + ty * pyv + tz * pzv) * inv;
        if (u < 0 || u > 1) continue;
        const qx = ty * e1z - tz * e1y;
        const qy = tz * e1x - tx * e1z;
        const qz = tx * e1y - ty * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (t > tMin && t < tMax) {
          tMax = t;
          const w0 = 1 - u - v;
          const nx = tris[o + 9] * w0 + tris[o + 12] * u + tris[o + 15] * v;
          const ny = tris[o + 10] * w0 + tris[o + 13] * u + tris[o + 16] * v;
          const nz = tris[o + 11] * w0 + tris[o + 14] * u + tris[o + 17] * v;
          const nl = Math.hypot(nx, ny, nz) || 1;
          rec.t = t;
          rec.px = ox + dx * t;
          rec.py = oy + dy * t;
          rec.pz = oz + dz * t;
          rec.nx = nx / nl;
          rec.ny = ny / nl;
          rec.nz = nz / nl;
          rec.mat = mesh.mat;
          rec.role = "teapot";
          rec.emissive = false;
          rec.prim = "mesh";
          hit = true;
        }
      }
    } else {
      stack[sp++] = node.left;
      stack[sp++] = node.right;
    }
  }
  return hit;
}

function aabbHit(node, ox, oy, oz, dx, dy, dz, tMin, tMax) {
  let t0 = tMin;
  let t1 = tMax;
  const o = [ox, oy, oz];
  const d = [dx, dy, dz];
  for (let a = 0; a < 3; a++) {
    const da = d[a];
    if (Math.abs(da) < 1e-12) {
      if (o[a] < node.min[a] || o[a] > node.max[a]) return false;
      continue;
    }
    const inv = 1 / da;
    let ta = (node.min[a] - o[a]) * inv;
    let tb = (node.max[a] - o[a]) * inv;
    if (ta > tb) {
      const tmp = ta;
      ta = tb;
      tb = tmp;
    }
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  return true;
}

function buildBVH(positions, normals, indices, mat) {
  const count = indices.length / 3;
  const stride = 21;
  const tris = new Float32Array(count * stride);
  const items = new Array(count);
  for (let i = 0; i < count; i++) {
    const ia = indices[i * 3];
    const ib = indices[i * 3 + 1];
    const ic = indices[i * 3 + 2];
    const a = ia * 3;
    const b = ib * 3;
    const c = ic * 3;
    const ax = positions[a];
    const ay = positions[a + 1];
    const az = positions[a + 2];
    const bx = positions[b];
    const by = positions[b + 1];
    const bz = positions[b + 2];
    const cx = positions[c];
    const cy = positions[c + 1];
    const cz = positions[c + 2];
    const o = i * stride;
    tris[o] = ax;
    tris[o + 1] = ay;
    tris[o + 2] = az;
    tris[o + 3] = bx - ax;
    tris[o + 4] = by - ay;
    tris[o + 5] = bz - az;
    tris[o + 6] = cx - ax;
    tris[o + 7] = cy - ay;
    tris[o + 8] = cz - az;
    tris[o + 9] = normals[a];
    tris[o + 10] = normals[a + 1];
    tris[o + 11] = normals[a + 2];
    tris[o + 12] = normals[b];
    tris[o + 13] = normals[b + 1];
    tris[o + 14] = normals[b + 2];
    tris[o + 15] = normals[c];
    tris[o + 16] = normals[c + 1];
    tris[o + 17] = normals[c + 2];
    const min = [
      Math.min(ax, bx, cx),
      Math.min(ay, by, cy),
      Math.min(az, bz, cz),
    ];
    const max = [
      Math.max(ax, bx, cx),
      Math.max(ay, by, cy),
      Math.max(az, bz, cz),
    ];
    items[i] = {
      index: i,
      min,
      max,
      c: [(min[0] + max[0]) * 0.5, (min[1] + max[1]) * 0.5, (min[2] + max[2]) * 0.5],
    };
  }
  const ordered = new Float32Array(tris.length);
  let cursor = 0;
  function emitRange(list) {
    const start = cursor;
    for (let i = 0; i < list.length; i++) {
      const src = list[i].index * stride;
      const dst = cursor * stride;
      for (let k = 0; k < stride; k++) ordered[dst + k] = tris[src + k];
      cursor++;
    }
    return start;
  }
  function boundsOf(list) {
    const min = [1e9, 1e9, 1e9];
    const max = [-1e9, -1e9, -1e9];
    for (let i = 0; i < list.length; i++) {
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], list[i].min[a]);
        max[a] = Math.max(max[a], list[i].max[a]);
      }
    }
    return { min, max };
  }
  function split(list) {
    const box = boundsOf(list);
    if (list.length <= 4) {
      const start = emitRange(list);
      return { leaf: true, start, count: list.length, min: box.min, max: box.max };
    }
    const ext = [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
    let axis = 0;
    if (ext[1] > ext[axis]) axis = 1;
    if (ext[2] > ext[axis]) axis = 2;
    list.sort((p, q) => p.c[axis] - q.c[axis]);
    const mid = list.length >> 1;
    const left = split(list.slice(0, mid));
    const right = split(list.slice(mid));
    return { leaf: false, left, right, min: box.min, max: box.max };
  }
  const root = split(items);
  return { tris: ordered, root, mat, stack: new Array(64) };
}

export function parseOBJ(text) {
  const vertices = [];
  const normals = [];
  const positions = [];
  const outNormals = [];
  const indices = [];
  const welded = new Map();
  const needsNormal = new Set();
  function take(vi, ni) {
    if (!Number.isFinite(vi) || vi === 0) return null;
    if (vi < 0) vi = vertices.length + vi + 1;
    if (ni < 0) ni = normals.length + ni + 1;
    if (vi < 1 || vi > vertices.length) return null;
    if (ni > normals.length) return null;
    const key = vi + "/" + ni;
    const existing = welded.get(key);
    if (existing !== undefined) return existing;
    const p = vertices[vi - 1];
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) return null;
    let stored = null;
    if (ni > 0) {
      const n = normals[ni - 1];
      if (!n || !Number.isFinite(n[0]) || !Number.isFinite(n[1]) || !Number.isFinite(n[2])) return null;
      stored = n;
    }
    const id = positions.length / 3;
    positions.push(p[0], p[1], p[2]);
    if (stored) outNormals.push(stored[0], stored[1], stored[2]);
    else {
      outNormals.push(0, 0, 0);
      needsNormal.add(id);
    }
    welded.set(key, id);
    return id;
  }
  const lines = text.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex].trim();
    if (!line || line.charCodeAt(0) === 35) continue;
    const parts = line.split(/\s+/);
    const tag = parts[0];
    if (tag === "v" && parts.length >= 4) vertices.push([+parts[1], +parts[2], +parts[3]]);
    else if (tag === "vn" && parts.length >= 4) normals.push([+parts[1], +parts[2], +parts[3]]);
    else if (tag === "f" && parts.length >= 4) {
      const refs = [];
      let bad = null;
      for (let i = 1; i < parts.length; i++) {
        const bits = parts[i].split("/");
        const vi = +bits[0];
        const ni = bits.length > 2 && bits[2] !== "" ? +bits[2] : 0;
        let resolved = vi;
        if (vi < 0) resolved = vertices.length + vi + 1;
        let resolvedN = ni;
        if (ni < 0) resolvedN = normals.length + ni + 1;
        const vertexOk = Number.isFinite(vi) && vi !== 0 && resolved >= 1 && resolved <= vertices.length;
        const normalOk = ni === 0 || (resolvedN >= 1 && resolvedN <= normals.length);
        if (!vertexOk || !normalOk) {
          bad = parts[i];
          break;
        }
        refs.push([vi, ni]);
      }
      if (bad != null || refs.length < 3) {
        console.warn(`OBJ 第 ${lineIndex + 1} 行索引无效（${bad || line}），已跳过`);
        continue;
      }
      const ids = [];
      for (const [vi, ni] of refs) {
        const id = take(vi, ni);
        if (id == null) {
          bad = `${vi}/${ni}`;
          break;
        }
        ids.push(id);
      }
      if (bad != null || ids.length < 3) {
        console.warn(`OBJ 第 ${lineIndex + 1} 行索引无效（${bad || line}），已跳过`);
        continue;
      }
      for (let i = 1; i + 1 < ids.length; i++) {
        const a = ids[0];
        const b = ids[i];
        const c = ids[i + 1];
        indices.push(a, b, c);
        const ax = positions[a * 3];
        const ay = positions[a * 3 + 1];
        const az = positions[a * 3 + 2];
        const bx = positions[b * 3] - ax;
        const by = positions[b * 3 + 1] - ay;
        const bz = positions[b * 3 + 2] - az;
        const cx = positions[c * 3] - ax;
        const cy = positions[c * 3 + 1] - ay;
        const cz = positions[c * 3 + 2] - az;
        const nx = by * cz - bz * cy;
        const ny = bz * cx - bx * cz;
        const nz = bx * cy - by * cx;
        if (nx * nx + ny * ny + nz * nz < 1e-20) continue;
        for (const id of [a, b, c]) {
          if (!needsNormal.has(id)) continue;
          outNormals[id * 3] += nx;
          outNormals[id * 3 + 1] += ny;
          outNormals[id * 3 + 2] += nz;
        }
      }
    }
  }
  for (const id of needsNormal) {
    const o = id * 3;
    const len = Math.hypot(outNormals[o], outNormals[o + 1], outNormals[o + 2]);
    if (len < 1e-12) {
      outNormals[o] = 0;
      outNormals[o + 1] = 1;
      outNormals[o + 2] = 0;
    } else {
      outNormals[o] /= len;
      outNormals[o + 1] /= len;
      outNormals[o + 2] /= len;
    }
  }
  return {
    positions: Float32Array.from(positions),
    normals: Float32Array.from(outNormals),
    indices: Uint32Array.from(indices),
    count: indices.length / 3,
    knobLocal: [0, 1.34, 0],
  };
}

export function teapotToOBJ() {
  const mesh = buildTeapot();
  const lines = [
    "# teapot.obj",
    "# Tessellated teapot for the CPU ray tracer.",
    "# Body and lid are surfaces of revolution; spout and handle are tubes swept along cubic Bezier curves.",
  ];
  const pos = mesh.positions;
  const nrm = mesh.normals;
  for (let i = 0; i < pos.length; i += 3) {
    lines.push(`v ${pos[i].toFixed(5)} ${pos[i + 1].toFixed(5)} ${pos[i + 2].toFixed(5)}`);
  }
  for (let i = 0; i < nrm.length; i += 3) {
    lines.push(`vn ${nrm[i].toFixed(5)} ${nrm[i + 1].toFixed(5)} ${nrm[i + 2].toFixed(5)}`);
  }
  const idx = mesh.indices;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] + 1;
    const b = idx[i + 1] + 1;
    const c = idx[i + 2] + 1;
    lines.push(`f ${a}//${a} ${b}//${b} ${c}//${c}`);
  }
  return lines.join("\n") + "\n";
}

function buildTeapot() {
  const positions = [];
  const normals = [];
  const indices = [];
  const body = [
    [0.0, 0.4],
    [0.02, 0.48],
    [0.08, 0.62],
    [0.18, 0.78],
    [0.34, 0.9],
    [0.5, 0.92],
    [0.64, 0.78],
    [0.76, 0.58],
    [0.88, 0.44],
    [1.0, 0.38],
    [1.08, 0.42],
    [1.14, 0.52],
  ];
  addRevolution(positions, normals, indices, (t) => catmull(body, t), 36, 48, true);
  const lid = [
    [0.98, 0.36],
    [1.02, 0.4],
    [1.08, 0.34],
    [1.16, 0.22],
    [1.24, 0.1],
    [1.3, 0.0],
  ];
  addRevolution(positions, normals, indices, (t) => catmull(lid, t), 16, 32, true);
  addTube(
    positions,
    normals,
    indices,
    [
      [0.55, 0.55, 0],
      [1.05, 0.5, 0],
      [1.45, 0.95, 0],
      [1.18, 1.2, 0],
    ],
    0.09,
    0.035,
    18,
    14,
    true
  );
  addTube(
    positions,
    normals,
    indices,
    [
      [-0.5, 0.38, 0],
      [-1.25, 0.32, 0],
      [-1.32, 0.98, 0],
      [-0.42, 0.98, 0],
    ],
    0.055,
    0.05,
    16,
    12,
    true
  );
  const knobLocal = [0, 1.34, 0];
  return {
    positions: Float32Array.from(positions),
    normals: Float32Array.from(normals),
    indices: Uint32Array.from(indices),
    count: indices.length / 3,
    knobLocal,
    mat: null,
  };
}

function addRevolution(positions, normals, indices, profile, stacks, slices, capBottom) {
  const base = positions.length / 3;
  for (let i = 0; i <= stacks; i++) {
    const p = profile(i / stacks);
    let nr = p.dy;
    let ny = -p.dr;
    const nl = Math.hypot(nr, ny) || 1;
    nr /= nl;
    ny /= nl;
    for (let j = 0; j <= slices; j++) {
      const th = (j / slices) * Math.PI * 2;
      const c = Math.cos(th);
      const s = Math.sin(th);
      positions.push(p.r * c, p.y, p.r * s);
      normals.push(nr * c, ny, nr * s);
    }
  }
  const row = slices + 1;
  for (let i = 0; i < stacks; i++) {
    for (let j = 0; j < slices; j++) {
      const a = base + i * row + j;
      const b = a + 1;
      const c = a + row;
      const d = c + 1;
      pushTri(indices, a, c, b);
      pushTri(indices, b, c, d);
    }
  }
  if (capBottom) {
    const p0 = profile(0);
    const center = positions.length / 3;
    positions.push(0, p0.y, 0);
    normals.push(0, p0.dy >= 0 ? -1 : 1, 0);
    const ySign = p0.dy >= 0 ? -1 : 1;
    normals[normals.length - 2] = ySign;
    for (let j = 0; j < slices; j++) {
      const a = base + j;
      const b = base + j + 1;
      if (ySign < 0) pushTri(indices, center, b, a);
      else pushTri(indices, center, a, b);
    }
  }
}

function addTube(positions, normals, indices, bez, r0, r1, steps, slices, cap) {
  const base = positions.length / 3;
  const frames = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const p = cubic(bez, t);
    const tang = cubicTan(bez, t);
    const tl = Math.hypot(tang[0], tang[1], tang[2]) || 1;
    const tx = tang[0] / tl;
    const ty = tang[1] / tl;
    const tz = tang[2] / tl;
    let hx = 0;
    let hy = 0;
    let hz = 1;
    const dot = hx * tx + hy * ty + hz * tz;
    hx -= tx * dot;
    hy -= ty * dot;
    hz -= tz * dot;
    let hl = Math.hypot(hx, hy, hz);
    if (hl < 1e-4) {
      hx = 0;
      hy = 1;
      hz = 0;
      const d2 = hx * tx + hy * ty + hz * tz;
      hx -= tx * d2;
      hy -= ty * d2;
      hz -= tz * d2;
      hl = Math.hypot(hx, hy, hz) || 1;
    }
    hx /= hl;
    hy /= hl;
    hz /= hl;
    const bx = ty * hz - tz * hy;
    const by = tz * hx - tx * hz;
    const bz = tx * hy - ty * hx;
    frames.push({ p, hx, hy, hz, bx, by, bz, r: r0 + (r1 - r0) * t, tx, ty, tz });
  }
  for (let i = 0; i <= steps; i++) {
    const f = frames[i];
    for (let j = 0; j <= slices; j++) {
      const th = (j / slices) * Math.PI * 2;
      const c = Math.cos(th);
      const s = Math.sin(th);
      const nx = f.hx * c + f.bx * s;
      const ny = f.hy * c + f.by * s;
      const nz = f.hz * c + f.bz * s;
      positions.push(f.p[0] + nx * f.r, f.p[1] + ny * f.r, f.p[2] + nz * f.r);
      normals.push(nx, ny, nz);
    }
  }
  const row = slices + 1;
  for (let i = 0; i < steps; i++) {
    for (let j = 0; j < slices; j++) {
      const a = base + i * row + j;
      const b = a + 1;
      const c = a + row;
      const d = c + 1;
      pushTri(indices, a, c, b);
      pushTri(indices, b, c, d);
    }
  }
  if (cap) {
    capRing(positions, normals, indices, frames[0], base, slices, true);
    capRing(positions, normals, indices, frames[steps], base + steps * row, slices, false);
  }
}

function capRing(positions, normals, indices, frame, ringStart, slices, startCap) {
  const center = positions.length / 3;
  const s = startCap ? -1 : 1;
  positions.push(frame.p[0], frame.p[1], frame.p[2]);
  normals.push(frame.tx * s, frame.ty * s, frame.tz * s);
  for (let j = 0; j < slices; j++) {
    const a = ringStart + j;
    const b = ringStart + j + 1;
    if (startCap) pushTri(indices, center, a, b);
    else pushTri(indices, center, b, a);
  }
}

function pushTri(indices, a, b, c) {
  indices.push(a, b, c);
}

function catmull(points, t) {
  const n = points.length - 1;
  const x = Math.min(n - 0.0001, Math.max(0, t * n));
  const i = Math.floor(x);
  const u = x - i;
  const p0 = points[Math.max(0, i - 1)];
  const p1 = points[i];
  const p2 = points[Math.min(n, i + 1)];
  const p3 = points[Math.min(n, i + 2)];
  const y = cr(p0[0], p1[0], p2[0], p3[0], u);
  const r = cr(p0[1], p1[1], p2[1], p3[1], u);
  const dy = crd(p0[0], p1[0], p2[0], p3[0], u);
  const dr = crd(p0[1], p1[1], p2[1], p3[1], u);
  return { y, r: Math.max(0, r), dy, dr };
}

function cr(p0, p1, p2, p3, u) {
  return 0.5 * (
    2 * p1 +
    (-p0 + p2) * u +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * u * u +
    (-p0 + 3 * p1 - 3 * p2 + p3) * u * u * u
  );
}

function crd(p0, p1, p2, p3, u) {
  return 0.5 * (
    (-p0 + p2) +
    2 * (2 * p0 - 5 * p1 + 4 * p2 - p3) * u +
    3 * (-p0 + 3 * p1 - 3 * p2 + p3) * u * u
  );
}

function cubic(p, t) {
  const u = 1 - t;
  const uu = u * u;
  const tt = t * t;
  const c0 = uu * u;
  const c1 = 3 * uu * t;
  const c2 = 3 * u * tt;
  const c3 = tt * t;
  return [
    c0 * p[0][0] + c1 * p[1][0] + c2 * p[2][0] + c3 * p[3][0],
    c0 * p[0][1] + c1 * p[1][1] + c2 * p[2][1] + c3 * p[3][1],
    c0 * p[0][2] + c1 * p[1][2] + c2 * p[2][2] + c3 * p[3][2],
  ];
}

function cubicTan(p, t) {
  const u = 1 - t;
  return [
    3 * u * u * (p[1][0] - p[0][0]) + 6 * u * t * (p[2][0] - p[1][0]) + 3 * t * t * (p[3][0] - p[2][0]),
    3 * u * u * (p[1][1] - p[0][1]) + 6 * u * t * (p[2][1] - p[1][1]) + 3 * t * t * (p[3][1] - p[2][1]),
    3 * u * u * (p[1][2] - p[0][2]) + 6 * u * t * (p[2][2] - p[1][2]) + 3 * t * t * (p[3][2] - p[2][2]),
  ];
}
