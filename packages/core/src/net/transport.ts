/**
 * One HTTP exchange, implemented per platform:
 *   - node-transport.ts: undici with an SSRF-checked, pinned DNS lookup (server, tests)
 *   - the iOS app: Capacitor's native HTTP (URLSession)
 * Transports never follow redirects; the Fetcher does, re-validating every hop.
 */
export interface TransportRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
}

export interface TransportResponse {
  url: string;
  status: number;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface Transport {
  request(req: TransportRequest): Promise<TransportResponse>;
  close?(): Promise<void>;
}
