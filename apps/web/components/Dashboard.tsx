'use client';
import { useCallback, useEffect, useRef } from 'react';
import { expiryTs, pairConfig } from '@volexplorer/quant';
import { AnalysisPanel } from './AnalysisPanel';
import { MainChart } from './MainChart';
import { Scrubber } from './Scrubber';
import { atmFocus, FocusOption, Tape, tenorExpiry, Watchlist } from './SideRail';
import { SurfacePanel } from './SurfacePanel';
import { TopBar } from './TopBar';
import { useUi } from '@/lib/store';
import { supabaseBrowser } from '@/lib/supabase-browser';
import type { DailyPayload, IntradayPayload, JobStatus, Print, WatchRow } from '@/lib/types';
import { useGreekSeries } from '@/lib/useGreekSeries';
import { indexAtOrBefore } from '@/lib/surface';
import { useAsOf, useView } from '@/lib/view';

const POLL_MS = 60_000;

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, { signal, cache: 'no-store' });
  if (r.status === 401) {
    window.location.href = `/login?next=${encodeURIComponent(window.location.pathname)}`;
    throw new Error('signed out');
  }
  if (!r.ok) throw new Error(`${url.split('?')[0]}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

export function Dashboard({ pair, pairs, email, realtime }: { pair: string; pairs: { id: string; name: string; desc: string }[]; email: string | null; realtime: boolean }) {
  const { tf, asOf, playing, focus, greek, models, set } = useUi();
  const v = useView();
  const at = useAsOf(v);
  const gs = useGreekSeries(v, focus, greek, models);

  // pair switch resets replay and the focus option
  useEffect(() => {
    set({ pair, asOf: null, playing: false, focus: null, intraday: null, daily: null, loading: true, error: null });
  }, [pair, set]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const { pair: p, tf: t } = useUi.getState();
      if (p !== pair) return;
      try {
        if (t === '1D') {
          const d = await getJson<DailyPayload>(`/api/data/daily?pair=${p}`, signal);
          set({ daily: d, loading: false, error: null });
        } else {
          const d = await getJson<IntradayPayload>(`/api/data/intraday?pair=${p}&tf=${t}`, signal);
          set({ intraday: d, loading: false, error: null });
        }
      } catch (e) {
        if ((e as Error).name !== 'AbortError') set({ error: (e as Error).message, loading: false });
      }
    },
    [pair, set],
  );

  useEffect(() => {
    const ac = new AbortController();
    set({ loading: true });
    load(ac.signal);
    return () => ac.abort();
  }, [pair, tf, load, set]);

  // watchlist + job status
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const [w, j] = await Promise.all([getJson<WatchRow[]>('/api/data/watchlist'), getJson<JobStatus[]>('/api/data/status')]);
        if (alive) set({ watch: w, jobs: j });
      } catch {
        /* the status pill shows data errors from the main load */
      }
    };
    tick();
    const id = setInterval(tick, POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [set]);

  // live refresh: realtime broadcast when configured, polling as the fallback
  const lastLoad = useRef(0);
  useEffect(() => {
    const refresh = () => {
      if (useUi.getState().asOf !== null || document.visibilityState !== 'visible') return;
      if (Date.now() - lastLoad.current < 5_000) return;
      lastLoad.current = Date.now();
      load();
    };
    const id = setInterval(refresh, POLL_MS);
    let cleanup = () => {};
    if (realtime) {
      try {
        const sb = supabaseBrowser();
        let ch: ReturnType<typeof sb.channel> | null = null;
        sb.realtime.setAuth().then(() => {
          ch = sb.channel(`pair:${pair}`, { config: { private: true } }).on('broadcast', { event: '*' }, refresh).subscribe();
        });
        cleanup = () => {
          if (ch) sb.removeChannel(ch);
        };
      } catch {
        /* polling only */
      }
    }
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', refresh);
      cleanup();
    };
  }, [pair, realtime, load]);

  // default focus: the largest priced print still alive, else a 1M ATM call
  useEffect(() => {
    if (focus || !v || !at?.snap) return;
    let best: Print | null = null;
    for (const p of v.prints) {
      if (!p.iv || !p.eligible || p.lifecycle === 'CANCELLED' || !p.expTs || p.expTs <= v.head + 86400) continue;
      if (!best || (p.usdN ?? 0) > (best.usdN ?? 0)) best = p;
    }
    if (best) set({ focus: { call: best.call, K: best.K, expTs: best.expTs!, N: best.N ?? 10e6, printId: best.id } });
    else {
      const f = atmFocus(v, at, true, tenorExpiry(v, at.t, 30), 50e6);
      if (f) set({ focus: f });
    }
  }, [focus, v, at, set]);

  const pick = useCallback(
    (p: Print) => {
      if (!v) return;
      const cfg = pairConfig(pair);
      const expTs = p.expTs ?? expiryTs(p.exp, cfg.cut);
      const known = p.dt ?? p.t;
      let next: number | null = null;
      if (!v.daily && known < v.head) {
        const i = indexAtOrBefore(v.steps, known);
        next = v.steps[Math.min(v.steps.length - 1, i + 1)] ?? null;
        if (next !== null && next >= v.head) next = null;
      }
      set({ focus: { call: p.call, K: p.K, expTs, N: p.N ?? 10e6, printId: p.id }, playing: false, ...(v.daily ? {} : { asOf: next }) });
    },
    [v, pair, set],
  );

  // replay playback
  useEffect(() => {
    if (!playing || !v) return;
    const id = setInterval(() => {
      const s = useUi.getState();
      if (s.asOf === null) return set({ playing: false });
      const i = indexAtOrBefore(v.steps, s.asOf);
      if (i + 1 >= v.steps.length - 1) set({ asOf: null, playing: false });
      else set({ asOf: v.steps[i + 1] });
    }, 250);
    return () => clearInterval(id);
  }, [playing, v, set]);

  // keyboard: ←/→ step, space play, L live
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || !v || !v.steps.length) return;
      const s = useUi.getState();
      const n = v.steps.length;
      const cur = s.asOf === null ? n - 1 : Math.max(0, indexAtOrBefore(v.steps, s.asOf));
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const i = Math.max(0, Math.min(n - 1, cur + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 12 : 1)));
        set({ asOf: i >= n - 1 ? null : v.steps[i], playing: false });
      } else if (e.key === ' ') {
        e.preventDefault();
        if (s.playing) set({ playing: false });
        else set({ playing: true, asOf: s.asOf ?? v.steps[Math.max(0, n - 1 - (v.daily ? 60 : 144))] });
      } else if (e.key === 'l' || e.key === 'L') set({ asOf: null, playing: false });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [v, set]);

  const err = useUi((s) => s.error);
  return (
    <div className="app">
      <TopBar v={v} pairs={pairs} email={email} />
      <div className="workspace">
        <div className="center">
          {v && at ? (
            <>
              <MainChart v={v} at={at} greeks={gs} onPickPrint={pick} />
              <Scrubber v={v} at={at} />
              <div className="lower">
                <SurfacePanel v={v} at={at} />
                <AnalysisPanel v={v} at={at} />
              </div>
            </>
          ) : (
            <section className="panel chart-panel">
              <div className="loading">{err ? `Could not load data: ${err}` : 'Loading…'}</div>
            </section>
          )}
        </div>
        <aside className="side">
          <Watchlist pairs={pairs} />
          {v && at && <FocusOption v={v} at={at} />}
          {v && at && <Tape v={v} at={at} onPick={pick} />}
        </aside>
      </div>
    </div>
  );
}
