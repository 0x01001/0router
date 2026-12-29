import { expect, it } from 'vitest';
import { createWorkerQueue } from '@/lib/workerQueue.js';

const SOURCE = `
  const { parentPort, threadId } = require('node:worker_threads');
  parentPort.on('message', m => {
    if (m.die) throw new Error('RAW');
    for (const end = performance.now() + (m.busyMs ?? 0); performance.now() < end;);
    parentPort.postMessage(m.fail ? { error: true } : { result: [m.n, m.bytes?.length, threadId] });
  });`;

it('answers jobs in order on one worker, and a failed job does not affect the others', async () => {
  const run = createWorkerQueue(SOURCE);
  const out = await Promise.allSettled([run({ n: 1 }), run({ fail: true }), run({ n: 2 }), run({ n: 3 })]);
  expect(out.map(o => o.value?.[0] ?? o.reason.message)).toEqual([1, 'Worker job failed', 2, 3]);
  expect(new Set(out.flatMap(o => o.value?.[2] ?? [])).size).toBe(1);
});

it('loses only the job that killed the worker, without leaking its error, and goes on with a new one', async () => {
  const run = createWorkerQueue(SOURCE);
  const first = await run({ n: 1 });
  const [lost, next] = await Promise.allSettled([run({ die: true }), run({ n: 2 })]);
  expect(lost.reason.message).toBe('Worker stopped');
  expect(next.value[0]).toBe(2);
  expect(next.value[2]).not.toBe(first[2]);
});

it('rests as long as it worked, so a backlog takes at most half a core', async () => {
  const run = createWorkerQueue(SOURCE);
  await run({ n: 0 });
  const start = performance.now();
  await Promise.all([1, 2, 3, 4].map(n => run({ n, busyMs: 50 })));
  expect(performance.now() - start).toBeGreaterThan(4 * 50 + 3 * 45);
});

it('goes on without a rest when asked: waiting for a lock is not work', async () => {
  const run = createWorkerQueue(SOURCE, undefined, { rest: false });
  await run({ n: 0 });
  const start = performance.now();
  await Promise.all([1, 2, 3, 4].map(n => run({ n, busyMs: 50 })));
  expect(performance.now() - start).toBeLessThan(4 * 50 + 3 * 45);
});

it('rejects only the message that cannot be sent', async () => {
  const run = createWorkerQueue(SOURCE);
  await expect(run({ n: () => {} })).rejects.toThrow();
  expect((await run({ n: 2 }))[0]).toBe(2);
});
