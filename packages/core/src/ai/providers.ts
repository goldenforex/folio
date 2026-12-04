/**
 * AI providers: Claude through the official Anthropic SDK, and any server speaking the
 * OpenAI-compatible chat-completions protocol (OpenAI, and locally hosted models such as
 * Ollama, LM Studio or a llama.cpp server).
 */
import Anthropic from '@anthropic-ai/sdk';
import { AiError, checkAiEndpoint, type AiConfig, type AiProvider, type AiRequest, type AiResponse } from './types';

/** Models that accept output_config.effort. */
const EFFORT_MODELS = /^claude-(fable|mythos|opus|sonnet|haiku)-5|^claude-opus-4-[5-8]|^claude-sonnet-4-6/;
/** Models with server-side refusal fallbacks ("default" routes by refusal category). */
const FALLBACK_MODELS = /^claude-(fable-5-[12]|opus-5-5|opus-5|sonnet-5-5)$/;

export class AnthropicProvider implements AiProvider {
  readonly id = 'anthropic';
  readonly model: string;
  private readonly client: Anthropic;

  constructor(private readonly cfg: AiConfig, fetchImpl?: typeof fetch) {
    if (!cfg.apiKey) throw new AiError('AI_NOT_CONFIGURED', 'Add an Anthropic API key in Settings > AI to use Claude.');
    if (cfg.baseUrl) checkAiEndpoint(cfg.baseUrl, true);
    this.model = cfg.model || 'claude-opus-5-5';
    this.client = new Anthropic({
      apiKey: cfg.apiKey,
      baseURL: cfg.baseUrl || undefined,
      timeout: cfg.timeoutSeconds * 1000,
      maxRetries: 2, // the SDK retries 408/409/429/5xx and connection errors
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
  }

  async complete(req: AiRequest): Promise<AiResponse> {
    try {
      const msg = await this.client.beta.messages.create(
        {
          model: this.model,
          max_tokens: req.maxTokens,
          system: req.system,
          messages: req.messages,
          // thinking is left at the model's default (adaptive on current models); effort controls depth
          ...(EFFORT_MODELS.test(this.model) ? { output_config: { effort: this.cfg.effort } } : {}),
          // on a safety decline, the API retries on a fallback model inside the same call
          ...(FALLBACK_MODELS.test(this.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        },
        { signal: req.signal },
      );
      if (msg.stop_reason === 'refusal') {
        const details = (msg as { stop_details?: { category?: string | null } | null }).stop_details;
        throw new AiError('AI_REFUSED', `The model declined this request${details?.category ? ` (${details.category})` : ''}.`);
      }
      const text = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      return { text, model: msg.model, inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens, stopReason: msg.stop_reason };
    } catch (e) {
      throw mapAnthropicError(e);
    }
  }
}

function mapAnthropicError(e: unknown): AiError {
  if (e instanceof AiError) return e;
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return new AiError('AI_AUTH', 'The Anthropic API rejected the API key.');
  if (e instanceof Anthropic.RateLimitError) return new AiError('AI_RATE_LIMITED', 'The Anthropic API is rate limiting requests; try again later.');
  if (e instanceof Anthropic.BadRequestError) return new AiError('AI_BAD_RESPONSE', `The Anthropic API rejected the request: ${e.message}`);
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new AiError('AI_TIMEOUT', 'The Anthropic API did not answer in time.');
  if (e instanceof Anthropic.APIUserAbortError) return new AiError('AI_TIMEOUT', 'The AI request was cancelled.');
  if (e instanceof Anthropic.APIConnectionError) return new AiError('AI_UNAVAILABLE', 'Could not reach the Anthropic API.');
  if (e instanceof Anthropic.APIError) return new AiError('AI_UNAVAILABLE', `The Anthropic API answered with an error (${e.status ?? 'unknown status'}).`);
  return new AiError('AI_UNAVAILABLE', `AI request failed: ${(e as Error)?.message ?? String(e)}`);
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export class OpenAICompatibleProvider implements AiProvider {
  readonly id = 'openai-compatible';
  readonly model: string;
  private readonly endpoint: string;

  constructor(private readonly cfg: AiConfig, private readonly fetchImpl: typeof fetch = globalThis.fetch) {
    const base = cfg.baseUrl || 'https://api.openai.com/v1';
    checkAiEndpoint(base, !!cfg.apiKey);
    if (!cfg.model) throw new AiError('AI_NOT_CONFIGURED', 'Choose a model name in Settings > AI.');
    this.model = cfg.model;
    this.endpoint = `${base.replace(/\/+$/, '')}/chat/completions`;
  }

  async complete(req: AiRequest): Promise<AiResponse> {
    const signal = req.signal ? AbortSignal.any([req.signal, AbortSignal.timeout(this.cfg.timeoutSeconds * 1000)]) : AbortSignal.timeout(this.cfg.timeoutSeconds * 1000);
    let res: Response;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.cfg.apiKey ? { Authorization: `Bearer ${this.cfg.apiKey}` } : {}) },
        body: JSON.stringify({ model: this.model, max_tokens: req.maxTokens, messages: [{ role: 'system', content: req.system }, ...req.messages] }),
        signal,
        redirect: 'error',
      });
    } catch (e) {
      const name = (e as Error)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') throw new AiError('AI_TIMEOUT', `The model server at ${new URL(this.endpoint).host} did not answer in time.`);
      throw new AiError('AI_UNAVAILABLE', `Could not reach the model server at ${new URL(this.endpoint).host}.`);
    }
    const raw = await res.text();
    if (raw.length > MAX_RESPONSE_BYTES) throw new AiError('AI_BAD_RESPONSE', 'The model server sent an oversized response.');
    if (res.status === 401 || res.status === 403) throw new AiError('AI_AUTH', 'The model server rejected the API key.');
    if (res.status === 429) throw new AiError('AI_RATE_LIMITED', 'The model server is rate limiting requests; try again later.');
    if (!res.ok) throw new AiError('AI_UNAVAILABLE', `The model server answered HTTP ${res.status}.`);
    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new AiError('AI_BAD_RESPONSE', 'The model server did not answer with JSON.');
    }
    const choice = body?.choices?.[0];
    const text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    if (!text && choice?.finish_reason === 'content_filter') throw new AiError('AI_REFUSED', 'The model declined this request.');
    return {
      text,
      model: String(body?.model ?? this.model),
      inputTokens: Number(body?.usage?.prompt_tokens ?? 0),
      outputTokens: Number(body?.usage?.completion_tokens ?? 0),
      stopReason: choice?.finish_reason ?? null,
    };
  }
}

export function createProvider(cfg: AiConfig, fetchImpl?: typeof fetch): AiProvider {
  return cfg.provider === 'anthropic' ? new AnthropicProvider(cfg, fetchImpl) : new OpenAICompatibleProvider(cfg, fetchImpl);
}
