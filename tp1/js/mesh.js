/**
 * 三角网格：OBJ、BVH、茶壶。
 * 夜窗读入的 `teapot.obj` 是扫描的中国圆壶。`buildTeapot` 仍能用旋转曲面和三次 Bézier 圆管另做一只。
 */

/**
 * 射线与三角网格求交，走 BVH。命中时写入最近的 t、交点、插值法线和几何法线。
 * 三角形用 Möller–Trumbore：P = D × E2，u、v 是重心坐标，t 由 E2 · (T × E1) 得到。
 * 背面也保留。着色时若法线背对射线再翻转，这样从壶嘴内侧看也不会整片丢弃。
 * 重心坐标同时用来插值三个顶点的法线。几何法线是 E1 × E2，不插值，专供阴影偏移。
 * 遍历用网格自己的栈。一个追踪器不会重入，栈可以复用。每个内部节点先走离射线近的孩子。
 * @param {object|null} mesh buildBVH 的结果。还没建好时直接返回 false
 * @param {number} tMax 调用方传入当前最近距离，函数内部会把它收紧
 * @param {object} rec 输出命中
 * @returns {boolean}
 */
export function hitMesh(mesh, ox, oy, oz, dx, dy, dz, tMin, tMax, rec) {
  if (!mesh) return false;
  const stack = mesh.stack;
  let sp = 0;
  stack[sp++] = mesh.root;
  let hit = false;
  const tris = mesh.tris;
  const stride = 21;
  // 方向的倒数每条射线只算一次。遍历一条射线要测几十个包围盒，每个盒子都重新做三次除法不划算。
  // 某个分量接近 0 时不取倒数，改成判断原点是否落在这一层里。
  const flatX = Math.abs(dx) < 1e-12;
  const flatY = Math.abs(dy) < 1e-12;
  const flatZ = Math.abs(dz) < 1e-12;
  const ivx = flatX ? 0 : 1 / dx;
  const ivy = flatY ? 0 : 1 / dy;
  const ivz = flatZ ? 0 : 1 / dz;
  while (sp) {
    const node = stack[--sp];
    // 射线和这个节点的包围盒有没有交集，并且相交段和 [tMin, tMax] 有重叠。没有就整个节点跳过。
    // 三个轴直接写开，不新建数组：这一段是整个追踪器里跑得最多的代码。
    const mn = node.min;
    const mx = node.max;
    let t0 = tMin;
    let t1 = tMax;
    if (flatX) {
      if (ox < mn[0] || ox > mx[0]) continue;
    } else {
      let ta = (mn[0] - ox) * ivx;
      let tb = (mx[0] - ox) * ivx;
      if (ta > tb) {
        const swap = ta;
        ta = tb;
        tb = swap;
      }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 > t1) continue;
    }
    if (flatY) {
      if (oy < mn[1] || oy > mx[1]) continue;
    } else {
      let ta = (mn[1] - oy) * ivy;
      let tb = (mx[1] - oy) * ivy;
      if (ta > tb) {
        const swap = ta;
        ta = tb;
        tb = swap;
      }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 > t1) continue;
    }
    if (flatZ) {
      if (oz < mn[2] || oz > mx[2]) continue;
    } else {
      let ta = (mn[2] - oz) * ivz;
      let tb = (mx[2] - oz) * ivz;
      if (ta > tb) {
        const swap = ta;
        ta = tb;
        tb = swap;
      }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 > t1) continue;
    }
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
          const gx = e1y * e2z - e1z * e2y;
          const gy = e1z * e2x - e1x * e2z;
          const gz = e1x * e2y - e1y * e2x;
          const gl = Math.hypot(gx, gy, gz) || 1;
          rec.t = t;
          rec.px = ox + dx * t;
          rec.py = oy + dy * t;
          rec.pz = oz + dz * t;
          rec.nx = nx / nl;
          rec.ny = ny / nl;
          rec.nz = nz / nl;
          rec.gnx = gx / gl;
          rec.gny = gy / gl;
          rec.gnz = gz / gl;
          rec.mat = mesh.mat;
          rec.role = "teapot";
          rec.emissive = false;
          rec.prim = "mesh";
          hit = true;
        }
      }
    } else {
      // 先走离射线近的那个孩子。left 在切分轴上坐标较小，射线沿这条轴往正方向走时它更近。
      // 栈是后进先出，所以近的后压。近处先找到交点，tMax 收紧，远处的盒子多半一测就丢。
      const along = node.axis === 0 ? dx : node.axis === 1 ? dy : dz;
      if (along >= 0) {
        stack[sp++] = node.right;
        stack[sp++] = node.left;
      } else {
        stack[sp++] = node.left;
        stack[sp++] = node.right;
      }
    }
  }
  return hit;
}

