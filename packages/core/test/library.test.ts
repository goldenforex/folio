import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { deflateRawSync } from 'node:zlib';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNodeDatabase, NodeSqliteDriver, Database, DbBlobStore, ContentService, CalibreConverter } from '../src/node';
import { MIGRATIONS } from '../src/db/migrations';
import { makeFolio, setup, type Env } from './helpers';

let env: Env;
let lanternId: number;
let winterId: number;

beforeAll(async () => {
  env = await setup();
  lanternId = (await env.folio.novels.open('folio.testsite.classic', `${env.site.origin}/classic/novel/the-lantern-keeper/`)).novel.id;
  winterId = (await env.folio.novels.open('folio.testsite.archive', `${env.site.origin}/archive/book/104/`)).novel.id;
});
afterAll(() => env.close());

describe('database', () => {
  it('applies all migrations and enforces relationships', () => {
    const db = openNodeDatabase(':memory:');
    expect(db.version).toBe(MIGRATIONS.length);
    expect(() => db.run("INSERT INTO chapters (novel_id, url, title, position, discovered_at) VALUES (999, 'u', 't', 0, 'x')")).toThrow(/FOREIGN KEY/);
    db.close();
  });

  it('upgrades a version 1 database, moving stored chapter text into the blob store', async () => {
    const driver = new NodeSqliteDriver(':memory:');
    driver.exec(MIGRATIONS[0]);
    driver.exec('PRAGMA user_version = 1');
    const html = deflateRawSync(Buffer.from('<p>Old chapter</p>'));
    driver.exec("INSERT INTO novels (source_id, url, title, title_key, created_at) VALUES ('s', 'u', 'T', 't', 'x')");
    driver.exec("INSERT INTO chapters (novel_id, url, title, position, discovered_at) VALUES (1, 'c', 'C', 0, 'x')");
    driver.prepare("INSERT INTO chapter_content (chapter_id, kind, html, content_hash, byte_size, fetched_at, accessed_at) VALUES (1, 'download', ?, 'h', 1, 'x', 'x')").run(html);
    const db = new Database(driver);
    expect(db.version).toBe(MIGRATIONS.length);
    const blobs = new DbBlobStore(db);
    expect((await blobs.keys('content'))).toEqual(['1']);
    const content = new ContentService(db, null as any, null as any, null as any, blobs);
    expect((await content.stored(1))?.html).toBe('<p>Old chapter</p>');
    db.close();
  });

  it('rolls back failed transactions', () => {
    const db = env.folio.db;
    const before = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM categories')!.c;
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO categories (name) VALUES ('tx-test')");
        throw new Error('fail');
      })
    ).toThrow('fail');
    expect(db.get<{ c: number }>('SELECT COUNT(*) AS c FROM categories')!.c).toBe(before);
  });
});

describe('novels and chapters', () => {
  it('stores metadata and chapter lists once per (source, url)', async () => {
    const n = env.folio.novels.require(lanternId);
    expect(n).toMatchObject({ title: 'The Lantern Keeper', author: 'Mei Lin', genres: ['Fantasy', 'Mystery'], counts: { total: 34, read: 0 } });
    const again = await env.folio.novels.open('folio.testsite.classic', `${env.site.origin}/classic/novel/the-lantern-keeper/#comments`);
    expect(again.novel.id).toBe(lanternId);
  });

  it('detects duplicate, new and removed chapters when syncing', () => {
    const chapters = env.folio.novels.chapters(lanternId);
    const refs = chapters.map((c) => ({ url: c.url, title: c.title, number: c.number }));
    const res = env.folio.novels.syncChapters(lanternId, [...refs, refs[3], { url: `${refs[0].url}#again`, title: 'dup', number: null }, { url: 'https://x.example/new', title: 'Chapter 99', number: 99 }]);
    expect(res.added).toHaveLength(1);
    expect(res.total).toBe(35);
    const res2 = env.folio.novels.syncChapters(lanternId, refs);
    expect(res2.removed).toBe(1);
    expect(env.folio.novels.chapters(lanternId)).toHaveLength(34);
    expect(env.folio.novels.chapters(lanternId, { includeRemoved: true })).toHaveLength(35);
  });

  it('finds the same work from another source', async () => {
    await env.folio.novels.open('folio.testsite.modern', `${env.site.origin}/modern/book/the-lantern-keeper`);
    const related = env.folio.novels.related(lanternId);
    expect(related.map((r) => r.sourceId)).toEqual(['folio.testsite.modern']);
  });
});

