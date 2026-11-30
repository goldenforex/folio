import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Clock, Download, Loader2, RotateCcw, Trash2, XCircle, Ban } from 'lucide-react';
import { api, type DownloadItem } from '../api';
import { Empty, ErrorBox, Spinner, TopBar, useErrorToast, useToast } from '../components/ui';
import { timeAgo } from '../hooks';

const ICON = {
  queued: <Clock size={18} className="muted" />,
  running: <Loader2 size={18} className="spin" color="var(--accent)" />,
  done: <CheckCircle2 size={18} color="var(--good)" />,
  failed: <XCircle size={18} color="var(--bad)" />,
  cancelled: <Ban size={18} className="faint" />,
};

export default function Downloads() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const q = useQuery({ queryKey: ['downloads'], queryFn: () => api.get<{ items: DownloadItem[]; counts: Record<string, number> }>('/downloads'), refetchInterval: (query) => ((query.state.data?.counts.queued ?? 0) + (query.state.data?.counts.running ?? 0) > 0 ? 2000 : false) });
  const done = () => qc.invalidateQueries({ queryKey: ['downloads'] });
  const cancel = useMutation({ mutationFn: (b: Record<string, unknown>) => api.post<{ cancelled: number }>('/downloads/cancel', b), onSuccess: (r) => (toast(`Cancelled ${r.cancelled}`), done()), onError });
  const retry = useMutation({ mutationFn: () => api.post<{ retried: number }>('/downloads/retry', {}), onSuccess: (r) => (toast(`Retrying ${r.retried}`), done()), onError });
  const clear = useMutation({ mutationFn: () => api.del('/downloads/finished'), onSuccess: done, onError });

  if (q.isLoading) return <Spinner center />;
  if (q.error) return (<><TopBar title="Downloads" back /><ErrorBox error={q.error} /></>);
  const { items, counts } = q.data!;
  const active = counts.queued + counts.running;
  const total = active + counts.done;

  return (
    <>
      <TopBar title="Downloads" back>
        {counts.failed > 0 && <button className="icon-btn" onClick={() => retry.mutate()} aria-label="Retry failed" title="Retry failed"><RotateCcw /></button>}
        {active > 0 && <button className="btn sm" onClick={() => cancel.mutate({ all: true })}>Cancel all</button>}
        <button className="icon-btn" onClick={() => clear.mutate()} aria-label="Clear finished" title="Clear finished"><Trash2 /></button>
      </TopBar>
      {active > 0 && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="inline small" style={{ marginBottom: 8 }}>
            <span style={{ flex: 1 }}>{counts.running} downloading · {counts.queued} queued</span>
            <span className="faint">{counts.done}/{total}</span>
          </div>
          <div className="progress-bar"><div style={{ width: `${total ? (counts.done / total) * 100 : 0}%` }} /></div>
        </div>
      )}
      {!items.length ? (
        <Empty icon={<Download />} title="No downloads">Download chapters from a novel's page to read them offline. Downloads continue in the background and survive restarts.</Empty>
      ) : (
        <div className="list">
          {items.map((d) => (
            <div key={d.id} className="row">
              {ICON[d.status]}
              <div className="grow clickable" style={{ cursor: 'pointer' }} onClick={() => (d.status === 'done' ? nav(`/read/${d.chapterId}`) : nav(`/novel/${d.novelId}`))}>
                <div className="title">{d.chapterTitle}</div>
                <div className="sub wrap">{d.novelTitle} · {d.status}{d.attempts > 1 ? ` · attempt ${d.attempts}` : ''} · {timeAgo(d.updatedAt)}</div>
                {d.error && <div className="sub wrap" style={{ color: 'var(--bad)' }}>{d.error}</div>}
              </div>
              {(d.status === 'queued' || d.status === 'running') && (
                <button className="icon-btn" onClick={() => cancel.mutate({ chapterIds: [d.chapterId] })} aria-label="Cancel"><XCircle size={18} /></button>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
