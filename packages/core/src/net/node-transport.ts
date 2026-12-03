/**
 * Node transport: undici with a DNS lookup that refuses private addresses unless allowlisted.
 * The connection is made to the address that was checked, which defeats DNS rebinding.
 * Honours HTTPS_PROXY/NO_PROXY (allowlisted local hosts always connect directly).
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { Agent, ProxyAgent, request, type Dispatcher } from 'undici';
import { FetchError } from './errors';
import { isPrivateAddress } from './ssrf';
import type { Transport, TransportRequest, TransportResponse } from './transport';

export class NodeTransport implements Transport {
  private direct: Dispatcher;
  private proxy: Dispatcher | null;
  private noProxy: string[];

  constructor(private readonly allowedPrivateHosts: () => string[]) {
    this.direct = new Agent({ connect: { timeout: 15000, lookup: this.safeLookup }, headersTimeout: 30000, bodyTimeout: 30000, connections: 8 });
    const proxy = process.env.FOLIO_HTTPS_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy;
    this.proxy = proxy ? new ProxyAgent({ uri: proxy, connect: { timeout: 15000 } }) : null;
    this.noProxy = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  }

  private isAllowlistedHost(host: string): boolean {
    return this.allowedPrivateHosts().some((e) => e.trim().toLowerCase().split(':')[0] === host.toLowerCase());
  }

  private safeLookup = (hostname: string, options: any, cb: (...args: any[]) => void): void => {
    dnsLookup(hostname, { all: true, family: options?.family ?? 0 }, (err, addresses: LookupAddress[]) => {
      if (err) return cb(err);
      const bad = addresses.find((a) => isPrivateAddress(a.address));
      if (bad && !this.isAllowlistedHost(hostname)) return cb(Object.assign(new Error(`${hostname} resolves to a private address (${bad.address}); request blocked.`), { code: 'EBLOCKEDPRIVATE' }));
      if (options?.all) return cb(null, addresses);
      cb(null, addresses[0].address, addresses[0].family);
    });
  };

  private dispatcherFor(u: URL): Dispatcher {
    if (!this.proxy) return this.direct;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (this.isAllowlistedHost(host)) return this.direct;
    if (this.noProxy.some((n) => n === '*' || host === n.replace(/^\./, '') || host.endsWith(n.startsWith('.') ? n : '.' + n))) return this.direct;
    return this.proxy;
  }

  /** Through a proxy the connection is made remotely, so check name resolution up front. */
  private async preResolve(u: URL): Promise<void> {
    if (this.dispatcherFor(u) === this.direct) return;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (this.isAllowlistedHost(host)) return;
    const addrs = await new Promise<LookupAddress[] | null>((resolve) => dnsLookup(host, { all: true }, (err, a) => resolve(err ? null : a)));
    const bad = addrs?.find((a) => isPrivateAddress(a.address));
    if (bad) throw new FetchError('BLOCKED_PRIVATE', `${host} resolves to a private address (${bad.address}); request blocked.`, u.toString());
  }

  async request(req: TransportRequest): Promise<TransportResponse> {
    const u = new URL(req.url);
    const signals = [AbortSignal.timeout(req.timeoutMs)];
    if (req.signal) signals.push(req.signal);
    const signal = AbortSignal.any(signals);
    await this.preResolve(u);
    let res: Dispatcher.ResponseData;
    try {
      res = await request(u, { method: req.method, headers: req.headers, body: req.body, dispatcher: this.dispatcherFor(u), signal });
    } catch (e: any) {
      if (req.signal?.aborted) throw new FetchError('ABORTED', 'Request cancelled.', req.url);
      if (e?.name === 'TimeoutError' || e?.code === 'UND_ERR_HEADERS_TIMEOUT' || e?.code === 'UND_ERR_CONNECT_TIMEOUT' || signal.aborted) {
        throw new FetchError('TIMEOUT', `The request to ${u.host} timed out after ${Math.round(req.timeoutMs / 1000)} s.`, req.url);
      }
      const cause = e?.cause ?? e;
      if (cause?.code === 'EBLOCKEDPRIVATE') throw new FetchError('BLOCKED_PRIVATE', cause.message, req.url);
      throw new FetchError('NETWORK', `Could not reach ${u.host}: ${cause?.code ?? cause?.message ?? e}`, req.url);
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    const sc = res.headers['set-cookie'];
    const setCookies = sc === undefined ? [] : Array.isArray(sc) ? sc.map(String) : [String(sc)];
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > req.maxBytes) {
          res.body.destroy();
          throw new FetchError('TOO_LARGE', `The response from ${u.host} is larger than ${Math.round(req.maxBytes / 1048576)} MB.`, req.url);
        }
        chunks.push(chunk as Uint8Array);
      }
    } catch (e) {
      if (e instanceof FetchError) throw e;
      throw new FetchError(signal.aborted ? 'TIMEOUT' : 'NETWORK', `Reading the response from ${u.host} failed.`, req.url);
    }
    const body = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) {
      body.set(c, o);
      o += c.length;
    }
    return { url: req.url, status: res.statusCode, headers, body, setCookies };
  }

  async close(): Promise<void> {
    await this.direct.close();
    await this.proxy?.close();
  }
}
