/**
 * 一块画面的工作线程。先装上 onmessage，再去读 teapot.obj。
 * 主线程在 boot 里会立刻发任务。若等模型读完才开始听，那些消息会丢，画面停在底色。
 */

import { createTracer, denoise } from "./render.js";

const pending = [];
let tracer = null;
// 兔子只在页面上选到它的时候才下载。同一个 worker 里只下一次，失败了也不反复重试。
let bunnyTried = false;

/**
 * 第一次用到兔子时把它的 OBJ 读进来，交给追踪器摆好并建 BVH。
 * 读不到就算了：追踪器找不到这个模型会退回扫描壶，回复里带的 model 会告诉页面实际用的是哪个。
 */
async function loadBunny() {
  bunnyTried = true;
  try {
    const response = await fetch(new URL("../models/external/stanford-bunny.obj", import.meta.url));
    if (!response.ok) throw new Error(String(response.status));
    tracer.addModel("bunny", await response.text());
  } catch (error) {
    console.warn("兔子模型没有读到，继续用扫描壶", error);
  }
}

/**
 * 处理一条主线程消息。ping 只回报三角形数和模型来源。
 * denoise 使用对方转交过来的缓冲，返回的新缓冲再转回主线程。
 * pick 打一条主射线，回报点中的物体和交点。
 * 其余消息是一块画面：guide 写引导和物体编号，preview 和 sample 写颜色。
 * 任务里的 settings.scene 是页面当前的场景状态。追踪器每个任务都按它来，worker 自己不记场景。
 * @param {object} job
 */
async function handle(job) {
  if (job.kind === "ping") {
    self.postMessage({
      kind: "ready",
      triangles: tracer.stats.triangles,
      source: tracer.stats.source,
    });
    return;
  }
  if (job.kind === "denoise") {
    // color 和 guide 的 ArrayBuffer 已从主线程转来，这里独占。
    // denoise 不改它们，返回的新缓冲转回主线程后归主线程所有。
    const result = denoise(job.color, job.guide, job.w, job.h, job.aperture || 0);
    self.postMessage({ kind: "denoise", jobId: job.jobId, buffer: result }, [result.buffer]);
    return;
  }
  const scene = job.settings && job.settings.scene;
  if (scene && scene.model === "bunny" && !bunnyTried && !tracer.hasModel("bunny")) await loadBunny();
  if (job.kind === "pick") {
    self.postMessage({ kind: "pick", ...tracer.pick(job) });
    return;
  }
  if (job.kind === "guide") {
    const ids = new Uint8Array(job.w * job.h);
    const buffer = tracer.traceGuides(job, ids);
    self.postMessage(
      { x: job.x, y: job.y, w: job.w, h: job.h, kind: job.kind, buffer, ids },
      [buffer.buffer, ids.buffer]
    );
    return;
  }
  const buffer = tracer.traceTile(job);
  self.postMessage(
    {
      jobId: job.jobId,
      x: job.x,
      y: job.y,
      w: job.w,
      h: job.h,
      kind: job.kind,
      buffer,
      // 这一块实际用的模型和它的三角形数。页面靠它更新状态行，也靠它发现兔子没读到。
      model: tracer.stats.model,
      triangles: tracer.stats.triangles,
    },
    [buffer.buffer]
  );
}

// 主线程在 boot 里会立刻发任务。先接住，等模型读完再算，避免消息在 onmessage 装上之前丢掉。
// 主线程一次只给一个 worker 派一个任务，等到回复才派下一个，所以这里不会有两个任务同时在算。
self.onmessage = (event) => {
  if (!tracer) {
    pending.push(event.data);
    return;
  }
  handle(event.data);
};

const objURL = new URL("../models/teapot.obj", import.meta.url);
let objText = null;
try {
  const response = await fetch(objURL);
  if (!response.ok) throw new Error(String(response.status));
  objText = await response.text();
} catch (error) {
  objText = null;
}

tracer = createTracer(objText);
const queued = pending.splice(0, pending.length);
for (let i = 0; i < queued.length; i++) await handle(queued[i]);

self.postMessage({
  kind: "ready",
  triangles: tracer.stats.triangles,
  source: tracer.stats.source,
});
