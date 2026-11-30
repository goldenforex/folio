import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Settings } from './api';
import { useToast } from './components/ui';

export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function useSettings() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['settings'], queryFn: () => api.get<Settings>('/settings'), staleTime: 60_000 });
  const m = useMutation({
    mutationFn: (patch: Partial<{ [K in keyof Settings]: Partial<Settings[K]> }>) => api.patch<Settings>('/settings', patch),
    onSuccess: (s) => qc.setQueryData(['settings'], s),
  });
  return { settings: q.data, update: m.mutate, updateAsync: m.mutateAsync };
}

/** Subscribe to server events (downloads, updates, library changes) and keep queries fresh. */
export function useServerEvents() {
  const qc = useQueryClient();
  const toast = useToast();
  const { settings } = useSettings();
  const notifyRef = useRef(true);
  notifyRef.current = settings?.updates.notify ?? true;
  useEffect(() => {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout>;
    let timers: Record<string, ReturnType<typeof setTimeout>> = {};
    const soon = (key: string, fn: () => void, ms = 400) => {
      clearTimeout(timers[key]);
      timers[key] = setTimeout(fn, ms);
    };
    const connect = () => {
      es = new EventSource('/api/events');
      es.onmessage = (m) => {
        const e = JSON.parse(m.data);
        switch (e.type) {
          case 'download':
            soon('dl', () => {
              qc.invalidateQueries({ queryKey: ['downloads'] });
              qc.invalidateQueries({ queryKey: ['novel', e.novelId] });
            });
            if (e.status === 'failed') toast(`Download failed: ${e.error ?? 'unknown error'}`, 'error');
            break;
          case 'downloads-idle':
            qc.invalidateQueries({ queryKey: ['library'] });
            qc.invalidateQueries({ queryKey: ['storage'] });
            break;
          case 'update-progress':
            qc.setQueryData(['update-progress'], e);
            if (!e.running) {
              qc.invalidateQueries({ queryKey: ['updates'] });
              qc.invalidateQueries({ queryKey: ['home'] });
              qc.invalidateQueries({ queryKey: ['library'] });
            }
            break;
          case 'updates-found':
            if (notifyRef.current) {
              toast(`${e.count} new chapter${e.count > 1 ? 's' : ''}: ${e.title}`, 'success');
              if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
                new Notification('Folio: new chapters', { body: `${e.count} new in ${e.title}`, icon: '/icon.svg' });
              }
            }
            break;
          case 'library-changed':
            soon('lib', () => {
              qc.invalidateQueries({ queryKey: ['library'] });
              qc.invalidateQueries({ queryKey: ['home'] });
              if (e.novelId) qc.invalidateQueries({ queryKey: ['novel', e.novelId] });
            });
            break;
          case 'source-changed':
            soon('src', () => qc.invalidateQueries({ queryKey: ['sources'] }));
            break;
        }
      };
      es.onerror = () => {
        es?.close();
        retry = setTimeout(connect, 3000);
      };
    };
    connect();
    return () => {
      es?.close();
      clearTimeout(retry);
      Object.values(timers).forEach(clearTimeout);
      timers = {};
    };
  }, [qc, toast]);
}

export function timeAgo(iso?: string | null): string {
  if (!iso) return '';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function formatDate(iso?: string | null): string {
  return iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

export function download(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export const STATUS_LABEL: Record<string, string> = { reading: 'Reading', completed: 'Completed', paused: 'Paused', planned: 'Plan to read', dropped: 'Dropped' };
export const NOVEL_STATUS_LABEL: Record<string, string> = { ongoing: 'Ongoing', completed: 'Completed', hiatus: 'Hiatus', cancelled: 'Cancelled', unknown: 'Unknown status' };

export const FONT_STACKS: Record<string, { label: string; stack: string }> = {
  serif: { label: 'Serif', stack: "Charter, 'Bitstream Charter', 'Iowan Old Style', Georgia, Cambria, 'Times New Roman', serif" },
  book: { label: 'Book', stack: "'Palatino Linotype', Palatino, 'Book Antiqua', 'URW Palladio L', Georgia, serif" },
  sans: { label: 'Sans', stack: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif" },
  humanist: { label: 'Humanist', stack: "Seravek, 'Gill Sans Nova', Ubuntu, Calibri, 'DejaVu Sans', source-sans-pro, sans-serif" },
  mono: { label: 'Mono', stack: "ui-monospace, 'SF Mono', 'Cascadia Code', Menlo, Consolas, monospace" },
};
