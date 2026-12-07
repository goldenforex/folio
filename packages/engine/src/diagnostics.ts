import type { Diagnostics, DiagnosticStep, ExtractionErrorCode } from './types';

/** The field an operation's unlabelled rule steps belong to. */
const OPERATION_FIELD: Record<string, string> = { chapter: 'content', chapterList: 'chapters' };

export class DiagnosticsRecorder {
  readonly diagnostics: Diagnostics;
  private readonly started = Date.now();

  constructor(url: string, operation: string) {
    this.diagnostics = { url, operation, steps: [], warnings: [], sources: {} };
  }

  step(strategy: string, ok: boolean, detail: string, field?: string): void {
    const s: DiagnosticStep = { strategy, ok, detail };
    if (field) s.field = field;
    this.diagnostics.steps.push(s);
  }

  warn(message: string): void {
    if (!this.diagnostics.warnings.includes(message)) this.diagnostics.warnings.push(message);
  }

  source(field: string, strategy: string): void {
    this.diagnostics.sources[field] = strategy;
  }

  /** Record that a source's own rule for `field` failed and another strategy was used instead. */
  fallback(field: string, rule: string, used: string, reason: string): void {
    const list = (this.diagnostics.fallbacks ??= []);
    if (!list.some((f) => f.field === field)) list.push({ field, rule, used, reason });
  }

  finish(): Diagnostics {
    this.diagnostics.durationMs = Date.now() - this.started;
    // A field whose rule failed but which another strategy filled in is a fallback: the source
    // still works, but its selectors no longer match the site, which usually means the site changed.
    const defaultField = OPERATION_FIELD[this.diagnostics.operation];
    for (const s of this.diagnostics.steps) {
      if (s.ok || !s.strategy.startsWith('rule')) continue;
      const field = s.field ?? defaultField;
      const used = field ? this.diagnostics.sources[field] : undefined;
      if (field && used && !used.startsWith('rule') && !used.startsWith('parser')) this.fallback(field, s.strategy, used, s.detail);
    }
    return this.diagnostics;
  }
}

/**
 * Raised when extraction cannot produce a trustworthy result. It always carries the
 * diagnostics so callers can show the user exactly which strategies were tried.
 */
export class ExtractionError extends Error {
  readonly code: ExtractionErrorCode;
  readonly diagnostics: Diagnostics;

  constructor(code: ExtractionErrorCode, message: string, diagnostics: Diagnostics) {
    super(message);
    this.name = 'ExtractionError';
    this.code = code;
    this.diagnostics = diagnostics;
  }

  toJSON() {
    return { name: this.name, code: this.code, message: this.message, diagnostics: this.diagnostics };
  }
}

export function isExtractionError(e: unknown): e is ExtractionError {
  return e instanceof ExtractionError || (typeof e === 'object' && e !== null && (e as any).name === 'ExtractionError');
}
