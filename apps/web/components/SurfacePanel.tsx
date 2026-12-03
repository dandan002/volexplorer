'use client';
import { useMemo } from 'react';
import type { EChartsOption } from 'echarts';
import { makeSlice, smileAtX, tenorPillars, TENORS } from '@volexplorer/quant';
import { EChart } from './EChart';
import { dmy, fs, hhmm, famt } from '@/lib/format';
import { useUi, type ChangeRef, type TabL } from '@/lib/store';
import { hexA, useTokens, type Tokens } from '@/lib/tokens';
import { fwd, lastAtOrBefore, nodeBucket, nodesAt, NODES } from '@/lib/surface';
import { knownAt, printTenor, type AsOf, type View } from '@/lib/view';
import type { Snap } from '@/lib/types';

const TABS: { k: TabL; label: string }[] = [
  { k: 'surface', label: 'Vol surface' },
  { k: 'change', label: 'Surface change' },
  { k: 'flow', label: 'Flow map' },
];

const XS = Array.from({ length: 19 }, (_, i) => 0.45 - (0.9 * i) / 18);
const xLabel = (x: number) => {
  const a = Math.abs(x);
  if (a < 0.02) return 'ATM';
  const d = Math.round((0.5 - a) * 100);
  return `${d}${x > 0 ? 'P' : 'C'}`;
};
const keyLabel = (x: number) => ([0.4, 0.25, 0, -0.25, -0.4].some((k) => Math.abs(k - x) < 1e-6) ? xLabel(x) : '');

function surfaceOption(v: View, snap: Snap, S: number, tok: Tokens): EChartsOption {
  const data: [number, number, number][] = [];
  let lo = Infinity;
  let hi = -Infinity;
  TENORS.forEach((tn, i) => {
    const s = makeSlice(tenorPillars(snap.x, i), fwd(S, v.rates, tn.T), tn.T, v.cfg.premiumAdjusted);
    XS.forEach((x, j) => {
      const vol = smileAtX(s.c, x) * 100;
      lo = Math.min(lo, vol);
      hi = Math.max(hi, vol);
      data.push([j, i, vol]);
    });
  });
  const ax = { nameTextStyle: { color: tok.muted, fontSize: 10 }, axisLine: { lineStyle: { color: tok.border } }, axisLabel: { color: tok.muted, fontSize: 9.5, fontFamily: tok.mono }, splitLine: { lineStyle: { color: tok.hair } } };
  return {
    backgroundColor: 'transparent',
    tooltip: {
      backgroundColor: tok['surface-2'],
      borderColor: tok.border,
      textStyle: { color: tok.ink, fontSize: 11.5 },
      formatter: (p: unknown) => {
        const d = (p as { data: [number, number, number] }).data;
        return `${TENORS[d[1]].k} · ${xLabel(XS[d[0]])} · ${d[2].toFixed(2)}%`;
      },
    },
    visualMap: { show: false, dimension: 2, min: lo, max: hi, inRange: { color: [tok.s1, tok.s3, tok.s4, tok.s2] } },
    xAxis3D: { type: 'value', name: '', min: 0, max: XS.length - 1, interval: 1, ...ax, axisLabel: { ...ax.axisLabel, formatter: (j: number) => keyLabel(XS[Math.round(j)]) } },
    yAxis3D: { type: 'value', name: '', min: 0, max: TENORS.length - 1, interval: 1, ...ax, axisLabel: { ...ax.axisLabel, formatter: (i: number) => TENORS[Math.round(i)]?.k ?? '' } },
    zAxis3D: { type: 'value', name: 'vol %', splitNumber: 4, ...ax, min: Math.floor(lo * 2) / 2, max: Math.ceil(hi * 2) / 2 },
    grid3D: {
      boxWidth: 110,
      boxDepth: 90,
      boxHeight: 60,
      viewControl: { alpha: 22, beta: 38, distance: 185, rotateSensitivity: 1, zoomSensitivity: 0 },
      light: { main: { intensity: 1.1, shadow: false }, ambient: { intensity: 0.45 } },
      axisPointer: { lineStyle: { color: tok.muted } },
      environment: 'none',
    },
    series: [
      {
        type: 'surface',
        data,
        shading: 'lambert',
        wireframe: { show: true, lineStyle: { color: hexA(tok.bg, 0.35), width: 1 } },
        dataShape: [TENORS.length, XS.length],
      } as unknown as NonNullable<EChartsOption['series']>,
    ] as EChartsOption['series'],
  };
}

