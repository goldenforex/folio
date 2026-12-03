import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft, Bookmark, BookmarkCheck, ChevronLeft, ChevronRight, EyeOff, ExternalLink, List, Maximize, Minimize, Pause, Play, RefreshCw, Square, Type, Volume2, X, Trash2,
} from 'lucide-react';
import { api, type NovelDetail, type ReaderData, type ReaderSettings } from '../api';
import { platform } from '../platform';
import { ErrorBox, Sheet, Spinner, Switch, useErrorToast, useToast } from '../components/ui';
import { FONT_STACKS, useSettings } from '../hooks';

const TOP_OFFSET = 72;

function prepareHtml(html: string): string {
  // Content is already sanitised by the extraction engine. Images are routed through the local
  // cache after rendering (see the effect below), so remote hosts are never contacted directly.
  return html.replace(/<img src="([^"]+)"/g, '<img data-folio-src="$1"');
}

/** Page mode: the scroller is one column wide, so a page is a column plus the gap after it. */
function pageStep(el: HTMLElement): number {
  const cols = el.firstElementChild as HTMLElement | null;
  const gap = cols ? parseFloat(getComputedStyle(cols).columnGap) || 0 : 0;
  return el.clientWidth + gap;
}

const canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window;
/** Set when read-aloud reaches the end of a chapter, so the next chapter continues reading. */
let continueSpeaking = false;

/** Top-level blocks of the chapter body: the units used for positions and bookmarks. */
function blocksOf(body: HTMLElement | null): HTMLElement[] {
  return body ? (Array.from(body.children) as HTMLElement[]) : [];
}

