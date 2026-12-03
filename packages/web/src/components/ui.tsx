import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, BookOpen, CheckCircle2, Info, KeyRound, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { ApiError, useImage, type Diagnostics } from '../api';

/* ------------------------------------------------------------------------------- toasts */

type Toast = { id: number; kind: 'info' | 'success' | 'error'; text: string };
const ToastCtx = createContext<(text: string, kind?: Toast['kind']) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 6500 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.kind === 'success' ? <CheckCircle2 /> : t.kind === 'error' ? <AlertTriangle /> : <Info />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export const useToast = () => useContext(ToastCtx);

/** Toast an error from any mutation in a consistent way. */
export function useErrorToast() {
  const toast = useToast();
  return useCallback((e: unknown) => toast(e instanceof Error ? e.message : String(e), 'error'), [toast]);
}

/* ------------------------------------------------------------------------------ dialogs */

type ConfirmOpts = { title: string; message?: string; confirm?: string; danger?: boolean };
const ConfirmCtx = createContext<(o: ConfirmOpts) => Promise<boolean>>(async () => false);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<(ConfirmOpts & { resolve: (v: boolean) => void }) | null>(null);
  const confirm = useCallback((o: ConfirmOpts) => new Promise<boolean>((resolve) => setState({ ...o, resolve })), []);
  const close = (v: boolean) => {
    state?.resolve(v);
    setState(null);
  };
  return (
    <ConfirmCtx.Provider value={confirm}>
      {children}
      {state && (
        <Sheet onClose={() => close(false)} title={state.title}>
          {state.message && <p className="muted" style={{ marginTop: 0, lineHeight: 1.5 }}>{state.message}</p>}
          <div className="inline" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
            <button className="btn" onClick={() => close(false)}>Cancel</button>
            <button className={`btn ${state.danger ? 'danger' : 'primary'}`} onClick={() => close(true)} autoFocus>
              {state.confirm ?? 'Confirm'}
            </button>
          </div>
        </Sheet>
      )}
    </ConfirmCtx.Provider>
  );
}

export const useConfirm = () => useContext(ConfirmCtx);

