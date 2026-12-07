/** Types for the crawler builder, health, versions, proposals, sharing and AI endpoints. */

export interface AiStatus {
  enabled: boolean;
  available: boolean;
  reason: string | null;
  provider: string;
  model: string;
  baseUrl: string;
  hasKey: boolean;
  today: { calls: number; inputTokens: number; outputTokens: number };
  dailyTokenLimit: number;
}

export interface LabCheck {
  id: string;
  group: 'novel' | 'chapters' | 'content' | 'navigation';
  label: string;
  ok: boolean;
  weight: number;
  critical: boolean;
  detail: string;
}

export interface LabReport {
  novelUrl: string;
  score: number;
  threshold: number;
  validated: boolean;
  confidence: 'high' | 'medium' | 'low' | 'none';
  checks: LabCheck[];
  novel: { title: string; author?: string; coverUrl?: string; description?: string; genres: string[]; tags: string[]; status: string } | null;
  chapters: { count: number; first: Array<{ url: string; title: string }>; last: Array<{ url: string; title: string }>; duplicates: number };
  samples: Array<{ index: number; url: string; title: string | null; ok: boolean; words: number; error: string | null; contentStrategy: string | null; preview: string }>;
  contamination: string[];
  locked: string[];
  errors: Array<{ operation: string; code: string; message: string }>;
  requests: number;
  durationMs: number;
}

export interface BuildAttempt {
  round: number;
  origin: 'heuristic' | 'template' | 'ai' | 'repair' | 'ai-repair';
  label: string;
  explanation: string;
  score: number | null;
  validated: boolean;
  failed: string[];
  error?: string;
}

export interface BuildReport {
  url: string;
  host: string;
  existing: { via: string; sourceId: string | null; crawler: { id: string; name: string } | null; evidence: string[] } | null;
  discovery: { novelUrl: string; chapterCount: number; samples: string[]; framework: string[]; layoutCandidates: Array<{ id: string; score: number }>; notes: string[] } | null;
  attempts: BuildAttempt[];
  final: { origin: string; explanation: string; definition: string; lab: LabReport } | null;
  ai: { used: boolean; available: boolean; reason: string | null; calls: number; inputTokens: number; outputTokens: number };
  stages: Array<{ stage: string; at: string; detail: string }>;
  error?: { code: string; message: string };
}

export interface BuildRecord {
  id: number;
  url: string;
  host: string;
  status: 'running' | 'ready' | 'failed' | 'approved' | 'discarded';
  stage: string | null;
  score: number | null;
  confidence: string | null;
  validated: boolean;
  sourceId: string | null;
  createdAt: string;
  updatedAt: string;
  report: BuildReport | null;
}

export interface HealthReport {
  sourceId: string;
  name: string;
  status: 'healthy' | 'degraded' | 'failing' | 'unused';
  calls: number;
  successRate: number | null;
  failureRate: number | null;
  byOperation: Record<string, { calls: number; ok: number; avgMs: number | null; avgRequests: number | null }>;
  chapterDiscovery: number | null;
  metadataAccuracy: number | null;
  emptyChapterRate: number | null;
  responseErrors: Record<string, number>;
  structureChanges: number;
  avgMs: number | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastValidationAt: string | null;
  lastStructureChangeAt: string | null;
  openProposals: number;
}

export interface CrawlerVersion {
  id: number;
  sourceId: string;
  version: string;
  origin: string;
  explanation: string | null;
  score: number | null;
  validated: boolean;
  parentId: number | null;
  hasSnapshot: boolean;
  createdAt: string;
  definition: string;
  testReport: LabReport | null;
  active: boolean;
}

export interface Proposal {
  id: number;
  sourceId: string;
  kind: 'repair' | 'improvement';
  title: string;
  evidence: Record<string, unknown> | null;
  explanation: string | null;
  score: number | null;
  baselineScore: number | null;
  validated: boolean;
  status: 'proposed' | 'applied' | 'rejected' | 'failed';
  testReport: LabReport | null;
  createdAt: string;
}

export interface RepairResult {
  status: 'not-needed' | 'proposed' | 'applied' | 'no-fix-found' | 'failed';
  message: string;
  structureChanges: string[];
  proposal: Proposal | null;
}

export interface ImportReview {
  id: number;
  status: 'pending' | 'installed' | 'rejected';
  ok: boolean;
  package: { id: string; name: string; version: string; domains: string[]; sha256: string };
  integrity: { ok: boolean; detail: string };
  compatibility: { ok: boolean; problems: string[] };
  errors: string[];
  warnings: string[];
  conflict: string | null;
  tests: { score: number | null; validated: boolean; confidence: string | null; checkedAt: string | null } | null;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  action: string;
  target: string | null;
  detail: Record<string, unknown> | null;
}

export const pct = (x: number | null | undefined) => (x == null ? '–' : `${Math.round(x * 100)}%`);
