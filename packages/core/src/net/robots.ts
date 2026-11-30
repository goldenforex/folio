/**
 * robots.txt support (RFC 9309): groups by user-agent, Allow/Disallow with * and $ wildcards,
 * longest-match precedence and Crawl-delay.
 */
export interface RobotsRules {
  allow: string[];
  disallow: string[];
  crawlDelay?: number;
}

export function parseRobots(text: string, agent: string): RobotsRules {
  const groups: Array<{ agents: string[]; rules: RobotsRules }> = [];
  let current: { agents: string[]; rules: RobotsRules } | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: { allow: [], disallow: [] } };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === 'allow' && value) current.rules.allow.push(value);
    else if (key === 'disallow' && value) current.rules.disallow.push(value);
    else if (key === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.rules.crawlDelay = Math.min(n, 60);
    }
  }
  const a = agent.toLowerCase();
  const specific = groups.filter((g) => g.agents.some((x) => x !== '*' && a.includes(x)));
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes('*'));
  return chosen.reduce<RobotsRules>(
    (acc, g) => ({ allow: [...acc.allow, ...g.rules.allow], disallow: [...acc.disallow, ...g.rules.disallow], crawlDelay: g.rules.crawlDelay ?? acc.crawlDelay }),
    { allow: [], disallow: [] }
  );
}

function patternToRegex(p: string): RegExp {
  const anchored = p.endsWith('$');
  const body = (anchored ? p.slice(0, -1) : p).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp('^' + body + (anchored ? '$' : ''));
}

/** Longest matching rule wins; Allow wins ties. */
export function isAllowedByRobots(rules: RobotsRules, pathWithQuery: string): boolean {
  let best = { len: -1, allow: true };
  for (const p of rules.disallow) if (patternToRegex(p).test(pathWithQuery) && p.length > best.len) best = { len: p.length, allow: false };
  for (const p of rules.allow) if (patternToRegex(p).test(pathWithQuery) && p.length >= best.len) best = { len: p.length, allow: true };
  return best.allow;
}
