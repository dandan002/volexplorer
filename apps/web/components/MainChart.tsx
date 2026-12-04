'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ECharts, EChartsOption } from 'echarts';
import { MODELS, NQ, tenorIndex, tenorPillars, type ModelId } from '@volexplorer/quant';
import { EChart } from './EChart';
import { fx, famt, fs, hhmm, dmy } from '@/lib/format';
import { greekDef, GREEKS, type GreekKey } from '@/lib/greekdefs';
import { useUi } from '@/lib/store';
import { hexA, useTokens, type Tokens } from '@/lib/tokens';
import { indexAtOrBefore, lastAtOrBefore, tenorSd } from '@/lib/surface';
import { printTenor, type AsOf, type View } from '@/lib/view';
import type { GreekSeries } from '@/lib/focus';
import type { Print, Snap } from '@/lib/types';

const LEGEND0 = 38;
const LEGEND = 20;
const BOTTOM = 24;
const FRAC = [0.42, 0.12, 0.17, 0.14, 0.15];

function layout(H: number) {
  const avail = Math.max(200, H - LEGEND0 - LEGEND * 4 - BOTTOM);
  const out: { top: number; height: number; legend: number }[] = [];
  let y = 0;
  FRAC.forEach((f, i) => {
    const head = i === 0 ? LEGEND0 : LEGEND;
    const legend = y + 2;
    y += head;
    const height = Math.round(avail * f);
    out.push({ top: y, height, legend });
    y += height;
  });
  return out;
}

const ms = (t: number) => t * 1000;

function pillarSeries(snaps: Snap[], tenor: number, q: number) {
  const mid: [number, number][] = [];
  const lo: [number, number][] = [];
  const band: [number, number][] = [];
  for (const s of snaps) {
    const v = s.x[tenor * NQ + q] * 100;
    const sd = s.sd[tenor * NQ + q] * 100;
    mid.push([ms(s.t), v]);
    lo.push([ms(s.t), v - sd]);
    band.push([ms(s.t), 2 * sd]);
  }
  return { mid, lo, band };
}

function bandSeries(id: string, grid: number, d: { lo: [number, number][]; band: [number, number][] }, color: string, alpha: number) {
  return [
    { id: id + 'Lo', type: 'line' as const, xAxisIndex: grid, yAxisIndex: grid, data: d.lo, stack: id, symbol: 'none', lineStyle: { opacity: 0 }, silent: true, z: 1 },
    {
      id: id + 'Band',
      type: 'line' as const,
      xAxisIndex: grid,
      yAxisIndex: grid,
      data: d.band,
      stack: id,
      symbol: 'none',
      lineStyle: { opacity: 0 },
      areaStyle: { color: hexA(color, alpha) },
      silent: true,
      z: 1,
    },
  ];
}

/** Split a line into settled (solid) and provisional (dashed) parts that join at the last settled point. */
function splitProvisional(snaps: Snap[], pts: [number, number][]) {
  let k = snaps.length;
  while (k > 0 && !snaps[k - 1].settled) k--;
  if (k === snaps.length) return { solid: pts, dashed: [] as [number, number][] };
  return { solid: pts.slice(0, k), dashed: pts.slice(Math.max(0, k - 1)) };
}

function extent(series: [number, number][][], padFrac: number, minPad: number): { min: number; max: number } | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of series) for (const [, y] of s) if (Number.isFinite(y)) (lo = Math.min(lo, y)), (hi = Math.max(hi, y));
  if (!Number.isFinite(lo)) return null;
  const pad = Math.max(minPad, (hi - lo) * padFrac);
  return { min: lo - pad, max: hi + pad };
}

