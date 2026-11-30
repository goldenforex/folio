/** Chapter number, volume and date parsing. */

const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const CN_UNITS: Record<string, number> = { 十: 10, 拾: 10, 百: 100, 佰: 100, 千: 1000, 仟: 1000, 万: 10000, 萬: 10000 };

/** Convert Chinese numerals (第一百二十三章 -> 123). Returns NaN for invalid input. */
export function chineseToNumber(s: string): number {
  if (/^\d+$/.test(s)) return Number(s);
  let total = 0;
  let section = 0;
  let digit = -1;
  for (const ch of s) {
    if (ch in CN_DIGITS) digit = CN_DIGITS[ch];
    else if (ch in CN_UNITS) {
      const unit = CN_UNITS[ch];
      if (unit === 10000) {
        section = (section + (digit === -1 ? 0 : digit)) * unit;
        total += section;
        section = 0;
      } else section += (digit === -1 ? 1 : digit) * unit;
      digit = -1;
    } else return NaN;
  }
  return total + section + (digit === -1 ? 0 : digit);
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20,
};

export interface ParsedChapterNumber {
  number: number | null;
  volume: number | null;
}

const CHAPTER_WORD = '(?:chapter|chap|ch|episode|ep|part|capitulo|capítulo|chapitre|kapitel|bab|chương|глава)';

export function parseChapterNumber(title: string, url?: string): ParsedChapterNumber {
  const t = (title ?? '').replace(/\s+/g, ' ').trim();
  let volume: number | null = null;
  const vol = /\b(?:vol(?:ume)?|book|tome)\.?\s*(\d+)/i.exec(t) ?? /第([零〇一二两兩三四五六七八九十百千\d]+)[卷部]/.exec(t);
  if (vol) {
    const v = chineseToNumber(vol[1]);
    if (Number.isFinite(v)) volume = v;
  }

  const patterns: RegExp[] = [
    new RegExp(`${CHAPTER_WORD}\\.?\\s*#?\\s*(\\d+(?:[.,]\\d+)?)`, 'i'),
    /第\s*([零〇一二两兩三四五六七八九十百千万萬\d]+)\s*[章话話回节節篇]/,
    /\bc\.?\s*(\d+(?:\.\d+)?)\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(t);
    if (m) {
      const n = /^\d/.test(m[1]) ? Number(m[1].replace(',', '.')) : chineseToNumber(m[1]);
      if (Number.isFinite(n)) return { number: n, volume };
    }
  }
  const word = new RegExp(`${CHAPTER_WORD}\\s+(${Object.keys(WORD_NUMBERS).join('|')})\\b`, 'i').exec(t);
  if (word) return { number: WORD_NUMBERS[word[1].toLowerCase()], volume };

  // "12 - The Title", "12. The Title", "#12"
  const lead = /^#?(\d+(?:\.\d+)?)(?:\s*[-:.)–—]\s*|\s+|$)/.exec(t);
  if (lead && !/^\d{4}[-/]/.test(t)) return { number: Number(lead[1]), volume };

  if (/\b(prologue|epilogue|afterword|side story|extra|interlude|illustrations?|author'?s note)\b/i.test(t)) {
    return { number: null, volume };
  }

  if (url) {
    try {
      const path = decodeURIComponent(new URL(url).pathname);
      const m =
        new RegExp(`${CHAPTER_WORD}[-_/]?(\\d+(?:[.-]\\d+)?)`, 'i').exec(path) ??
        /[-_/](\d+(?:\.\d+)?)(?:\.html?|\.php)?\/?$/.exec(path);
      if (m) {
        const n = Number(m[1].replace('-', '.'));
        if (Number.isFinite(n) && n < 100000) return { number: n, volume };
      }
    } catch {
      /* ignore bad URLs */
    }
  }
  return { number: null, volume };
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
};

function iso(d: Date): string | null {
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Parse absolute and relative dates found on novel sites. Returns ISO-8601 or null. */
export function parseDate(input: string | null | undefined, now: Date = new Date()): string | null {
  if (!input) return null;
  const s = input.replace(/\s+/g, ' ').trim();
  if (!s) return null;

  if (/^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) return iso(new Date(s.replace(' ', 'T')));
  if (/^\d{10}$/.test(s)) return iso(new Date(Number(s) * 1000));
  if (/^\d{13}$/.test(s)) return iso(new Date(Number(s)));

  const lower = s.toLowerCase();
  if (/\b(just now|moments? ago|a few seconds ago)\b/.test(lower)) return iso(now);
  if (/\btoday\b|今天/.test(lower)) return iso(new Date(now.getFullYear(), now.getMonth(), now.getDate()));
  if (/\byesterday\b|昨天/.test(lower)) return iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const rel = /(\d+|an?|one)\s*(second|sec|minute|min|hour|hr|day|week|wk|month|mon|year|yr)s?\s*ago/i.exec(lower);
  if (rel) {
    const n = /^\d+$/.test(rel[1]) ? Number(rel[1]) : 1;
    const unit = rel[2];
    const ms: Record<string, number> = {
      second: 1e3, sec: 1e3, minute: 6e4, min: 6e4, hour: 36e5, hr: 36e5, day: 864e5, week: 6048e5, wk: 6048e5,
      month: 2592e6, mon: 2592e6, year: 31536e6, yr: 31536e6,
    };
    return iso(new Date(now.getTime() - n * (ms[unit] ?? 864e5)));
  }

  // 2024/01/31, 2024.01.31, 2024年1月31日
  let m = /(\d{4})[./年-](\d{1,2})[./月-](\d{1,2})/.exec(s);
  if (m) return iso(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])));
  // January 31, 2024 / Jan 31 2024
  m = /([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/.exec(s);
  if (m && MONTHS[m[1].slice(0, 4).toLowerCase()] !== undefined) return iso(new Date(Date.UTC(+m[3], MONTHS[m[1].slice(0, 4).toLowerCase()], +m[2])));
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()] !== undefined) return iso(new Date(Date.UTC(+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2])));
  // 31 January 2024
  m = /(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/.exec(s);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()] !== undefined) return iso(new Date(Date.UTC(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1])));
  // 31/01/2024 or 01/31/2024 (day first unless impossible)
  m = /(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(s);
  if (m) {
    let day = +m[1];
    let month = +m[2];
    if (month > 12 && day <= 12) [day, month] = [month, day];
    return iso(new Date(Date.UTC(+m[3], month - 1, day)));
  }
  return null;
}
