/**
 * HTTP for the iOS app through Capacitor's native HTTP plugin (URLSession). Native requests are
 * not subject to browser CORS rules, which is what lets an on-device reader fetch websites.
 * Redirects are disabled so the core can re-validate each hop. URL policy (blocked private
 * addresses, robots.txt, rate limits) is enforced by the core Fetcher before every request.
 */
import { CapacitorHttp } from '@capacitor/core';
import { FetchError, bytes, type Transport, type TransportRequest, type TransportResponse } from '@folio/core';

export class CapacitorTransport implements Transport {
  async request(req: TransportRequest): Promise<TransportResponse> {
    const host = new URL(req.url).host;
    if (req.signal?.aborted) throw new FetchError('ABORTED', 'Request cancelled.', req.url);
    const call = CapacitorHttp.request({
      url: req.url,
      method: req.method,
      headers: req.headers,
      data: req.body,
      responseType: 'arraybuffer',
      connectTimeout: Math.min(15000, req.timeoutMs),
      readTimeout: req.timeoutMs,
      disableRedirects: true,
      shouldEncodeUrlParams: false,
    });
    const guards: Promise<never>[] = [
      new Promise((_, reject) => setTimeout(() => reject(new FetchError('TIMEOUT', `The request to ${host} timed out after ${Math.round(req.timeoutMs / 1000)} s.`, req.url)), req.timeoutMs + 2000)),
    ];
    if (req.signal) guards.push(new Promise((_, reject) => req.signal!.addEventListener('abort', () => reject(new FetchError('ABORTED', 'Request cancelled.', req.url)), { once: true })));
    let res;
    try {
      res = await Promise.race([call, ...guards]);
    } catch (e: any) {
      if (e instanceof FetchError) throw e;
      const msg = String(e?.message ?? e);
      if (/timed? ?out/i.test(msg)) throw new FetchError('TIMEOUT', `The request to ${host} timed out.`, req.url);
      throw new FetchError('NETWORK', `Could not reach ${host}: ${msg}`, req.url);
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers ?? {})) headers[k.toLowerCase()] = String(v);
    let body: Uint8Array;
    if (typeof res.data === 'string') body = bytes.fromBase64(res.data);
    else if (res.data instanceof ArrayBuffer) body = new Uint8Array(res.data);
    else if (res.data == null) body = new Uint8Array(0);
    else body = bytes.utf8(typeof res.data === 'object' ? JSON.stringify(res.data) : String(res.data));
    if (body.length > req.maxBytes) throw new FetchError('TOO_LARGE', `The response from ${host} is larger than ${Math.round(req.maxBytes / 1048576)} MB.`, req.url);
    return { url: res.url || req.url, status: res.status, headers, body };
  }
}
