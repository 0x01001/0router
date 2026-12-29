import { describe, expect, it } from 'vitest';
import { createAuditFilter } from '@/lib/auditFilter.js';
import { callResult, createErrorReader, userText } from '@/lib/auditPayload.js';
import { openaiToKiroRequest } from 'open-sse/translator/request/openai-to-kiro.js';

const { sanitizeAuditValue } = createAuditFilter();
const KEY = 'sk-audit-credential';
const enc = new TextEncoder();

describe('the text a user typed', () => {
  const user = content => ({ role: 'user', content });
  it.each([
    ['chat', { messages: [{ role: 'system', content: 'SYSTEM' }, user('hi')], tools: [{ name: 'TOOL' }] }],
    ['Claude', { system: 'SYSTEM', messages: [user([{ type: 'text', text: 'hi' }, { type: 'image', source: { data: 'MEDIA' } }])] }],
    ['Responses', { instructions: 'SYSTEM', input: [{ role: 'developer', content: 'SYSTEM' }, { type: 'message', ...user([{ type: 'input_text', text: 'hi' }]) }] }],
    ['a Responses string', { instructions: 'SYSTEM', input: 'hi' }],
    ['Gemini', { systemInstruction: { parts: [{ text: 'SYSTEM' }] }, contents: [{ role: 'user', parts: [{ text: 'hi' }, { inlineData: { data: 'MEDIA' } }] }] }],
    ['Gemini without a role', { contents: [{ parts: [{ text: 'hi' }] }] }],
    ['an image or video prompt', { model: 'm', prompt: 'hi', image: 'MEDIA' }],
    ['a search', { provider: 'p', query: 'hi' }],
    ['chat with an empty input beside it', { messages: [], input: 'hi' }],
    ['the newest turn only', { messages: [user('OLD'), { role: 'assistant', content: 'REPLY' }, user('hi')] }],
    ['a tool loop', { messages: [user('hi'), { role: 'assistant', content: [{ type: 'tool_use' }] }, user([{ type: 'tool_result', content: 'RESULT' }])] }],
    ['a Responses tool loop', { input: [user('hi'), { type: 'function_call', arguments: '{}' }, { type: 'function_call_output', output: 'RESULT' }] }],
    ['Claude Code reminders', { messages: [user([{ type: 'text', text: '<system-reminder>\nRULES\n</system-reminder>' }, { type: 'text', text: 'hi' }])] }],
    ['a reminder after a tool result', { messages: [user('hi'), user([{ type: 'tool_result', content: 'RESULT' }, { type: 'text', text: '<system-reminder>RULES</system-reminder>' }])] }],
    ['Codex context before the prompt', { input: [user('# AGENTS.md RULES'), user('<environment_context>CWD</environment_context>'), user('hi')] }],
  ])('is found in %s', (_, body) => expect(userText(body)).toBe('hi'));

  it('joins embedding inputs and is null when nothing was typed', () => {
    expect(userText({ input: ['a', 'b'] })).toBe('a\nb');
    for (const body of [null, 1, [], {}, { messages: [] }, { input: [1, 2] }, { messages: [null, { role: 'system', content: 'S' }] }, { prompt: { file: 1 } }]) {
      expect(userText(body)).toBeNull();
    }
  });

  it('keeps a tag the user typed without closing it, and long text whole', () => {
    expect(userText({ input: 'what is <system-reminder> for?' })).toBe('what is <system-reminder> for?');
    const long = 'đ'.repeat(5 * 1024 * 1024);
    expect(userText({ messages: [user(long)] })).toBe(long);
  });

  it('stays fast on many unclosed tags', () => {
    const start = performance.now();
    userText({ input: '<system-reminder>'.repeat(200000) });
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('the error of a call', () => {
  const read = (chunks, failed = false) => {
    const reader = createErrorReader();
    for (const c of [chunks].flat()) reader.push(enc.encode(c));
    return reader.error(failed);
  };
  it.each([
    ['an error body', '{"error":{"message":"No credits","type":"x"}}', true, 'No credits'],
    ['a pretty-printed one', JSON.stringify({ error: { message: 'No credits' } }, null, 2), true, 'No credits'],
    ['an error that is text', '{"error":"No credits"}', true, 'No credits'],
    ['an error without a message', '{"error":{"code":7}}', true, '{"code":7}'],
    ['a plain text body', 'Bad gateway', true, 'Bad gateway'],
    ['an empty body', '', true, null],
    ['a chat stream', ['data: {"choices":[]}\n\ndata: {"er', 'ror":{"message":"Cut"}}\n\ndata: [DONE]\n\n'], false, 'Cut'],
    ['a Claude stream', 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Busy"}}\n\n', false, 'Busy'],
    ['a Responses stream', 'data: {"type":"response.failed","response":{"error":{"code":"c","message":"Busy"}}}\n\n', false, 'Busy'],
    ['a Responses error event', 'data: {"type":"error","code":"c","message":"Busy"}\n\n', false, 'Busy'],
    ['an event named error', 'event: error\ndata: {"message":"No image"}\n\n', false, 'No image'],
    ['a failure longer than what is kept', `data: {"type":"response.failed","response":{"error":{"message":"Say \\"hi\\""},"instructions":"${'x'.repeat(200000)}"}}\n\n`, false, 'Say "hi"'],
  ])('is read from %s', (_, chunks, failed, expected) => expect(read(chunks, failed)).toBe(expected));

  it('is not seen in a reply that only talks about errors', () => {
    for (const event of [
      { choices: [{ delta: { content: '{"error":{"message":"x"}} "type":"response.failed"\nevent: error\ndata: x' } }] },
      { type: 'response.completed', response: { error: null, output: [] } },
      { error: null, results: [{ title: 'error' }] },
    ]) expect(read(`data: ${JSON.stringify(event)}\n\n`)).toBeNull();
    expect(read('ID3 error')).toBeNull();
  });

  it('holds only the end of a long reply and drops the line that lost its beginning', () => {
    expect(read([...Array(5000).fill(`data: {"t":"${'x'.repeat(100)}"}\n\n`), 'data: {"error":{"message":"Late"}}\n\n'])).toBe('Late');
    expect(read('SECRET-'.repeat(20000), true)).toBeNull();
  });

  it('ignores a chunk that is not bytes', () => {
    const reader = createErrorReader();
    reader.push('text');
    expect(reader.error(true)).toBeNull();
  });

  it('turns into success or fail', () => {
    expect(callResult('success', null)).toEqual({ result: 'success' });
    expect(callResult('client_cancel', 'x')).toEqual({ result: 'fail', error: 'x' });
  });
});

describe('media and credentials', () => {
  it('covers Gemini, Claude, image generation and chat audio shapes', () => {
    const out = sanitizeAuditValue({
      contents: [{ parts: [{ text: 'hi' }, { inlineData: { mimeType: 'video/mp4', data: 'AAAAMARKER' } },
        { fileData: { mimeType: 'audio/wav', fileUri: 'https://generativelanguage.test/v1beta/files/abc123' } }] }],
      claude: { type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'MARKER' } }] },
      data: [{ b64_json: 'MARKER', revised_prompt: 'a cat' }],
      message: { audio: { id: 'a1', data: 'MARKER', transcript: 'hello' }, audioConfig: { voice: 'alloy' } },
      code: 'const data = "abc"; fetch("https://x.test/a.png")',
    });
    expect(JSON.stringify(out)).not.toContain('MARKER');
    expect(out.contents[0].parts).toEqual([{ text: 'hi' }, { inlineData: { filename: null } }, { fileData: { filename: null } }]);
    expect(out.claude.content).toEqual([{ filename: null }]);
    expect(out.data).toEqual([{ b64_json: { filename: null }, revised_prompt: 'a cat' }]);
    expect(out.message).toEqual({ audio: { filename: null, transcript: 'hello' }, audioConfig: { voice: 'alloy' } });
    expect(out.code).toBe('const data = "abc"; fetch("https://x.test/a.png")');
  });

  it('masks credential fields whatever their prefix or spelling, but keeps token counts', () => {
    const names = ['authorization_token', 'auth_token', 'X-Auth-Token', 'session_token', 'secretAccessKey',
      'aws_secret_access_key', 'openai_api_key', 'accessToken', 'client-secret', 'passwd', 'credentials'];
    const secrets = Object.fromEntries(names.map(n => [n, 'LEAK']));
    const out = sanitizeAuditValue({
      mcp_servers: [{ url: 'https://mcp.test/sse?auth_token=LEAK&page=2', authorization_token: 'LEAK' }],
      secrets, note: `config: ${JSON.stringify(secrets)}`,
      max_tokens: 5, usage: { total_tokens: 7 }, tokenizer: 'o200k',
    });
    expect(JSON.stringify(out)).not.toContain('LEAK');
    expect(out).toMatchObject({ max_tokens: 5, usage: { total_tokens: 7 }, tokenizer: 'o200k' });
    expect(out.mcp_servers[0].url).toBe('https://mcp.test/sse?auth_token=[REDACTED]&page=2');
  });

  it.each([
    ['use access_token=LEAK now', 'use access_token=[REDACTED] now'],
    ['export OPENAI_API_KEY="LEAK two words"; run', 'export OPENAI_API_KEY="[REDACTED]"; run'],
    ["password: 'LEAK', next", "password: '[REDACTED]', next"],
    ['**Password:** LEAK1 and `api_key`: LEAK2', '**Password:** [REDACTED] and `api_key`: [REDACTED]'],
    ['const token = "LEAK";', 'const token = "[REDACTED]";'],
    ['x-api-key: LEAK1\nhost: a.test', 'x-api-key: [REDACTED]\nhost: a.test'],
    ['curl -d "{\\"password\\":\\"LEAK\\"}" a.test', 'curl -d "{\\"password\\":\\"[REDACTED]\\"}" a.test'],
    ["curl -H 'cookie: theme=dark; session=LEAK; csrf=LEAK' a.test", "curl -H 'cookie: [REDACTED]' a.test"],
    ['secret="LEAK never closed\nnext line', 'secret="[REDACTED]\nnext line'],
    [`my key is sk-proj-LEAK${'a1'.repeat(10)}, keep it`, 'my key is [REDACTED], keep it'],
    [`git clone https://ghp_LEAK${'a'.repeat(32)}@github.com/a/b`, 'git clone https://[REDACTED]@github.com/a/b'],
    [`jwt eyJLEAK${'a'.repeat(9)}.eyJLEAK${'b'.repeat(9)}.LEAK_sig!`, 'jwt [REDACTED]!'],
  ])('masks a credential written as plain text: %s', (raw, masked) => {
    expect(sanitizeAuditValue({ content: raw }).content).toBe(masked);
    expect(sanitizeAuditValue(masked)).toBe(masked);
  });

  it('leaves code and ordinary prose about credentials alone', () => {
    for (const content of [
      'const token = await getToken(); if (token === "" || token == null) return;',
      'function login(email: string, password: string): Promise<Session>',
      'const token = req.headers.authorization; items.map(token => token.id)',
      'The "token:" and "secret:" labels, then the token: the part after the dot.',
      '{"tokenizer": "o200k", "max_tokens": 4096, "labels": ["token:", "a1"]}',
      'pip install sk-learn-contrib; class sk-loading-indicator-wrapper',
      'keyboard=1 monkey=2 tokens=3 Token::new(1)',
      'fetch(url, { headers: { Authorization: `Bearer ${token}` } }); h = { authorization: "Bearer " + token }',
      'docker run -e API_KEY="${API_KEY}" app',
      'labels: "How to create an API Token:": "open the settings page"',
    ]) expect(sanitizeAuditValue({ content }).content).toBe(content);
  });

  it('reduces media in the Kiro and Vertex request shapes', () => {
    const content = [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORMARKER' } }];
    const kiro = openaiToKiroRequest('claude-sonnet-5', { messages: [{ role: 'user', content }] }, true, {});
    expect(JSON.stringify(kiro)).toContain('MARKER');
    expect(JSON.stringify(sanitizeAuditValue(kiro))).not.toContain('MARKER');
    expect(sanitizeAuditValue({ prompt: 'move', image: { bytesBase64Encoded: 'MARKER', mimeType: 'image/png' } }))
      .toEqual({ prompt: 'move', image: { filename: null } });
  });

  it('filters media inside a tool result that is a JSON string and keeps the text beside it', () => {
    const result = JSON.stringify([{ type: 'text', text: 'chart' }, { type: 'image', data: 'MARKER', mimeType: 'image/png' }]);
    expect(sanitizeAuditValue({ role: 'tool', content: result }).content).toBe('[{"type":"text","text":"chart"},{"filename":null}]');
    for (const text of ['{\n  "rows": [1, 2]\n}', '{ return a[0]; }', '[verse] la la']) expect(sanitizeAuditValue(text)).toBe(text);
  });

  it('cleans names: paths, control chars, 255-byte cap, unsafe or ID-only become null', () => {
    const names = ['C:\\Users\\me\\clip.mp4', '../../etc/a\u0000b.wav', `${'ả'.repeat(200)}.png`, '..', ''];
    const out = sanitizeAuditValue({ images: names.map(filename => ({ filename, data: 'MARKER' })) });
    expect(out.images[0]).toEqual({ filename: 'clip.mp4' });
    expect(out.images[1]).toEqual({ filename: 'ab.wav' });
    expect(Buffer.byteLength(out.images[2].filename)).toBeLessThanOrEqual(255);
    expect(out.images[2].filename).not.toContain('\uFFFD');
    expect(out.images.slice(3)).toEqual([{ filename: null }, { filename: null }]);
  });

  it('cuts a long name after the last whole character that fits in 255 bytes', () => {
    const cut = filename => sanitizeAuditValue({ images: [{ filename, data: 'MARKER' }] }, KEY).images[0].filename;
    expect(cut('a'.repeat(255))).toBe('a'.repeat(255));
    expect(cut('a'.repeat(256))).toBe('a'.repeat(255));
    expect(cut('é'.repeat(200))).toBe('é'.repeat(127));
    expect(cut('ả'.repeat(200))).toBe('ả'.repeat(85));
    expect(cut('😀'.repeat(200))).toBe('😀'.repeat(63));
    // Mixed widths: TextEncoder.encodeInto() cuts some of these in the wrong place.
    for (const mix of ['aé', 'éa', 'aéé', 'ảa', '😀a', 'aảé😀']) {
      const name = cut(mix.repeat(200));
      const next = [...mix.repeat(200)][[...name].length];
      expect(mix.repeat(200).startsWith(name)).toBe(true);
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
      expect(Buffer.byteLength(name + next)).toBeGreaterThan(255);
    }
    // Masked before it is cut: the cut must not leave the first half of a key behind.
    expect(cut(`${'a'.repeat(244)}-${KEY}`)).toBe(`${'a'.repeat(244)}-[REDACTED]`);
  });

  it('writes one marker for overlapping or touching secrets', () => {
    expect(sanitizeAuditValue(`token=${KEY}${KEY} end`, KEY)).toBe('token=[REDACTED] end');
    expect(sanitizeAuditValue(`${KEY}${KEY} end`, KEY)).toBe('[REDACTED] end');
  });

  it.each(['token:', 'token="', 'token=\\\'', 'sk-', 'eyJaaaaaaaaaa.', 'token ', 'cookie: a=b; ', '['])('stays linear on repeated %s', { retry: 2 }, unit => {
    // Best of three: a busy machine only ever makes a run slower.
    const time = size => {
      const value = unit.repeat(size / unit.length);
      return Math.min(...[1, 2, 3].map(() => {
        const start = performance.now();
        sanitizeAuditValue(value, KEY);
        return performance.now() - start;
      }));
    };
    const small = time(100000);
    const large = time(400000);
    expect(large < 50 || large / small < 12, `${small}ms -> ${large}ms`).toBe(true);
  });
});