function buildOption(v: View, at: AsOf, tok: Tokens, H: number, tenorKey: string, greek: GreekKey, models: Record<ModelId, boolean>, gs: GreekSeries | null, focusPrintId: string | null): EChartsOption {
  const L = layout(H);
  const tn = tenorIndex(tenorKey);
  const atm = pillarSeries(v.snaps, tn, 0);
  const rr = pillarSeries(v.snaps, tn, 1);
  const bf = pillarSeries(v.snaps, tn, 2);
  const ext: Record<number, { min: number; max: number } | null> = { 2: extent([atm.mid], 0.35, 0.3), 3: extent([rr.mid, bf.mid], 0.3, 0.15) };
  const x0 = v.bars.length ? v.bars[0].t : v.snaps[0]?.t ?? v.now - 86400;
  const lastBar = v.bars.length ? v.bars[v.bars.length - 1].t + v.barSec : 0;
  const x1 = Math.max(lastBar, v.snaps.length ? v.snaps[v.snaps.length - 1].t : 0, x0 + v.barSec);
  const axisLabel = { color: tok.muted, fontFamily: tok.mono, fontSize: 10 };
  const grid = L.map((l) => ({ left: 8, right: 64, top: l.top, height: l.height }));
  const xAxis = L.map((_, i) => ({
    type: 'time' as const,
    gridIndex: i,
    min: ms(x0),
    max: ms(x1),
    axisLine: { lineStyle: { color: tok.border } },
    axisTick: { show: false },
    splitLine: { show: true, lineStyle: { color: tok.hair } },
    axisLabel: { ...axisLabel, show: i === L.length - 1, hideOverlap: true },
    axisPointer: { show: true, snap: false, label: { show: i === L.length - 1, backgroundColor: tok['surface-3'], color: tok.ink, fontFamily: tok.mono, fontSize: 10 }, lineStyle: { color: tok.muted, type: 'dashed' as const } },
  }));
  const yAxis = L.map((_, i) => ({
    type: 'value' as const,
    gridIndex: i,
    position: 'right' as const,
    scale: i !== 1,
    min: i === 1 ? 0 : ext[i] ? (Math.floor(ext[i]!.min * 10) / 10) : undefined,
    max: ext[i] ? Math.ceil(ext[i]!.max * 10) / 10 : undefined,
    splitNumber: i === 0 ? 5 : 2,
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { lineStyle: { color: tok.hair } },
    axisLabel: {
      ...axisLabel,
      formatter: (val: number) => (i === 0 ? val.toFixed(v.cfg.dp) : i === 1 ? (val / 1e6).toFixed(0) : i === 4 ? compact(val) : val.toFixed(i === 3 ? 2 : 1)),
    },
    axisPointer: { show: true, label: { show: true, backgroundColor: tok['surface-3'], color: tok.ink, fontFamily: tok.mono, fontSize: 10, precision: i === 0 ? v.cfg.dp : 2 }, lineStyle: { color: tok.muted, type: 'dashed' as const } },
  }));

  const asOfLine = (i: number) =>
    at.live
      ? undefined
      : {
          silent: true,
          symbol: 'none',
          animation: false,
          lineStyle: { color: tok.ink, opacity: 0.55, type: 'solid' as const, width: 1 },
          label: i === 0 ? { show: true, position: 'insideEndTop' as const, formatter: v.daily ? dmy(at.t) : hhmm(at.t), color: tok.surface, backgroundColor: tok.ink, padding: [1, 5], borderRadius: 3, fontFamily: tok.mono, fontSize: 10.5 } : { show: false },
          data: [{ xAxis: ms(at.t) }],
        };

  const series: NonNullable<EChartsOption['series']> & unknown[] = [];
  // 0 · spot candles + SDR prints
  series.push({
    id: 'k',
    type: 'candlestick',
    xAxisIndex: 0,
    yAxisIndex: 0,
    data: v.bars.map((b) => [ms(b.t), b.o, b.c, b.l, b.h]),
    itemStyle: { color: tok.up, color0: tok.down, borderColor: tok.up, borderColor0: tok.down },
    barMaxWidth: 10,
    markLine: asOfLine(0),
    silent: true,
  });
  const printPts = (call: boolean) =>
    v.prints
      .filter((p) => p.call === call && p.lifecycle !== 'CANCELLED' && (p.spot ?? 0) > 0)
      .map((p) => ({
        value: [ms(p.t), p.spot!, p.usdN ?? 0],
        id: p.id,
        symbolSize: Math.max(4, Math.min(20, 3 + Math.sqrt((p.usdN ?? 1e6) / 1e6) * 1.5)),
        itemStyle: p.id === focusPrintId ? { borderColor: tok.ink, borderWidth: 2 } : undefined,
      }));
  for (const call of [true, false]) {
    series.push({
      id: call ? 'pc' : 'pp',
      type: 'scatter',
      xAxisIndex: 0,
      yAxisIndex: 0,
      symbol: call ? 'circle' : 'rect',
      data: printPts(call),
      itemStyle: { color: hexA(call ? tok.s1 : tok.s2, 0.55), borderColor: call ? tok.s1 : tok.s2, borderWidth: 1 },
      emphasis: { scale: 1.3 },
      z: 4,
    });
  }
  // 1 · SDR notional
  series.push(
    { id: 'fc', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, stack: 'flow', data: v.flow.map((f) => [ms(f.t), f.calls]), itemStyle: { color: tok.s1 }, barMaxWidth: 8, markLine: asOfLine(1), silent: true },
    { id: 'fp', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, stack: 'flow', data: v.flow.map((f) => [ms(f.t), f.puts]), itemStyle: { color: tok.s2 }, barMaxWidth: 8, silent: true },
  );
  // 2 · ATM vol ±1σ
  const atmSplit = splitProvisional(v.snaps, atm.mid);
  series.push(...bandSeries('atm', 2, atm, tok.ink, 0.1));
  series.push(
    { id: 'atmMid', type: 'line', xAxisIndex: 2, yAxisIndex: 2, data: atmSplit.solid, symbol: 'none', lineStyle: { color: tok.ink, width: 1.5 }, markLine: asOfLine(2), silent: true, z: 3 },
    { id: 'atmProv', type: 'line', xAxisIndex: 2, yAxisIndex: 2, data: atmSplit.dashed, symbol: 'none', lineStyle: { color: tok.ink, width: 1.5, type: 'dashed' }, silent: true, z: 3 },
  );
  const atmPrints = v.prints.filter((p) => p.iv && p.eligible !== false && p.xc !== null && Math.abs(p.xc) < 0.12 && printTenor(p) === tn && p.lifecycle !== 'CANCELLED');
  series.push({
    id: 'atmPts',
    type: 'scatter',
    xAxisIndex: 2,
    yAxisIndex: 2,
    data: atmPrints.map((p) => ({ value: [ms(p.t), p.iv! * 100], id: p.id })),
    symbol: 'circle',
    symbolSize: 4,
    itemStyle: { color: 'transparent', borderColor: tok.s4, borderWidth: 1 },
    z: 4,
  });
  // 3 · 25Δ RR and BF ±1σ
  series.push(...bandSeries('rr', 3, rr, tok.ink, 0.08), ...bandSeries('bf', 3, bf, tok.muted, 0.1));
  series.push(
    { id: 'rrMid', type: 'line', xAxisIndex: 3, yAxisIndex: 3, data: rr.mid, symbol: 'none', lineStyle: { color: tok.ink, width: 1.4 }, markLine: asOfLine(3), silent: true, z: 3 },
    { id: 'bfMid', type: 'line', xAxisIndex: 3, yAxisIndex: 3, data: bf.mid, symbol: 'none', lineStyle: { color: tok.muted, width: 1.4 }, silent: true, z: 3 },
  );
  // 4 · focus greek by model
  let first = true;
  for (const m of MODELS) {
    if (!models[m.id]) continue;
    const pts = (gs?.[m.id] ?? []).map(([t, y]) => [ms(t), y]);
    series.push({ id: 'g_' + m.id, type: 'line', xAxisIndex: 4, yAxisIndex: 4, data: pts, symbol: 'none', lineStyle: { color: tok[m.tok as keyof Tokens], width: 1.6 }, markLine: first ? asOfLine(4) : undefined, silent: true });
    first = false;
  }
  void greek;
  return {
    animation: false,
    backgroundColor: 'transparent',
    textStyle: { fontFamily: tok.ui },
    grid,
    xAxis,
    yAxis,
    axisPointer: { link: [{ xAxisIndex: 'all' }], triggerTooltip: false },
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: tok['surface-2'],
      borderColor: tok.border,
      textStyle: { color: tok.ink, fontSize: 11.5 },
      formatter: (p: unknown) => printTip(p as { data: { id?: string } }, v),
    },
    dataZoom: [{ id: 'dz', type: 'inside', xAxisIndex: [0, 1, 2, 3, 4], filterMode: 'none', zoomOnMouseWheel: true, moveOnMouseMove: true }],
    series: series as EChartsOption['series'],
  };
}

