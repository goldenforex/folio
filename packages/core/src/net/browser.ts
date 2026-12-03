/**
 * Platform interface for a real web browser (Chrome / Edge / Chromium on the computer running
 * Folio). Used for two things, both under the user's control:
 *
 * - Interactive sign-in: a visible window where the user signs in or passes a "verify you are
 *   human" check themselves. Folio then reuses that session's cookies.
 * - Browser mode: a source's pages are loaded by the real browser (for JavaScript-rendered
 *   sites, or sites that only accept the browser the user signed in with).
 *
 * The browser is never disguised: no fingerprint spoofing, no stealth patches, no CAPTCHA
 * solving. Every request it makes is checked against the same URL policy as the HTTP client.
 */
import type { Cookie, CookieJar } from './cookies';
import type { BrowserFetch } from './fetcher';
import type { UrlPolicy } from './ssrf';

export type BrowserMode = 'off' | 'headless' | 'visible';

export interface BrowserAvailability {
  /** A browser was found and can run without a window (browser mode). */
  headless: boolean;
  /** A window can be shown on this computer (interactive sign-in, visible mode). */
  visible: boolean;
  /** Browser name/version or why it is unavailable. */
  detail: string;
}

export interface InteractiveWindow {
  /** Resolves when the window was closed by the user or by finish()/cancel(). */
  readonly closed: Promise<void>;
  readonly isOpen: boolean;
  /** Collect the session (cookies, user agent) and close the window. */
  finish(): Promise<{ cookies: Cookie[]; userAgent: string | null }>;
  cancel(): Promise<void>;
}

export interface BrowserDriver {
  availability(): Promise<BrowserAvailability>;
  /** A fetcher that loads pages for one source through the browser. */
  fetcher(sourceId: string, opts: { mode: Exclude<BrowserMode, 'off'>; policy: () => UrlPolicy }): BrowserFetch;
  /** Open a visible window at `url` with the source's cookies, for the user to act in. */
  openWindow(sourceId: string, url: string, jar: CookieJar, policy: () => UrlPolicy, onCookies: (cookies: Cookie[], userAgent: string | null) => void): Promise<InteractiveWindow>;
  close(): Promise<void>;
}
