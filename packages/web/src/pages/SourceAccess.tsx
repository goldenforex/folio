import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AppWindow, ClipboardPaste, KeyRound, LogOut, MonitorCheck } from 'lucide-react';
import { api, type BrowserMode, type Source, type SourceSession } from '../api';
import { ErrorBox, Spinner, useConfirm, useErrorToast, useToast } from '../components/ui';
import { timeAgo } from '../hooks';

const METHOD_LABEL: Record<string, string> = { login: 'signed in with your password', browser: 'from the browser window', pasted: 'pasted cookies' };

function expiresIn(iso: string | null): string | null {
  if (!iso) return null;
  const days = Math.round((Date.parse(iso) - Date.now()) / 86400_000);
  if (days < 1) return 'expires today';
  return `expires in ${days} day${days === 1 ? '' : 's'}`;
}

/**
 * The user's own access to a source's site: sign in with their account, pass a "verify you
 * are human" check themselves in a browser window, paste cookies from their browser, and
 * choose whether pages load through a real browser.
 */
export function SourceAccess({ source }: { source: Source }) {
  const id = source.id;
  const key = ['source-session', id];
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const confirm = useConfirm();
  const path = `/sources/${encodeURIComponent(id)}/session`;
  const q = useQuery({
    queryKey: key,
    queryFn: () => api.get<SourceSession>(path),
    // while the sign-in window is open, keep the status fresh
    refetchInterval: (query) => (query.state.data?.windowOpen ? 2000 : false),
  });
  const set = (s: SourceSession) => qc.setQueryData(key, s);
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(true);
  const [pasting, setPasting] = useState(false);
  const [cookieText, setCookieText] = useState('');
  const [userAgent, setUserAgent] = useState('');

  const login = useMutation({
    mutationFn: () => api.post(`${path}/login`, { username, password, remember }),
    onSuccess: () => {
      setPassword('');
      toast(`Signed in to ${source.name}`, 'success');
      refresh();
    },
  });
  const paste = useMutation({
    mutationFn: () => api.put(`${path}/cookies`, { text: cookieText, userAgent: userAgent || undefined }),
    onSuccess: () => {
      setCookieText('');
      setPasting(false);
      toast('Cookies saved', 'success');
      refresh();
    },
  });
  const openWindow = useMutation({ mutationFn: () => api.post<SourceSession>(`${path}/window`, {}), onSuccess: set, onError });
  const finish = useMutation({
    mutationFn: () => api.post<SourceSession>(`${path}/window/finish`, {}),
    onSuccess: (s) => {
      set(s);
      toast(s.cookies ? 'Session saved' : 'Window closed. No cookies were set.', s.cookies ? 'success' : undefined);
    },
    onError,
  });
  const cancel = useMutation({ mutationFn: () => api.del(`${path}/window`), onSuccess: refresh, onError });
  const mode = useMutation({ mutationFn: (m: BrowserMode | 'default') => api.patch<SourceSession>(path, { browserMode: m }), onSuccess: set, onError });
  const signOut = useMutation({
    mutationFn: () => api.del(path),
    onSuccess: () => {
      toast('Signed out');
      refresh();
    },
    onError,
  });

  if (source.kind !== 'declarative') return <div className="card muted small">Sign-in is available for installed sources.</div>;
  if (q.isLoading) return <Spinner center />;
  if (q.error) return <ErrorBox error={q.error} />;
  const s = q.data!;
  const host = source.baseUrl ? new URL(source.baseUrl).host : 'the site';
  const signedIn = s.cookies > 0;

  return (
    <div className="stack">
      <div className="card">
        <div className="inline" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
          <MonitorCheck size={20} color={signedIn ? 'var(--good)' : 'var(--text-3, currentColor)'} style={{ flex: 'none', marginTop: 2 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 650 }}>
              {signedIn ? (s.username ? `Signed in as ${s.username}` : 'Session saved') : 'Not signed in'}
            </div>
            <div className="small muted" style={{ lineHeight: 1.5 }}>
              {signedIn
                ? [
                    `${s.cookies} cookie${s.cookies === 1 ? '' : 's'} for ${s.domains.join(', ')}`,
                    s.method && METHOD_LABEL[s.method],
                    expiresIn(s.expiresAt),
                    s.remembered && 'signs in again by itself',
                    s.updatedAt && `updated ${timeAgo(s.updatedAt)}`,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : `Pages on ${host} that need your account, or that show a "verify you are human" check, will fail until you sign in or pass the check below.`}
            </div>
          </div>
          {signedIn && (
            <button
              className="btn sm"
              onClick={async () => {
                if (await confirm({ title: `Sign out of ${source.name}?`, message: 'Folio forgets the cookies and any stored password for this site.', confirm: 'Sign out' })) signOut.mutate();
              }}
            >
              <LogOut size={16} /> Sign out
            </button>
          )}
        </div>
      </div>

      {s.login && (
        <div className="card">
          <div className="section-head" style={{ marginBottom: 8 }}><h2>Sign in with your account</h2></div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              login.mutate();
            }}
          >
            <div className="field">
              <label className="label" htmlFor="src-user">Username or email</label>
              <input id="src-user" className="input" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} placeholder={s.username ?? ''} />
            </div>
            <div className="field">
              <label className="label" htmlFor="src-pass">Password</label>
              <input id="src-pass" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            <label className="inline small" style={{ gap: 8, marginBottom: 12, cursor: 'pointer' }}>
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              <span>Remember the password, so Folio signs in again when the session expires (stored on the computer running Folio, never in backups)</span>
            </label>
            {login.error && <div style={{ marginBottom: 12 }}><ErrorBox error={login.error} /></div>}
            <button className="btn primary" type="submit" disabled={!username || !password || login.isPending}>
              {login.isPending ? <Spinner /> : <KeyRound size={18} />} Sign in
            </button>
          </form>
          <p className="hint">Your username and password are only sent to {host}, by this source{s.login === 'script' ? "'s script" : ''}.</p>
        </div>
      )}

      <div className="card">
        <div className="section-head" style={{ marginBottom: 8 }}><h2>Sign in or pass a check in a browser window</h2></div>
        <p className="small muted" style={{ marginTop: 0, lineHeight: 1.55 }}>
          Opens {s.browser.visible ? s.browser.detail : 'a browser'} on the computer running Folio, at {host}. Sign in there, or solve the "verify you are human" check
          yourself. Folio keeps the session when you press Done or close the window.
        </p>
        {s.windowOpen ? (
          <div className="inline">
            <span className="small" style={{ flex: 1 }}><Spinner /> Window open on the computer running Folio…</span>
            <button className="btn" onClick={() => cancel.mutate()}>Cancel</button>
            <button className="btn primary" onClick={() => finish.mutate()} disabled={finish.isPending}>Done</button>
          </div>
        ) : s.browser.visible ? (
          <button className="btn primary" onClick={() => openWindow.mutate()} disabled={openWindow.isPending}>
            {openWindow.isPending ? <Spinner /> : <AppWindow size={18} />} Open browser window
          </button>
        ) : (
          <p className="hint" style={{ margin: 0 }}>Not available here: {s.browser.detail}. Paste cookies from your own browser instead.</p>
        )}
      </div>

      <div className="card">
        <div className="section-head" style={{ marginBottom: 8 }}>
          <h2>Paste cookies from your browser</h2>
          {!pasting && <button className="btn sm" onClick={() => setPasting(true)}><ClipboardPaste size={16} /> Paste</button>}
        </div>
        <p className="small muted" style={{ marginTop: 0, lineHeight: 1.55 }}>
          Works from any device. Open {host} in your browser, sign in or pass the check, then export its cookies: a cookie extension's "Export" (JSON or cookies.txt),
          or the <code>Cookie</code> request header from the developer tools' Network tab.
        </p>
        {pasting && (
          <>
            <textarea className="textarea" rows={6} value={cookieText} onChange={(e) => setCookieText(e.target.value)} placeholder={'cf_clearance=…; session=…\nor a cookies.txt / JSON export'} spellCheck={false} />
            <div className="field" style={{ marginTop: 10 }}>
              <label className="label" htmlFor="src-ua">Your browser's user agent (needed for "verify you are human" cookies)</label>
              <input id="src-ua" className="input" value={userAgent} onChange={(e) => setUserAgent(e.target.value)} placeholder={navigator.userAgent} />
              <div className="hint">
                Such cookies only work with the browser and network they were made on. If you pasted them from this device's browser,{' '}
                <button className="link-btn" type="button" onClick={() => setUserAgent(navigator.userAgent)}>use this browser's user agent</button>.
              </div>
            </div>
            {paste.error && <div style={{ marginBottom: 10 }}><ErrorBox error={paste.error} /></div>}
            <div className="inline">
              <span className="spacer" />
              <button className="btn" onClick={() => setPasting(false)}>Cancel</button>
              <button className="btn primary" onClick={() => paste.mutate()} disabled={!cookieText.trim() || paste.isPending}>Save cookies</button>
            </div>
          </>
        )}
      </div>

      <div className="card">
        <div className="section-head" style={{ marginBottom: 8 }}><h2>Load pages through a real browser</h2></div>
        <div className="seg" role="radiogroup" aria-label="Browser mode">
          {(['default', 'off', 'headless', 'visible'] as const).map((m) => {
            const active = m === 'default' ? s.browserMode === null : s.browserMode === m;
            const unavailable = (m === 'headless' && !s.browser.headless) || (m === 'visible' && !s.browser.visible);
            const label = m === 'default' ? `Default (${s.browserDefault ? 'background' : 'off'})` : m === 'off' ? 'Off' : m === 'headless' ? 'Background' : 'Visible window';
            return (
              <button key={m} role="radio" aria-checked={active} className={active ? 'active' : ''} disabled={unavailable || mode.isPending} onClick={() => mode.mutate(m)} title={unavailable ? s.browser.detail : undefined}>
                {label}
              </button>
            );
          })}
        </div>
        <p className="hint">
          For sites that build their pages with JavaScript, or that only accept the browser you passed a check in. "Background" runs the browser without a window;
          "Visible window" keeps a minimised window open, for sites that refuse background browsers. Slower than normal loading. Uses the same session as the sign-in window.
          {!s.browser.headless && ` Not available here: ${s.browser.detail}.`}
          {` Currently: ${s.effectiveBrowserMode === 'off' ? 'off' : s.effectiveBrowserMode === 'headless' ? 'background browser' : 'visible window'}.`}
        </p>
      </div>
    </div>
  );
}
