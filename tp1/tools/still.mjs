/**
 * 在 Node 里出一张静帧，参数和页面精修对齐：间接光 0.55，泛光 0.18，曝光在完整采样之后再定。
 * 用法：node tp1/tools/still.mjs 宽 高 采样数 [color|normal|albedo|depth] [--ev=] [--bloom=] [--obj=] 输出.png
 * 出图前先跑 selfTest，不通过就退出。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import {
  applyBloom,
  chooseExposure,
  createTracer,
  defaultView,
  denoise,
  selfTest,
  tonemap,
  viewToCamera,
} from "../js/render.js";

const errors = selfTest();
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("selfTest ok");

const width = Number(process.argv[2] || 420);
const height = Number(process.argv[3] || 260);
const spp = Number(process.argv[4] || 1);
const mode = process.argv[5] || "color";
let outArg = null;
let objArg = null;
let ev = 0;
let bloom = 0.18;
for (const arg of process.argv.slice(6)) {
  if (arg.startsWith("--ev=")) ev = Number(arg.slice(5));
  else if (arg.startsWith("--bloom=")) bloom = Number(arg.slice(8));
  else if (arg.startsWith("--obj=")) objArg = arg.slice(6);
  else if (!outArg) outArg = arg;
}
const outURL = outArg
  ? pathToFileURL(resolve(outArg))
  : new URL(`../screenshots/night-${mode}.png`, import.meta.url);
const objText = readFileSync(objArg ? resolve(objArg) : new URL("../models/teapot.obj", import.meta.url), "utf8");
const tracer = createTracer(objText);
console.log("teapot", tracer.stats.source, tracer.stats.triangles);

const view = defaultView();
const cam = viewToCamera(view);
const settings = {
  maxDepth: 5,
  reflectivity: 1,
  indirect: spp > 1 ? 0.55 : 0,
  dispersion: true,
  softShadow: spp > 1,
  mode,
};
const hdr = new Float32Array(width * height * 3);
const t0 = Date.now();
for (let s = 0; s < spp; s++) {
  const tile = tracer.traceTile({
    x: 0,
    y: 0,
    w: width,
    h: height,
    imageW: width,
    imageH: height,
    kind: spp === 1 && s === 0 ? "preview" : "sample",
    sampleIndex: s,
    eye: cam.eye,
    target: cam.target,
    fov: cam.fov,
    aperture: spp > 1 ? view.aperture : 0,
    focus: cam.focus,
    settings,
  });
  for (let i = 0; i < hdr.length; i++) hdr[i] += tile[i];
  console.log("sample", s + 1, "in", ((Date.now() - t0) / 1000).toFixed(1) + "s");
}
for (let i = 0; i < hdr.length; i++) hdr[i] /= spp;
let image = hdr;
if (spp > 1 && mode === "color") {
  const guide = tracer.traceGuides({
    x: 0, y: 0, w: width, h: height, imageW: width, imageH: height,
    eye: cam.eye, target: cam.target, fov: cam.fov, aperture: 0, focus: cam.focus,
    settings,
  });
  image = denoise(hdr, guide, width, height, spp > 1 ? view.aperture : 0);
  console.log("denoised");
}
const exposure = mode === "color" ? chooseExposure(image) * 2 ** ev : 1;
console.log("exposure", exposure.toFixed(3), "ev", ev, "bloom", bloom);
const shown = mode === "color" ? applyBloom(image, width, height, bloom) : image;
const rgba = tonemap(shown, width, height, exposure, mode);
writePNG(outURL, width, height, rgba);
console.log("wrote", mode, width, height);

/**
 * PNG 用的 CRC-32。对类型加数据计算，结果写入块尾。
 * @param {Buffer} buf
 * @returns {number}
 */
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/**
 * 组装一个 PNG 块：长度、四字节类型、数据、CRC。
 * @param {string} type 四字符，例如 IHDR
 * @param {Buffer} data
 * @returns {Buffer}
 */
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type);
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/**
 * 把 RGBA 写成 8 位 PNG。每行前面加一个 0 过滤字节，再用 deflate 压成单个 IDAT。
 * 静帧和页面走同一套 tonemap，所以截图和浏览器里的量化方式一致。
 * @param {URL} url 输出路径
 * @param {Uint8ClampedArray} rgba
 */
function writePNG(url, w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    raw[row] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength).copy(raw, row + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  writeFileSync(url, png);
}
