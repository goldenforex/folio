/**
 * The AI service: configuration (Settings > AI plus the stored key), budgets and usage.
 *
 *  - off unless the user turns it on; every caller has a non-AI path
 *  - the API key is kept in the secrets table: never returned by the API, never in backups
 *  - limits: tokens per request, tokens per day, calls per task, request timeout
 *  - every call is counted (ai_usage) and audited (provider, model, tokens; no content)
 */
import { Database, now } from '../db/database';
import type { SettingsService } from '../services/settings';
import type { AuditService } from '../services/audit';
import { createProvider } from './providers';
import { AiError, type AiConfig, type AiProvider, type AiRequest, type AiResponse } from './types';

export type ProviderFactory = (cfg: AiConfig) => AiProvider;

/** Counts the AI calls one task (a build, a repair) makes, against Settings > AI > calls per task. */
export class AiTask {
  calls = 0;
  inputTokens = 0;
  outputTokens = 0;
  constructor(readonly purpose: string, readonly target: string, readonly maxCalls: number) {}
  get exhausted(): boolean {
    return this.calls >= this.maxCalls;
  }
}

export interface AiStatus {
  enabled: boolean;
  /** Turned on and ready to use (a key where the provider needs one, a valid endpoint). */
  available: boolean;
  reason: string | null;
  provider: string;
  model: string;
  baseUrl: string;
  hasKey: boolean;
  today: { calls: number; inputTokens: number; outputTokens: number };
  dailyTokenLimit: number;
}

const KEY = 'ai.apiKey';

export class AiService {
  private factory: ProviderFactory = (cfg) => createProvider(cfg);

  constructor(private readonly db: Database, private readonly settings: SettingsService, private readonly audit: AuditService) {}

  /** Replace how providers are built (tests use scripted providers; nothing else should). */
  setProviderFactory(f: ProviderFactory): void {
    this.factory = f;
  }

  setKey(key: string | null): void {
    const k = (key ?? '').trim();
    if (k) this.db.run('INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', KEY, k, now());
    else this.db.run('DELETE FROM secrets WHERE name = ?', KEY);
    this.audit.record('user', k ? 'ai.key-set' : 'ai.key-removed', null);
  }

  private key(): string | null {
    return this.db.get<{ value: string }>('SELECT value FROM secrets WHERE name = ?', KEY)?.value ?? null;
  }

  private config(): AiConfig {
    const a = this.settings.get().ai;
    return { provider: a.provider, model: a.model, baseUrl: a.baseUrl, effort: a.effort, timeoutSeconds: a.timeoutSeconds, apiKey: this.key() };
  }

  private today(): { calls: number; inputTokens: number; outputTokens: number } {
    const r = this.db.get<any>('SELECT calls, input_tokens, output_tokens FROM ai_usage WHERE day = ?', now().slice(0, 10));
    return { calls: r?.calls ?? 0, inputTokens: r?.input_tokens ?? 0, outputTokens: r?.output_tokens ?? 0 };
  }

  status(): AiStatus {
    const a = this.settings.get().ai;
    let reason: string | null = null;
    if (!a.enabled) reason = 'AI assistance is turned off in Settings > AI.';
    else {
      try {
        this.factory(this.config());
      } catch (e) {
        reason = (e as Error).message;
      }
    }
    return { enabled: a.enabled, available: !reason, reason, provider: a.provider, model: a.model, baseUrl: a.baseUrl, hasKey: !!this.key(), today: this.today(), dailyTokenLimit: a.dailyTokenLimit };
  }

  available(): boolean {
    return this.status().available;
  }

  newTask(purpose: string, target: string): AiTask {
    return new AiTask(purpose, target, this.settings.get().ai.maxCallsPerTask);
  }

  /** One AI call within a task, with every limit enforced and the call counted and audited. */
  async complete(task: AiTask, req: Omit<AiRequest, 'maxTokens'> & { maxTokens?: number }): Promise<AiResponse> {
    const a = this.settings.get().ai;
    if (!a.enabled) throw new AiError('AI_DISABLED', 'AI assistance is turned off in Settings > AI.');
    if (task.exhausted) throw new AiError('AI_BUDGET', `This ${task.purpose} already made ${task.calls} AI calls, the limit per task.`);
    const used = this.today();
    if (a.dailyTokenLimit > 0 && used.inputTokens + used.outputTokens >= a.dailyTokenLimit) {
      throw new AiError('AI_BUDGET', `Today's AI token limit (${a.dailyTokenLimit}) is used up. Raise it in Settings > AI or try again tomorrow.`);
    }
    const provider = this.factory(this.config());
    const maxTokens = Math.min(req.maxTokens ?? a.maxTokensPerRequest, a.maxTokensPerRequest);
    task.calls++;
    const started = Date.now();
    try {
      const res = await provider.complete({ ...req, maxTokens });
      task.inputTokens += res.inputTokens;
      task.outputTokens += res.outputTokens;
      this.db.run(
        `INSERT INTO ai_usage (day, calls, input_tokens, output_tokens) VALUES (?, 1, ?, ?)
         ON CONFLICT(day) DO UPDATE SET calls = calls + 1, input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens`,
        now().slice(0, 10), res.inputTokens, res.outputTokens,
      );
      this.audit.record('ai', 'ai.call', task.target, { purpose: task.purpose, provider: provider.id, model: res.model, inputTokens: res.inputTokens, outputTokens: res.outputTokens, ms: Date.now() - started });
      return res;
    } catch (e) {
      const err = e instanceof AiError ? e : new AiError('AI_UNAVAILABLE', (e as Error)?.message ?? String(e));
      this.audit.record('ai', 'ai.call-failed', task.target, { purpose: task.purpose, provider: provider.id, model: provider.model, code: err.code, ms: Date.now() - started });
      throw err;
    }
  }

  /** A tiny request to check the configuration works. */
  async test(): Promise<{ ok: boolean; model?: string; message: string }> {
    const task = new AiTask('connection test', 'ai', 1);
    try {
      const r = await this.complete(task, { system: 'Answer with the single word OK.', messages: [{ role: 'user', content: 'Connection test.' }], maxTokens: 256 });
      return { ok: true, model: r.model, message: `Connected to ${r.model}.` };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }
}