function heatOption(tok: Tokens, cells: [number, number, number][], fmt: (v: number) => string, diverging: boolean, tip: (c: [number, number, number]) => string): EChartsOption {
  const vals = cells.map((c) => c[2]);
  const m = Math.max(1e-9, ...vals.map(Math.abs));
  return {
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 40, right: 56, top: 8, bottom: 24 },
    tooltip: { backgroundColor: tok['surface-2'], borderColor: tok.border, textStyle: { color: tok.ink, fontSize: 11.5 }, formatter: (p: unknown) => tip((p as { data: [number, number, number] }).data) },
    xAxis: { type: 'category', data: NODES.map((n) => n.k), axisLine: { lineStyle: { color: tok.border } }, axisTick: { show: false }, axisLabel: { color: tok.muted, fontFamily: tok.mono, fontSize: 10 } },
    yAxis: { type: 'category', data: TENORS.map((t) => t.k), inverse: true, axisLine: { lineStyle: { color: tok.border } }, axisTick: { show: false }, axisLabel: { color: tok.muted, fontFamily: tok.mono, fontSize: 10 } },
    visualMap: diverging
      ? { min: -m, max: m, calculable: false, orient: 'vertical', right: 4, top: 'middle', itemHeight: 120, itemWidth: 8, textStyle: { color: tok.muted, fontSize: 9.5 }, inRange: { color: [tok.s1, tok['surface-3'], tok.s2] }, formatter: (v: unknown) => fmt(Number(v)) }
      : { min: 0, max: m, calculable: false, orient: 'vertical', right: 4, top: 'middle', itemHeight: 120, itemWidth: 8, textStyle: { color: tok.muted, fontSize: 9.5 }, inRange: { color: [tok['surface-2'], tok.s1] }, formatter: (v: unknown) => fmt(Number(v)) },
    series: [
      {
        type: 'heatmap',
        data: cells,
        label: { show: true, color: tok.ink, fontFamily: tok.mono, fontSize: 10, formatter: (p: unknown) => fmt((p as { data: number[] }).data[2]) },
        itemStyle: { borderColor: tok.surface, borderWidth: 2 },
      },
    ],
  };
}

function refSnap(v: View, at: AsOf, which: ChangeRef): { snap: Snap | null; label: string } {
  if (which === 'close') return { snap: v.daily ? lastAtOrBefore(v.snaps, at.t - 86400 + 1) : v.ref, label: 'prior close' };
  if (which === '1h') return { snap: lastAtOrBefore(v.snaps, at.t - (v.daily ? 5 * 86400 : 3600)), label: v.daily ? '1W earlier' : '1h earlier' };
  return { snap: lastAtOrBefore(v.snaps, at.t - (v.daily ? 21 * 86400 : 86400)), label: v.daily ? '1M earlier' : '24h earlier' };
}

