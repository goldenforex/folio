/**
 * Audit log: who did what to which crawler. Builds, AI calls (provider, model and token counts,
 * never prompts, page content or keys), installs, repairs, improvements, rollbacks and imports.
 */
import { Database, json, now } from '../db/database';

export type AuditActor = 'user' | 'builder' | 'repair' | 'improver' | 'ai' | 'importer';

export interface AuditEntry {
  id: number;
  at: string;
  actor: AuditActor;
  action: string;
  target: string | null;
  detail: Record<string, unknown> | null;
}

export class AuditService {
  constructor(private readonly db: Database) {}

  record(actor: AuditActor, action: string, target: string | null, detail?: Record<string, unknown>): void {
    try {
      this.db.run('INSERT INTO audit_log (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)', now(), actor, action, target, detail ? JSON.stringify(detail).slice(0, 4000) : null);
      this.db.run('DELETE FROM audit_log WHERE id NOT IN (SELECT id FROM audit_log ORDER BY id DESC LIMIT 5000)');
    } catch {
      /* auditing must never break the action it records */
    }
  }

  list(opts: { limit?: number; target?: string } = {}): AuditEntry[] {
    const limit = Math.min(1000, Math.max(1, opts.limit ?? 200));
    const rows = opts.target
      ? this.db.all<any>('SELECT * FROM audit_log WHERE target = ? ORDER BY id DESC LIMIT ?', opts.target, limit)
      : this.db.all<any>('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', limit);
    return rows.map((r) => ({ id: r.id, at: r.at, actor: r.actor, action: r.action, target: r.target, detail: json(r.detail, null) }));
  }
}
