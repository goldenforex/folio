import { useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock, LogIn, MonitorSmartphone } from 'lucide-react';
import { api, type AuthStatus } from '../api';
import { Spinner } from '../components/ui';

/** Shows the sign-in screen until the server says this browser may use Folio. */
export function AuthGate({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['auth'], queryFn: () => api.get<AuthStatus>('/auth/status'), staleTime: Infinity, retry: 2 });
  useEffect(() => {
    const onExpired = () => qc.invalidateQueries({ queryKey: ['auth'] });
    window.addEventListener('folio-auth-required', onExpired);
    return () => window.removeEventListener('folio-auth-required', onExpired);
  }, [qc]);
  if (q.isLoading) return <div className="center" style={{ minHeight: '100vh' }}><Spinner /></div>;
  if (q.error) return <div className="auth-screen"><div className="auth-card"><h1>Folio</h1><p className="muted">Cannot reach the Folio server. Check that it is running and try again.</p><button className="btn primary block" onClick={() => q.refetch()}>Try again</button></div></div>;
  const s = q.data!;
  if (s.authenticated) return <>{children}</>;
  if (!s.configured) return <NotSetUp />;
  return <Login onDone={() => qc.resetQueries()} />;
}

function Login({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.post('/auth/login', { password });
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="auth-screen">
      <form className="auth-card" onSubmit={submit}>
        <img src="/icon.svg" alt="" width={56} height={56} />
        <h1>Folio</h1>
        <p className="muted">Enter your password to open your library.</p>
        <label className="label" htmlFor="pw">Password</label>
        <input id="pw" className="input" type="password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        {error && <p className="auth-error">{error}</p>}
        <button className="btn primary block" disabled={!password || busy} style={{ marginTop: 14 }}>
          {busy ? <Spinner /> : <LogIn />} Sign in
        </button>
      </form>
    </div>
  );
}

function NotSetUp() {
  return (
    <div className="auth-screen">
      <div className="auth-card">
        <MonitorSmartphone size={44} color="var(--accent)" />
        <h1>Almost there</h1>
        <p className="muted" style={{ lineHeight: 1.55 }}>
          Folio does not have a password yet, so it only works on the computer it runs on. On that computer, open Folio and go to <strong>Settings &gt; Security</strong> to set one, then come back here and sign in.
        </p>
        <p className="faint small"><Lock size={12} style={{ verticalAlign: -1 }} /> Running Folio in Docker? Set the FOLIO_PASSWORD environment variable instead.</p>
        <button className="btn block" onClick={() => location.reload()}>I've set a password</button>
      </div>
    </div>
  );
}
