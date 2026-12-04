/**
 * AI provider abstraction for the crawler builder.
 *
 * Folio never depends on AI: every caller has a non-AI path. A provider only turns a prompt into
 * text; everything it produces is treated as untrusted input (parsed, validated as a source
 * definition, compiled in the QuickJS sandbox and tested) before it can affect anything.
 */

export interface AiMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiRequest {
  system: string;
  messages: AiMessage[];
  maxTokens: number;
  signal?: AbortSignal;
}

export interface AiResponse {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  stopReason: string | null;
}

export interface AiProvider {
  /** "anthropic", "openai-compatible", or a test double's id. */
  readonly id: string;
  readonly model: string;
  complete(req: AiRequest): Promise<AiResponse>;
}

export type AiErrorCode =
  | 'AI_DISABLED'
  | 'AI_NOT_CONFIGURED'
  | 'AI_BUDGET'
  | 'AI_REFUSED'
  | 'AI_AUTH'
  | 'AI_RATE_LIMITED'
  | 'AI_UNAVAILABLE'
  | 'AI_TIMEOUT'
  | 'AI_BAD_RESPONSE'
  | 'AI_INVALID_ENDPOINT';

export class AiError extends Error {
  constructor(readonly code: AiErrorCode, message: string) {
    super(message);
    this.name = 'AiError';
  }
  toJSON() {
    return { name: this.name, code: this.code, message: this.message };
  }
}

/** What a provider needs to be built. */
export interface AiConfig {
  provider: 'anthropic' | 'openai-compatible';
  model: string;
  baseUrl: string;
  effort: 'low' | 'medium' | 'high';
  timeoutSeconds: number;
  apiKey: string | null;
}

/**
 * Where AI requests may go: https anywhere, plain http only to this computer (a local model
 * server), or to any host when no API key would be sent over it.
 */
export function checkAiEndpoint(baseUrl: string, hasKey: boolean): void {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new AiError('AI_INVALID_ENDPOINT', `The AI endpoint "${baseUrl}" is not a valid URL.`);
  }
  if (u.username || u.password) throw new AiError('AI_INVALID_ENDPOINT', 'Put the API key in the key field, not in the endpoint URL.');
  if (u.protocol === 'https:') return;
  if (u.protocol !== 'http:') throw new AiError('AI_INVALID_ENDPOINT', 'The AI endpoint must be an http(s) URL.');
  const loopback = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i.test(u.hostname);
  if (!loopback && hasKey) throw new AiError('AI_INVALID_ENDPOINT', `Folio does not send an API key over plain http to ${u.host}. Use https, or a model server on this computer.`);
}