export default function Reader() {
  const chapterId = Number(useParams().chapterId);
  const [params] = useSearchParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const onError = useErrorToast();
  const { settings, update } = useSettings();
  const [local, setLocal] = useState<ReaderSettings | null>(null);
  const rs: ReaderSettings | undefined = local ?? settings?.reader;
  const [chrome, setChrome] = useState(true);
  const [distraction, setDistraction] = useState(false);
  const [panel, setPanel] = useState<null | 'settings' | 'toc' | 'bookmarks'>(null);
  const [progress, setProgress] = useState(0);
  const [fullscreen, setFullscreen] = useState(!!document.fullscreenElement);
  const articleRef = useRef<HTMLElement>(null); // the chapter body container
  const restoredFor = useRef<number | null>(null);
  const lastSent = useRef<{ progress: number; paragraph: number; offset: number; completed: boolean } | null>(null);
  const pending = useRef<{ progress: number; paragraph: number; offset: number; completed: boolean } | null>(null);
  const lastY = useRef(0);
  const pagesRef = useRef<HTMLDivElement>(null);
  const paged = rs?.pageMode === 'pages';
  const [tts, setTts] = useState<'off' | 'playing' | 'paused'>('off');
  const ttsState = useRef<'off' | 'playing' | 'paused'>('off');
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);

  const q = useQuery({ queryKey: ['read', chapterId], queryFn: () => api.get<ReaderData>(`/chapters/${chapterId}/read`), staleTime: 5 * 60_000 });
  const data = q.data;
  const novelQ = useQuery({ queryKey: ['novel', data?.novel.id], queryFn: () => api.get<NovelDetail>(`/novels/${data!.novel.id}`), enabled: !!data && (panel === 'toc' || panel === 'bookmarks') });

  // ---------------------------------------------------------------- progress saving
  const flush = useCallback((beacon = false) => {
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    lastSent.current = p;
    const url = `/api/chapters/${chapterId}/progress`;
    const body = JSON.stringify(p);
    if (platform().kind !== 'web') void api.post(`/chapters/${chapterId}/progress`, p).catch(() => undefined);
    else if (beacon && navigator.sendBeacon) navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }));
    else fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => undefined);
  }, [chapterId]);

  useEffect(() => {
    const t = setInterval(() => flush(), 2000);
    const onHide = () => document.visibilityState === 'hidden' && flush(true);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', () => flush(true));
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onHide);
      flush(true);
      qc.invalidateQueries({ queryKey: ['novel'] });
      qc.invalidateQueries({ queryKey: ['home'] });
      qc.invalidateQueries({ queryKey: ['library'] });
    };
  }, [flush, qc]);

  // Scroll mode moves the window vertically; page mode moves the page container sideways.
  const position = useCallback(() => {
    const el = pagesRef.current;
    if (paged && el) return { pos: el.scrollLeft, max: el.scrollWidth - el.clientWidth, page: pageStep(el) };
    return { pos: window.scrollY, max: document.documentElement.scrollHeight - window.innerHeight, page: window.innerHeight };
  }, [paged]);
  const moveTo = useCallback((v: number, smooth = false) => {
    const el = pagesRef.current;
    if (paged && el) el.scrollTo({ left: Math.round(v / pageStep(el)) * pageStep(el), behavior: smooth ? 'smooth' : 'auto' });
    else window.scrollTo({ top: v, behavior: smooth ? 'smooth' : 'auto' });
  }, [paged]);
  /** Index of the first block visible on screen (and how far it is scrolled past, in scroll mode). */
  const visibleBlock = useCallback((): { paragraph: number; offset: number } => {
    const blocks = blocksOf(articleRef.current);
    if (paged) {
      const w = pagesRef.current?.clientWidth ?? window.innerWidth;
      const left = pagesRef.current?.getBoundingClientRect().left ?? 0;
      for (let i = 0; i < blocks.length; i++) {
        for (const r of Array.from(blocks[i].getClientRects())) if (r.right - left > 1 && r.left - left < w - 1) return { paragraph: i, offset: 0 };
      }
      return { paragraph: Math.max(0, blocks.length - 1), offset: 0 };
    }
    for (let i = 0; i < blocks.length; i++) {
      const r = blocks[i].getBoundingClientRect();
      if (r.bottom > TOP_OFFSET) return { paragraph: i, offset: r.height > 0 ? Math.min(1, Math.max(0, (TOP_OFFSET - r.top) / r.height)) : 0 };
    }
    return { paragraph: 0, offset: 0 };
  }, [paged]);
  /** Bring block i into view (page mode: turn to its page). */
  const showBlock = useCallback((i: number, offset = 0, smooth = false) => {
    const el = blocksOf(articleRef.current)[i];
    if (!el) return;
    const pages = pagesRef.current;
    if (paged && pages) {
      const rect = el.getClientRects()[0] ?? el.getBoundingClientRect();
      moveTo(pages.scrollLeft + rect.left - pages.getBoundingClientRect().left + 1, smooth);
    } else {
      const r = el.getBoundingClientRect();
      moveTo(Math.max(0, r.top + window.scrollY - TOP_OFFSET + offset * r.height), smooth);
    }
  }, [paged, moveTo]);

  const measure = useCallback(() => {
    const { pos, max } = position();
    const p = max <= 1 ? 1 : Math.min(1, Math.max(0, pos / max));
    setProgress(p);
    const { paragraph, offset } = visibleBlock();
    const completed = p >= 0.98;
    const prev = lastSent.current;
    if (!prev || Math.abs(prev.progress - p) > 0.01 || prev.paragraph !== paragraph || (completed && !prev.completed)) {
      pending.current = { progress: p, paragraph, offset, completed };
      if (completed && !prev?.completed) flush();
    }
    if (rs?.prefetchNext && data?.next && p > 0.6) qc.prefetchQuery({ queryKey: ['read', data.next.id], queryFn: () => api.get<ReaderData>(`/chapters/${data.next!.id}/read`), staleTime: 5 * 60_000 });
  }, [data, flush, qc, rs?.prefetchNext, position, visibleBlock]);

  useEffect(() => {
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        measure();
        const y = window.scrollY;
        if (y > lastY.current + 30 && y > 120) setChrome(false);
        lastY.current = y;
      });
    };
    const onPagesScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    // a resize reflows the pages: stay on the paragraph being read
    let keep: { paragraph: number; offset: number } | null = null;
    let resizeTimer: ReturnType<typeof setTimeout>;
    const onResize = () => {
      keep ??= visibleBlock();
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (keep) showBlock(keep.paragraph, keep.offset);
        keep = null;
        measure();
      }, 150);
    };
    const pages = pagesRef.current;
    if (paged && pages) pages.addEventListener('scroll', onPagesScroll, { passive: true });
    else window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('scroll', onScroll);
      pages?.removeEventListener('scroll', onPagesScroll);
      window.removeEventListener('resize', onResize);
      cancelAnimationFrame(raf);
      clearTimeout(resizeTimer);
    };
  }, [measure, paged, visibleBlock, showBlock, data]);

  // ---------------------------------------------------------------- restore position
  useLayoutEffect(() => {
    if (!data || restoredFor.current === chapterId || !articleRef.current) return;
    restoredFor.current = chapterId;
    lastSent.current = null;
    const blocks = blocksOf(articleRef.current);
    const fromBookmark = params.get('p');
    const target = fromBookmark !== null ? { paragraph: Number(fromBookmark), offset: 0 } : data.chapter.read && data.chapter.progress >= 1 ? null : data.anchor;
    if (target && blocks[target.paragraph]) {
      showBlock(target.paragraph, target.offset);
      setChrome(false);
    } else {
      moveTo(0);
      window.scrollTo(0, 0);
      setChrome(true);
    }
    lastY.current = window.scrollY;
    requestAnimationFrame(measure);
  }, [data, chapterId, params, measure, showBlock, moveTo]);

  // switching between scroll and page mode keeps the current paragraph
  const modeRef = useRef(paged);
  useLayoutEffect(() => {
    if (modeRef.current === paged || !data) return;
    modeRef.current = paged;
    const p = lastSent.current?.paragraph ?? pending.current?.paragraph ?? 0;
    requestAnimationFrame(() => showBlock(p));
  }, [paged, data, showBlock]);

  // ---------------------------------------------------------------- settings
  const saveSettings = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const setRs = (patch: Partial<ReaderSettings>) => {
    const next = { ...(rs as ReaderSettings), ...patch };
    setLocal(next);
    clearTimeout(saveSettings.current);
    saveSettings.current = setTimeout(() => update({ reader: next }), 500);
  };

  // ---------------------------------------------------------------- navigation
  const go = useCallback((id?: number | null) => {
    if (!id) return;
    flush();
    restoredFor.current = null;
    nav(`/read/${id}`, { replace: true });
  }, [flush, nav]);

  const turn = useCallback((dir: 1 | -1) => {
    const { pos, max, page } = position();
    if (dir > 0 && pos >= max - 2) return void (data?.next && go(data.next.id));
    if (dir < 0 && pos <= 1) return void (data?.prev && go(data.prev.id));
    moveTo(pos + dir * page, !paged);
  }, [position, moveTo, data, go, paged]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea, select')) return;
      if (paged && (e.key === 'ArrowRight' || e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey))) (e.preventDefault(), turn(1));
      else if (paged && (e.key === 'ArrowLeft' || e.key === 'PageUp' || (e.key === ' ' && e.shiftKey))) (e.preventDefault(), turn(-1));
      else if (e.key === 'ArrowRight' && data?.next) go(data.next.id);
      else if (e.key === 'ArrowLeft' && data?.prev) go(data.prev.id);
      else if (e.key === 'f') toggleFullscreen();
      else if (e.key === 'd') setDistraction((d) => !d);
      else if (e.key === 'Escape') setPanel(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [data, go, paged, turn]);

  // ---------------------------------------------------------------- read aloud
  useEffect(() => {
    if (!canSpeak) return;
    const load = () => setVoices(speechSynthesis.getVoices());
    load();
    speechSynthesis.addEventListener('voiceschanged', load);
    return () => speechSynthesis.removeEventListener('voiceschanged', load);
  }, []);
  const setTtsState = (s: 'off' | 'playing' | 'paused') => {
    ttsState.current = s;
    setTts(s);
  };
  const stopSpeaking = useCallback(() => {
    if (!canSpeak) return;
    setTtsState('off');
    speechSynthesis.cancel();
    blocksOf(articleRef.current).forEach((b) => b.classList.remove('speaking'));
  }, []);
  const speakFrom = useCallback((start: number) => {
    if (!canSpeak || !rs) return;
    speechSynthesis.cancel();
    setTtsState('playing');
    const blocks = blocksOf(articleRef.current);
    const voice = voices.find((v) => v.name === rs.ttsVoice) ?? null;
    const say = (i: number) => {
      if (ttsState.current !== 'playing') return;
      blocks.forEach((b) => b.classList.remove('speaking'));
      while (i < blocks.length && !(blocks[i].textContent ?? '').trim()) i++;
      if (i >= blocks.length) {
        if (rs.ttsContinue && data?.next) {
          continueSpeaking = true;
          go(data.next.id);
        } else setTtsState('off');
        return;
      }
      const el = blocks[i];
      el.classList.add('speaking');
      const r = el.getBoundingClientRect();
      if (paged ? r.left < 0 || r.left > window.innerWidth : r.top < TOP_OFFSET || r.bottom > window.innerHeight - 60) showBlock(i, 0, !paged);
      const u = new SpeechSynthesisUtterance((el.textContent ?? '').trim());
      if (voice) u.voice = voice;
      u.rate = rs.ttsRate;
      u.onend = () => say(i + 1);
      u.onerror = (e) => {
        if (e.error !== 'interrupted' && e.error !== 'canceled') stopSpeaking();
      };
      speechSynthesis.speak(u);
    };
    say(start);
  }, [rs, voices, data, go, paged, showBlock, stopSpeaking]);
  // continue reading aloud in the next chapter, and stop when leaving the reader
  useEffect(() => {
    if (data && continueSpeaking) {
      continueSpeaking = false;
      const t = setTimeout(() => speakFrom(0), 300);
      return () => clearTimeout(t);
    }
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => {
    if (canSpeak && !continueSpeaking) speechSynthesis.cancel();
  }, []);
  const toggleSpeaking = () => {
    if (tts === 'playing') {
      speechSynthesis.pause();
      setTtsState('paused');
    } else if (tts === 'paused') {
      setTtsState('playing');
      speechSynthesis.resume();
    } else speakFrom(visibleBlock().paragraph);
  };

  useEffect(() => {
    const onFs = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    else document.documentElement.requestFullscreen?.().catch(() => toast('Full screen is not available here'));
  };

  // ---------------------------------------------------------------- bookmarks
  const addBookmark = useMutation({
    mutationFn: () => {
      const blocks = blocksOf(articleRef.current);
      const p = pending.current?.paragraph ?? lastSent.current?.paragraph ?? 0;
      const excerpt = (blocks[p]?.textContent ?? '').trim().slice(0, 140);
      return api.post('/bookmarks', { chapterId, paragraph: p, excerpt });
    },
    onSuccess: () => {
      toast('Bookmark added', 'success');
      qc.invalidateQueries({ queryKey: ['read', chapterId] });
      qc.invalidateQueries({ queryKey: ['novel'] });
    },
    onError,
  });
  const removeBookmark = useMutation({
    mutationFn: (id: number) => api.del(`/bookmarks/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['read', chapterId] });
      qc.invalidateQueries({ queryKey: ['novel'] });
    },
  });
  const currentParagraph = pending.current?.paragraph ?? lastSent.current?.paragraph ?? 0;
  const bookmarkHere = data?.bookmarks.find((b) => b.paragraph === currentParagraph);

  const html = useMemo(() => (data ? prepareHtml(data.content.html) : ''), [data]);
  useEffect(() => {
    if (!data) return;
    let alive = true;
    articleRef.current?.querySelectorAll<HTMLImageElement>('img[data-folio-src]').forEach((im) => {
      const remote = im.getAttribute('data-folio-src')!.replace(/&amp;/g, '&');
      const src = platform().imageSrc(remote, data.chapter.url);
      if (typeof src === 'string') im.src = src;
      else src.then((u) => alive && (im.src = u)).catch(() => im.setAttribute('alt', im.alt || '[image unavailable]'));
    });
    return () => {
      alive = false;
    };
  }, [data, html]);
  useEffect(() => {
    const blocks = blocksOf(articleRef.current);
    blocks.forEach((b) => b.classList.remove('bookmarked'));
    data?.bookmarks.forEach((b) => blocks[b.paragraph]?.classList.add('bookmarked'));
  }, [data, html]);

  const style = rs
    ? ({
        '--r-font': (FONT_STACKS[rs.fontFamily] ?? FONT_STACKS.serif).stack,
        '--r-size': `${rs.fontSize}px`,
        '--r-lh': rs.lineHeight,
        '--r-ps': rs.paragraphSpacing,
        '--r-margin': `${rs.margins}px`,
        '--r-width': `${rs.maxWidth}px`,
        '--r-align': rs.textAlign,
      } as React.CSSProperties)
    : undefined;
  const showChrome = chrome && !distraction;
  useEffect(() => {
    platform().setStatusBarDark?.(!rs || rs.theme === 'dark' || rs.theme === 'black');
  }, [rs?.theme]); // eslint-disable-line react-hooks/exhaustive-deps
  const touch = useRef<{ x: number; y: number; t: number } | null>(null);
  const onArticleClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('a, button, input, select, label, .reader-bar, .tts-pill, .sheet, .drawer, .backdrop')) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    if (paged) {
      // left third: previous page, right third: next page, middle: controls
      const x = e.clientX / window.innerWidth;
      if (x < 0.3) return turn(-1);
      if (x > 0.7) return turn(1);
    }
    if (rs?.tapToToggle === false) return;
    if (distraction) setDistraction(false);
    setChrome((c) => !c);
  };

  return (
    <div className={`reader ${showChrome ? '' : 'chrome-hidden'} ${distraction ? 'distraction' : ''} ${paged ? 'paged' : ''}`} data-theme={rs?.theme ?? 'dark'} style={style} onClick={paged ? onArticleClick : undefined}>
      <div className="reader-progress" style={{ width: `${progress * 100}%` }} />
      <header className="reader-bar top">
        <button className="icon-btn" onClick={() => (data ? nav(`/novel/${data.novel.id}`) : nav(-1))} aria-label="Back to novel"><ArrowLeft /></button>
        <div className="titles">
          <div className="t1">{data?.novel.title ?? ''}{data?.offline ? ' · offline copy' : ''}</div>
          <div className="t2">{data?.chapter.title ?? 'Loading…'}</div>
        </div>
        <button className="icon-btn" onClick={() => (bookmarkHere ? removeBookmark.mutate(bookmarkHere.id) : addBookmark.mutate())} aria-label="Bookmark" disabled={!data}>
          {bookmarkHere ? <BookmarkCheck /> : <Bookmark />}
        </button>
        <button className="icon-btn" onClick={() => setPanel('toc')} aria-label="Table of contents"><List /></button>
        <button className="icon-btn" onClick={() => setPanel('settings')} aria-label="Reading settings"><Type /></button>
      </header>

      {q.isLoading || !rs ? (
        <div style={{ paddingTop: 140 }}><Spinner center /></div>
      ) : q.error ? (
        <div className="reader-error">
          <ErrorBox
            error={q.error}
            title="This chapter could not be loaded"
            action={
              <div className="inline">
                <button className="btn sm" onClick={() => q.refetch()}><RefreshCw /> Try again</button>
              </div>
            }
          />
          <AdjacentFromList chapterId={chapterId} onGo={go} />
        </div>
      ) : data ? (
        <div
          className="reader-pages"
          ref={pagesRef}
          onTouchStart={(e) => (touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() })}
          onTouchEnd={(e) => {
            const s = touch.current;
            touch.current = null;
            if (!paged || !s) return;
            const dx = e.changedTouches[0].clientX - s.x;
            const dy = e.changedTouches[0].clientY - s.y;
            if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - s.t < 800) {
              e.preventDefault();
              turn(dx < 0 ? 1 : -1);
            }
          }}
        >
          <div className="reader-columns">
          <article className="reader-article" onClick={paged ? undefined : onArticleClick}>
            <h1 className="chapter-heading">{data.chapter.title}</h1>
            <div ref={articleRef as React.RefObject<HTMLDivElement>} className="chapter-body" dangerouslySetInnerHTML={{ __html: html }} />
          </article>
          <div className="reader-end">
            <div className="next-card">
              <div className="muted small">{data.content.wordCount.toLocaleString()} words{data.content.pages > 1 ? ` · merged from ${data.content.pages} pages` : ''}</div>
              {data.next ? (
                <>
                  <div className="muted small">Next chapter</div>
                  <div style={{ fontWeight: 600, fontSize: 17 }}>{data.next.title}</div>
                  <button className="btn primary block" onClick={() => go(data.next!.id)}>Continue <ChevronRight /></button>
                </>
              ) : (
                <>
                  <div style={{ fontWeight: 600 }}>You have reached the latest chapter.</div>
                  <button className="btn block" onClick={() => nav(`/novel/${data.novel.id}`)}>Back to the novel</button>
                </>
              )}
            </div>
          </div>
          </div>
        </div>
      ) : null}

      {tts !== 'off' && (
        <div className="tts-pill" role="status">
          <Volume2 size={16} />
          <span>{tts === 'paused' ? 'Paused' : 'Reading aloud'}</span>
          <button className="icon-btn" onClick={toggleSpeaking} aria-label={tts === 'paused' ? 'Resume' : 'Pause'}>{tts === 'paused' ? <Play size={18} /> : <Pause size={18} />}</button>
          <button className="icon-btn" onClick={stopSpeaking} aria-label="Stop reading aloud"><Square size={16} /></button>
        </div>
      )}

      <footer className="reader-bar bottom">
        <button className="icon-btn" onClick={() => go(data?.prev?.id)} disabled={!data?.prev} aria-label="Previous chapter"><ChevronLeft /></button>
        <input
          className="reader-slider"
          type="range"
          min={0}
          max={1000}
          value={Math.round(progress * 1000)}
          aria-label="Position in chapter"
          onChange={(e) => moveTo((Number(e.target.value) / 1000) * position().max)}
        />
        <span className="reader-percent">{Math.round(progress * 100)}%</span>
        {canSpeak && <button className="icon-btn" onClick={toggleSpeaking} aria-label="Read aloud" title="Read aloud">{tts === 'playing' ? <Pause /> : <Volume2 />}</button>}
        <button className="icon-btn" onClick={() => setDistraction(true)} aria-label="Distraction-free mode" title="Distraction-free (D)"><EyeOff /></button>
        <button className="icon-btn hide-narrow" onClick={toggleFullscreen} aria-label="Full screen" title="Full screen (F)">{fullscreen ? <Minimize /> : <Maximize />}</button>
        <button className="icon-btn" onClick={() => go(data?.next?.id)} disabled={!data?.next} aria-label="Next chapter"><ChevronRight /></button>
      </footer>

      {panel === 'settings' && rs && (
        <Sheet title="Reading settings" onClose={() => setPanel(null)}>
          <div className="theme-swatches">
            {([['light', '#fbfbfa', '#23252b'], ['sepia', '#f4ecd8', '#4a3b28'], ['dark', '#121317', '#d9dbe1'], ['black', '#000', '#c9cbd1']] as const).map(([t, bg, fg]) => (
              <button key={t} className={`swatch ${rs.theme === t ? 'active' : ''}`} style={{ background: bg, color: fg }} onClick={() => setRs({ theme: t })}>
                {t[0].toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
          <div style={{ margin: '14px 0 6px' }} className="small muted">Layout</div>
          <div className="seg">
            <button className={!paged ? 'active' : ''} onClick={() => setRs({ pageMode: 'scroll' })}>Scroll</button>
            <button className={paged ? 'active' : ''} onClick={() => setRs({ pageMode: 'pages' })}>Pages</button>
          </div>
          <div style={{ margin: '14px 0 6px' }} className="small muted">Font</div>
          <div className="seg">
            {Object.entries(FONT_STACKS).map(([k, f]) => (
              <button key={k} className={rs.fontFamily === k ? 'active' : ''} style={{ fontFamily: f.stack }} onClick={() => setRs({ fontFamily: k })}>{f.label}</button>
            ))}
          </div>
          <Range label="Text size" min={12} max={34} step={1} value={rs.fontSize} fmt={(v) => `${v}px`} onChange={(v) => setRs({ fontSize: v })} />
          <Range label="Line spacing" min={1.1} max={2.6} step={0.05} value={rs.lineHeight} fmt={(v) => v.toFixed(2)} onChange={(v) => setRs({ lineHeight: v })} />
          <Range label="Paragraphs" min={0} max={3} step={0.1} value={rs.paragraphSpacing} fmt={(v) => `${v.toFixed(1)}em`} onChange={(v) => setRs({ paragraphSpacing: v })} />
          <Range label="Margins" min={0} max={96} step={2} value={rs.margins} fmt={(v) => `${v}px`} onChange={(v) => setRs({ margins: v })} />
          <Range label="Line width" min={420} max={1200} step={20} value={rs.maxWidth} fmt={(v) => `${v}`} onChange={(v) => setRs({ maxWidth: v })} />
          <div style={{ margin: '10px 0 6px' }} className="small muted">Alignment</div>
          <div className="seg">
            <button className={rs.textAlign === 'left' ? 'active' : ''} onClick={() => setRs({ textAlign: 'left' })}>Left</button>
            <button className={rs.textAlign === 'justify' ? 'active' : ''} onClick={() => setRs({ textAlign: 'justify' })}>Justified</button>
          </div>
          <div className="inline" style={{ marginTop: 16 }}>
            <span style={{ flex: 1 }}>Preload the next chapter</span>
            <Switch checked={rs.prefetchNext} onChange={(v) => setRs({ prefetchNext: v })} />
          </div>
          <div className="inline" style={{ marginTop: 12 }}>
            <span style={{ flex: 1 }}>Tap text to show or hide controls</span>
            <Switch checked={rs.tapToToggle} onChange={(v) => setRs({ tapToToggle: v })} />
          </div>
          {canSpeak && (
            <>
              <div style={{ margin: '18px 0 6px' }} className="small muted">Read aloud</div>
              <select className="select" value={rs.ttsVoice} onChange={(e) => setRs({ ttsVoice: e.target.value })} aria-label="Voice">
                <option value="">System voice</option>
                {voices.map((v) => <option key={v.name} value={v.name}>{v.name} ({v.lang})</option>)}
              </select>
              <Range label="Speed" min={0.5} max={2} step={0.05} value={rs.ttsRate} fmt={(v) => `${v.toFixed(2)}×`} onChange={(v) => setRs({ ttsRate: v })} />
              <div className="inline" style={{ marginTop: 8 }}>
                <span style={{ flex: 1 }}>Continue with the next chapter</span>
                <Switch checked={rs.ttsContinue} onChange={(v) => setRs({ ttsContinue: v })} />
              </div>
            </>
          )}
          <p className="hint">{paged ? 'Pages: tap the left or right side, swipe, or use ← → / Space to turn pages.' : 'Keyboard: ← → change chapter.'} F full screen, D distraction-free.</p>
        </Sheet>
      )}

      {(panel === 'toc' || panel === 'bookmarks') && (
        <>
          <div className="backdrop" onClick={() => setPanel(null)} />
          <aside className="drawer" aria-label="Table of contents">
            <div className="drawer-head">
              <div className="seg" style={{ flex: 1 }}>
                <button className={panel === 'toc' ? 'active' : ''} onClick={() => setPanel('toc')}>Chapters</button>
                <button className={panel === 'bookmarks' ? 'active' : ''} onClick={() => setPanel('bookmarks')}>Bookmarks</button>
              </div>
              <button className="icon-btn" onClick={() => setPanel(null)} aria-label="Close"><X /></button>
            </div>
            {!novelQ.data ? (
              <Spinner center />
            ) : panel === 'toc' ? (
              <Toc detail={novelQ.data} current={chapterId} onGo={(id) => (setPanel(null), go(id))} />
            ) : novelQ.data.bookmarks.length ? (
              novelQ.data.bookmarks.map((b) => (
                <div key={b.id} className="chapter-row" onClick={() => { setPanel(null); restoredFor.current = null; nav(`/read/${b.chapterId}?p=${b.paragraph}`, { replace: true }); }}>
                  <Bookmark size={16} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="chapter-title">{b.chapterTitle}</div>
                    <div className="chapter-meta" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{b.note || b.excerpt}</div>
                  </div>
                  <button className="icon-btn" onClick={(e) => (e.stopPropagation(), removeBookmark.mutate(b.id), qc.invalidateQueries({ queryKey: ['novel', data?.novel.id] }))} aria-label="Remove bookmark"><Trash2 size={16} /></button>
                </div>
              ))
            ) : (
              <p className="muted small" style={{ padding: 16 }}>No bookmarks yet. Use the bookmark button at the top while reading.</p>
            )}
          </aside>
        </>
      )}
    </div>
  );
}

function Range({ label, min, max, step, value, onChange, fmt }: { label: string; min: number; max: number; step: number; value: number; onChange: (v: number) => void; fmt: (v: number) => string }) {
  return (
    <div className="range-row">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="v">{fmt(value)}</span>
    </div>
  );
}

function Toc({ detail, current, onGo }: { detail: NovelDetail; current: number; onGo: (id: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector('.current')?.scrollIntoView({ block: 'center' });
  }, []);
  return (
    <div ref={ref}>
      {detail.chapters.map((c) => (
        <div key={c.id} className={`chapter-row ${c.read ? 'read' : ''} ${c.id === current ? 'current' : ''}`} onClick={() => onGo(c.id)}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="chapter-title">{c.title}</div>
            {!c.read && c.progress > 0 && <div className="chapter-meta">{Math.round(c.progress * 100)}%</div>}
          </div>
          {c.stored === 'download' && <span className="faint small">offline</span>}
        </div>
      ))}
    </div>
  );
}

/** When a chapter fails, still let the reader move on using the stored chapter list. */
function AdjacentFromList({ chapterId, onGo }: { chapterId: number; onGo: (id: number) => void }) {
  const [novelId, setNovelId] = useState<number | null>(null);
  const qc = useQueryClient();
  useEffect(() => {
    // find the novel that owns this chapter among cached novel details
    for (const [, v] of qc.getQueriesData<NovelDetail>({ queryKey: ['novel'] })) {
      if (v?.chapters?.some((c) => c.id === chapterId)) setNovelId(v.novel.id);
    }
  }, [chapterId, qc]);
  const q = useQuery({ queryKey: ['novel', novelId], queryFn: () => api.get<NovelDetail>(`/novels/${novelId}`), enabled: !!novelId });
  if (!q.data) return null;
  const idx = q.data.chapters.findIndex((c) => c.id === chapterId);
  const prev = q.data.chapters[idx - 1];
  const next = q.data.chapters[idx + 1];
  const ch = q.data.chapters[idx];
  return (
    <div className="inline" style={{ marginTop: 16 }}>
      {prev && <button className="btn" onClick={() => onGo(prev.id)}><ChevronLeft /> Previous</button>}
      {ch && <a className="btn" href={ch.url} target="_blank" rel="noreferrer noopener"><ExternalLink /> Open on the website</a>}
      {next && <button className="btn primary" onClick={() => onGo(next.id)}>Next <ChevronRight /></button>}
    </div>
  );
}