describe('library', () => {
  it('adds novels, assigns categories and statuses, filters, sorts and searches', () => {
    const cat = env.folio.library.createCategory('Favourites');
    expect(() => env.folio.library.createCategory('favourites')).toThrow(/already exists/);
    env.folio.library.add(lanternId, [cat.id]);
    env.folio.library.add(winterId);
    env.folio.library.setStatus(winterId, 'paused');
    expect(env.folio.library.list().map((n) => n.id).sort()).toEqual([lanternId, winterId].sort());
    expect(env.folio.library.list({ category: cat.id }).map((n) => n.id)).toEqual([lanternId]);
    expect(env.folio.library.list({ category: 'none' }).map((n) => n.id)).toEqual([winterId]);
    expect(env.folio.library.list({ status: 'paused' }).map((n) => n.id)).toEqual([winterId]);
    expect(env.folio.library.list({ q: 'mei' }).map((n) => n.id)).toEqual([lanternId]);
    expect(env.folio.library.list({ sort: 'title' }).map((n) => n.title)).toEqual(['The Lantern Keeper', 'Winter Lessons']);
    expect(env.folio.library.categories()[0]).toMatchObject({ name: 'Favourites', count: 1 });
    expect(() => env.folio.library.setStatus(winterId, 'bogus' as any)).toThrow();
  });
});

describe('reading', () => {
  it('saves exact positions, completes chapters and tracks history', () => {
    const [c0, c1, c2] = env.folio.novels.chapters(lanternId);
    env.folio.reading.saveProgress(c0.id, { progress: 0.42, paragraph: 7, offset: 0.3 });
    let ch = env.folio.novels.chapter(c0.id)!;
    expect(ch).toMatchObject({ read: false, progress: 0.42 });
    expect(env.folio.reading.continueTarget(lanternId)).toMatchObject({ chapterId: c0.id, started: true });
    env.folio.reading.saveProgress(c0.id, { progress: 0.99, paragraph: 20 });
    ch = env.folio.novels.chapter(c0.id)!;
    expect(ch.read).toBe(true);
    expect(env.folio.reading.continueTarget(lanternId)).toMatchObject({ chapterId: c1.id });
    expect(env.folio.novels.require(lanternId).readingStatus).toBe('reading');
    env.folio.reading.markPreviousRead(c2.id);
    expect(env.folio.novels.chapter(c1.id)!.read).toBe(true);
    env.folio.reading.markRead([c1.id], false);
    expect(env.folio.novels.chapter(c1.id)!).toMatchObject({ read: false, progress: 0 });
    expect(env.folio.reading.history()[0]).toMatchObject({ chapterId: c0.id, novelTitle: 'The Lantern Keeper' });
    expect(env.folio.reading.recentNovels()).toHaveLength(1);
  });

  it('serves the reader view with neighbours, anchor and bookmarks', async () => {
    const [, c1, c2] = env.folio.novels.chapters(lanternId);
    const bm = env.folio.reading.addBookmark(c1.id, 3, 'A bell rang', 'remember this');
    env.folio.reading.saveProgress(c1.id, { progress: 0.5, paragraph: 4, offset: 0.25 });
    const view = await env.folio.content.read(c1.id);
    expect(view.offline).toBe(false);
    expect(view.next?.id).toBe(c2.id);
    expect(view.anchor).toEqual({ paragraph: 4, offset: 0.25 });
    expect(view.bookmarks[0]).toMatchObject({ id: bm.id, paragraph: 3, note: 'remember this' });
    expect(view.content.html).toContain('<p>');
    const again = await env.folio.content.read(c1.id);
    expect(again.offline).toBe(true); // second open is served from the local store
    expect(env.folio.reading.bookmarks({ novelId: lanternId })).toHaveLength(1);
    env.folio.reading.removeBookmark(bm.id);
    expect(env.folio.reading.bookmarks()).toHaveLength(0);
  });
});