export function Sheet({ title, onClose, children, wide }: { title?: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <>
      <div className="backdrop" onClick={onClose} />
      <div className={`sheet ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true">
        <div className="grab" />
        {title && (
          <div className="inline" style={{ marginBottom: 6 }}>
            <h3 style={{ flex: 1, margin: '4px 0 8px' }}>{title}</h3>
            <button className="icon-btn" onClick={onClose} aria-label="Close">
              <X />
            </button>
          </div>
        )}
        {children}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------------------- basics */

export function Spinner({ center }: { center?: boolean }) {
  return center ? (
    <div className="center">
      <div className="spinner" />
    </div>
  ) : (
    <div className="spinner" />
  );
}

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <label className="switch" aria-label={label}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span />
    </label>
  );
}

export function TopBar({ title, children, back }: { title: ReactNode; children?: ReactNode; back?: boolean }) {
  const nav = useNavigate();
  return (
    <div className="topbar">
      {back && (
        <button className="icon-btn" onClick={() => (window.history.length > 1 ? nav(-1) : nav('/'))} aria-label="Back">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6" /></svg>
        </button>
      )}
      <h1>{title}</h1>
      {children && <div className="actions">{children}</div>}
    </div>
  );
}

export function Empty({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      {icon ?? <BookOpen />}
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function DiagnosticsView({ diagnostics, open }: { diagnostics?: Diagnostics | null; open?: boolean }) {
  if (!diagnostics?.steps?.length) return null;
  return (
    <details className="diag" open={open}>
      <summary>
        Extraction diagnostics · {diagnostics.steps.length} steps{diagnostics.durationMs !== undefined ? ` · ${diagnostics.durationMs} ms` : ''}
      </summary>
      <ol>
        {diagnostics.steps.map((s, i) => (
          <li key={i}>
            <span className={s.ok ? 'ok' : 'fail'}>{s.ok ? '✓' : '✗'}</span>
            <span>
              {s.field && <span className="faint">{s.field} · </span>}
              <span className="strategy">{s.strategy}</span> <span className="detail">— {s.detail}</span>
            </span>
          </li>
        ))}
      </ol>
      {diagnostics.warnings?.length > 0 && <p className="faint" style={{ marginBottom: 0 }}>Warnings: {diagnostics.warnings.join(' ')}</p>}
    </details>
  );
}

/** Errors the user can fix by signing in or passing a "verify you are human" check. */
const ACCESS_CODES = new Set(['CHALLENGE', 'BLOCKED', 'ACCESS_DENIED', 'BROWSER_UNAVAILABLE']);

function AccessLink({ sourceId, challenge }: { sourceId: string; challenge: boolean }) {
  const nav = useNavigate();
  return (
    <button className="btn sm primary" onClick={() => nav(`/extensions/${encodeURIComponent(sourceId)}?tab=access`)}>
      <KeyRound size={16} /> {challenge ? 'Pass the check yourself' : 'Sign in'}
    </button>
  );
}

export function ErrorBox({ error, action, title }: { error: unknown; action?: ReactNode; title?: string }) {
  if (!error) return null;
  const e = error as ApiError & { code?: string; diagnostics?: Diagnostics; sourceId?: string };
  return (
    <div className="error-box">
      <div className="head">
        <AlertTriangle />
        <div style={{ flex: 1, minWidth: 0 }}>
          {e.code && <div className="code">{e.code}</div>}
          <div className="msg">
            {title && <strong>{title}: </strong>}
            {e.message ?? String(error)}
          </div>
        </div>
      </div>
      <DiagnosticsView diagnostics={e.diagnostics} />
      {(action || (e.sourceId && ACCESS_CODES.has(e.code ?? ''))) && (
        <div className="inline" style={{ marginTop: 12 }}>
          {e.sourceId && ACCESS_CODES.has(e.code ?? '') && <AccessLink sourceId={e.sourceId} challenge={e.code === 'CHALLENGE' || e.code === 'BLOCKED'} />}
          {action}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------------ covers */

export function Cover({ url, title, referer, children }: { url?: string | null; title: string; referer?: string | null; children?: ReactNode }) {
  const [failed, setFailed] = useState(false);
  const resolved = useImage(url, referer);
  const src = failed ? undefined : resolved;
  return (
    <div className="cover">
      {src ? <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} /> : <div className="placeholder">{title}</div>}
      {children}
    </div>
  );
}

export function CoverCard({ title, coverUrl, sub, onClick, unread, downloaded, inLibrary, progress, referer }: {
  title: string;
  coverUrl?: string | null;
  sub?: ReactNode;
  onClick: () => void;
  unread?: number;
  downloaded?: number;
  inLibrary?: boolean;
  progress?: number;
  referer?: string | null;
}) {
  return (
    <div className="cover-card" onClick={onClick} role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && onClick()}>
      <Cover url={coverUrl} title={title} referer={referer}>
        <div className="badges">
          <span>{unread ? <span className="badge">{unread}</span> : null}</span>
          <span style={{ display: 'flex', gap: 4 }}>
            {downloaded ? <span className="badge dl">{downloaded}</span> : null}
            {inLibrary ? <span className="badge lib">In library</span> : null}
          </span>
        </div>
        {progress !== undefined && progress > 0 && (
          <div className="progress">
            <div style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
        )}
      </Cover>
      <div className="cover-title">{title}</div>
      {sub && <div className="cover-sub">{sub}</div>}
    </div>
  );
}

export function useOnScreen<T extends Element>(cb: () => void, enabled: boolean) {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    if (!enabled || !ref.current) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && cb(), { rootMargin: '400px' });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [cb, enabled]);
  return ref;
}
