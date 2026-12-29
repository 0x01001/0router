// The filter must not run on the thread that serves requests.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filterInWorker } from '@/lib/auditFilter.js';

vi.mock('@/lib/db/repos/settingsRepo.js', () => ({
  getSettings: async () => ({ enableObservability: true, observabilityFlushIntervalMs: 600000 }),
}));
const { saveRequestDetail } = await import('@/lib/db/repos/requestDetailsRepo.js');

afterEach(() => vi.restoreAllMocks());

// Share of the job during which the event loop was stuck. Best of three: a busy machine only adds noise.
async function stalledShare(job) {
  const shares = [];
  for (let i = 0; i < 3; i++) {
    let last = performance.now(), longest = 0, running = true;
    const tick = () => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
      if (running) setImmediate(tick);
    };
    const start = last;
    setImmediate(tick);
    await job();
    const elapsed = performance.now() - start;
    running = false;
    longest = Math.max(longest, performance.now() - last);
    shares.push(longest / elapsed);
  }
  return Math.min(...shares);
}

describe('audit filter thread', () => {
  // Slow to filter, cheap to read: JSON nested inside a JSON string.
  const content = '['.repeat(1900000) + ']'.repeat(1900000);

  it.each([
    ['the text of a request', () => filterInWorker('fields', [content, { result: 'success' }], ['sk-key-1'])],
    ['request details', () => saveRequestDetail({ id: 'd', request: { text: content } })],
  ])('keeps the event loop free while filtering %s', { timeout: 30000 }, async (_, job) => {
    expect(await stalledShare(job)).toBeLessThan(0.35);
  });
});
