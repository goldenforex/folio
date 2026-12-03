import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Copy, Download, HardDrive, History as HistoryIcon, KeyRound, LogOut, Smartphone, Upload } from 'lucide-react';
import { api, type AuthStatus, type StorageInfo } from '../api';
import { platform } from '../platform';
import { Spinner, Switch, TopBar, useConfirm, useErrorToast, useToast } from '../components/ui';
import { bytes, download, FONT_STACKS, timeAgo, useSettings } from '../hooks';

function Row({ title, sub, children }: { title: string; sub?: string; children: React.ReactNode }) {
  return (
    <div className="row">
      <div className="grow">
        <div className="title" style={{ whiteSpace: 'normal' }}>{title}</div>
        {sub && <div className="sub wrap">{sub}</div>}
      </div>
      {children}
    </div>
  );
}

function Num({ value, onChange, min, max, step = 1, width = 90 }: { value: number; onChange: (v: number) => void; min: number; max: number; step?: number; width?: number }) {
  return <input className="input" type="number" style={{ width }} value={value} min={min} max={max} step={step} onChange={(e) => e.target.value !== '' && onChange(Number(e.target.value))} />;
}

function SecuritySection() {
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const confirm = useConfirm();
  const status = useQuery({ queryKey: ['auth'], queryFn: () => api.get<AuthStatus>('/auth/status'), staleTime: 30_000 });
  const sessions = useQuery({ queryKey: ['auth-sessions'], queryFn: () => api.get<Array<{ createdAt: string; lastUsedAt: string; userAgent: string | null; ip: string | null }>>('/auth/sessions'), enabled: !!status.data?.configured });
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const save = useMutation({
    mutationFn: () => api.post('/auth/password', { current, password: next }),
    onSuccess: () => {
      toast(status.data?.configured ? 'Password changed. Other devices were signed out.' : 'Password set. You can now sign in from your phone.', 'success');
      setCurrent('');
      setNext('');
      setAgain('');
      qc.invalidateQueries({ queryKey: ['auth'] });
      qc.invalidateQueries({ queryKey: ['auth-sessions'] });
    },
    onError,
  });
  const logout = useMutation({ mutationFn: () => api.post('/auth/logout', {}), onSuccess: () => location.reload() });
  const logoutAll = useMutation({ mutationFn: () => api.post<{ signedOut: number }>('/auth/logout-all', {}), onSuccess: (r) => (toast(`Signed out ${r.signedOut} other device(s)`), qc.invalidateQueries({ queryKey: ['auth-sessions'] })), onError });
  const st = status.data;
  if (!st) return null;
  const mismatch = next && again && next !== again;
  return (
    <section className="section">
      <div className="section-head"><h2>Security and devices</h2></div>
      <div className="list">
        <div className="row" style={{ display: 'block' }}>
          <div className="title"><Smartphone size={16} style={{ verticalAlign: -3 }} /> Open Folio on your phone</div>
          {!st.networkAccess ? (
            <div className="sub wrap">Folio is only listening on this computer. Start it with network access (the desktop shortcut does this, or run <span className="mono">npm run serve:lan</span>), then open the address shown here on your phone.</div>
          ) : !st.configured ? (
            <div className="sub wrap">Set a password below first. Other devices cannot use Folio until you do.</div>
          ) : (
            <>
              <div className="sub wrap" style={{ marginBottom: 8 }}>On the same Wi-Fi, open one of these addresses in Safari, sign in, then use Share &gt; Add to Home Screen for an app icon.</div>
              {!st.addresses.length && <div className="sub wrap">Use this server's address and port, for example <span className="mono">http://my-server:4300/</span>.</div>}
              {st.addresses.map((a) => (
                <div key={a} className="inline" style={{ marginBottom: 6 }}>
                  <span className="mono">{a}</span>
                  <button className="btn sm ghost" onClick={() => navigator.clipboard?.writeText(a).then(() => toast('Copied'))}><Copy /> Copy</button>
                </div>
              ))}
              <div className="hint">Away from home: install Tailscale on this computer and your phone, then use this computer's Tailscale address. See the README.</div>
            </>
          )}
        </div>
        <form className="row" style={{ display: 'block' }} onSubmit={(e) => (e.preventDefault(), save.mutate())}>
          <div className="title" style={{ marginBottom: 8 }}><KeyRound size={16} style={{ verticalAlign: -3 }} /> {st.configured ? 'Change password' : 'Set a password'}</div>
          {st.configured && <input className="input" type="password" placeholder="Current password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} style={{ marginBottom: 8 }} />}
          <input className="input" type="password" placeholder="New password (at least 8 characters)" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} style={{ marginBottom: 8 }} />
          <input className="input" type="password" placeholder="Repeat the new password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
          {mismatch && <div className="hint" style={{ color: 'var(--bad)' }}>The passwords do not match.</div>}
          <button className="btn primary" style={{ marginTop: 10 }} disabled={next.length < 8 || next !== again || (st.configured && !current) || save.isPending}>{st.configured ? 'Change password' : 'Set password'}</button>
        </form>
        {st.configured && (
          <>
            <div className="row">
              <div className="grow">
                <div className="title">Signed-in devices</div>
                <div className="sub wrap" style={{ whiteSpace: 'pre-line' }}>{sessions.data ? sessions.data.map((x) => `${(x.userAgent ?? 'Unknown').replace(/^Mozilla\/5\.0 \(([^)]*)\).*$/, '$1').slice(0, 40)} · ${timeAgo(x.lastUsedAt)}`).join('\n') : '…'}</div>
              </div>
              <button className="btn sm" onClick={async () => (await confirm({ title: 'Sign out other devices?', message: 'Every other browser will have to sign in again.', confirm: 'Sign out' })) && logoutAll.mutate()}>Sign out others</button>
            </div>
            <div className="row">
              <div className="grow"><div className="title">Sign out of this browser</div></div>
              <button className="btn sm" onClick={() => logout.mutate()}><LogOut /> Sign out</button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

export default function Settings() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const confirm = useConfirm();
  const { settings: s, update } = useSettings();
  const [host, setHost] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const storage = useQuery({ queryKey: ['storage'], queryFn: () => api.get<StorageInfo>('/storage') });
  const clearCache = useMutation({
    mutationFn: () => api.del<{ chapters: number; http: number; images: number }>('/cache'),
    onSuccess: (r) => {
      toast(`Cleared ${r.chapters} cached chapters, ${r.http} pages and ${r.images} images`, 'success');
      qc.invalidateQueries({ queryKey: ['storage'] });
    },
    onError,
  });
  const restore = useMutation({
    mutationFn: async (f: File) => {
      const buf = new Uint8Array(await f.arrayBuffer());
      return api.upload<{ sources: number; novels: number; chapters: number; bookmarks: number; errors: string[] }>('/backup/restore', buf);
    },
    onSuccess: (r) => {
      toast(`Restored ${r.novels} novels, ${r.chapters} chapters, ${r.bookmarks} bookmarks, ${r.sources} sources${r.errors.length ? ` (${r.errors.length} errors)` : ''}`, r.errors.length ? 'error' : 'success');
      qc.invalidateQueries();
    },
    onError,
  });
  const clearHistory = useMutation({ mutationFn: () => api.del('/history?all=1'), onSuccess: () => (toast('History cleared'), qc.invalidateQueries()) });

  if (!s) return <Spinner center />;
  const st = storage.data;

  return (
    <>
      <TopBar title="Settings" />
      <SecuritySection />

      <section className="section">
        <div className="section-head"><h2>Appearance</h2></div>
        <div className="list">
          <Row title="App theme">
            <select className="select" style={{ width: 140 }} value={s.app.theme} onChange={(e) => update({ app: { theme: e.target.value as any } })}>
              <option value="system">System</option>
              <option value="dark">Dark</option>
              <option value="light">Light</option>
            </select>
          </Row>
          <Row title="Reader theme" sub="Also adjustable from inside the reader.">
            <select className="select" style={{ width: 140 }} value={s.reader.theme} onChange={(e) => update({ reader: { theme: e.target.value as any } })}>
              <option value="light">Light</option>
              <option value="sepia">Sepia</option>
              <option value="dark">Dark</option>
              <option value="black">Black (OLED)</option>
            </select>
          </Row>
          <Row title="Reader font">
            <select className="select" style={{ width: 140 }} value={s.reader.fontFamily} onChange={(e) => update({ reader: { fontFamily: e.target.value } })}>
              {Object.entries(FONT_STACKS).map(([k, f]) => <option key={k} value={k}>{f.label}</option>)}
            </select>
          </Row>
          <Row title="Text size"><Num value={s.reader.fontSize} min={12} max={40} onChange={(v) => update({ reader: { fontSize: v } })} /></Row>
          <Row title="Show unread badges in the library"><Switch checked={s.library.showUnreadBadge} onChange={(v) => update({ library: { showUnreadBadge: v } })} /></Row>
        </div>
      </section>

      <section className="section">
        <div className="section-head"><h2>Updates</h2></div>
        <div className="list">
          <Row title="Check for new chapters every" sub={s.updates.lastRunAt ? `Last check ${timeAgo(s.updates.lastRunAt)}` : 'Never checked'}>
            <select className="select" style={{ width: 150 }} value={s.updates.intervalHours} onChange={(e) => update({ updates: { intervalHours: Number(e.target.value) } })}>
              <option value={0}>Manually only</option>
              <option value={1}>1 hour</option>
              <option value={6}>6 hours</option>
              <option value={12}>12 hours</option>
              <option value={24}>Day</option>
              <option value={168}>Week</option>
            </select>
          </Row>
          <Row title="Download new chapters automatically"><Switch checked={s.updates.autoDownload} onChange={(v) => update({ updates: { autoDownload: v } })} /></Row>
          <Row title="Notify me about new chapters" sub="Shows a notification when Folio is open in the background (browser permission needed).">
            <Switch checked={s.updates.notify} onChange={(v) => { update({ updates: { notify: v } }); if (v) platform().requestNotifications?.().catch(() => false); }} />
          </Row>
          <Row title="Sources checked in parallel" sub="Novels of one source are always checked one after another."><Num value={s.updates.concurrency} min={1} max={4} onChange={(v) => update({ updates: { concurrency: v } })} /></Row>
        </div>
      </section>

      <section className="section">
        <div className="section-head"><h2>Downloads and storage</h2></div>
        <div className="list">
          <div className="row clickable" onClick={() => nav('/downloads')}>
            <Download size={18} className="muted" />
            <div className="grow"><div className="title">Download manager</div><div className="sub">Queue, progress, failures</div></div>
            <ChevronRight size={18} className="faint" />
          </div>
          <Row title="Parallel downloads"><Num value={s.downloads.concurrency} min={1} max={4} onChange={(v) => update({ downloads: { concurrency: v } })} /></Row>
          <Row title="Retries for failed downloads"><Num value={s.downloads.retries} min={0} max={10} onChange={(v) => update({ downloads: { retries: v } })} /></Row>
          <Row title="Chapters kept in the reading cache" sub="Chapters you open without downloading are cached for offline re-reading; the oldest are removed first.">
            <Num value={s.cache.maxCachedChapters} min={20} max={100000} step={50} width={110} onChange={(v) => update({ cache: { maxCachedChapters: v } })} />
          </Row>
          <div className="row">
            <HardDrive size={18} className="muted" />
            <div className="grow">
              <div className="title">Storage used</div>
              <div className="sub wrap">
                {st ? `Downloads ${bytes(st.downloads.bytes)} (${st.downloads.chapters} chapters) · Cache ${bytes(st.cache.bytes + st.httpCacheBytes + st.imageBytes)}` : '…'}
              </div>
            </div>
            <button className="btn sm" onClick={() => clearCache.mutate()} disabled={clearCache.isPending}>Clear cache</button>
          </div>
          {st && st.byNovel.length > 0 && st.byNovel.slice(0, 8).map((n) => (
            <div key={n.novelId} className="row clickable" onClick={() => nav(`/novel/${n.novelId}`)}>
              <div className="grow"><div className="title">{n.title}</div><div className="sub">{n.chapters} chapters downloaded</div></div>
              <span className="small muted">{bytes(n.bytes)}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="section">
        <div className="section-head"><h2>Network and privacy</h2></div>
        <div className="list">
          <Row title="Respect robots.txt" sub="Skip pages a site asks automated readers not to fetch. Turn off only for sites you have permission to use.">
            <Switch checked={s.network.respectRobots} onChange={(v) => update({ network: { respectRobots: v } })} />
          </Row>
          <Row title="Requests per second per site" sub="Default speed limit; a source can set a slower one."><Num value={s.network.requestsPerSecond} min={0.05} max={10} step={0.25} onChange={(v) => update({ network: { requestsPerSecond: v } })} /></Row>
          <Row title="Request timeout (seconds)"><Num value={s.network.timeoutSeconds} min={3} max={120} onChange={(v) => update({ network: { timeoutSeconds: v } })} /></Row>
          <Row title="Reuse fetched pages for (minutes)" sub="Pages are revalidated with conditional requests after this."><Num value={s.network.cacheTtlMinutes} min={0} max={10080} onChange={(v) => update({ network: { cacheTtlMinutes: v } })} /></Row>
          <div className="row" style={{ display: 'block' }}>
            <div className="title">Allowed private hosts</div>
            <div className="sub wrap" style={{ marginBottom: 10 }}>
              Requests to localhost and private networks are blocked to protect your devices. Allow specific <span className="mono">host:port</span> entries for servers you run yourself (the test site uses 127.0.0.1:4100).
            </div>
            <div className="tags" style={{ marginBottom: 10 }}>
              {s.network.allowedPrivateHosts.map((h) => (
                <span key={h} className="tag">
                  {h}
                  <button className="icon-btn" style={{ width: 22, height: 22 }} aria-label={`Remove ${h}`} onClick={() => update({ network: { allowedPrivateHosts: s.network.allowedPrivateHosts.filter((x) => x !== h) } })}>×</button>
                </span>
              ))}
            </div>
            <form className="inline" style={{ flexWrap: 'nowrap' }} onSubmit={(e) => { e.preventDefault(); if (host.trim()) { update({ network: { allowedPrivateHosts: [...s.network.allowedPrivateHosts, host.trim()] } }); setHost(''); } }}>
              <input className="input" placeholder="192.168.1.20:8080" value={host} onChange={(e) => setHost(e.target.value)} />
              <button className="btn" disabled={!host.trim()}>Allow</button>
            </form>
          </div>
        </div>
      </section>

      <section className="section">
        <div className="section-head"><h2>Backup</h2></div>
        <div className="list">
          <Row title="Create backup" sub="Library, categories, chapter lists, reading positions, bookmarks, history, sources and settings.">
            <button className="btn sm" onClick={() => download('/backup')}><Download /> Back up</button>
          </Row>
          <Row title="Restore backup" sub="Merges into your current data; nothing is deleted.">
            <button className="btn sm" onClick={() => file.current?.click()} disabled={restore.isPending}>{restore.isPending ? <Spinner /> : <Upload />} Restore</button>
          </Row>
          <input ref={file} type="file" accept=".gz,.json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) restore.mutate(f); e.target.value = ''; }} />
        </div>
      </section>

      <section className="section">
        <div className="section-head"><h2>History</h2></div>
        <div className="list">
          <div className="row clickable" onClick={() => nav('/history')}>
            <HistoryIcon size={18} className="muted" />
            <div className="grow"><div className="title">Reading history</div></div>
            <ChevronRight size={18} className="faint" />
          </div>
          <Row title="Clear reading history" sub="Read markers and positions are kept.">
            <button className="btn sm danger" onClick={async () => (await confirm({ title: 'Clear reading history?', confirm: 'Clear', danger: true })) && clearHistory.mutate()}>Clear</button>
          </Row>
        </div>
      </section>

      <p className="small faint" style={{ textAlign: 'center', margin: '28px 0 8px' }}>
        Folio 0.1 · local-first light novel reader. Read only content you are allowed to access; Folio never bypasses logins, paywalls or CAPTCHAs.
      </p>
    </>
  );
}
