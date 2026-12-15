/**
 * 曝光、泛光、色调映射、降噪。
 * 夜窗的积分器在 render.js，画面后处理集中在这里。
 */

// 月亮和星星可以到十几。壶身大约 2，必须参与自动曝光，否则会被压成一片白。
const EXPOSURE_IGNORE_ABOVE = 6;

/**
 * 画面亮度的对数平均，给自动曝光当「这张图有多亮」。
 * 亮度用 Rec.709 系数。低于 1e-4 的接近黑像素丢掉，避免 log 被零拉向负无穷。
 * 高于 6 的像素也丢掉：月亮和星可以到十几，若算进去，整间屋子会被压暗。
 * 壶身大约在 2 附近，必须留下，否则曝光按墙来定，壶身会坐进色调曲线的平顶。
 * @param {Float32Array} hdr 线性 RGB，三个一组
 * @returns {number}
 */
export function logAverage(hdr) {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < hdr.length; i += 3) {
    const y = hdr[i] * 0.2126 + hdr[i + 1] * 0.7152 + hdr[i + 2] * 0.0722;
    if (y > 1e-4 && y < EXPOSURE_IGNORE_ABOVE) {
      sum += Math.log(y);
      n++;
    }
  }
  if (!n) return 0.05;
  return Math.exp(sum / n);
}

/**
 * 把对数平均亮度映到一个关键值。曝光 = key / 平均亮度，乘上 HDR 后中灰靠近 key。
 * @param {number} avg logAverage 的结果
 * @param {number} [key=0.2] 希望中灰落到的线性亮度
 * @returns {number}
 */
export function exposureForKey(avg, key = 0.2) {
  return key / Math.max(avg, 1e-4);
}

/**
 * 决定整张图乘多少曝光。对数平均照顾暗部，第 94 百分位再限制亮部。
 * 两者取更严的那个，并夹在 0.16 和 0.62 之间。
 * 这样壶身乘完曝光仍落在 ACES 还有斜率的一段，肩上的 Blinn 高光不会和漫反射糊成同一级灰。
 * @param {Float32Array} hdr
 * @returns {number}
 */
export function chooseExposure(hdr) {
  // 对数平均照顾暗部。第 94 百分位收到 0.52，壶身落在 ACES 还有斜率的一段，高光才分得出来。
  const auto = exposureForKey(logAverage(hdr), 0.16);
  const hi = highlightLevel(hdr, 0.94);
  const hold = 0.52 / Math.max(hi, 0.05);
  return Math.min(0.62, hold, Math.max(0.16, auto));
}

/**
 * 亮度直方图上的一个百分位。64 个箱子铺在 0 到「曝光忽略阈值」上，跳过几乎全黑和月亮。
 * 用来知道「比较亮、但还不是月亮」的像素有多亮，避免只看平均值时高光被少数亮点代表。
 * @param {number} fraction 0 到 1，0.94 表示第 94 百分位
 * @returns {number} 线性亮度
 */
function highlightLevel(hdr, fraction) {
  const bins = new Uint32Array(64);
  const maxL = EXPOSURE_IGNORE_ABOVE;
  let n = 0;
  for (let i = 0; i < hdr.length; i += 3) {
    const y = hdr[i] * 0.2126 + hdr[i + 1] * 0.7152 + hdr[i + 2] * 0.0722;
    if (y <= 1e-4 || y >= maxL) continue;
    bins[Math.min(63, (y / maxL) * 64 | 0)]++;
    n++;
  }
  if (!n) return 0.4;
  const target = n * fraction;
  let acc = 0;
  for (let b = 0; b < 64; b++) {
    acc += bins[b];
    if (acc >= target) return ((b + 0.5) / 64) * maxL;
  }
  return maxL * 0.5;
}

/**
 * 把超过阈值的高光抽到四分之一分辨率，模糊两次，再加回原图。
 * 缩小用块平均，放大用双线性。早先用浮点下标去读 Float32Array，读出来是空的，画面变成一道亮三道黑；
 * 取整之后若用最近邻，星星又变成方块。所以贴回必须双线性。
 * 月亮和灯边会轻轻亮一圈，不会铺成格子。
 * @param {Float32Array} hdr 不会被改写
 * @param {number} [strength=0.28] 页面实际传入 0.18
 * @returns {Float32Array} 新的线性 RGB
 */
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
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const s = sampleBilinear3(small, dw, dh, u, v);
      const o = (y * w + x) * 3;
      out[o] += s[0] * strength;
      out[o + 1] += s[1] * strength;
      out[o + 2] += s[2] * strength;
    }
  }
  return out;
}

