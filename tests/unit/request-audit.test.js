import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let db, dir, audit, drain, record;
const URL_ = 'http://localhost/v1/chat/completions?debug=yes';
const request = (body = '{}', { key = 'test-credential', signal } = {}) => new Request(URL_, {
  method: 'POST', headers: { authorization: `Bearer ${key}` }, body, signal,
});
const failInserts = () => db.exec(`CREATE TRIGGER failins BEFORE INSERT ON requestAudit BEGIN SELECT RAISE(ABORT, 'full'); END`);
const encode = text => new TextEncoder().encode(text);
const row = () => db.get('SELECT * FROM requestAudit');
const rows = () => db.all('SELECT * FROM requestAudit');
// What every handler does with the body it parsed.
const parse = async req => { const body = await req.json(); record(req, body); return body; };
const noCredential = spy => expect(JSON.stringify(spy.mock.calls)).not.toContain('test-credential');

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'key-audit-'));
  vi.stubEnv('DATA_DIR', dir);
  delete global._dbAdapter;
  vi.resetModules();
  db = await (await import('@/lib/db/driver.js')).getAdapter();
  db.run(`INSERT INTO apiKeys(id,key,name,createdAt) VALUES ('k','test-credential','translate','now')`);
  ({ withRequestAudit: audit, drainRequestAudits: drain } = await import('@/lib/requestAudit.js'));
  ({ recordUserText: record } = await import('@/lib/auditPayload.js'));
});
afterEach(async () => {
  await drain?.();
  vi.restoreAllMocks();
  db?.close?.();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('seals only what the user typed and why the call failed, without credentials, immutably', async () => {
  const typed = 'đ'.repeat(900_000); // 1.8 MB, kept whole
  const req = request(JSON.stringify({
    messages: [{ role: 'system', content: 'SYSTEM' }, { role: 'user', content: `${typed} test-credential` }], tools: [{ name: 'TOOL' }],
  }));
  let id;
  const res = await audit(req, async requestId => {
    id = requestId;
    await parse(req);
    return Response.json({ error: { message: 'Bad key test-credential' } }, { status: 400, headers: { 'x-upstream': 'kept' } });
  });
  expect(res.status).toBe(400);
  expect(res.headers.get('x-upstream')).toBe('kept');
  expect(await res.json()).toEqual({ error: { message: 'Bad key test-credential' } });
  await drain();
  expect(rows()).toHaveLength(1);
  expect(row()).toMatchObject({
    requestId: id, status: 'error', httpStatus: 400, apiKeyId: 'k', apiKeyName: 'translate',
    endpoint: '/v1/chat/completions', response: '{"result":"fail","error":"Bad key [REDACTED]"}',
  });
  expect(JSON.parse(row().request)).toBe(`${typed} [REDACTED]`);
  expect(() => db.run('DELETE FROM requestAudit')).toThrow();
  expect(() => db.run('INSERT OR REPLACE INTO requestAudit SELECT * FROM requestAudit')).toThrow();
  expect(() => db.run("UPDATE requestAudit SET response = NULL")).toThrow();
  db.run("INSERT INTO requestDetails(id,timestamp,data) VALUES ('old','now','{}')");
  db.run("INSERT INTO usageHistory(timestamp) VALUES ('now')");
  expect(() => db.run('DELETE FROM requestDetails')).toThrow();
  expect(() => db.run('DELETE FROM usageHistory')).toThrow();
});

it.each(['enforce', 'log'])('tracks restricted prompts and streamed replies in %s mode', async mode => {
  vi.stubEnv('RESTRICTED_INGRESS_MODE', mode);
  vi.stubEnv('RESTRICTED_INGRESS_DOMAINS', '.example.test');
  db.run('UPDATE apiKeys SET accessRestricted = 1');
  const prompt = { model: 'gpt-5.6-luna', messages: [{ role: 'user', content: 'Translate this' }], stream: true };
  const req = request(JSON.stringify(prompt));
  req.headers.set('host', 'public.example.test');
  const { withRestrictedIngressRoute } = await import('@/lib/security/restrictedIngress/routeGuard.js');
  const events = 'data: {"text":"Dịch đoạn này"}\n\ndata: [DONE]\n\n';
  const res = await audit(req, () => withRestrictedIngressRoute({
    request: req, validatePayload: () => ({ valid: true }),
    runRestricted: ({ preParsedBody }) => {
      expect(preParsedBody).toEqual(prompt);
      return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
    },
  }));
  expect(res.headers.get('content-type')).toBe('text/event-stream');
  expect(await res.text()).toBe(events);
  await drain();
  expect(row()).toMatchObject({ apiKeyId: 'k', status: 'success', request: '"Translate this"', response: '{"result":"success"}' });
});

it('records why restricted ingress rejected a body over its cap', async () => {
  vi.stubEnv('RESTRICTED_INGRESS_MODE', 'enforce');
  vi.stubEnv('RESTRICTED_INGRESS_DOMAINS', '.example.test');
  vi.stubEnv('RESTRICTED_INGRESS_MAX_BODY_BYTES', '32');
  const req = request(JSON.stringify({ input: 'x'.repeat(100) }));
  req.headers.set('host', 'public.example.test');
  const { withRestrictedIngressRoute } = await import('@/lib/security/restrictedIngress/routeGuard.js');
  const res = await audit(req, () => withRestrictedIngressRoute({ request: req }));
  expect(res.status).toBe(413);
  const error = await res.json();
  await drain();
  expect(row()).toMatchObject({ request: 'null', status: 'error', httpStatus: 413, response: JSON.stringify({ result: 'fail', error: error.error.message }) });
});

it('streams the reply in realtime while the upload is still open, then persists in the background', async () => {
  let upload;
  const body = new ReadableStream({ start(c) { upload = c; c.enqueue(encode('{"input":')); } });
  const req = new Request(URL_, {
    method: 'POST', headers: { authorization: 'Bearer test-credential' }, body, duplex: 'half',
  });
  const events = 'data: a\n\ndata: [DONE]\n\n';
  const res = await audit(req, () => new Response(events, { headers: { 'content-type': 'text/event-stream' } }));
  let timer;
  const stalled = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('reply blocked on upload')), 2000); });
  // Upload is still open here: the reply must complete without waiting for it.
  expect(await Promise.race([res.text(), stalled])).toBe(events);
  clearTimeout(timer);
  upload.enqueue(encode('"late"}'));
  upload.close();
  await vi.waitFor(async () => {
    await drain();
    expect(row()).toMatchObject({ status: 'success', httpStatus: 200, request: 'null', response: '{"result":"success"}' });
  });
});

