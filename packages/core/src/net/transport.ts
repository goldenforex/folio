/**
 * One HTTP exchange, implemented per platform:
 *   - node-transport.ts: undici with an SSRF-checked, pinned DNS lookup (server, tests)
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
  /** Each Set-Cookie header separately (they cannot be joined with commas). */
  setCookies?: string[];
}

export interface Transport {
  request(req: TransportRequest): Promise<TransportResponse>;
  close?(): Promise<void>;
}