/**
 * 为三角网格建一棵二叉树。每个三角形预先展开成顶点、两条边、三个顶点法线，求交时不再回查索引。
 * 划分方式是分桶的表面积启发式（SAH）：取三角形中心分布最长的轴，把中心分进 16 个桶，
 * 在 15 个桶缝里挑「左盒表面积 × 左边个数 + 右盒表面积 × 右边个数」最小的一处切开。
 * 射线打中一个盒子的机会和它的表面积成正比，所以这个和估的是切完以后平均要测多少个三角形。
 * 叶子最多 4 个三角形。中心挤在一起分不开时，退回按中心排序、从中间切开。
 * 夜窗的壶有七万多个三角形。早先一律从中间切，换成完整扫描后每次采样慢了四分之一；改成 SAH 并且先走近处的孩子之后，比两万面时还快一点。
 * @param {Float32Array} positions xyz 紧密排列
 * @param {Float32Array} normals 与 positions 等长，单位向量
 * @param {Uint32Array} indices 每三个一组
 * @param {object} mat 整张网格共用的材质。茶壶是陶瓷
 * @returns {{tris:Float32Array,root:object,mat:object,stack:Array}}
 */
export function buildBVH(positions, normals, indices, mat) {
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
  /**
   * 把叶子里的三角形按当前顺序抄进 ordered，返回起始下标。
   * @param {object[]} list
   * @returns {number}
   */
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
  /**
   * 一组三角形的合并包围盒。
   * @param {object[]} list
   * @returns {{min:number[],max:number[]}}
   */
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
  /**
   * 包围盒表面积的一半。比较代价时只看相对大小，不必乘 2。空盒返回 0。
   * @param {number[]} min
   * @param {number[]} max
   * @returns {number}
   */
  function halfArea(min, max) {
    const x = max[0] - min[0];
    const y = max[1] - min[1];
    const z = max[2] - min[2];
    return x < 0 ? 0 : x * y + y * z + z * x;
  }
  /**
   * 按表面积启发式把一组三角形分成两半。
   * 三角形按中心在 axis 上的位置落进 16 个桶，每个桶记下个数和包围盒。
   * 先从右往左扫一遍，记下每条桶缝右边的表面积和个数；再从左往右扫，逐条桶缝算代价，取最小的。
   * 所有三角形落在同一个桶里时没有可切的缝，返回 null。
   * @param {object[]} list
   * @param {number} axis 切分轴
   * @param {number} lo 中心在这条轴上的最小值
   * @param {number} span 中心在这条轴上的跨度，大于 0
   * @returns {object[][]|null} [左半, 右半]
   */
  function sahSplit(list, axis, lo, span) {
    const B = 16;
    const count = new Int32Array(B);
    const bmin = [];
    const bmax = [];
    for (let b = 0; b < B; b++) {
      bmin.push([1e9, 1e9, 1e9]);
      bmax.push([-1e9, -1e9, -1e9]);
    }
    const scale = B / span;
    /** 这个三角形的中心落在第几个桶。最右端的中心算进最后一个桶。 */
    const binOf = (item) => Math.min(B - 1, ((item.c[axis] - lo) * scale) | 0);
    for (let i = 0; i < list.length; i++) {
      const b = binOf(list[i]);
      count[b]++;
      for (let a = 0; a < 3; a++) {
        bmin[b][a] = Math.min(bmin[b][a], list[i].min[a]);
        bmax[b][a] = Math.max(bmax[b][a], list[i].max[a]);
      }
    }
    const rightArea = new Float64Array(B);
    const rightCount = new Int32Array(B);
    let min = [1e9, 1e9, 1e9];
    let max = [-1e9, -1e9, -1e9];
    let n = 0;
    for (let b = B - 1; b > 0; b--) {
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], bmin[b][a]);
        max[a] = Math.max(max[a], bmax[b][a]);
      }
      n += count[b];
      rightArea[b] = halfArea(min, max);
      rightCount[b] = n;
    }
    min = [1e9, 1e9, 1e9];
    max = [-1e9, -1e9, -1e9];
    n = 0;
    let bestCost = Infinity;
    let bestCut = -1;
    for (let b = 0; b < B - 1; b++) {
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], bmin[b][a]);
        max[a] = Math.max(max[a], bmax[b][a]);
      }
      n += count[b];
      if (n === 0 || rightCount[b + 1] === 0) continue;
      const cost = halfArea(min, max) * n + rightArea[b + 1] * rightCount[b + 1];
      if (cost < bestCost) {
        bestCost = cost;
        bestCut = b;
      }
    }
    if (bestCut < 0) return null;
    const left = [];
    const right = [];
    for (let i = 0; i < list.length; i++) (binOf(list[i]) <= bestCut ? left : right).push(list[i]);
    return [left, right];
  }
  /**
   * 递归二分。叶子写下三角形并返回叶节点，否则返回带 left/right 的内部节点。
   * 内部节点记下切分轴，left 是这条轴上坐标较小的一半，遍历时靠它决定先走哪边。
   * @param {object[]} list
   * @returns {object}
   */
  function split(list) {
    const box = boundsOf(list);
    if (list.length <= 4) {
      const start = emitRange(list);
      return { leaf: true, start, count: list.length, min: box.min, max: box.max };
    }
    const cmin = [1e9, 1e9, 1e9];
    const cmax = [-1e9, -1e9, -1e9];
    for (let i = 0; i < list.length; i++) {
      for (let a = 0; a < 3; a++) {
        cmin[a] = Math.min(cmin[a], list[i].c[a]);
        cmax[a] = Math.max(cmax[a], list[i].c[a]);
      }
    }
    let axis = 0;
    if (cmax[1] - cmin[1] > cmax[axis] - cmin[axis]) axis = 1;
    if (cmax[2] - cmin[2] > cmax[axis] - cmin[axis]) axis = 2;
    const span = cmax[axis] - cmin[axis];
    let halves = span > 1e-9 ? sahSplit(list, axis, cmin[axis], span) : null;
    if (!halves) {
      // 中心挤在一起，没有可切的桶缝。按中心排序从中间切开，保证两边都不空。
      list.sort((p, q) => p.c[axis] - q.c[axis]);
      const mid = list.length >> 1;
      halves = [list.slice(0, mid), list.slice(mid)];
    }
    const left = split(halves[0]);
    const right = split(halves[1]);
    return { leaf: false, left, right, axis, min: box.min, max: box.max };
  }
  const root = split(items);
  return { tris: ordered, root, mat, stack: new Array(64) };
}

