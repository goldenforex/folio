/** Small text helpers shared by every extraction module. */

const ZERO_WIDTH = /[​-‍⁠﻿­]/g;

/** Collapse whitespace, drop zero-width characters and turn NBSP into normal spaces. */
export function normalizeSpace(s: string | null | undefined): string {
  if (!s) return '';
  return s.replace(ZERO_WIDTH, '').replace(/[\s 　]+/g, ' ').trim();
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/'/g, '&#39;');
}

export function countWords(text: string): number {
  // CJK characters are counted individually; everything else by whitespace-separated tokens.
  const cjk = text.match(/[぀-ヿ㐀-䶿一-鿿가-힯]/g)?.length ?? 0;
  const rest = text.replace(/[぀-ヿ㐀-䶿一-鿿가-힯]/g, ' ');
  const words = rest.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  return cjk + words;
}

export function uniq<T>(items: T[]): T[] {
  return [...new Set(items)];
}

/** Lower-case, strip punctuation and articles: used to match the same novel across sources. */
export function normalizeTitle(title: string): string {
  return normalizeSpace(title)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\b(the|a|an)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Split a "A, B / C" style list into clean unique items. */
export function splitList(value: string, sep: string | RegExp = /\s*[,;|/·•]\s*|\n+/): string[] {
  return uniq(
    value
      .split(sep)
      .map((v) => normalizeSpace(v))
      .filter((v) => v.length > 0 && v.length < 120)
  );
}

/** Remove a trailing " - Site Name" / " | Site Name" from a document title. */
export function stripSiteSuffix(title: string, siteName?: string): string {
  let t = normalizeSpace(title);
  if (siteName) {
    const esc = siteName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp(`\\s*[-|–—:·]\\s*${esc}\\s*$`, 'i'), '');
  }
  const parts = t.split(/\s+[|–—]\s+|\s+-\s+/);
  if (parts.length > 1 && parts[parts.length - 1].length < parts[0].length + 10) parts.pop();
  return normalizeSpace(parts.join(' - '));
}

export function safeRegExp(pattern: string, flags = ''): RegExp | null {
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}
