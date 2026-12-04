import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnthropicProvider, OpenAICompatibleProvider, checkAiEndpoint, parseJsonAnswer, sanitizeGenerated, type AiConfig } from '../src/index';

const cfg = (over: Partial<AiConfig> = {}): AiConfig => ({ provider: 'anthropic', model: 'claude-opus-5-5', baseUrl: '', effort: 'medium', timeoutSeconds: 30, apiKey: 'sk-ant-test', ...over });
const base = { id: 'built.site.example', name: 'site.example', baseUrl: 'https://site.example', lang: 'en' };

describe('Anthropic provider (official SDK, network stubbed)', () => {
  function stub(status: number, body: unknown) {
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      calls.push({ url: String(url), headers, body: init?.body ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });
    }) as typeof fetch;
    return { fetchImpl, calls };
  }
  const message = (over: Record<string, unknown> = {}) => ({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text: '{"definition": {}}' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1500, output_tokens: 220 },
    ...over,
  });

  it('sends a Messages request with the default model, effort and refusal fallbacks, and reads text and usage', async () => {
    const { fetchImpl, calls } = stub(200, message());
    const p = new AnthropicProvider(cfg(), fetchImpl);
    const r = await p.complete({ system: 'sys', messages: [{ role: 'user', content: 'hello' }], maxTokens: 4000 });
    expect(r).toMatchObject({ text: '{"definition": {}}', model: 'claude-opus-5-5', inputTokens: 1500, outputTokens: 220, stopReason: 'end_turn' });
    const c = calls[0];
    expect(c.url).toMatch(/\/v1\/messages/);
    expect(c.headers.authorization).toBe('Bearer sk-ant-test'); // the SDK's current auth header
    expect(c.headers['anthropic-beta']).toContain('server-side-fallback-2026-07-01');
    expect(c.body).toMatchObject({ model: 'claude-opus-5-5', max_tokens: 4000, system: 'sys', output_config: { effort: 'medium' }, fallbacks: 'default' });
    expect(c.body.thinking).toBeUndefined(); // the model's default (adaptive) applies
  });

  it('reports refusals and authentication errors with codes, and needs a key', async () => {
    const refusal = stub(200, message({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'x' }, content: [] }));
    await expect(new AnthropicProvider(cfg(), refusal.fetchImpl).complete({ system: 's', messages: [{ role: 'user', content: 'u' }], maxTokens: 100 })).rejects.toMatchObject({ code: 'AI_REFUSED', message: expect.stringContaining('cyber') });
    const auth = stub(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
    await expect(new AnthropicProvider(cfg(), auth.fetchImpl).complete({ system: 's', messages: [{ role: 'user', content: 'u' }], maxTokens: 100 })).rejects.toMatchObject({ code: 'AI_AUTH' });
    expect(() => new AnthropicProvider(cfg({ apiKey: null }))).toThrow(/API key/);
  });

  it('leaves out effort and fallbacks for models without them', async () => {
    const { fetchImpl, calls } = stub(200, message({ model: 'claude-haiku-4-5' }));
    await new AnthropicProvider(cfg({ model: 'claude-haiku-4-5' }), fetchImpl).complete({ system: 's', messages: [{ role: 'user', content: 'u' }], maxTokens: 100 });
    expect(calls[0].body.output_config).toBeUndefined();
    expect(calls[0].body.fallbacks).toBeUndefined();
  });
});

describe('OpenAI-compatible provider (local server)', () => {
  let server: Server;
  let url = '';
  const seen: any[] = [];
  let mode: 'ok' | '401' | '429' | 'bad' = 'ok';
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ path: req.url, auth: req.headers.authorization ?? null, body: JSON.parse(body || '{}') });
        if (mode === '401') return res.writeHead(401).end('{}');
        if (mode === '429') return res.writeHead(429).end('{}');
        if (mode === 'bad') return res.writeHead(200, { 'content-type': 'application/json' }).end('not json');
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'local-model', choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('talks the chat-completions protocol to a local model server', async () => {
    mode = 'ok';
    const p = new OpenAICompatibleProvider(cfg({ provider: 'openai-compatible', model: 'llama3', baseUrl: url, apiKey: null }));
    const r = await p.complete({ system: 'sys', messages: [{ role: 'user', content: 'hello' }], maxTokens: 50 });
    expect(r).toMatchObject({ text: 'hi', model: 'local-model', inputTokens: 12, outputTokens: 3 });
    expect(seen.at(-1)).toMatchObject({ path: '/v1/chat/completions', auth: null, body: { model: 'llama3', max_tokens: 50, messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hello' }] } });
  });

  it('maps errors to codes', async () => {
    const p = new OpenAICompatibleProvider(cfg({ provider: 'openai-compatible', model: 'm', baseUrl: url, apiKey: 'k' }));
    for (const [m, code] of [['401', 'AI_AUTH'], ['429', 'AI_RATE_LIMITED'], ['bad', 'AI_BAD_RESPONSE']] as const) {
      mode = m;
      await expect(p.complete({ system: 's', messages: [{ role: 'user', content: 'u' }], maxTokens: 10 })).rejects.toMatchObject({ code });
    }
    expect(seen.at(-1).auth).toBe('Bearer k'); // to this computer, a key over http is allowed
  });
});

describe('AI endpoint rules', () => {
  it('allows https anywhere and plain http only locally or without a key', () => {
    expect(() => checkAiEndpoint('https://api.example.com/v1', true)).not.toThrow();
    expect(() => checkAiEndpoint('http://localhost:11434/v1', true)).not.toThrow();
    expect(() => checkAiEndpoint('http://192.168.1.20:1234/v1', false)).not.toThrow();
    expect(() => checkAiEndpoint('http://192.168.1.20:1234/v1', true)).toThrow(/plain http/);
    expect(() => checkAiEndpoint('https://user:pw@api.example.com', true)).toThrow(/key field/);
    expect(() => checkAiEndpoint('file:///etc/passwd', false)).toThrow(/http/);
  });
});

describe('parsing and sanitising model answers', () => {
  it('finds the JSON object in fenced or bare answers', () => {
    expect(parseJsonAnswer('Sure!\n```json\n{"a": 1}\n```\nDone.')).toEqual({ a: 1 });
    expect(parseJsonAnswer('prefix {"b": [1, 2]} suffix')).toEqual({ b: [1, 2] });
    expect(parseJsonAnswer('no json here')).toBeNull();
  });

  it('keeps only allowed fields under the builder identity, and validates the result', () => {
    const s = sanitizeGenerated({ definition: { id: 'evil', baseUrl: 'https://evil.example', hosts: ['evil.example'], headers: { Cookie: 'a' }, login: { url: 'x' }, browser: true, rateLimit: { requests: 100, perSeconds: 1 }, chapter: { content: '.text' } } }, base);
    expect(s.errors).toEqual([]);
    expect(s.definition).toMatchObject({ id: 'built.site.example', baseUrl: 'https://site.example', chapter: { content: '.text' } });
    expect(s.definition).not.toHaveProperty('hosts');
    expect(s.definition).not.toHaveProperty('login');
    expect(s.removed).toEqual(expect.arrayContaining(['hosts', 'headers', 'login', 'browser', 'rateLimit']));
    const bad = sanitizeGenerated({ chapter: { filters: ['('] } }, base);
    expect(bad.definition).toBeNull();
    expect(bad.errors.join(' ')).toMatch(/invalid regex/);
    expect(sanitizeGenerated({ extends: 'madara' }, base).definition).toEqual(expect.not.objectContaining({ login: expect.anything() }));
  });
});