/**
 * 读取 OBJ 文本。支持 v、vn、f。f 可以是 v、v//vn 或 v/vt/vn，负索引按文件尾部回绕。
 * 四边及更多边的面扇形拆成三角形。越界或非数字索引跳过这一行并 console.warn，不抛异常。
 * 没有 vn 的顶点先把叉乘按面积累加，最后归一化。叉乘接近 0 时退回 (0, 1, 0)。
 * 顶点聚类会把薄壁两侧焊到同一个顶点上，文件里的 vn 是两侧的平均，壶嘴上就是一块斜掉的法线。
 * 读完后按面法线把这种顶点拆开：夹角大约 60° 以内仍共用光滑法线，对得上的顶点保持原法线。三角形数不变。
 * 第一行形如 `# knob x y z` 时记下壶钮的局部坐标。没有这行的模型，包括 Stanford Bunny，不会长出球。
 * @param {string} text
 * @returns {{positions:Float32Array,normals:Float32Array,indices:Uint32Array,count:number,knobLocal:number[]|null}}
 */
export function parseOBJ(text) {
  const vertices = [];
  const normals = [];
  const positions = [];
  const outNormals = [];
  const indices = [];
  const welded = new Map();
  const needsNormal = new Set();
  let knobLocal = null;
  /**
   * 把 OBJ 的顶点 / 法线索引焊成网格里的一个顶点。同一对 (v, vn) 只存一次。
   * ni 为 0 表示这个顶点还没有法线，稍后按面积加权补。
   * @param {number} vi OBJ 顶点序号，1 起，可为负
   * @param {number} ni OBJ 法线序号，0 表示缺失
   * @returns {number|null} 焊好的顶点下标。索引非法时返回 null
   */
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
    if (!line || line.charCodeAt(0) === 35) {
      if (line.startsWith("# knob ")) {
        const parts = line.split(/\s+/);
        const x = +parts[2];
        const y = +parts[3];
        const z = +parts[4];
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) knobLocal = [x, y, z];
      }
      continue;
    }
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
  const repaired = splitCreases(positions, outNormals, indices);
  return {
    positions: Float32Array.from(repaired.positions),
    normals: Float32Array.from(repaired.normals),
    indices: Uint32Array.from(repaired.indices),
    count: repaired.indices.length / 3,
    knobLocal,
  };
}