it('dispatches and delivers the full SSE without an audit when the insert fails', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  failInserts();
  const events = 'data: a\n\ndata: [DONE]\n\n';
  const dispatch = vi.fn(() => new Response(events, { headers: { 'content-type': 'text/event-stream' } }));
  const res = await audit(request(), dispatch);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(res.status).toBe(200);
  expect(await res.text()).toBe(events);
  await drain();
  expect(row()).toBeUndefined();
  expect(error).toHaveBeenCalled();
  noCredential(error);
});

it('delivers the reply and stores no raw content when the filter worker fails', async () => {
  vi.resetModules();
  vi.doMock('@/lib/auditFilter.js', async original => ({
    ...await original(), filterInWorker: async () => { throw new Error('RAW'); },
  }));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { withRequestAudit, drainRequestAudits } = await import('@/lib/requestAudit.js');
    ({ recordUserText: record } = await import('@/lib/auditPayload.js'));
    const req = request('{"input":"RAW"}');
    const res = await withRequestAudit(req, async () => Response.json(await parse(req)));
    expect(await res.json()).toEqual({ input: 'RAW' });
    await drainRequestAudits();
  } finally {
    vi.doUnmock('@/lib/auditFilter.js');
  }
  expect(row()).toMatchObject({ status: 'success', request: '{"omitted":"filter_failed"}', response: '{"result":"success"}' });
  expect(JSON.stringify(error.mock.calls)).not.toContain('RAW');
});

it('propagates cancellation and records it', async () => {
  const cancel = vi.fn();
  const res = await audit(request(), () => new Response(new ReadableStream({
    start(c) { c.enqueue(encode('data: first\n\n')); }, cancel,
  })));
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel();
  expect(cancel).toHaveBeenCalled();
  await drain();
  expect(row()).toMatchObject({ status: 'client_cancel', response: '{"result":"fail","error":"Cancelled by the client"}' });
});

it('passes through without auditing when the key is absent or unknown, surfacing handler errors', async () => {
  const anonymous = new Request('http://localhost/v1/chat/completions', { method: 'POST', body: '{}' });
  expect(await (await audit(anonymous, () => new Response('ok'))).text()).toBe('ok');
  await expect(audit(request('{}', { key: 'other' }), () => { throw new Error('boom'); })).rejects.toThrow('boom');
  await drain();
  expect(row()).toBeUndefined();
});

it('records an error and rethrows when the handler fails after dispatch', async () => {
  await expect(audit(request(), () => { throw new Error('upstream down'); })).rejects.toThrow('upstream down');
  await drain();
  expect(row()).toMatchObject({ status: 'error', httpStatus: null, response: '{"result":"fail","error":"upstream down"}' });
});

it('propagates upstream stream errors and records them', async () => {
  const res = await audit(request(), () => new Response(new ReadableStream({
    start(c) { c.enqueue(encode('data: first\n\n')); },
    pull(c) { c.error(new Error('reset')); },
  })));
  const reader = res.body.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: first\n\n');
  await expect(reader.read()).rejects.toThrow('reset');
  await drain();
  expect(row()).toMatchObject({ status: 'error', httpStatus: 200, response: '{"result":"fail","error":"reset"}' });
});

