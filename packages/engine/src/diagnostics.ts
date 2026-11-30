import type { Diagnostics, DiagnosticStep, ExtractionErrorCode } from './types';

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

  finish(): Diagnostics {
    this.diagnostics.durationMs = Date.now() - this.started;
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