export function SurfacePanel({ v, at }: { v: View; at: AsOf }) {
  const tok = useTokens();
  const { tabL, changeRef, set, pair } = useUi();
  const snap = at.snap;
  const S = at.S;

  const ref = useMemo(() => refSnap(v, at, changeRef), [v, at, changeRef]);

  const { option, sub } = useMemo((): { option: EChartsOption | null; sub: React.ReactNode } => {
    if (!tok || !snap || !S) return { option: null, sub: <span className="dim">No surface yet for this time.</span> };
    if (tabL === 'surface') {
      return {
        option: surfaceOption(v, snap, S, tok),
        sub: (
          <>
            <span className="ttl">Implied vol by tenor and delta</span>
            <span className="dim">{v.daily ? `EOD smoothed · ${dmy(snap.t)}` : `Kalman filter · ${hhmm(snap.t)} UTC${snap.settled ? '' : ' · provisional'}`}</span>
            {snap.arb ? <span className="badge warn" title="Butterfly or calendar arbitrage flagged on this snapshot">arb flag</span> : null}
            <span className="dim">drag to rotate</span>
          </>
        ),
      };
    }
    if (tabL === 'change') {
      const r = ref.snap;
      if (!r) return { option: null, sub: <span className="dim">No reference surface ({ref.label}) in the loaded window.</span> };
      const cells: [number, number, number][] = [];
      TENORS.forEach((_, i) => {
        const a = nodesAt(snap, i);
        const b = nodesAt(r, i);
        a.forEach((x, j) => cells.push([j, i, (x - b[j]) * 100]));
      });
      return {
        option: heatOption(tok, cells, (x) => fs(x, 2), true, (c) => `${TENORS[c[1]].k} ${NODES[c[0]].k}: ${fs(c[2], 2)} vol pts vs ${ref.label}`),
        sub: (
          <>
            <span className="ttl">Change in node vols</span>
            <span className="dim">vol pts vs {ref.label} ({v.daily ? dmy(r.t) : `${dmy(r.t)} ${hhmm(r.t)}`})</span>
            <span className="seg" role="group" aria-label="Reference">
              {(['1h', 'close', '1d'] as ChangeRef[]).map((k) => (
                <button key={k} aria-pressed={changeRef === k} onClick={() => set({ changeRef: k })}>
                  {k === 'close' ? 'Close' : v.daily ? (k === '1h' ? '1W' : '1M') : k === '1h' ? '1h' : '24h'}
                </button>
              ))}
            </span>
          </>
        ),
      };
    }
    // flow map: USD notional over the 24h to the as-of time, by tenor and delta bucket
    const from = at.t - 86400;
    const sum = new Map<string, { n: number; c: number }>();
    let total = 0;
    for (const p of v.prints) {
      if (p.t < from || !knownAt(p, at.t) || p.lifecycle === 'CANCELLED' || p.xc === null || !p.usdN) continue;
      const tn = printTenor(p);
      if (tn === null) continue;
      const k = `${nodeBucket(p.xc)}:${tn}`;
      const e = sum.get(k) ?? { n: 0, c: 0 };
      e.n += p.usdN;
      e.c++;
      sum.set(k, e);
      total += p.usdN;
    }
    const cells: [number, number, number][] = [];
    NODES.forEach((_, j) => TENORS.forEach((_, i) => cells.push([j, i, (sum.get(`${j}:${i}`)?.n ?? 0) / 1e6])));
    return {
      option: v.daily ? null : heatOption(tok, cells, (x) => (x >= 1 ? x.toFixed(0) : x > 0 ? '<1' : ''), false, (c) => `${TENORS[c[1]].k} ${NODES[c[0]].k}: USD ${famt(c[2] * 1e6)} · ${sum.get(`${c[0]}:${c[1]}`)?.c ?? 0} prints`),
      sub: v.daily ? (
        <span className="dim">The flow map uses per-print history; switch to an intraday timeframe.</span>
      ) : (
        <>
          <span className="ttl">SDR notional by tenor and delta</span>
          <span className="dim">USD m · 24h to {hhmm(at.t)} UTC · total {famt(total)}</span>
        </>
      ),
    };
  }, [tok, snap, S, tabL, v, at, ref, changeRef, set]);

  return (
    <section className="panel">
      <div className="panel-head">
        <div className="tabs" role="tablist" aria-label="Surface views">
          {TABS.map((t) => (
            <button key={t.k} className="tab" role="tab" aria-selected={tabL === t.k} onClick={() => set({ tabL: t.k })}>
              {t.label}
            </button>
          ))}
        </div>
      </div>
      <div className="panel-sub">{sub}</div>
      <div className="plot">{option && <EChart option={option} gl={tabL === 'surface'} resetKey={`${pair}:${tabL}`} setOpts={tabL === 'surface' ? { notMerge: false, lazyUpdate: true } : undefined} />}</div>
    </section>
  );
}

