/**
 * URL normalisation rules for a source (the definition's `urls` field).
 *
 * Sites often serve the same novel or chapter under several addresses: a mobile host, an old
 * domain, AMP pages, tracking or view-mode query parameters, with or without a trailing slash.
 * Normalising every novel and chapter URL to one canonical form keeps the library free of
 * duplicates and lets a chapter list that mixes formats be de-duplicated correctly.
 */

export interface UrlRules {
  /** Other hostnames serving the same site (mobile, old domains). Their links are rewritten to baseUrl's host. */
  aliases?: string[];
  /** Query parameters that never change the page, e.g. tracking or reading-mode switches. "utm_*" matches a prefix. */
  stripParams?: string[];
  /** [regex, replacement] pairs applied to the URL (after host and parameter rules), in order. */
  rewrite?: Array<[string, string]>;
  /** Trailing slash on the path: keep as found (default), always add, or always remove. */
  trailingSlash?: 'keep' | 'add' | 'remove';
}

/** Parameters that only ever track visitors; always dropped. */
const ALWAYS_STRIP = ['utm_*', 'fbclid', 'gclid', 'mc_cid', 'mc_eid'];

const HOST_RE = /^[a-z0-9.-]+(:\d+)?$/i;

export function validateUrlRules(r: unknown, label = 'urls'): string[] {
  if (r === undefined) return [];
  if (!r || typeof r !== 'object' || Array.isArray(r)) return [`${label}: must be an object`];
  const u = r as UrlRules;
  const errors: string[] = [];
  if (u.aliases !== undefined && (!Array.isArray(u.aliases) || u.aliases.some((h) => typeof h !== 'string' || !HOST_RE.test(h)))) errors.push(`${label}.aliases: list of hostnames`);
  if (u.stripParams !== undefined && (!Array.isArray(u.stripParams) || u.stripParams.some((p) => typeof p !== 'string' || !p))) errors.push(`${label}.stripParams: list of parameter names`);
  if (u.rewrite !== undefined) {
    if (!Array.isArray(u.rewrite)) errors.push(`${label}.rewrite: list of [regex, replacement] pairs`);
    else
      u.rewrite.forEach((pair, i) => {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
          errors.push(`${label}.rewrite[${i}]: [regex, replacement]`);
          return;
        }
        try {
          new RegExp(pair[0]);
        } catch {
          errors.push(`${label}.rewrite[${i}]: invalid regex "${pair[0]}"`);
        }
      });
  }
  if (u.trailingSlash !== undefined && !['keep', 'add', 'remove'].includes(u.trailingSlash)) errors.push(`${label}.trailingSlash: keep, add or remove`);
  return errors;
}

function bareHost(h: string): string {
  return h.toLowerCase().replace(/^www\./, '');
}

/**
 * Normalise a URL with a source's rules. Always drops the fragment and tracking parameters.
 * Returns the input unchanged when it is not an absolute http(s) URL.
 */
export function normalizeSourceUrl(url: string, rules: UrlRules | undefined, baseUrl?: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return url;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return url;
  u.hash = '';
  if (baseUrl && rules?.aliases?.length) {
    try {
      const base = new URL(baseUrl);
      if (rules.aliases.some((a) => bareHost(a) === bareHost(u.host))) {
        u.host = base.host;
        u.protocol = base.protocol;
      }
    } catch {
      /* invalid baseUrl: leave the host alone */
    }
  }
  const strip = [...ALWAYS_STRIP, ...(rules?.stripParams ?? [])];
  for (const key of [...u.searchParams.keys()]) {
    if (strip.some((p) => (p.endsWith('*') ? key.startsWith(p.slice(0, -1)) : key === p))) u.searchParams.delete(key);
  }
  if (rules?.trailingSlash === 'add' && !u.pathname.endsWith('/') && !/\.[a-z0-9]{2,5}$/i.test(u.pathname)) u.pathname += '/';
  if (rules?.trailingSlash === 'remove' && u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '');
  let out = u.toString();
  for (const [re, rep] of rules?.rewrite ?? []) out = out.replace(new RegExp(re), rep);
  return out;
}

/** True when `host` is the source's own host or one of its aliases. */
export function hostMatches(host: string, baseUrl: string, extra: string[] = []): boolean {
  const h = bareHost(host);
  if (!h) return false;
  let base = '';
  try {
    base = bareHost(new URL(baseUrl).host);
  } catch {
    /* no base host */
  }
  return h === base || extra.some((x) => bareHost(x) === h);
}
