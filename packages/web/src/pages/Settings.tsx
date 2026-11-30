import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Download, HardDrive, History as HistoryIcon, Upload } from 'lucide-react';
import { api, type StorageInfo } from '../api';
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
      const buf = await f.arrayBuffer();
      const res = await fetch('/api/backup/restore', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buf });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message ?? 'Restore failed');
      return data as { sources: number; novels: number; chapters: number; bookmarks: number; errors: string[] };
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
            <Switch checked={s.updates.notify} onChange={(v) => { update({ updates: { notify: v } }); if (v && 'Notification' in window) Notification.requestPermission().catch(() => undefined); }} />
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
            <button className="btn sm" onClick={() => download('/api/backup')}><Download /> Back up</button>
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