/**
 * 把薄壁两侧焊在一起的顶点拆开，并给每一侧重算面积加权法线。
 * 一个顶点周围的面，只要和某一组的平均法线夹角余弦大于 0.5（大约 60°），就留在那一组。
 * 只有一组时不动索引、也不改文件里原来的 vn，壶身已经光滑的地方保持原样。
 * 两组以上说明这个顶点同时挨着朝外和朝里的面，第一组占用原顶点，其余各组复制一份位置。
 * @param {number[]} positions
 * @param {number[]} normals 与 positions 等长
 * @param {number[]} indices
 * @returns {{positions:number[],normals:number[],indices:number[]}}
 */
function splitCreases(positions, normals, indices) {
  const cosLimit = 0.5;
  const triCount = indices.length / 3;
  const vertCount = positions.length / 3;
  const faceN = new Float32Array(triCount * 3);
  const faceA = new Float32Array(triCount);
  const corners = Array.from({ length: vertCount }, () => []);
  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3];
    const b = indices[t * 3 + 1];
    const c = indices[t * 3 + 2];
    const ax = positions[a * 3];
    const ay = positions[a * 3 + 1];
    const az = positions[a * 3 + 2];
    const e1x = positions[b * 3] - ax;
    const e1y = positions[b * 3 + 1] - ay;
    const e1z = positions[b * 3 + 2] - az;
    const e2x = positions[c * 3] - ax;
    const e2y = positions[c * 3 + 1] - ay;
    const e2z = positions[c * 3 + 2] - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    faceA[t] = len * 0.5;
    if (len < 1e-20) {
      nx = 0;
      ny = 1;
      nz = 0;
    } else {
      nx /= len;
      ny /= len;
      nz /= len;
    }
    faceN[t * 3] = nx;
    faceN[t * 3 + 1] = ny;
    faceN[t * 3 + 2] = nz;
    corners[a].push(t, 0);
    corners[b].push(t, 1);
    corners[c].push(t, 2);
  }
  const outPos = positions.slice();
  const outNrm = normals.slice();
  const outIdx = indices.slice();
  for (let v = 0; v < vertCount; v++) {
    const incident = corners[v];
    if (incident.length < 4) continue;
    const clusters = [];
    for (let i = 0; i < incident.length; i += 2) {
      const t = incident[i];
      const corner = incident[i + 1];
      const nx = faceN[t * 3];
      const ny = faceN[t * 3 + 1];
      const nz = faceN[t * 3 + 2];
      const area = faceA[t] > 1e-12 ? faceA[t] : 1e-12;
      let placed = -1;
      for (let c = 0; c < clusters.length; c++) {
        const cluster = clusters[c];
        const cl = Math.hypot(cluster.nx, cluster.ny, cluster.nz) || 1;
        const dot = (cluster.nx * nx + cluster.ny * ny + cluster.nz * nz) / cl;
        if (dot > cosLimit) {
          placed = c;
          break;
        }
      }
      if (placed < 0) {
        clusters.push({ nx: nx * area, ny: ny * area, nz: nz * area, members: [t, corner] });
      } else {
        const cluster = clusters[placed];
        cluster.nx += nx * area;
        cluster.ny += ny * area;
        cluster.nz += nz * area;
        cluster.members.push(t, corner);
      }
    }
    if (clusters.length < 2) continue;
    for (let c = 0; c < clusters.length; c++) {
      const cluster = clusters[c];
      let id = v;
      if (c > 0) {
        id = outPos.length / 3;
        outPos.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
        outNrm.push(0, 0, 0);
      }
      const cl = Math.hypot(cluster.nx, cluster.ny, cluster.nz);
      const o = id * 3;
      if (cl < 1e-12) {
        outNrm[o] = 0;
        outNrm[o + 1] = 1;
        outNrm[o + 2] = 0;
      } else {
        outNrm[o] = cluster.nx / cl;
        outNrm[o + 1] = cluster.ny / cl;
        outNrm[o + 2] = cluster.nz / cl;
      }
      for (let i = 0; i < cluster.members.length; i += 2) {
        outIdx[cluster.members[i] * 3 + cluster.members[i + 1]] = id;
      }
    }
  }
  return { positions: outPos, normals: outNrm, indices: outIdx };
}

