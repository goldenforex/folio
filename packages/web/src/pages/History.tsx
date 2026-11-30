import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { History as HistoryIcon, X } from 'lucide-react';
import { api, type HistoryEntry } from '../api';
import { Cover, Empty, ErrorBox, Spinner, TopBar } from '../components/ui';
import { formatDate, timeAgo } from '../hooks';

export default function History() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['history'], queryFn: () => api.get<HistoryEntry[]>('/history?limit=300') });
  const remove = useMutation({ mutationFn: (chapterId: number) => api.del(`/history?chapterId=${chapterId}`), onSuccess: () => qc.invalidateQueries({ queryKey: ['history'] }) });
  if (q.isLoading) return <Spinner center />;
  if (q.error) return <ErrorBox error={q.error} />;
  const groups = new Map<string, HistoryEntry[]>();
  for (const h of q.data!) groups.set(formatDate(h.readAt), [...(groups.get(formatDate(h.readAt)) ?? []), h]);
  return (
    <>
      <TopBar title="History" back />
      {!q.data!.length ? (
        <Empty icon={<HistoryIcon />} title="Nothing read yet">Chapters you open appear here, with your position in each.</Empty>
      ) : (
        [...groups.entries()].map(([day, items]) => (
          <section key={day} className="section">
            <div className="section-head"><h2 className="small muted" style={{ fontSize: 13.5 }}>{day}</h2></div>
            <div className="list">
              {items.map((h) => (
                <div key={h.chapterId} className="row clickable" onClick={() => nav(`/read/${h.chapterId}`)}>
                  <div className="thumb" onClick={(e) => (e.stopPropagation(), nav(`/novel/${h.novelId}`))}><Cover url={h.coverUrl} title="" /></div>
                  <div className="grow">
                    <div className="title">{h.novelTitle}</div>
                    <div className="sub">{h.chapterTitle} · {h.progress >= 1 ? 'finished' : `${Math.round(h.progress * 100)}%`} · {timeAgo(h.readAt)}</div>
                  </div>
                  <button className="icon-btn" onClick={(e) => (e.stopPropagation(), remove.mutate(h.chapterId))} aria-label="Remove from history"><X size={18} /></button>
                </div>
              ))}
            </div>
          </section>
        ))
      )}
    </>
  );
}