/**
 * 在缩小后的高光缓冲上做双线性取样。u、v 是原图的 0–1 纹理坐标。
 * 越界的 texel 夹到边缘，权重为 0 的角不再读取。
 * @returns {number[]} RGB
 */
function sampleBilinear3(buf, dw, dh, u, v) {
  const x = u * dw - 0.5;
  const y = v * dh - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const tx = x - x0;
  const ty = y - y0;
  let r = 0;
  let g = 0;
  let b = 0;
  const taps = [
    [x0, y0, (1 - tx) * (1 - ty)],
    [x0 + 1, y0, tx * (1 - ty)],
    [x0, y0 + 1, (1 - tx) * ty],
    [x0 + 1, y0 + 1, tx * ty],
  ];
  for (let i = 0; i < 4; i++) {
    const ix = taps[i][0];
    const iy = taps[i][1];
    const wgt = taps[i][2];
    if (wgt === 0) continue;
    const cx = ix < 0 ? 0 : ix >= dw ? dw - 1 : ix;
    const cy = iy < 0 ? 0 : iy >= dh ? dh - 1 : iy;
    const o = (cy * dw + cx) * 3;
    r += buf[o] * wgt;
    g += buf[o + 1] * wgt;
    b += buf[o + 2] * wgt;
  }
  return [r, g, b];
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

/**
 * 把 0–1 的显示线性值编成 0–255。查找表按 sqrt(x) 做下标，表内再存 (u²)^(1/2.2)，
 * 等价于 x^(1/2.2)，但暗部的格子更密，量化后相邻字节只差 0 或 1。
 * @param {number} x 已过 ACES、范围 0–1
 * @returns {number}
 */
function gammaByteOf(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 255;
  const t = Math.sqrt(x) * GAMMA_LUT_N;
  return gammaByte[t < GAMMA_LUT_N ? t | 0 : GAMMA_LUT_N];
}

/**
 * 线性 HDR 变成 8 位 RGBA，供 putImageData 使用。这是教材里 gl.drawPixels 的页面对应物。
 * 成图先乘曝光和很轻的暗角，再过 ACES，再做 gamma。法线、材质、深度不走这条曲线，直接按 0–1 量化，
 * 否则检查图的颜色会被色调映射改掉。
 * @param {string} mode "color" 以外都当作检查图
 * @param {Uint8ClampedArray|null} reuse 尺寸相同就复用，避免每帧新分配
 * @returns {Uint8ClampedArray}
 */
export function tonemap(hdr, w, h, exposure, mode, reuse) {
  const rgba = reuse && reuse.length === w * h * 4 ? reuse : new Uint8ClampedArray(w * h * 4);
  const debug = mode && mode !== "color";
  for (let y = 0; y < h; y++) {
    const v = (y / h - 0.5) * 2;
    for (let x = 0; x < w; x++) {
      const u = (x / w - 0.5) * 2;
      const vig = debug ? 1 : 1 - 0.08 * (u * u + v * v);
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

/**
 * 可分离的 3 点模糊，权重 1/4、1/2、1/4，先横向再纵向，结果写回 buf。
 * 泛光在低分辨率上连做两次，晕开会超出一个像素。
 * @param {Float32Array} buf RGB，就地修改
 */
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

/**
 * Narkowicz 拟合的 ACES 色调曲线。输入是乘过曝光的线性亮度，输出夹到 0–1。
 * 肩部仍有斜率时，漫反射和高光还能分开。输入太大时曲线变平，壶身就会糊成一片白。
 * @param {number} x
 * @returns {number}
 */
function aces(x) {
  const a = 2.51;
  const b = 0.03;
  const c = 2.43;
  const d = 0.59;
  const e = 0.14;
  return clamp01((x * (a * x + b)) / (x * (c * x + d) + e));
}

/**
 * 夹到 [0, 1]。菲涅尔余弦、平滑阶跃和 ACES 输出都用它。
 * @param {number} v
 * @returns {number}
 */
export function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * 夹到 0–255 并取整，供查找表和检查图使用。
 * @param {number} v
 * @returns {number}
 */
function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

/**
 * 标出降噪时原样保留的像素，1 表示不滤、也不借给邻居。
 *
 * 玻璃和金属始终保留。它们的颜色来自确定的反射和折射光线，折射像和色边是信号，不是噪声。
 * 早先只靠「颜色差大就不平均」来保护它们，门槛是线性亮度的绝对值，而这间屋子偏暗，
 * 球里的地平线和边缘色边都落在门槛以内，降噪后整颗水晶球糊成一团。
 *
 * 针孔下再保留轮廓：引导缓冲和上下左右任一邻居明显不同的像素。
 * 引导每像素只有一条穿过中心的光线，而颜色是多次抖动采样的平均，轮廓像素里本来混着两侧的颜色。
 * 按引导把它归到其中一侧去平均，这份混合就没了，边缘重新变成台阶。
 * 光圈拉开后不标轮廓：引导仍是针孔下的，虚化后的边缘不在那里。
 * @param {Float32Array} guide 每像素 8 个数，见 traceGuides
 * @param {boolean} dof 光圈是否拉开
 * @returns {Uint8Array}
 */
function keepMask(guide, w, h, dof) {
  const keep = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const g = i * 8;
      if (guide[g + 7] > 0.5) {
        keep[i] = 1;
        continue;
      }
      if (dof) continue;
      const depth = guide[g + 6];
      for (let k = 0; k < 4; k++) {
        const xx = k === 0 ? x - 1 : k === 1 ? x + 1 : x;
        const yy = k === 2 ? y - 1 : k === 3 ? y + 1 : y;
        if (xx < 0 || xx >= w || yy < 0 || yy >= h) continue;
        const q = (yy * w + xx) * 8;
        const dnx = guide[g + 3] - guide[q + 3];
        const dny = guide[g + 4] - guide[q + 4];
        const dnz = guide[g + 5] - guide[q + 5];
        const dax = guide[g] - guide[q];
        const day = guide[g + 1] - guide[q + 1];
        const daz = guide[g + 2] - guide[q + 2];
        // 法线门槛和滤波里硬切邻居的门槛相同。反照率 0.01 对应两种地砖的交界。深度按距离的 6% 算。
        if (
          guide[q + 7] > 0.5 ||
          dnx * dnx + dny * dny + dnz * dnz > 0.35 ||
          dax * dax + day * day + daz * daz > 0.01 ||
          Math.abs(depth - guide[q + 6]) > 0.06 * depth
        ) {
          keep[i] = 1;
          break;
        }
      }
    }
  }
  return keep;
}

/**
 * 边缘停止的 À-Trous 小波，四趟，步长 1、2、4、8。用来抹平一次间接光和软阴影留下的噪声。
 * 权重同时看颜色差、法线差、反照率差和深度差。任一差很大，这个邻居就不参与平均，地砖缝留得住。
 * 玻璃、金属和轮廓像素不进滤波，见 keepMask。水晶球里的折射像、边缘色边和抖动采样得到的抗锯齿都原样留下。
 * 引导是针孔下的法线和深度。光圈拉开后颜色已经虚了，硬切边缘会在虚化处留一圈噪点，所以景深时放宽门槛。
 * 不修改传入的 color 和 guide。返回新的线性 RGB。
 * @param {Float32Array} color 线性 RGB
 * @param {Float32Array} guide 每像素 8 个数，见 traceGuides
 * @param {number} [aperture=0] 页面上的光圈。大于 0 时按景深放宽
 * @returns {Float32Array}
 */
export function denoise(color, guide, w, h, aperture = 0) {
  const kernel = [1 / 16, 1 / 4, 3 / 8, 1 / 4, 1 / 16];
  // 引导缓冲是针孔下的法线和深度。光圈拉开后颜色已经虚了，硬切边缘会在虚化处留一圈噪点。
  const dof = aperture > 1e-4;
  const keep = keepMask(guide, w, h, dof);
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
        if (keep[i]) {
          dst[i * 3] = cr;
          dst[i * 3 + 1] = cg;
          dst[i * 3 + 2] = cb;
          continue;
        }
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
            // 保留的像素也不借给邻居：玻璃里是另一幅画面，轮廓像素里混着另一侧的颜色。
            if (keep[j]) continue;
            const q = j * 8;
            const dnx = nr - guide[q + 3];
            const dny = ng - guide[q + 4];
            const dnz = nb - guide[q + 5];
            const nd = dnx * dnx + dny * dny + dnz * dnz;
            if (!dof && nd > 0.35) continue;
            const dax = guide[g] - guide[q];
            const day = guide[g + 1] - guide[q + 1];
            const daz = guide[g + 2] - guide[q + 2];
            const ad = dax * dax + day * day + daz * daz;
            if (!dof && ad > 0.2) continue;
            const dd = depth - guide[q + 6];
            const depthScale = dof ? Math.max(0.55, depth * 0.5) : Math.max(0.08, depth * 0.12);
            const wn = Math.exp(-nd / (dof ? 0.35 : 0.08));
            const wa = Math.exp(-ad / (dof ? 0.2 : 0.04));
            const wd = Math.exp(-(dd * dd) / (depthScale * depthScale));
            let wc = 1;
            const dr = cr - src[j * 3];
            const dg = cg - src[j * 3 + 1];
            const db = cb - src[j * 3 + 2];
            const cd = dr * dr + dg * dg + db * db;
            if (pass > 0) wc = Math.exp(-cd / (sigmaColor * sigmaColor));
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