describe('downloads and offline reading', () => {
  it('downloads chapters once, promotes cached ones and reads them with the source gone', async () => {
    const chapters = env.folio.novels.chapters(winterId);
    const ids = chapters.slice(0, 4).map((c) => c.id);
    await env.folio.content.read(ids[0]); // cached by reading
    const hitsBefore = Object.values(env.site.state.hits).reduce((a, b) => a + b, 0);
    const r1 = env.folio.downloads.enqueue(ids);
    expect(r1).toEqual({ queued: 3, alreadyDownloaded: 1, alreadyQueued: 0 });
    const r2 = env.folio.downloads.enqueue(ids);
    expect(r2.alreadyQueued + r2.alreadyDownloaded).toBe(4);
    expect(r2.queued).toBe(0);
    await env.folio.downloads.idle();
    expect(env.folio.downloads.counts().done).toBe(4);
    // 3 chapters x 2 pages each, no request for the promoted one
    const hitsAfter = Object.values(env.site.state.hits).reduce((a, b) => a + b, 0);
    expect(hitsAfter - hitsBefore).toBe(6);
    expect(env.folio.novels.require(winterId).counts.downloaded).toBe(4);
    expect(env.folio.downloads.enqueue(ids).alreadyDownloaded).toBe(4);

    // offline: uninstall the source and stop the site from answering
    const def = env.folio.sources.definitionText('folio.testsite.archive')!;
    env.folio.sources.uninstall('folio.testsite.archive');
    const view = await env.folio.content.read(ids[2]);
    expect(view.offline).toBe(true);
    expect(view.content.pages).toBe(2);
    await expect(env.folio.content.read(chapters[10].id)).rejects.toMatchObject({ code: 'NOT_INSTALLED' });
    await env.folio.sources.install(def, 'bundled');

    expect((await env.folio.content.storage()).downloads.chapters).toBe(4);
    expect(await env.folio.content.delete([ids[3]], 'download')).toBe(1);
    expect(env.folio.novels.require(winterId).counts.downloaded).toBe(3);
  });

  it('cancels queued downloads and records failures without retrying permanent errors', async () => {
    env.folio.downloads.stop();
    const chapters = env.folio.novels.chapters(winterId);
    env.folio.downloads.enqueue([chapters[8].id, chapters[9].id]);
    expect(env.folio.downloads.cancel({ novelId: winterId })).toBe(2);
    env.folio.downloads.start();
    const locked = env.folio.novels.chapters(lanternId)[33];
    env.folio.downloads.enqueue([locked.id]);
    await env.folio.downloads.idle();
    const item = env.folio.downloads.list('failed')[0];
    expect(item).toMatchObject({ chapterId: locked.id, attempts: 1 });
    expect(item.error).toMatch(/CHAPTER_LOCKED/);
    expect(env.folio.downloads.list('cancelled')).toHaveLength(2);
  });
});

describe('updates', () => {
  it('finds new chapters, notifies and avoids refetching unchanged lists', async () => {
    const events: any[] = [];
    const off = env.folio.events.subscribe((e) => events.push(e));
    const first = await env.folio.updates.run({ manual: true });
    expect(first.newChapters).toBe(0);
    await fetch(`${env.site.origin}/admin/publish?slug=winter-lessons&count=2`, { method: 'POST' });
    const second = await env.folio.updates.run({ manual: true });
    expect(second.newChapters).toBe(2);
    const feed = env.folio.updates.feed();
    expect(feed.map((f) => f.novelTitle)).toEqual(['Winter Lessons', 'Winter Lessons']);
    expect(env.folio.updates.unseenCount()).toBe(2);
    expect(events.some((e) => e.type === 'updates-found' && e.count === 2)).toBe(true);
    env.folio.reading.saveProgress(feed[0].chapterId, { progress: 1 });
    expect(env.folio.updates.unseenCount()).toBe(1);
    // per-novel switch
    env.folio.library.setUpdateEnabled(winterId, false);
    const third = await env.folio.updates.run({ manual: true });
    expect(third.skipped).toBeGreaterThanOrEqual(1);
    env.folio.library.setUpdateEnabled(winterId, true);
    off();
  });

  it('auto-downloads new chapters when enabled', async () => {
    env.folio.settings.update({ updates: { autoDownload: true } });
    await fetch(`${env.site.origin}/admin/publish?slug=winter-lessons&count=1`, { method: 'POST' });
    const r = await env.folio.updates.run({ manual: true, novelIds: [winterId] });
    expect(r.newChapters).toBe(1);
    await env.folio.downloads.idle();
    const last = env.folio.novels.chapters(winterId).at(-1)!;
    expect(env.folio.content.has(last.id)).toBe('download');
    env.folio.settings.update({ updates: { autoDownload: false } });
  });
});

