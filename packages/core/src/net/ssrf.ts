/**
 * URL validation and SSRF protection.
 *
 * Every outgoing request is checked twice: the URL itself (scheme, credentials, literal IPs,
 * local hostnames) and, at connection time, every address the hostname resolves to. The
 * connection is made to the address that was checked, which defeats DNS rebinding.
 */
export class UrlPolicyError extends Error {
  constructor(readonly code: 'INVALID_URL' | 'BLOCKED_PRIVATE', message: string) {
    super(message);
    this.name = 'UrlPolicyError';
  }
}

/** IP version of a string: 4, 6 or 0 (same contract as node:net isIP). */
export function isIP(s: string): 4 | 6 | 0 {
  if (/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(s)) return 4;
  return parseV6(s) ? 6 : 0;
}

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
}

/** Parse an IPv6 address into 8 16-bit groups (handles :: and an embedded IPv4 tail). */
function parseV6(input: string): number[] | null {
  let s = input.toLowerCase().replace(/%.*$/, '');
  if (!/^[0-9a-f:.]+$/.test(s) || !s.includes(':')) return null;
  let tail: number[] = [];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    if (isIP(v4[1]) !== 4) return null;
    const n = v4ToInt(v4[1]);
    tail = [n >>> 16, n & 0xffff];
    s = s.slice(0, -v4[1].length) + (s.endsWith('::' + v4[1]) ? '' : '0');
    if (s.endsWith(':0') && !input.endsWith('::' + v4[1])) s = s.slice(0, -2);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string) => (h ? h.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)) : []);
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...rest].some((n) => Number.isNaN(n))) return null;
  const fill = 8 - head.length - rest.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  return [...head, ...Array(Math.max(0, fill)).fill(0), ...rest, ...tail];
}

const V4_BLOCKS: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const V6_BLOCKS: Array<[string, number]> = [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['2001:db8::', 32], ['100::', 64], ['2001::', 32], ['2002::', 16],
];

function inV4(ip: string, net: string, prefix: number): boolean {
  if (prefix === 0) return true;
  const mask = prefix === 32 ? 0xffffffff : (~0 << (32 - prefix)) >>> 0;
  return ((v4ToInt(ip) & mask) >>> 0) === ((v4ToInt(net) & mask) >>> 0);
}

function inV6(groups: number[], net: string, prefix: number): boolean {
  const n = parseV6(net)!;
  for (let i = 0; i < 8 && prefix > 0; i++, prefix -= 16) {
    const bits = Math.min(16, prefix);
    const mask = bits === 16 ? 0xffff : (0xffff << (16 - bits)) & 0xffff;
    if ((groups[i] & mask) !== (n[i] & mask)) return false;
  }
  return true;
}

const blocked = {
  check(ip: string, type: 'ipv4' | 'ipv6'): boolean {
    if (type === 'ipv4') return V4_BLOCKS.some(([n, p]) => inV4(ip, n, p));
    const g = parseV6(ip);
    return !g || V6_BLOCKS.some(([n, p]) => inV6(g, n, p));
  },
};

/** Extract an embedded IPv4 address from IPv4-mapped/compatible/NAT64 IPv6 forms. */
function embeddedV4(ip: string): string | null {
  const lower = ip.toLowerCase();
  const m = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (m) return m[1];
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const a = parseInt(hex[1], 16);
    const b = parseInt(hex[2], 16);
    return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
  }
  return null;
}

export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return blocked.check(ip, 'ipv4');
  if (v === 6) {
    const v4 = embeddedV4(ip);
    if (v4) return blocked.check(v4, 'ipv4');
    return blocked.check(ip, 'ipv6');
  }
  return true; // not an IP at all: treat as unsafe
}

export interface UrlPolicy {
  /** host or host:port entries the user explicitly allowed even though they are private. */
  allowedPrivateHosts: string[];
}

export function hostKey(u: URL): string {
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return `${u.hostname.replace(/^\[|\]$/g, '').toLowerCase()}:${port}`;
}

export function isAllowlisted(u: URL, policy: UrlPolicy): boolean {
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const key = hostKey(u);
  return policy.allowedPrivateHosts.some((entry) => {
    const e = entry.trim().toLowerCase();
    return e === host || e === key;
  });
}

/** Parse and validate a URL for outgoing requests. Throws UrlPolicyError. */
export function validateUrl(input: string, policy: UrlPolicy): URL {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    throw new UrlPolicyError('INVALID_URL', `Not a valid URL: ${input}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UrlPolicyError('INVALID_URL', `Only http and https URLs are allowed (got ${u.protocol}).`);
  if (u.username || u.password) throw new UrlPolicyError('INVALID_URL', 'URLs with embedded credentials are not allowed.');
  if (!u.hostname) throw new UrlPolicyError('INVALID_URL', 'URL has no host.');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isAllowlisted(u, policy)) return u;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa') || !host.includes('.') && !isIP(host)) {
    throw new UrlPolicyError('BLOCKED_PRIVATE', `Requests to local or internal hosts (${host}) are blocked. Allow the host in Settings > Network if it is your own server.`);
  }
  if (isIP(host) && isPrivateAddress(host)) {
    throw new UrlPolicyError('BLOCKED_PRIVATE', `Requests to private network addresses (${host}) are blocked. Allow the host in Settings > Network if it is your own server.`);
  }
  // Numeric forms browsers accept but isIP() does not (e.g. 2130706433, 0x7f.1)
  if (/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+)){0,3}$/i.test(host) && !isIP(host)) {
    throw new UrlPolicyError('BLOCKED_PRIVATE', `Numeric host "${host}" is not allowed.`);
  }
  return u;
}
