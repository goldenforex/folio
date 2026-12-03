export type FetchErrorCode =
  | 'INVALID_URL'
  | 'BLOCKED_PRIVATE'
  | 'ROBOTS_DISALLOWED'
  | 'TIMEOUT'
  | 'TOO_LARGE'
  | 'HTTP_ERROR'
  | 'ACCESS_DENIED'
  | 'CHALLENGE'
  | 'BROWSER_UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'NETWORK'
  | 'UNSUPPORTED_TYPE'
  | 'TOO_MANY_REDIRECTS'
  | 'ABORTED';

export class FetchError extends Error {
  constructor(readonly code: FetchErrorCode, message: string, readonly url: string, readonly status?: number) {
    super(message);
    this.name = 'FetchError';
  }
  toJSON() {
    return { name: this.name, code: this.code, message: this.message, url: this.url, status: this.status };
  }
}
