/**
 * Ordered schema migrations. Never edit a released migration: append a new one.
 * MIGRATIONS[i] upgrades the database from user_version i to i + 1.
 */
export const MIGRATIONS: string[] = [
  /* 1: initial schema */ `
  CREATE TABLE sources (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('declarative', 'builtin')),
    version TEXT NOT NULL,
    lang TEXT NOT NULL DEFAULT 'en',
    base_url TEXT,
    definition TEXT,
    format TEXT,
    origin TEXT NOT NULL DEFAULT 'custom',
    enabled INTEGER NOT NULL DEFAULT 1,
    settings TEXT NOT NULL DEFAULT '{}',
    update_enabled INTEGER NOT NULL DEFAULT 1,
    update_interval_hours REAL,
    installed_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_ok_at TEXT,
    last_error TEXT,
    last_error_at TEXT
  );

  CREATE TABLE novels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    title_key TEXT NOT NULL,
    author TEXT,
    cover_url TEXT,
    description TEXT,
    alt_titles TEXT NOT NULL DEFAULT '[]',
    genres TEXT NOT NULL DEFAULT '[]',
    tags TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'unknown',
    in_library INTEGER NOT NULL DEFAULT 0,
    reading_status TEXT NOT NULL DEFAULT 'planned' CHECK (reading_status IN ('reading', 'completed', 'paused', 'planned', 'dropped')),
    update_enabled INTEGER NOT NULL DEFAULT 1,
    added_at TEXT,
    details_fetched_at TEXT,
    chapters_fetched_at TEXT,
    last_update_at TEXT,
    last_read_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (source_id, url)
  );
  CREATE INDEX novels_in_library ON novels (in_library);
  CREATE INDEX novels_title_key ON novels (title_key);

  CREATE TABLE categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    sort INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE novel_categories (
    novel_id INTEGER NOT NULL REFERENCES novels (id) ON DELETE CASCADE,
    category_id INTEGER NOT NULL REFERENCES categories (id) ON DELETE CASCADE,
    PRIMARY KEY (novel_id, category_id)
  );

  CREATE TABLE chapters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    novel_id INTEGER NOT NULL REFERENCES novels (id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    number REAL,
    volume REAL,
    position INTEGER NOT NULL,
    published_at TEXT,
    discovered_at TEXT NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0,
    read INTEGER NOT NULL DEFAULT 0,
    read_at TEXT,
    progress REAL NOT NULL DEFAULT 0,
    anchor TEXT,
    UNIQUE (novel_id, url)
  );
  CREATE INDEX chapters_by_novel ON chapters (novel_id, position);

  CREATE TABLE chapter_content (
    chapter_id INTEGER PRIMARY KEY REFERENCES chapters (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('download', 'cache')),
    html BLOB NOT NULL,
    title TEXT,
    word_count INTEGER NOT NULL DEFAULT 0,
    paragraphs INTEGER NOT NULL DEFAULT 0,
    pages INTEGER NOT NULL DEFAULT 1,
    next_url TEXT,
    prev_url TEXT,
    content_hash TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    fetched_at TEXT NOT NULL,
    accessed_at TEXT NOT NULL
  );
  CREATE INDEX chapter_content_kind ON chapter_content (kind, accessed_at);

  CREATE TABLE bookmarks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chapter_id INTEGER NOT NULL REFERENCES chapters (id) ON DELETE CASCADE,
    paragraph INTEGER NOT NULL DEFAULT 0,
    excerpt TEXT,
    note TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX bookmarks_by_chapter ON bookmarks (chapter_id);

  CREATE TABLE history (
    chapter_id INTEGER PRIMARY KEY REFERENCES chapters (id) ON DELETE CASCADE,
    novel_id INTEGER NOT NULL REFERENCES novels (id) ON DELETE CASCADE,
    read_at TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0
  );
  CREATE INDEX history_by_time ON history (read_at DESC);

  CREATE TABLE downloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chapter_id INTEGER NOT NULL UNIQUE REFERENCES chapters (id) ON DELETE CASCADE,
    novel_id INTEGER NOT NULL REFERENCES novels (id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX downloads_by_status ON downloads (status, id);

  CREATE TABLE updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    novel_id INTEGER NOT NULL REFERENCES novels (id) ON DELETE CASCADE,
    chapter_id INTEGER NOT NULL UNIQUE REFERENCES chapters (id) ON DELETE CASCADE,
    found_at TEXT NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX updates_by_time ON updates (found_at DESC);

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE http_cache (
    key TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    status INTEGER NOT NULL,
    etag TEXT,
    last_modified TEXT,
    content_type TEXT,
    body BLOB NOT NULL,
    final_url TEXT NOT NULL,
    fetched_at TEXT NOT NULL
  );

  CREATE TABLE images (
    url TEXT PRIMARY KEY,
    content_type TEXT NOT NULL,
    body BLOB NOT NULL,
    fetched_at TEXT NOT NULL
  );

  CREATE TABLE extraction_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT NOT NULL,
    operation TEXT NOT NULL,
    url TEXT,
    ok INTEGER NOT NULL,
    code TEXT,
    message TEXT,
    diagnostics TEXT,
    duration_ms INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE INDEX extraction_logs_by_source ON extraction_logs (source_id, id DESC);

  CREATE TABLE repositories (
    url TEXT PRIMARY KEY,
    name TEXT,
    added_at TEXT NOT NULL
  );
  `,
  /* 2: binary data moves to a key/value blob store  */ `
  CREATE TABLE blobs (
    ns TEXT NOT NULL,
    key TEXT NOT NULL,
    data BLOB NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (ns, key)
  );
  INSERT INTO blobs (ns, key, data, size) SELECT 'content', CAST(chapter_id AS TEXT), html, length(html) FROM chapter_content WHERE length(html) > 0;
  UPDATE chapter_content SET html = x'';
  INSERT INTO blobs (ns, key, data, size) SELECT 'http', key, body, length(body) FROM http_cache WHERE length(body) > 0;
  UPDATE http_cache SET body = x'';
  INSERT INTO blobs (ns, key, data, size) SELECT 'image', url, body, length(body) FROM images WHERE length(body) > 0;
  UPDATE images SET body = x'';
  `,
  /* 3: owner login for the web app; cached responses keep their headers */ `
  CREATE TABLE auth (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    user_agent TEXT,
    ip TEXT
  );
  ALTER TABLE http_cache ADD COLUMN headers TEXT;
  `,
  /* 4: per-source sign-in: cookie jar, the user's own credentials, browser mode */ `
  CREATE TABLE source_sessions (
    source_id TEXT PRIMARY KEY,
    cookies TEXT NOT NULL DEFAULT '[]',
    user_agent TEXT,
    method TEXT,
    username TEXT,
    password TEXT,
    browser_mode TEXT,
    updated_at TEXT NOT NULL
  );
  `,
  /* 5: crawler builder, versions, proposals, AI usage, secrets, audit log */ `
  -- secrets (the AI provider's API key) live apart from settings: never returned by the API, never in backups
  CREATE TABLE secrets (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE ai_usage (
    day TEXT PRIMARY KEY,
    calls INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE crawler_builds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    host TEXT NOT NULL,
    status TEXT NOT NULL,            -- running | ready | failed | approved | discarded
    stage TEXT,
    report TEXT,
    definition TEXT,
    score REAL,
    confidence TEXT,
    validated INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    source_id TEXT,
    snapshot_key TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE crawler_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT NOT NULL,
    version TEXT NOT NULL,
    definition TEXT NOT NULL,
    origin TEXT NOT NULL,            -- builder | repair | improvement | rollback | import | baseline
    explanation TEXT,
    test_report TEXT,
    score REAL,
    validated INTEGER NOT NULL DEFAULT 0,
    parent_id INTEGER,
    snapshot_key TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX crawler_versions_by_source ON crawler_versions (source_id, id DESC);
  CREATE TABLE crawler_proposals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT NOT NULL,
    kind TEXT NOT NULL,              -- repair | improvement
    title TEXT NOT NULL,
    evidence TEXT,
    definition TEXT,
    explanation TEXT,
    test_report TEXT,
    score REAL,
    baseline_score REAL,
    validated INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,            -- proposed | applied | rejected | failed
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX crawler_proposals_by_source ON crawler_proposals (source_id, id DESC);
  CREATE TABLE crawler_imports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    package TEXT NOT NULL,
    review TEXT NOT NULL,
    status TEXT NOT NULL,            -- pending | installed | rejected
    created_at TEXT NOT NULL
  );
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,             -- user | builder | repair | improver | ai
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT
  );
  CREATE INDEX audit_log_by_time ON audit_log (id DESC);
  -- how many HTTP requests a source call made (for the improvement manager)
  ALTER TABLE extraction_logs ADD COLUMN requests INTEGER;
  `,
];