it('cancels upstream and seals client_cancel when the request aborts with the body never read', async () => {
  const abort = new AbortController();
  const cancel = vi.fn();
  const res = await audit(request('{}', { signal: abort.signal }), () => new Response(new ReadableStream({ cancel })));
  expect(res.body).toBeTruthy();
  abort.abort();
  await vi.waitFor(async () => {
    await drain();
    expect(row()?.status).toBe('client_cancel');
  });
  expect(cancel).toHaveBeenCalled();
});

it('settles once: a late abort or cancel never rewrites a sealed record', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const abort = new AbortController();
  const res = await audit(request('{}', { signal: abort.signal }), () => new Response('done'));
  expect(await res.text()).toBe('done');
  abort.abort();
  await res.body.cancel().catch(() => {});
  await drain();
  await new Promise(resolve => setTimeout(resolve, 10));
  await drain();
  expect(rows()).toHaveLength(1);
  expect(row().status).toBe('success');
  expect(error).not.toHaveBeenCalled();
});

it('records an error reported inside a stream that began with HTTP 200, the client gets every byte', async () => {
  const events = 'data: {"choices":[]}\n\ndata: {"error":{"message":"Overloaded"}}\n\ndata: [DONE]\n\n';
  const res = await audit(request(), () => new Response(events, { headers: { 'content-type': 'text/event-stream' } }));
  expect(await res.text()).toBe(events);
  await drain();
  expect(row()).toMatchObject({ status: 'error', httpStatus: 200, response: '{"result":"fail","error":"Overloaded"}' });
});

it('gives the client the same response whatever the log cannot read', async () => {
  const deep = `{"error":${'['.repeat(20000)}${']'.repeat(20000)}}`;
  for (const [status, body] of [[500, deep], [200, `data: ${deep}\n\n`], [500, ''], [200, '{"error":']]) {
    const req = request('{"messages":{"length":1},"input":[null,{"content":[null]}]}');
    const res = await audit(req, async () => { await parse(req); return new Response(body, { status, headers: { 'x-a': 'b' } }); });
    expect([res.status, res.headers.get('x-a'), await res.text()]).toEqual([status, 'b', body]);
  }
  await drain();
  expect(rows()).toHaveLength(4);
});

it('records what was typed through each handler', async () => {
  const json = (url, body) => new Request(`http://localhost${url}`, {
    method: 'POST', headers: { authorization: 'Bearer test-credential', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const form = (url, fields) => {
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    return new Request(`http://localhost${url}`, { method: 'POST', headers: { authorization: 'Bearer test-credential' }, body });
  };
  const file = new File(['form-data; name="prompt"X'], 'a.mp4');
  const handler = async (name, fn) => (await import(`../../src/sse/handlers/${name}.js`))[fn];
  const { POST: compact } = await import('@/app/api/v1/responses/compact/route.js');
  const { POST: gemini } = await import('@/app/api/v1beta/models/[...path]/route.js');
  const cases = [
    [json('/v1/chat/completions', { messages: [{ role: 'user', content: 'chat' }] }), await handler('chat', 'handleChat')],
    [json('/v1/embeddings', { input: 'embeddings' }), await handler('embeddings', 'handleEmbeddings')],
    [json('/v1/images/generations', { prompt: 'image' }), await handler('imageGeneration', 'handleImageGeneration')],
    [json('/v1/audio/speech', { input: 'tts' }), await handler('tts', 'handleTts')],
    [json('/v1/web/fetch', { url: 'https://a.test' }), await handler('fetch', 'handleFetch')],
    [json('/v1/search', { query: 'search' }), await handler('search', 'handleSearch')],
    [json('/v1/systemone', { state: 'systemone' }), await handler('systemone', 'handleSystemone')],
    [form('/v1/audio/transcriptions', { file, prompt: 'stt' }), await handler('stt', 'handleStt')],
    [json('/v1/videos/generations', { model: 'nope/x', prompt: 'video' }), req => handler('videoGeneration', 'handleVideoCreate').then(fn => fn(req, 'generations'))],
    [form('/v1/videos/edits', { file, prompt: 'video\nedit' }), req => handler('videoGeneration', 'handleVideoCreate').then(fn => fn(req, 'edits'))],
  ];
  for (const [req, handle] of cases) await (await audit(req, () => handle(req))).text();
  await (await compact(json('/v1/responses/compact', { input: 'compact' }))).text();
  await (await gemini(json('/v1beta/models/x:generateContent', { contents: [{ parts: [{ text: 'gemini' }] }] }), { params: { path: ['x:generateContent'] } })).text();
  await drain();
  await vi.waitFor(() => expect(rows()).toHaveLength(12));
  expect(rows().map(r => JSON.parse(r.request))).toEqual([
    'chat', 'embeddings', 'image', 'tts', 'https://a.test', 'search', 'systemone', 'stt', 'video', 'video\r\nedit', 'compact', 'gemini',
  ]);
  expect(rows().every(r => JSON.parse(r.response).result === 'fail' && JSON.parse(r.response).error)).toBe(true);
}, 30000);
