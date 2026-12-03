/**
 * A local HTTP proxy that the controlled browser must use for every connection. It applies
 * Folio's private-network rule to each one, including redirects and subresources, which
 * request interception in the browser cannot see reliably. HTTPS stays end to end (CONNECT
 * tunnel): the proxy only sees the host name and port.
 *
 * Listens on 127.0.0.1 with a random port and only accepts connections from loopback.
 */
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import { isPrivateAddress } from './net/ssrf';

export interface GuardProxy {
  port: number;
  close(): Promise<void>;
}

type Decision = { ok: true; connectHost: string; viaUpstream: boolean } | { ok: false; reason: string };

function upstream(): URL | null {
  const p = process.env.FOLIO_HTTPS_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy;
  try {
    return p ? new URL(p) : null;
  } catch {
    return null;
  }
}

function noProxy(host: string): boolean {
  const list = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.some((n) => n === '*' || host === n.replace(/^\./, '') || host.endsWith(n.startsWith('.') ? n : '.' + n));
}

export async function startGuardProxy(allowedPrivateHosts: () => string[]): Promise<GuardProxy> {
  const up = upstream();

  const decide = async (host: string, port: number): Promise<Decision> => {
    const h = host.replace(/^\[|\]$/g, '').toLowerCase();
    const allowed = allowedPrivateHosts().some((e) => {
      const [eh, ep] = e.trim().toLowerCase().split(':');
      return eh === h && (!ep || Number(ep) === port);
    });
    if (allowed) return { ok: true, connectHost: h, viaUpstream: false };
    let addrs: Array<{ address: string }>;
    if (net.isIP(h)) addrs = [{ address: h }];
    else {
      try {
        addrs = await lookup(h, { all: true });
      } catch {
        // the upstream proxy may resolve names this machine cannot
        if (up && !noProxy(h)) return { ok: true, connectHost: h, viaUpstream: true };
        return { ok: false, reason: `cannot resolve ${h}` };
      }
    }
    const bad = addrs.find((a) => isPrivateAddress(a.address));
    if (bad) return { ok: false, reason: `${h} is a private address (${bad.address})` };
    if (up && !noProxy(h)) return { ok: true, connectHost: h, viaUpstream: true };
    // connect to the address that was checked (no second lookup: defeats DNS rebinding)
    return { ok: true, connectHost: addrs[0].address, viaUpstream: false };
  };

  const deny = (socket: net.Socket, reason: string) => {
    socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nX-Folio-Blocked: 1\r\nConnection: close\r\n\r\nBlocked by Folio: ${reason}\r\n`);
  };

  const server = http.createServer(async (req, res) => {
    // plain http:// requests arrive with an absolute URL
    let u: URL;
    try {
      u = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (u.protocol !== 'http:') return void res.writeHead(400).end();
    const port = Number(u.port || 80);
    const d = await decide(u.hostname, port);
    if (!d.ok) {
      res.writeHead(403, { 'Content-Type': 'text/plain', 'X-Folio-Blocked': '1' }).end(`Blocked by Folio: ${d.reason}`);
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const opts: http.RequestOptions = d.viaUpstream
      ? { host: up!.hostname, port: Number(up!.port || 80), path: u.toString(), method: req.method, headers }
      : { host: d.connectHost, port, path: u.pathname + u.search, method: req.method, headers: { ...headers, host: u.host } };
    const out = http.request(opts, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    out.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end());
    req.pipe(out);
  });

  server.on('connect', async (req, client: net.Socket, head: Buffer) => {
    client.on('error', () => undefined);
    const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url ?? '');
    if (!m) return deny(client, 'bad CONNECT target');
    const host = m[1];
    const port = Number(m[2]);
    const d = await decide(host, port);
    if (!d.ok) return deny(client, d.reason);
    const remote = d.viaUpstream ? net.connect(Number(up!.port || 80), up!.hostname) : net.connect(port, d.connectHost);
    remote.on('error', () => client.destroy());
    remote.once('connect', () => {
      if (d.viaUpstream) {
        remote.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
        let buf = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          const end = buf.indexOf('\r\n\r\n');
          if (end < 0) return;
          remote.off('data', onData);
          if (!/^HTTP\/1\.[01] 200/.test(buf.toString('latin1', 0, 20))) return deny(client, 'upstream proxy refused');
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          const rest = buf.subarray(end + 4);
          if (rest.length) client.write(rest);
          if (head.length) remote.write(head);
          remote.pipe(client);
          client.pipe(remote);
        };
        remote.on('data', onData);
      } else {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) remote.write(head);
        remote.pipe(client);
        client.pipe(remote);
      }
    });
  });

  server.on('connection', (s) => {
    const a = s.remoteAddress ?? '';
    if (a !== '127.0.0.1' && a !== '::1' && a !== '::ffff:127.0.0.1') s.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => new Promise<void>((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}