function compact(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return (v / 1e6).toFixed(1) + 'm';
  if (a >= 1e3) return (v / 1e3).toFixed(0) + 'k';
  return a >= 10 ? v.toFixed(0) : v.toFixed(2);
}

function printTip(p: { data: { id?: string } }, v: View): string {
  const id = p.data?.id;
  const pr = id ? v.prints.find((q) => q.id === id) : null;
  if (!pr) return '';
  const c = v.cfg;
  const edge = pr.iv && pr.surf ? (pr.iv - pr.surf) * 100 : null;
  return `${hhmm(pr.t)} UTC · ${c.base} ${pr.call ? 'call' : 'put'} ${pr.K.toFixed(c.kDp)} · ${dmy(Date.parse(pr.exp) / 1000)}<br>${c.base} ${famt(pr.N)}${pr.capped ? '+' : ''} · USD ${famt(pr.usdN)}<br>IV ${fx(pr.iv ? pr.iv * 100 : null, 2)}%${edge !== null ? ` (${fs(edge, 2)} vs surf)` : ''}${pr.eligible === false ? `<br><span style="opacity:.7">not used: ${pr.reason}</span>` : ''}`;
}

export function MainChart({ v, at, greeks: gs, onPickPrint }: { v: View; at: AsOf; greeks: GreekSeries | null; onPickPrint: (p: Print) => void }) {
  const tok = useTokens();
  const { pair, tf, tenor, greek, models, focus, hoverT, set } = useUi();
  const host = useRef<HTMLElement>(null);
  const [H, setH] = useState(560);
  useEffect(() => {
    if (!host.current) return;
    const ro = new ResizeObserver(([e]) => setH(Math.round(e.contentRect.height)));
    ro.observe(host.current);
    return () => ro.disconnect();
  }, []);

  const option = useMemo(() => (tok ? buildOption(v, at, tok, H, tenor, greek, models, gs, focus?.printId ?? null) : null), [v, at, tok, H, tenor, greek, models, gs, focus?.printId]);
  const L = layout(H);

  const vRef = useRef(v);
  vRef.current = v;
  const pickRef = useRef(onPickPrint);
  pickRef.current = onPickPrint;

  const onReady = useCallback(
    (chart: ECharts) => {
      let raf = 0;
      let pickedAt = 0;
      chart.on('updateAxisPointer', (e: unknown) => {
        const info = (e as { axesInfo?: { axisDim: string; value: number }[] }).axesInfo?.find((a) => a.axisDim === 'x');
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => set({ hoverT: info ? info.value / 1000 : null }));
      });
      chart.on('globalout', () => set({ hoverT: null }));
      chart.on('click', (e: unknown) => {
        const d = (e as { data?: { id?: string } }).data;
        const p = d?.id ? vRef.current.prints.find((q) => q.id === d.id) : null;
        if (p) {
          pickedAt = Date.now();
          pickRef.current(p);
        }
      });
      chart.getZr().on('click', (e: { offsetX: number; offsetY: number }) => {
        setTimeout(() => {
          if (Date.now() - pickedAt < 300) return;
          if (!chart.containPixel({ gridIndex: [0, 1, 2, 3, 4] }, [e.offsetX, e.offsetY])) return;
          const val = chart.convertFromPixel({ xAxisIndex: 0 }, e.offsetX) as unknown as number;
          const t = val / 1000;
          const cur = vRef.current;
          if (t >= cur.head) return set({ asOf: null, playing: false });
          const i = indexAtOrBefore(cur.steps, t);
          if (i >= 0) set({ asOf: cur.steps[i], playing: false });
        }, 0);
      });
      return () => cancelAnimationFrame(raf);
    },
    [set],
  );

  const t = hoverT ?? at.t;
  const bar = lastAtOrBefore(v.bars, t);
  const flow = lastAtOrBefore(v.flow, t);
  const snap = lastAtOrBefore(v.snaps, t);
  const tn = tenorIndex(tenor);
  const pp = snap ? tenorPillars(snap.x, tn) : null;
  const sd = snap ? tenorSd(snap.sd, tn) : null;
  const c = v.cfg;
  const gdef = greekDef(greek);
  const gAt = (m: ModelId) => {
    const s = gs?.[m];
    if (!s?.length) return null;
    let best: number | null = null;
    for (const [tt, y] of s) {
      if (tt <= t) best = y;
      else break;
    }
    return best;
  };
  const flowIn = flow && t - flow.t < v.barSec ? flow : null;

  return (
    <section className="panel chart-panel" aria-label="Spot, SDR flow, implied vol and focus-option greek" ref={host}>
      {option && <EChart option={option} resetKey={`${pair}:${tf}`} setOpts={{ replaceMerge: ['series'], lazyUpdate: true }} onReady={onReady} className="chart-host" style={{ position: 'absolute', inset: 0 }} />}
      {!option && <div className="loading">Loading…</div>}
      <div className="lg" style={{ top: L[0].legend - 2 }}>
        <div className="lg-row">
          <span className="pair">{c.base}/{c.quote}</span>
          <span className="dim">{tf} · UTC{v.daily ? ' · NY close' : ''}</span>
          {bar && (
            <span className="ohlc">
              <span>O</span><b>{bar.o.toFixed(c.dp)}</b><span>H</span><b>{bar.h.toFixed(c.dp)}</b><span>L</span><b>{bar.l.toFixed(c.dp)}</b><span>C</span><b>{bar.c.toFixed(c.dp)}</b>
            </span>
          )}
        </div>
        {!v.daily && (
          <div className="lg-row">
            <span><i className="sw c" />{c.base} call</span>
            <span><i className="sw p" />{c.base} put</span>
            <span className="dim">SDR prints at exec time · size ∝ USD notional</span>
          </div>
        )}
      </div>
      <div className="lg" style={{ top: L[1].legend }}>
        <span className="nm">SDR notional</span>
        <span className="dim">USD m</span>
        <span className="v">{flowIn ? `${fx((flowIn.calls + flowIn.puts) / 1e6, 0)} (${fx(flowIn.calls / 1e6, 0)} C / ${fx(flowIn.puts / 1e6, 0)} P)` : '—'}</span>
      </div>
      <div className="lg" style={{ top: L[2].legend }}>
        <span className="nm">ATM vol</span>
        <span className="dim">{tenor}</span>
        <span className="v">{pp ? `${fx(pp.atm * 100, 2)} ± ${fx(sd!.atm * 100, 2)}` : '—'}</span>
        {snap && !snap.settled && <span className="badge prov" title="Provisional: prints inside the 45-minute settle window may still arrive">prov</span>}
        {snap?.stale[tn] && <span className="badge warn" title="No print has updated this tenor for over a business day">stale</span>}
        <span className="dim">◦ near-ATM prints</span>
      </div>
      <div className="lg" style={{ top: L[3].legend }}>
        <span><i className="swl" style={{ background: 'var(--ink)' }} /><span className="nm">25Δ RR</span></span>
        <span className="v">{pp ? fs(pp.rr25 * 100, 2) : '—'}</span>
        <span><i className="swl" style={{ background: 'var(--muted)' }} /><span className="nm">25Δ BF</span></span>
        <span className="v">{pp ? fx(pp.bf25 * 100, 2) : '—'}</span>
        <span className="dim">{tenor} · vol pts</span>
      </div>
      <div className="lg" style={{ top: L[4].legend }}>
        <span className="nm">Focus</span>
        <select className="mini-sel" aria-label="Greek shown in the focus pane and ladder" value={greek} onChange={(e) => set({ greek: e.target.value as GreekKey })}>
          {GREEKS.map((g) => (
            <option key={g.k} value={g.k}>{g.label}</option>
          ))}
        </select>
        {MODELS.filter((m) => models[m.id]).map((m) => {
          const y = gAt(m.id);
          return (
            <span key={m.id} className="mval" title={m.note}>
              <i style={{ background: `var(--${m.tok})` }} />
              <span className="dim">{m.short}</span>
              <span className="v">{y === null ? '—' : gdef.amt ? famt(y) : fx(y, gdef.d)}</span>
            </span>
          );
        })}
      </div>
    </section>
  );
}
