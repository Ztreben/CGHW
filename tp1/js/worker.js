/**
 * 一块画面的工作线程。先装上 onmessage，再去读 teapot.obj。
 * 主线程在 boot 里会立刻发任务。若等模型读完才开始听，那些消息会丢，画面停在底色。
 */

import { createTracer, denoise } from "./render.js";

const pending = [];
let tracer = null;

/**
 * 处理一条主线程消息。ping 只回报三角形数和模型来源。
 * denoise 使用对方转交过来的缓冲，返回的新缓冲再转回主线程。
 * 其余消息是一块画面：guide 写引导，preview 和 sample 写颜色。
 * @param {object} job
 */
function handle(job) {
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
  const buffer = job.kind === "guide" ? tracer.traceGuides(job) : tracer.traceTile(job);
  self.postMessage(
    { jobId: job.jobId, x: job.x, y: job.y, w: job.w, h: job.h, kind: job.kind, buffer },
    [buffer.buffer]
  );
}

// 主线程在 boot 里会立刻发任务。先接住，等模型读完再算，避免消息在 onmessage 装上之前丢掉。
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
for (let i = 0; i < queued.length; i++) handle(queued[i]);

self.postMessage({
  kind: "ready",
  triangles: tracer.stats.triangles,
  source: tracer.stats.source,
});
