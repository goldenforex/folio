/**
 * Export a novel as EPUB 3 (with an EPUB 2 NCX for older readers), plain text, a single HTML
 * file or metadata JSON. Only content already stored locally is exported unless the caller
 * asks to fetch missing chapters first. Exports are for content the user may reproduce.
 */
import { zipSync, strToU8 } from 'fflate';
import { Database } from '../db/database';
import { ContentService } from './content';
import { NovelService, type NovelDTO, type ChapterDTO } from './novels';
import { ImageService } from './images';
import { sha1Hex, utf8 } from '../util/bytes';

export type ExportFormat = 'epub' | 'txt' | 'html' | 'json' | ConvertedFormat;

/** Formats produced by converting the EPUB with an external tool (Calibre's ebook-convert). */
export type ConvertedFormat = 'azw3' | 'mobi' | 'pdf' | 'docx' | 'fb2' | 'rtf';
export const CONVERTED_FORMATS: Record<ConvertedFormat, { label: string; contentType: string }> = {
  azw3: { label: 'Kindle (AZW3)', contentType: 'application/vnd.amazon.ebook' },
  mobi: { label: 'Kindle (MOBI)', contentType: 'application/x-mobipocket-ebook' },
  pdf: { label: 'PDF', contentType: 'application/pdf' },
  docx: { label: 'Word (DOCX)', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  fb2: { label: 'FictionBook (FB2)', contentType: 'application/x-fictionbook+xml' },
  rtf: { label: 'Rich Text (RTF)', contentType: 'application/rtf' },
};

/** Converts an EPUB into another format. Provided by the platform (see @folio/core/node). */
export interface EbookConverter {
  /** Whether the converter can run right now (e.g. ebook-convert is installed). */
  available(): Promise<boolean>;
  convert(epub: Uint8Array, format: ConvertedFormat, meta: { title: string; author: string | null }): Promise<Uint8Array>;
}

export interface ExportResult {
  filename: string;
  contentType: string;
  body: Uint8Array;
  included: number;
  missing: number;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Reader HTML -> well-formed XHTML (void elements closed, images replaced by their caption). */
export function toXhtml(html: string): string {
  return html
    .replace(/<figure><img [^>]*alt="([^"]*)"[^>]*><\/figure>/g, (_m, alt: string) => (alt ? `<p class="illustration">[${alt}]</p>` : '<p class="illustration">[Illustration]</p>'))
    .replace(/<img [^>]*>/g, '')
    .replace(/<br>/g, '<br/>')
    .replace(/<hr>/g, '<hr/>')
    .replace(/&nbsp;/g, '&#160;');
}

export function htmlToText(html: string): string {
  return html
    .replace(/<hr\s*\/?>/g, '\n* * *\n')
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<\/(p|h[1-6]|li|blockquote|figure|pre)>/g, '\n\n')
    .replace(/<li>/g, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function safeFilename(s: string): string {
  return s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'novel';
}

const CSS = `body{font-family:serif;line-height:1.6;margin:0 5%}h1,h2,h3{font-family:sans-serif;line-height:1.25}h1.chapter{font-size:1.4em;margin:1.5em 0 1em}p{margin:0 0 .9em;text-indent:0}hr{border:0;text-align:center;margin:1.5em 0}hr:after{content:"* * *"}blockquote{margin:1em 2em;font-style:italic}.illustration{text-align:center;color:#777}.title-page{text-align:center;margin-top:20%}.title-page .author{font-size:1.2em}.meta{font-size:.9em;color:#555}`;

export class ExportService {
  constructor(
    private readonly db: Database,
    private readonly novels: NovelService,
    private readonly content: ContentService,
    private readonly images: ImageService,
    private readonly converter: EbookConverter | null = null
  ) {}

  /** Every format this installation can export, with a label for menus. */
  async formats(): Promise<Array<{ id: ExportFormat; label: string }>> {
    const base: Array<{ id: ExportFormat; label: string }> = [
      { id: 'epub', label: 'EPUB' },
      { id: 'txt', label: 'Plain text' },
      { id: 'html', label: 'Single HTML page' },
      { id: 'json', label: 'Metadata (JSON)' },
    ];
    if (this.converter && (await this.converter.available().catch(() => false))) {
      for (const [id, f] of Object.entries(CONVERTED_FORMATS)) base.push({ id: id as ConvertedFormat, label: f.label });
    }
    return base;
  }

  private async collect(novelId: number, chapterIds?: number[], fetchMissing = false): Promise<{ novel: NovelDTO; items: Array<{ ch: ChapterDTO; html: string; title: string }>; missing: number }> {
    const novel = this.novels.require(novelId);
    let chapters = this.novels.chapters(novelId);
    if (chapterIds?.length) chapters = chapters.filter((c) => chapterIds.includes(c.id));
    const items: Array<{ ch: ChapterDTO; html: string; title: string }> = [];
    let missing = 0;
    for (const ch of chapters) {
      let stored = await this.content.stored(ch.id);
      if (!stored && fetchMissing) {
        try {
          stored = await this.content.fetchAndStore(ch.id, 'cache');
        } catch {
          stored = undefined;
        }
      }
      if (!stored) {
        missing++;
        continue;
      }
      items.push({ ch, html: stored.html, title: ch.title || stored.title || `Chapter ${ch.position + 1}` });
    }
    if (!items.length) throw Object.assign(new Error('No chapters of this novel are stored locally. Download chapters first (or enable "fetch missing chapters").'), { status: 400 });
    return { novel, items, missing };
  }

  async export(novelId: number, format: ExportFormat, opts: { chapterIds?: number[]; fetchMissing?: boolean } = {}): Promise<ExportResult> {
    if (format === 'json') {
      const novel = this.novels.require(novelId);
      const chapters = this.novels.chapters(novelId).map((c) => ({ title: c.title, number: c.number, url: c.url, publishedAt: c.publishedAt, read: c.read }));
      const body = utf8(JSON.stringify({ format: 'folio-novel-metadata/1', exportedAt: new Date().toISOString(), novel: { title: novel.title, author: novel.author, url: novel.url, source: novel.sourceId, coverUrl: novel.coverUrl, description: novel.description, altTitles: novel.altTitles, genres: novel.genres, tags: novel.tags, status: novel.status }, chapters }, null, 2));
      return { filename: `${safeFilename(novel.title)}.json`, contentType: 'application/json', body, included: chapters.length, missing: 0 };
    }
    const { novel, items, missing } = await this.collect(novelId, opts.chapterIds, opts.fetchMissing);
    const base = safeFilename(novel.title);
    if (format === 'txt') {
      const header = [novel.title, novel.author ? `by ${novel.author}` : '', '', novel.description ?? '', '', `Source: ${novel.url}`, ''].join('\n');
      const body = header + '\n' + items.map((i) => `${'='.repeat(60)}\n${i.title}\n${'='.repeat(60)}\n\n${htmlToText(i.html)}\n`).join('\n');
      return { filename: `${base}.txt`, contentType: 'text/plain; charset=utf-8', body: utf8(body), included: items.length, missing };
    }
    if (format === 'html') {
      const toc = items.map((i, k) => `<li><a href="#ch${k + 1}">${esc(i.title)}</a></li>`).join('');
      const chapters = items.map((i, k) => `<section id="ch${k + 1}"><h2>${esc(i.title)}</h2>\n${i.html}</section>`).join('\n');
      const doc = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(novel.title)}</title><style>${CSS} body{max-width:42em;margin:2em auto;padding:0 1em} section{page-break-before:always}</style></head><body>
<header class="title-page"><h1>${esc(novel.title)}</h1>${novel.author ? `<p class="author">${esc(novel.author)}</p>` : ''}${novel.description ? `<p class="meta">${esc(novel.description).replace(/\n\n/g, '<br><br>')}</p>` : ''}<p class="meta">Source: ${esc(novel.url)}</p></header>
<nav><h2>Contents</h2><ol>${toc}</ol></nav>${chapters}</body></html>`;
      return { filename: `${base}.html`, contentType: 'text/html; charset=utf-8', body: utf8(doc), included: items.length, missing };
    }
    const epub = await this.epub(novel, items);
    if (format === 'epub') return { filename: `${base}.epub`, contentType: 'application/epub+zip', body: epub, included: items.length, missing };
    const target = CONVERTED_FORMATS[format];
    if (!target) throw Object.assign(new Error(`Unknown export format "${format}".`), { status: 400 });
    if (!this.converter || !(await this.converter.available().catch(() => false))) {
      throw Object.assign(new Error(`Exporting as ${target.label} needs Calibre's ebook-convert (https://calibre-ebook.com). Install Calibre, restart Folio and try again, or export as EPUB.`), { status: 400 });
    }
    const body = await this.converter.convert(epub, format, { title: novel.title, author: novel.author });
    return { filename: `${base}.${format}`, contentType: target.contentType, body, included: items.length, missing };
  }

  private async epub(novel: NovelDTO, items: Array<{ ch: ChapterDTO; html: string; title: string }>): Promise<Uint8Array> {
    const uid = `urn:uuid:${sha1Hex(`${novel.sourceId}|${novel.url}`).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*/, '$1-$2-$3-$4-$5')}`;
    const modified = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    let cover: { name: string; type: string; data: Uint8Array } | null = null;
    if (novel.coverUrl) {
      try {
        const img = await this.images.get(novel.coverUrl, novel.url);
        const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg' } as Record<string, string>)[img.contentType];
        if (ext) cover = { name: `cover.${ext}`, type: img.contentType, data: new Uint8Array(img.body) };
      } catch {
        cover = null; // cover is optional
      }
    }
    const xhtml = (title: string, body: string) =>
      `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en"><head><meta charset="utf-8"/><title>${esc(title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body>${body}</body></html>`;
    const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {};
    files['mimetype'] = [strToU8('application/epub+zip'), { level: 0 }];
    files['META-INF/container.xml'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
    files['OEBPS/style.css'] = strToU8(CSS);
    files['OEBPS/title.xhtml'] = strToU8(
      xhtml(novel.title, `<section class="title-page" epub:type="titlepage">${cover ? `<p><img src="${cover.name}" alt="Cover" style="max-width:100%;max-height:60vh"/></p>` : ''}<h1>${esc(novel.title)}</h1>${novel.author ? `<p class="author">${esc(novel.author)}</p>` : ''}${novel.description ? novel.description.split(/\n\n/).map((p) => `<p class="meta">${esc(p)}</p>`).join('') : ''}<p class="meta">Source: ${esc(novel.url)}</p></section>`)
    );
    if (cover) files[`OEBPS/${cover.name}`] = cover.data;
    items.forEach((it, k) => {
      files[`OEBPS/ch${String(k + 1).padStart(4, '0')}.xhtml`] = strToU8(xhtml(it.title, `<section epub:type="chapter"><h1 class="chapter">${esc(it.title)}</h1>\n${toXhtml(it.html)}</section>`));
    });
    const navItems = items.map((it, k) => `<li><a href="ch${String(k + 1).padStart(4, '0')}.xhtml">${esc(it.title)}</a></li>`).join('');
    files['OEBPS/nav.xhtml'] = strToU8(xhtml('Contents', `<nav epub:type="toc" id="toc"><h1>Contents</h1><ol><li><a href="title.xhtml">${esc(novel.title)}</a></li>${navItems}</ol></nav>`));
    const navPoints = items.map((it, k) => `<navPoint id="np${k + 1}" playOrder="${k + 2}"><navLabel><text>${esc(it.title)}</text></navLabel><content src="ch${String(k + 1).padStart(4, '0')}.xhtml"/></navPoint>`).join('');
    files['OEBPS/toc.ncx'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="${uid}"/></head><docTitle><text>${esc(novel.title)}</text></docTitle><navMap><navPoint id="np0" playOrder="1"><navLabel><text>${esc(novel.title)}</text></navLabel><content src="title.xhtml"/></navPoint>${navPoints}</navMap></ncx>`);
    const manifest = [
      '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
      '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
      '<item id="css" href="style.css" media-type="text/css"/>',
      '<item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>',
      ...(cover ? [`<item id="cover-image" href="${cover.name}" media-type="${cover.type}" properties="cover-image"/>`] : []),
      ...items.map((_, k) => `<item id="ch${k + 1}" href="ch${String(k + 1).padStart(4, '0')}.xhtml" media-type="application/xhtml+xml"/>`),
    ].join('');
    const spine = ['<itemref idref="title"/>', ...items.map((_, k) => `<itemref idref="ch${k + 1}"/>`)].join('');
    const subjects = novel.genres.map((g) => `<dc:subject>${esc(g)}</dc:subject>`).join('');
    files['OEBPS/content.opf'] = strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">${uid}</dc:identifier><dc:title>${esc(novel.title)}</dc:title>${novel.author ? `<dc:creator>${esc(novel.author)}</dc:creator>` : ''}<dc:language>en</dc:language>${novel.description ? `<dc:description>${esc(novel.description)}</dc:description>` : ''}${subjects}<dc:source>${esc(novel.url)}</dc:source><meta property="dcterms:modified">${modified}</meta>${cover ? '<meta name="cover" content="cover-image"/>' : ''}</metadata><manifest>${manifest}</manifest><spine toc="ncx">${spine}</spine></package>`
    );
    return zipSync(files as any, { level: 6 });
  }
}
