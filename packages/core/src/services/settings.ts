import { Database } from '../db/database';

export interface AppSettings {
  network: {
    allowedPrivateHosts: string[];
    respectRobots: boolean;
    timeoutSeconds: number;
    /** Default maximum requests per second to one host. */
    requestsPerSecond: number;
    cacheTtlMinutes: number;
    maxMegabytes: number;
    userAgent: string;
    /** Retries of a request that failed temporarily (network error, timeout, HTTP 5xx), with exponential backoff. */
    retries: number;
    /** Requests in flight to one host at a time. */
    maxConcurrentPerHost: number;
  };
  /** Website-specific crawlers: automatic selection, and hosts the user mapped to a crawler. */
  crawlers: {
    /** Recognise a site's layout from its pages and use the matching crawler. */
    autoDetect: boolean;
    /** host -> crawler id, e.g. { "novels.example.com": "madara" }. "*.example.com" covers subdomains. */
    domains: Record<string, string>;
    /** Score (0-1) a built, repaired or improved crawler must reach in the test lab to be marked validated. */
    validationThreshold: number;
    /** Chapter samples shorter than this many words fail the content check. */
    minChapterWords: number;
    /** Apply a validated repair automatically when an installed crawler breaks (otherwise it waits for approval). */
    autoRepair: boolean;
  };
  /**
   * Optional AI assistance for building and repairing crawlers. Folio works without it (heuristic
   * builder, website crawlers, universal engine). The API key is stored separately (secrets).
   */
  ai: {
    enabled: boolean;
    /** "anthropic" (Claude API) or "openai-compatible" (OpenAI, Ollama, LM Studio, llama.cpp server...). */
    provider: 'anthropic' | 'openai-compatible';
    model: string;
    /** API base URL; empty = the provider's default. Local models: e.g. http://localhost:11434/v1 */
    baseUrl: string;
    /** Reasoning effort for providers that support it. */
    effort: 'low' | 'medium' | 'high';
    maxTokensPerRequest: number;
    /** Input + output tokens per day across all tasks; 0 = no limit. */
    dailyTokenLimit: number;
    /** AI calls one build or repair may make. */
    maxCallsPerTask: number;
    timeoutSeconds: number;
  };
  updates: {
    /** 0 = manual only. */
    intervalHours: number;
    autoDownload: boolean;
    notify: boolean;
    concurrency: number;
    lastRunAt: string | null;
  };
  downloads: { concurrency: number; retries: number };
  cache: { maxCachedChapters: number };
  reader: {
    theme: 'light' | 'dark' | 'sepia' | 'black';
    fontFamily: string;
    fontSize: number;
    lineHeight: number;
    paragraphSpacing: number;
    margins: number;
    maxWidth: number;
    textAlign: 'left' | 'justify';
    prefetchNext: boolean;
    tapToToggle: boolean;
    /** 'scroll' (continuous) or 'pages' (turn pages sideways). */
    pageMode: 'scroll' | 'pages';
    /** Read-aloud speed (0.5 to 2), voice name ('' = system default), go on to the next chapter. */
    ttsRate: number;
    ttsVoice: string;
    ttsContinue: boolean;
  };
  library: { sort: string; display: 'grid' | 'list'; showUnreadBadge: boolean };
  app: { theme: 'system' | 'light' | 'dark' };
}

export const DEFAULT_SETTINGS: AppSettings = {
  network: {
    allowedPrivateHosts: [],
    respectRobots: true,
    timeoutSeconds: 20,
    requestsPerSecond: 1,
    cacheTtlMinutes: 30,
    maxMegabytes: 15,
    userAgent: 'Folio/0.1 (local light novel reader; +https://github.com/)',
    retries: 2,
    maxConcurrentPerHost: 2,
  },
  crawlers: { autoDetect: true, domains: {}, validationThreshold: 0.85, minChapterWords: 150, autoRepair: false },
  ai: { enabled: false, provider: 'anthropic', model: 'claude-opus-5-5', baseUrl: '', effort: 'medium', maxTokensPerRequest: 8000, dailyTokenLimit: 500000, maxCallsPerTask: 6, timeoutSeconds: 180 },
  updates: { intervalHours: 12, autoDownload: false, notify: true, concurrency: 2, lastRunAt: null },
  downloads: { concurrency: 2, retries: 3 },
  cache: { maxCachedChapters: 400 },
  reader: { theme: 'dark', fontFamily: 'serif', fontSize: 19, lineHeight: 1.75, paragraphSpacing: 1, margins: 20, maxWidth: 720, textAlign: 'left', prefetchNext: true, tapToToggle: true, pageMode: 'scroll', ttsRate: 1, ttsVoice: '', ttsContinue: true },
  library: { sort: 'lastRead', display: 'grid', showUnreadBadge: true },
  app: { theme: 'system' },
};

type Section = keyof AppSettings;

