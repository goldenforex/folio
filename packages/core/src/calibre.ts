/**
 * EbookConverter backed by Calibre's `ebook-convert` command (Node only).
 *
 * Looks for ebook-convert on PATH, then in the usual install folders, or uses FOLIO_EBOOK_CONVERT.
 * The EPUB is written to a private temporary folder, converted there with a time limit, and the
 * folder is removed afterwards. No shell is involved; arguments are passed as an array.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConvertedFormat, EbookConverter } from './services/export';

const CANDIDATES = [
  'C:\\Program Files\\Calibre2\\ebook-convert.exe',
  'C:\\Program Files (x86)\\Calibre2\\ebook-convert.exe',
  '/Applications/calibre.app/Contents/MacOS/ebook-convert',
  '/usr/bin/ebook-convert',
  '/usr/local/bin/ebook-convert',
  '/opt/calibre/ebook-convert',
];

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: { ...process.env, QT_QPA_PLATFORM: process.env.QT_QPA_PLATFORM ?? 'offscreen' } }, (err, stdout, stderr) =>
      err ? reject(Object.assign(err, { stderr: String(stderr) })) : resolve({ stdout: String(stdout), stderr: String(stderr) })
    );
  });
}

export class CalibreConverter implements EbookConverter {
  private found: Promise<string | null> | null = null;
  private checkedAt = 0;

  constructor(private readonly opts: { command?: string; timeoutMs?: number } = {}) {}

  /** Resolve the ebook-convert command (re-checked every 10 minutes, so installing Calibre later works). */
  private locate(): Promise<string | null> {
    if (!this.found || Date.now() - this.checkedAt > 10 * 60_000) {
      this.checkedAt = Date.now();
      this.found = (async () => {
        const list = [this.opts.command ?? process.env.FOLIO_EBOOK_CONVERT, 'ebook-convert', ...CANDIDATES].filter((x): x is string => !!x);
        for (const cmd of list) {
          if (cmd.includes('/') || cmd.includes('\\')) {
            if (!existsSync(cmd)) continue;
          }
          try {
            await run(cmd, ['--version'], 20_000);
            return cmd;
          } catch {
            /* try the next one */
          }
        }
        return null;
      })();
    }
    return this.found;
  }

  async available(): Promise<boolean> {
    return (await this.locate()) !== null;
  }

  async convert(epub: Uint8Array, format: ConvertedFormat, meta: { title: string; author: string | null }): Promise<Uint8Array> {
    const cmd = await this.locate();
    if (!cmd) throw new Error('Calibre (ebook-convert) is not installed.');
    const dir = await mkdtemp(join(tmpdir(), 'folio-convert-'));
    try {
      const input = join(dir, 'book.epub');
      const output = join(dir, `book.${format}`);
      await writeFile(input, epub);
      const args = [input, output, '--title', meta.title];
      if (meta.author) args.push('--authors', meta.author);
      if (format === 'pdf') args.push('--paper-size', 'a5', '--pdf-default-font-size', '14', '--pdf-page-margin-left', '36', '--pdf-page-margin-right', '36');
      try {
        await run(cmd, args, this.opts.timeoutMs ?? 10 * 60_000);
      } catch (e) {
        const detail = String((e as { stderr?: string }).stderr ?? '').trim().split('\n').slice(-3).join(' ');
        throw Object.assign(new Error(`Calibre could not convert the book${detail ? `: ${detail}` : '.'}`), { status: 502 });
      }
      return new Uint8Array(await readFile(output));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
