import { Worker } from "node:worker_threads";

const IDLE_MS = 30000;
const REST_AFTER_MS = 10;
// Makes V8 collect garbage early, which halves the memory of a busy worker. Not a safety net: a job that
// really needs more than this can abort the whole process, so callers must bound what they send.
const LIMITS = { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 8 };

/**
 * Runs jobs one at a time, in order, on one lazily started worker thread. After every 10 ms or more
 * of work it rests for the same time, so a backlog uses at most half a core (`rest: false` turns that off).
 * An idle worker never keeps the process alive and stops after 30 s. If the worker dies, only the job it
 * was running rejects.
 *
 * `source` is plain script text, so it travels inside the standalone Next bundle. It must
 * answer every message with exactly one `{ result }` or `{ error: true }`, never with the
 * error itself: that can quote raw request content.
 */
export function createWorkerQueue(source, workerData, { rest = true } = {}) {
  const jobs = [];
  let worker = null;
  let running = null;
  let busy = false;
  let worked = 0;
  let timer;

  function start() {
    const started = new Worker(source, { eval: true, execArgv: [], workerData, resourceLimits: LIMITS });
    const gone = () => {
      if (worker !== started) return;
      worker = null;
      if (running) finish(job => job.reject(new Error("Worker stopped")));
    };
    started.once("error", gone);
    started.once("exit", gone);
    started.on("message", ({ error, result }) => finish(job => (error ? job.reject(new Error("Worker job failed")) : job.resolve(result))));
    return started;
  }

  function finish(settle) {
    const job = running;
    running = null;
    settle(job);
    worked += performance.now() - job.startedAt;
    if (!rest || worked < REST_AFTER_MS) return next();
    timer = setTimeout(next, worked);
    worked = 0;
  }

  function next() {
    clearTimeout(timer);
    busy = jobs.length > 0;
    if (!busy) {
      worker?.unref();
      timer = setTimeout(() => {
        const idle = worker;
        worker = null;
        void idle?.terminate();
      }, IDLE_MS);
      timer.unref();
      return;
    }
    running = jobs.shift();
    running.startedAt = performance.now();
    try {
      worker ??= start();
      worker.ref();
      worker.postMessage(running.message);
    } catch (error) {
      finish(job => job.reject(error));
    }
  }

  return (message) => new Promise((resolve, reject) => {
    jobs.push({ message, resolve, reject });
    if (!busy) next();
  });
}