function clampNumber(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** Validates values coming from the UI so a bad setting can never break the core. */
function sanitize(section: Section, value: any): any {
  const d = DEFAULT_SETTINGS[section] as any;
  const out: any = { ...d, ...(value ?? {}) };
  for (const k of Object.keys(out)) if (!(k in d)) delete out[k];
  switch (section) {
    case 'network':
      out.allowedPrivateHosts = Array.isArray(out.allowedPrivateHosts) ? out.allowedPrivateHosts.map(String).map((s: string) => s.trim()).filter(Boolean).slice(0, 50) : [];
      out.respectRobots = !!out.respectRobots;
      out.timeoutSeconds = clampNumber(out.timeoutSeconds, 3, 120, d.timeoutSeconds);
      out.requestsPerSecond = clampNumber(out.requestsPerSecond, 0.05, 10, d.requestsPerSecond);
      out.cacheTtlMinutes = clampNumber(out.cacheTtlMinutes, 0, 10080, d.cacheTtlMinutes);
      out.maxMegabytes = clampNumber(out.maxMegabytes, 1, 100, d.maxMegabytes);
      out.userAgent = String(out.userAgent || d.userAgent).slice(0, 200);
      out.retries = clampNumber(out.retries, 0, 5, d.retries);
      out.maxConcurrentPerHost = clampNumber(out.maxConcurrentPerHost, 1, 8, d.maxConcurrentPerHost);
      break;
    case 'crawlers': {
      out.autoDetect = !!out.autoDetect;
      const domains: Record<string, string> = {};
      if (out.domains && typeof out.domains === 'object' && !Array.isArray(out.domains)) {
        for (const [host, id] of Object.entries(out.domains).slice(0, 500)) {
          const h = String(host).trim().toLowerCase();
          if (/^(\*\.)?[a-z0-9.-]+(:\d+)?$/.test(h) && typeof id === 'string' && /^[a-z][a-z0-9-]{1,40}$/.test(id)) domains[h] = id;
        }
      }
      out.domains = domains;
      out.validationThreshold = clampNumber(out.validationThreshold, 0.5, 1, d.validationThreshold);
      out.minChapterWords = clampNumber(out.minChapterWords, 20, 5000, d.minChapterWords);
      out.autoRepair = !!out.autoRepair;
      break;
    }
    case 'ai':
      out.enabled = !!out.enabled;
      if (!['anthropic', 'openai-compatible'].includes(out.provider)) out.provider = d.provider;
      out.model = String(out.model || d.model).trim().slice(0, 120);
      out.baseUrl = /^https?:\/\/[^\s]+$/i.test(String(out.baseUrl ?? '').trim()) ? String(out.baseUrl).trim().replace(/\/+$/, '').slice(0, 300) : '';
      if (!['low', 'medium', 'high'].includes(out.effort)) out.effort = d.effort;
      out.maxTokensPerRequest = clampNumber(out.maxTokensPerRequest, 256, 32000, d.maxTokensPerRequest);
      out.dailyTokenLimit = clampNumber(out.dailyTokenLimit, 0, 100_000_000, d.dailyTokenLimit);
      out.maxCallsPerTask = clampNumber(out.maxCallsPerTask, 1, 30, d.maxCallsPerTask);
      out.timeoutSeconds = clampNumber(out.timeoutSeconds, 10, 900, d.timeoutSeconds);
      break;
    case 'updates':
      out.intervalHours = clampNumber(out.intervalHours, 0, 24 * 14, d.intervalHours);
      out.concurrency = clampNumber(out.concurrency, 1, 4, d.concurrency);
      out.autoDownload = !!out.autoDownload;
      out.notify = !!out.notify;
      break;
    case 'downloads':
      out.concurrency = clampNumber(out.concurrency, 1, 4, d.concurrency);
      out.retries = clampNumber(out.retries, 0, 10, d.retries);
      break;
    case 'cache':
      out.maxCachedChapters = clampNumber(out.maxCachedChapters, 20, 100000, d.maxCachedChapters);
      break;
    case 'reader':
      if (!['light', 'dark', 'sepia', 'black'].includes(out.theme)) out.theme = d.theme;
      out.fontSize = clampNumber(out.fontSize, 12, 40, d.fontSize);
      out.lineHeight = clampNumber(out.lineHeight, 1, 3, d.lineHeight);
      out.paragraphSpacing = clampNumber(out.paragraphSpacing, 0, 4, d.paragraphSpacing);
      out.margins = clampNumber(out.margins, 0, 120, d.margins);
      out.maxWidth = clampNumber(out.maxWidth, 360, 1600, d.maxWidth);
      if (!['left', 'justify'].includes(out.textAlign)) out.textAlign = d.textAlign;
      out.fontFamily = String(out.fontFamily || d.fontFamily).slice(0, 80);
      if (!['scroll', 'pages'].includes(out.pageMode)) out.pageMode = d.pageMode;
      out.ttsRate = clampNumber(out.ttsRate, 0.5, 2, d.ttsRate);
      out.ttsVoice = String(out.ttsVoice ?? '').slice(0, 200);
      out.ttsContinue = !!out.ttsContinue;
      break;
  }
  return out;
}

export class SettingsService {
  private cache: AppSettings | null = null;
  constructor(private readonly db: Database) {}

  get(): AppSettings {
    if (this.cache) return this.cache;
    const rows = this.db.all<{ key: string; value: string }>('SELECT key, value FROM settings');
    const stored: Record<string, unknown> = {};
    for (const r of rows) {
      try {
        stored[r.key] = JSON.parse(r.value);
      } catch {
        /* ignore corrupt row; defaults apply */
      }
    }
    const out: any = {};
    for (const section of Object.keys(DEFAULT_SETTINGS) as Section[]) out[section] = sanitize(section, stored[section]);
    this.cache = out as AppSettings;
    return this.cache;
  }

  update(patch: Partial<{ [K in Section]: Partial<AppSettings[K]> }>): AppSettings {
    const current = this.get();
    this.db.transaction(() => {
      for (const [section, value] of Object.entries(patch) as [Section, any][]) {
        if (!(section in DEFAULT_SETTINGS)) continue;
        const merged = sanitize(section, { ...(current[section] as any), ...value });
        this.db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', section, JSON.stringify(merged));
      }
    });
    this.cache = null;
    return this.get();
  }
}
