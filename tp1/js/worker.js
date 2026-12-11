import { createTracer, denoise } from "./render.js";

const objURL = new URL("../models/teapot.obj", import.meta.url);
let objText = null;
try {
  const response = await fetch(objURL);
  if (!response.ok) throw new Error(String(response.status));
  objText = await response.text();
} catch (error) {
  objText = null;
}

const tracer = createTracer(objText);

self.postMessage({
  kind: "ready",
  triangles: tracer.stats.triangles,
  source: tracer.stats.source,
});

self.onmessage = (event) => {
  const job = event.data;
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
    const result = denoise(job.color, job.guide, job.w, job.h);
    self.postMessage({ kind: "denoise", jobId: job.jobId, buffer: result }, [result.buffer]);
    return;
  }
  const buffer = job.kind === "guide" ? tracer.traceGuides(job) : tracer.traceTile(job);
  self.postMessage(
    { jobId: job.jobId, x: job.x, y: job.y, w: job.w, h: job.h, kind: job.kind, buffer },
    [buffer.buffer]
  );
};
