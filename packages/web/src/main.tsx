import { StrictMode, lazy, Suspense, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { Bell, Compass, Home as HomeIcon, Library as LibraryIcon, Puzzle, Settings as SettingsIcon } from 'lucide-react';
import { api, ApiError } from './api';
import { platform } from './platform';
import { ConfirmProvider, Spinner, ToastProvider } from './components/ui';
import { useServerEvents, useSettings } from './hooks';
import Home from './pages/Home';
import Library from './pages/Library';
import Discover from './pages/Discover';
import Updates from './pages/Updates';
import Extensions from './pages/Extensions';
import NovelPage from './pages/Novel';
import Settings from './pages/Settings';
import './styles.css';

const Reader = lazy(() => import('./pages/Reader'));
const SourceDetail = lazy(() => import('./pages/SourceDetail'));
const SourceCreator = lazy(() => import('./pages/SourceCreator'));
const Downloads = lazy(() => import('./pages/Downloads'));
const History = lazy(() => import('./pages/History'));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (n, e) => !(e instanceof ApiError && e.status >= 400 && e.status < 500) && n < 1,
      refetchOnWindowFocus: false,
      staleTime: 15_000,
    },
  },
});

function Nav() {
  const { data } = useQuery({ queryKey: ['updates', 'count'], queryFn: () => api.get<{ unseen: number }>('/updates?limit=1'), refetchInterval: 60_000 });
  const items = [
    { to: '/', label: 'Home', icon: HomeIcon, end: true },
    { to: '/discover', label: 'Discover', icon: Compass },
    { to: '/library', label: 'Library', icon: LibraryIcon },
    { to: '/updates', label: 'Updates', icon: Bell, badge: data?.unseen },
    { to: '/extensions', label: 'Extensions', icon: Puzzle },
    { to: '/settings', label: 'Settings', icon: SettingsIcon },
  ];
  return (
    <nav className="nav" aria-label="Main">
      <div className="brand">
        <img src="/icon.svg" alt="Folio" />
      </div>
      {items.map((i) => (
        <NavLink key={i.to} to={i.to} end={i.end} className={({ isActive }) => (isActive ? 'active' : '')}>
          <span className="nav-pill">
            <i.icon />
          </span>
          {i.label}
          {i.badge ? <span className="nav-badge">{i.badge > 99 ? '99+' : i.badge}</span> : null}
        </NavLink>
      ))}
    </nav>
  );
}

function Shell() {
  useServerEvents();
  const { settings } = useSettings();
  const loc = useLocation();
  const reading = loc.pathname.startsWith('/read/');
  useEffect(() => {
    const t = settings?.app.theme ?? 'system';
    if (t === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', t);
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      if (reading) return; // the reader sets the status bar for its own theme
      platform().setStatusBarDark?.(t === 'dark' || (t === 'system' && mq.matches));
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [settings?.app.theme, reading]);
  useEffect(() => {
    if (!reading) window.scrollTo(0, 0);
  }, [loc.pathname, reading]);
  if (reading) {
    return (
      <Suspense fallback={<Spinner center />}>
        <Routes>
          <Route path="/read/:chapterId" element={<Reader />} />
        </Routes>
      </Suspense>
    );
  }
  return (
    <div className="shell">
      <Nav />
      <main className="main">
        <Suspense fallback={<Spinner center />}>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/discover" element={<Discover />} />
            <Route path="/discover/add" element={<SourceCreator />} />
            <Route path="/library" element={<Library />} />
            <Route path="/updates" element={<Updates />} />
            <Route path="/extensions" element={<Extensions />} />
            <Route path="/extensions/:id" element={<SourceDetail />} />
            <Route path="/novel/:id" element={<NovelPage />} />
            <Route path="/downloads" element={<Downloads />} />
            <Route path="/history" element={<History />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="*" element={<div className="empty"><h3>Page not found</h3></div>} />
          </Routes>
        </Suspense>
      </main>
    </div>
  );
}

async function boot() {
  const root = createRoot(document.getElementById('root')!);
  if (import.meta.env.VITE_FOLIO_PLATFORM === 'ios') {
    root.render(<div className="center" style={{ minHeight: '100vh' }}><div className="spinner" /></div>);
    try {
      const { installIosPlatform } = await import('./ios');
      await installIosPlatform();
    } catch (e) {
      root.render(<div className="empty"><h3>Folio could not start</h3><p>{String((e as Error)?.message ?? e)}</p></div>);
      return;
    }
  }
  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <ConfirmProvider>
            <BrowserRouter>
              <Shell />
            </BrowserRouter>
          </ConfirmProvider>
        </ToastProvider>
      </QueryClientProvider>
    </StrictMode>
  );
}

void boot();
