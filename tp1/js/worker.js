import { createTracer } from "./render.js";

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
  const buffer = job.kind === "guide" ? tracer.traceGuides(job) : tracer.traceTile(job);
  self.postMessage(
    { jobId: job.jobId, x: job.x, y: job.y, w: job.w, h: job.h, kind: job.kind, buffer },
    [buffer.buffer]
  );
};