/**
 * 把程序生成的茶壶写成 OBJ 文本：v、vn、f，以及一行 `# knob`。
 * 页面不调用它。模型文件已经落在 models/teapot.obj，加载器只读文本。
 * 保留这个函数，是为了说明那份 OBJ 从哪来，以及以后要重剖分时怎样再导出。
 * @returns {string}
 */
export function teapotToOBJ() {
  const mesh = buildTeapot();
  const lines = [
    "# teapot.obj",
    "# Tessellated teapot for the CPU ray tracer.",
    "# Body and lid are surfaces of revolution; spout and handle are tubes swept along cubic Bezier curves.",
  ];
  if (mesh.knobLocal) {
    const k = mesh.knobLocal;
    lines.push(`# knob ${k[0].toFixed(5)} ${k[1].toFixed(5)} ${k[2].toFixed(5)}`);
  }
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

/**
 * 曲线生成的壶用到的全部控制点，壶自己的坐标系，Y 轴是旋转轴。
 * body 和 lid 是剖面，每个点是 [高度 y, 半径 r]，Catmull–Rom 曲线依次穿过它们，再绕 Y 轴转成壶身和壶盖。
 * spout 和 handle 各是一条三次 Bézier 的四个控制点 [x, y, z]，都在 z = 0 的平面里，圆管沿着它扫出来。
 */
export const TEAPOT_SHAPE = {
  body: [
    [0.0, 0.4],
    [0.02, 0.48],
    [0.08, 0.62],
    [0.18, 0.78],
    [0.34, 0.9],
    [0.5, 0.92],
    [0.64, 0.78],
    [0.76, 0.58],
    [0.88, 0.44],
    [1.0, 0.40],
    [1.07, 0.45],
    [1.13, 0.49],
  ],
  lid: [
    [1.02, 0.34],
    [1.06, 0.42],
    [1.09, 0.32],
    [1.16, 0.20],
    [1.24, 0.09],
    [1.30, 0.0],
  ],
  spout: [
    [0.55, 0.55, 0],
    [1.05, 0.5, 0],
    [1.45, 0.95, 0],
    [1.18, 1.2, 0],
  ],
  handle: [
    [-0.5, 0.38, 0],
    [-1.25, 0.32, 0],
    [-1.32, 0.98, 0],
    [-0.42, 0.98, 0],
  ],
};

/**
 * 把生成壶的几条曲线取样成折线，给页面画在画面上。坐标都在壶自己的 z = 0 平面里，每个点是 [x, y]。
 * 剖面给的是右半边（x = r），左半边由调用方镜像。Bézier 另外带上四个控制点，页面用它们画控制多边形。
 * 取样用的就是建网格的那两个函数 catmull 和 cubic，画出来的线和壶的形状是同一条曲线。
 * @param {{spout?:number[][],handle?:number[][]}} [shape]
 * @param {number} [steps=48] 每条曲线取多少段
 * @returns {{body:number[][],lid:number[][],bodyPoints:number[][],lidPoints:number[][],spout:{points:number[][],curve:number[][]},handle:{points:number[][],curve:number[][]}}}
 */
export function teapotCurves(shape, steps = 48) {
  const profile = (points) => {
    const line = [];
    for (let i = 0; i <= steps; i++) {
      const p = catmull(points, i / steps);
      line.push([p.r, p.y]);
    }
    return line;
  };
  const bezier = (points) => {
    const curve = [];
    for (let i = 0; i <= steps; i++) {
      const p = cubic(points, i / steps);
      curve.push([p[0], p[1]]);
    }
    return { points: points.map((p) => [p[0], p[1]]), curve };
  };
  return {
    body: profile(TEAPOT_SHAPE.body),
    lid: profile(TEAPOT_SHAPE.lid),
    bodyPoints: TEAPOT_SHAPE.body.map((p) => [p[1], p[0]]),
    lidPoints: TEAPOT_SHAPE.lid.map((p) => [p[1], p[0]]),
    spout: bezier((shape && shape.spout) || TEAPOT_SHAPE.spout),
    handle: bezier((shape && shape.handle) || TEAPOT_SHAPE.handle),
  };
}

/**
 * 生成茶壶网格。壶身和壶盖是旋转曲面，剖面用 Catmull–Rom。
 * 壶嘴和壶把是沿三次 Bézier 扫出来的圆管，半径从根部收到嘴端。
 * 壶钮不进网格，只记下局部坐标，加载后作为一颗解析球放上去。
 * 这不是 Newell 的 Utah 茶壶。三角形数由剖分参数决定，默认是 5500。
 * shape 可以改写壶嘴和壶把的四个 Bézier 控制点，以及细分的疏密。页面上拖控制点、调细分滑条时传进来。
 * @param {{spout?:number[][],handle?:number[][],detail?:number}} [shape] 不传就是默认的壶
 * @returns {{positions:Float32Array,normals:Float32Array,indices:Uint32Array,count:number,knobLocal:number[],mat:null}}
 */
export function buildTeapot(shape) {
  const spout = (shape && shape.spout) || TEAPOT_SHAPE.spout;
  const handle = (shape && shape.handle) || TEAPOT_SHAPE.handle;
  const detail = (shape && shape.detail) || 1;
  /** 这一处的细分段数。detail 是 1 时就是原来的段数，最少留 3 段，不然围不成一圈。 */
  const n = (base) => Math.max(3, Math.round(base * detail));
  const positions = [];
  const normals = [];
  const indices = [];
  addRevolution(positions, normals, indices, (t) => catmull(TEAPOT_SHAPE.body, t), n(36), n(48), true);
  addRevolution(positions, normals, indices, (t) => catmull(TEAPOT_SHAPE.lid, t), n(16), n(32), true);
  addTube(positions, normals, indices, spout, 0.09, 0.035, n(18), n(14), true);
  addTube(positions, normals, indices, handle, 0.055, 0.05, n(16), n(12), true);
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

/**
 * 把一条 (y, r) 剖面绕 Y 轴转成网格。法线由剖面切线 (dr, dy) 转 90 度得到，再绕轴转开，指向体外。
 * 接缝处多放一列与起始角重合的顶点，避免首尾索引缠在一起。
 * capBottom 为真时在剖面起点封一个圆盖，法线朝剖面离开轴的反方向。
 * @param {Function} profile 参数 0–1，返回 {y, r, dy, dr}
 * @param {number} stacks 沿剖面的段数
 * @param {number} slices 绕轴的段数
 * @param {boolean} capBottom 是否封起始端
 */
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

/**
 * 沿一条三次 Bézier 扫一截圆管。每一站取曲线位置和切线，在切平面上放一圈圆。
 * 圆的标架用固定参考轴 (0,0,1) 去掉切向得到。壶嘴和壶把都在 XY 平面附近，切线不会贴着 Z，标架不会突然扭转。
 * 半径从 r0 线性变到 r1。cap 为真时两端用圆盖封上，避免看见管壁内腔。
 * @param {number[][]} bez 四个控制点，每个是 [x,y,z]
 * @param {number} steps 沿曲线的段数
 * @param {number} slices 截面的段数
 */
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

/**
 * 给圆管的一端封盖。中心放在曲线端点，法线沿切线，起始端取反，使盖子朝管外。
 * @param {object} frame 该站的位置、切线和半径
 * @param {number} ringStart 这一圈第一个顶点的下标
 * @param {boolean} startCap 为真封 t=0 那一端
 */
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

/**
 * 按给定绕序写入一个三角形。绕序要和该处法线一致，几何法线才会朝外。
 * @param {number[]} indices
 */
function pushTri(indices, a, b, c) {
  indices.push(a, b, c);
}

/**
 * 在一串控制点上取 Catmull–Rom 位置和切线。t 为 0–1，均匀分到各段。
 * 端点处把不存在的邻点夹到首尾，曲线通过每一个控制点。返回的 r 不小于 0，避免剖面翻进轴内。
 * 壶身、壶盖用它。壶嘴和壶把用的是真正的三次 Bézier，不走这里。
 * @param {number[][]} points 每个点是 [y, r]
 * @param {number} t 0 到 1
 * @returns {{y:number,r:number,dy:number,dr:number}}
 */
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

/**
 * Catmull–Rom 的均匀参数式。u 是当前段内的 0–1，曲线经过 p1 和 p2。
 * @returns {number}
 */
function cr(p0, p1, p2, p3, u) {
  return 0.5 * (
    2 * p1 +
    (-p0 + p2) * u +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * u * u +
    (-p0 + 3 * p1 - 3 * p2 + p3) * u * u * u
  );
}

/**
 * cr 对 u 的导数，用来构造旋转曲面的法线。和 cr 使用同一组系数。
 * @returns {number}
 */
function crd(p0, p1, p2, p3, u) {
  return 0.5 * (
    (-p0 + p2) +
    2 * (2 * p0 - 5 * p1 + 4 * p2 - p3) * u +
    3 * (-p0 + 3 * p1 - 3 * p2 + p3) * u * u
  );
}

/**
 * 三次 Bézier 在 t 处的位置。基函数是 (1−t)³、3(1−t)²t、3(1−t)t²、t³。
 * @param {number[][]} p 四个控制点
 * @param {number} t 0 到 1
 * @returns {number[]}
 */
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

/**
 * 三次 Bézier 的切线，是位置对 t 的导数。圆管截面要垂直于它。
 * 未归一化。长度接近 0 时调用方再保护。
 * @param {number[][]} p 四个控制点
 * @returns {number[]}
 */
function cubicTan(p, t) {
  const u = 1 - t;
  return [
    3 * u * u * (p[1][0] - p[0][0]) + 6 * u * t * (p[2][0] - p[1][0]) + 3 * t * t * (p[3][0] - p[2][0]),
    3 * u * u * (p[1][1] - p[0][1]) + 6 * u * t * (p[2][1] - p[1][1]) + 3 * t * t * (p[3][1] - p[2][1]),
    3 * u * u * (p[1][2] - p[0][2]) + 6 * u * t * (p[2][2] - p[1][2]) + 3 * t * t * (p[3][2] - p[2][2]),
  ];
}