describe('export', () => {
  it('builds a valid EPUB with chapters, navigation and metadata', async () => {
    const r = await env.folio.exporter.export(winterId, 'epub');
    expect(r.included).toBeGreaterThanOrEqual(3);
    const buf = Buffer.from(r.body);
    expect(buf.subarray(30, 38).toString()).toBe('mimetype');
    expect(buf.subarray(38, 58).toString()).toBe('application/epub+zip'); // stored first, uncompressed
    const files = unzipSync(new Uint8Array(buf));
    expect(Object.keys(files)).toEqual(expect.arrayContaining(['META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx', 'OEBPS/ch0001.xhtml']));
    const opf = strFromU8(files['OEBPS/content.opf']);
    expect(opf).toContain('<dc:title>Winter Lessons</dc:title>');
    expect(opf).toContain('<dc:creator>Aru Sato</dc:creator>');
    expect(opf).toContain('properties="cover-image"');
    const ch = strFromU8(files['OEBPS/ch0001.xhtml']);
    expect(ch).toMatch(/^<\?xml/);
    expect(ch).not.toMatch(/<br>|<hr>/);
    expect(ch).toContain('<h1 class="chapter">');
  });

  it('exports TXT, HTML and metadata JSON', async () => {
    const txt = Buffer.from((await env.folio.exporter.export(winterId, 'txt')).body).toString();
    expect(txt.startsWith('Winter Lessons\nby Aru Sato')).toBe(true);
    expect(txt).not.toMatch(/<p>/);
    const html = Buffer.from((await env.folio.exporter.export(winterId, 'html')).body).toString();
    expect(html).toContain('<nav><h2>Contents</h2>');
    const meta = JSON.parse(Buffer.from((await env.folio.exporter.export(winterId, 'json')).body).toString());
    expect(meta.novel.title).toBe('Winter Lessons');
    await expect(env.folio.exporter.export(lanternId, 'epub', { chapterIds: [env.folio.novels.chapters(lanternId)[30].id] })).rejects.toThrow(/stored locally/);
  });

  it('converts the EPUB with Calibre when it is installed, and explains when it is not', async () => {
    const ex = env.folio.exporter as any;
    const saved = ex.converter;
    const dir = mkdtempSync(join(tmpdir(), 'folio-fake-calibre-'));
    try {
      if (process.platform !== 'win32') {
        const script = join(dir, 'ebook-convert');
        writeFileSync(script, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo calibre; exit 0; fi\nprintf "CONVERTED:%s|" "$4" > "$2"; cat "$1" >> "$2"\n', { mode: 0o755 });
        ex.converter = new CalibreConverter({ command: script });
        expect((await ex.formats()).map((f: any) => f.id)).toContain('azw3');
        const r = await ex.export(winterId, 'azw3');
        expect(r.filename).toBe('Winter Lessons.azw3');
        expect(Buffer.from(r.body).toString('latin1')).toMatch(/^CONVERTED:Winter Lessons\|PK/);
      }
      ex.converter = { available: async () => false, convert: async () => new Uint8Array() };
      expect((await ex.formats()).map((f: any) => f.id)).toEqual(['epub', 'txt', 'html', 'json']);
      await expect(ex.export(winterId, 'pdf')).rejects.toThrow(/needs Calibre/);
    } finally {
      ex.converter = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('backup and restore', () => {
  it('round-trips library, progress, bookmarks and sources into a fresh database', async () => {
    const c1 = env.folio.novels.chapters(lanternId)[1];
    env.folio.reading.addBookmark(c1.id, 2, 'excerpt');
    env.folio.reading.saveProgress(c1.id, { progress: 0.6, paragraph: 9, offset: 0.1 });
    const data = env.folio.backup.serialize(env.folio.backup.create());
    const other = makeFolio({ background: false });
    try {
      const result = await other.backup.restore(other.backup.parse(data));
      expect(result.errors).toEqual([]);
      expect(result.sources).toBe(3);
      const lib = other.library.list({ sort: 'title' });
      expect(lib.map((n) => n.title)).toEqual(['The Lantern Keeper', 'Winter Lessons']);
      const lantern = lib[0];
      expect(lantern.categories).toHaveLength(1);
      const ch = other.novels.chapters(lantern.id)[1];
      expect(ch.progress).toBeCloseTo(0.6);
      expect(other.reading.bookmarks()).toHaveLength(1);
      expect(other.reading.history().length).toBeGreaterThan(0);
      // restoring twice does not duplicate anything
      await other.backup.restore(other.backup.parse(data));
      expect(other.reading.bookmarks()).toHaveLength(1);
      expect(other.library.list()).toHaveLength(2);
    } finally {
      await other.close();
    }
    expect(() => env.folio.backup.parse(Buffer.from('{"format":"nope"}'))).toThrow(/Unsupported/);
  });
});
