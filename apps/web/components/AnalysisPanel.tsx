'use client';
import { useMemo } from 'react';
import type { EChartsOption } from 'echarts';
import {
  deltaR,
  ensureSabr,
  greeks,
  haganVol,
  impliedVolGK,
  makeCtx,
  MODELS,
  pillarVegas,
  tenorIndex,
  tenorPillars,
  TENORS,
  vvImpliedVol,
  type Greeks,
  type ModelId,
} from '@volexplorer/quant';
import { EChart } from './EChart';
import { ModelToggles } from './ModelToggles';
import { dmy, famt, fx, hhmm } from '@/lib/format';
import { ctxAt, type Focus } from '@/lib/focus';
import { greekDef } from '@/lib/greekdefs';
import { useUi, type TabR } from '@/lib/store';
import { hexA, useTokens, type Tokens } from '@/lib/tokens';
import { smileCurve, tenorSd } from '@/lib/surface';
import { knownAt, printTenor, type AsOf, type View } from '@/lib/view';

const TABS: { k: TabR; label: string }[] = [
  { k: 'smile', label: 'Smile' },
  { k: 'term', label: 'Term' },
  { k: 'greeks', label: 'Greeks' },
  { k: 'ladder', label: 'Spot ladder' },
];

const xLabel = (x: number) => {
  const a = Math.abs(x);
  if (a < 0.02) return 'ATM';
  return `${Math.round((0.5 - a) * 100)}Δ${x > 0 ? 'P' : 'C'}`;
};
/** Axis labels only at the quoted pillars (10Δ, 25Δ, ATM). */
const KEY_X = [0.4, 0.25, 0, -0.25, -0.4];
const keyLabel = (x: number) => (KEY_X.some((k) => Math.abs(k - x) < 1e-6) ? xLabel(x) : '');

const base = (tok: Tokens) => ({
  backgroundColor: 'transparent',
  animation: false,
  textStyle: { fontFamily: tok.ui },
  tooltip: { trigger: 'axis' as const, confine: true, backgroundColor: tok['surface-2'], borderColor: tok.border, textStyle: { color: tok.ink, fontSize: 11.5 } },
});
const axis = (tok: Tokens) => ({
  axisLine: { lineStyle: { color: tok.border } },
  axisTick: { show: false },
  splitLine: { lineStyle: { color: tok.hair } },
  axisLabel: { color: tok.muted, fontFamily: tok.mono, fontSize: 10 },
  nameTextStyle: { color: tok.muted, fontSize: 10 },
});

function smileOption(v: View, at: AsOf, tok: Tokens, tenor: string, models: Record<ModelId, boolean>): { option: EChartsOption; note: string } | null {
  if (!at.snap || !at.S) return null;
  const tn = tenorIndex(tenor);
  const T = TENORS[tn].T;
  const pa = v.cfg.premiumAdjusted;
  const curve = smileCurve(at.snap, at.S, v.rates, tn, pa);
  const refCurve = v.ref && !v.daily ? smileCurve(v.ref, v.ref.spot ?? at.S, v.rates, tn, pa) : null;
  const series: unknown[] = [
    { id: 'lo', type: 'line', data: curve.map((p) => [p.x, (p.v - p.sd) * 100]), stack: 'b', symbol: 'none', lineStyle: { opacity: 0 }, silent: true, tooltip: { show: false } },
    { id: 'band', type: 'line', data: curve.map((p) => [p.x, 2 * p.sd * 100]), stack: 'b', symbol: 'none', lineStyle: { opacity: 0 }, areaStyle: { color: hexA(tok.ink, 0.1) }, silent: true, tooltip: { show: false } },
    { id: 'mid', name: 'Surface', type: 'line', data: curve.map((p) => [p.x, p.v * 100, p.K]), symbol: 'none', lineStyle: { color: tok.ink, width: 2 } },
  ];
  if (refCurve) series.push({ id: 'ref', name: 'Prior close', type: 'line', data: refCurve.map((p) => [p.x, p.v * 100]), symbol: 'none', lineStyle: { color: tok.muted, width: 1.2, type: 'dashed' } });
  const ctx = makeCtx({ S0: at.S, K: curve[Math.floor(curve.length / 2)].K, T, rd: v.rates.rd, rf: v.rates.rf, call: true, p: tenorPillars(at.snap.x, tn), pa });
  let note = '';
  if (models.sabr) {
    const s = ensureSabr(ctx);
    series.push({ id: 'sabr', name: 'SABR', type: 'line', data: curve.map((p) => [p.x, haganVol(ctx.F0, p.K, T, s.a, s.rho, s.nu) * 100]), symbol: 'none', lineStyle: { color: tok.s5, width: 1.4 } });
    note = `SABR α ${s.a.toFixed(4)} ρ ${s.rho.toFixed(2)} ν ${s.nu.toFixed(2)} · fit RMSE ${(s.rmse * 1e4).toFixed(1)} bp`;
  }
  if (models.vv) {
    series.push({ id: 'vv', name: 'Vanna–volga', type: 'line', data: curve.map((p) => [p.x, vvImpliedVol(ctx, p.K) * 100]).filter((d) => Number.isFinite(d[1])), symbol: 'none', lineStyle: { color: tok.s4, width: 1.4 } });
  }
  const from = at.t - 86400;
  const prints = v.prints.filter((p) => p.t >= from && knownAt(p, at.t) && p.iv && p.eligible !== false && p.xc !== null && p.lifecycle !== 'CANCELLED' && printTenor(p) === tn);
  for (const call of [true, false]) {
    series.push({
      id: call ? 'pc' : 'pp',
      name: call ? 'Call prints' : 'Put prints',
      type: 'scatter',
      symbol: call ? 'circle' : 'rect',
      data: prints
        .filter((p) => p.call === call)
        .map((p) => ({
          value: [p.xc!, p.iv! * 100],
          symbolSize: Math.max(4, Math.min(14, 3 + Math.sqrt((p.usdN ?? 1e6) / 1e6))),
          itemStyle: p.applied === false ? { color: 'transparent' } : undefined,
          tip: `${hhmm(p.t)} ${call ? 'C' : 'P'} K ${p.K.toFixed(v.cfg.kDp)} · ${dmy(Date.parse(p.exp) / 1000)} · USD ${famt(p.usdN)} · IV ${fx(p.iv! * 100, 2)}${p.applied === false ? ' · gated' : ''}`,
        })),
      itemStyle: { color: hexA(call ? tok.s1 : tok.s2, 0.6), borderColor: call ? tok.s1 : tok.s2 },
      tooltip: { trigger: 'item', formatter: (q: { data: { tip: string } }) => q.data.tip },
      z: 5,
    });
  }
  const lo = Math.min(...curve.map((p) => p.v - p.sd)) * 100;
  const hi = Math.max(...curve.map((p) => p.v + p.sd)) * 100;
  // scale to the surface; prints far off it are clipped and counted
  const pad = Math.max(0.6, (hi - lo) * 0.6);
  const yMin = Math.floor((lo - pad) * 2) / 2;
  const yMax = Math.ceil((hi + pad) * 2) / 2;
  const off = prints.filter((p) => p.iv! * 100 < yMin || p.iv! * 100 > yMax).length;
  return {
    note: `${prints.length} prints in the ${tenor} bucket over 24h${off ? ` (${off} off scale)` : ''} · hollow = gated${note ? ' · ' + note : ''}`,
    option: {
      ...base(tok),
      grid: { left: 44, right: 14, top: 10, bottom: 30 },
      legend: { show: false },
      xAxis: { type: 'value', min: -0.45, max: 0.45, inverse: true, interval: 0.05, ...axis(tok), splitLine: { show: false }, axisLabel: { ...axis(tok).axisLabel, formatter: keyLabel } },
      yAxis: { type: 'value', min: yMin, max: yMax, ...axis(tok), axisLabel: { ...axis(tok).axisLabel, formatter: (y: number) => y.toFixed(1) } },
      tooltip: {
        ...base(tok).tooltip,
        formatter: (ps: unknown) => {
          const arr = ps as { seriesId: string; seriesName: string; data: number[]; color: string }[];
          const mid = arr.find((p) => p.seriesId === 'mid');
          if (!mid) return '';
          const head = `${xLabel(mid.data[0])} · K ${mid.data[2].toFixed(v.cfg.kDp)}`;
          return [head, ...arr.filter((p) => !['lo', 'band'].includes(p.seriesId)).map((p) => `${p.seriesName} <b>${p.data[1].toFixed(2)}</b>`)].join('<br>');
        },
      },
      series: series as EChartsOption['series'],
    },
  };
}

function termOption(v: View, at: AsOf, tok: Tokens): EChartsOption | null {
  if (!at.snap) return null;
  const s = at.snap;
  const r = v.daily ? null : v.ref;
  const cats = TENORS.map((t) => t.k);
  const col = (snap: typeof s, q: number) => TENORS.map((_, i) => snap.x[i * 5 + q] * 100);
  const sdA = TENORS.map((_, i) => tenorSd(s.sd, i).atm * 100);
  const atm = col(s, 0);
  const series: unknown[] = [
    { id: 'lo', type: 'line', data: atm.map((a, i) => a - sdA[i]), stack: 'b', symbol: 'none', lineStyle: { opacity: 0 }, silent: true, tooltip: { show: false } },
    { id: 'band', type: 'line', data: sdA.map((d) => 2 * d), stack: 'b', symbol: 'none', lineStyle: { opacity: 0 }, areaStyle: { color: hexA(tok.ink, 0.1) }, silent: true, tooltip: { show: false } },
    { id: 'atm', name: 'ATM', type: 'line', data: atm, symbol: 'circle', symbolSize: 5, lineStyle: { color: tok.ink, width: 2 }, itemStyle: { color: tok.ink } },
    { id: 'rr', name: '25Δ RR', type: 'line', yAxisIndex: 1, data: col(s, 1), symbol: 'rect', symbolSize: 5, lineStyle: { color: tok.s1, width: 1.5 }, itemStyle: { color: tok.s1 } },
    { id: 'bf', name: '25Δ BF', type: 'line', yAxisIndex: 1, data: col(s, 2), symbol: 'triangle', symbolSize: 6, lineStyle: { color: tok.s3, width: 1.5 }, itemStyle: { color: tok.s3 } },
  ];
  if (r) {
    series.push(
      { id: 'atmR', name: 'ATM prior close', type: 'line', data: col(r, 0), symbol: 'none', lineStyle: { color: tok.ink, width: 1, type: 'dashed', opacity: 0.6 } },
      { id: 'rrR', name: 'RR prior close', type: 'line', yAxisIndex: 1, data: col(r, 1), symbol: 'none', lineStyle: { color: tok.s1, width: 1, type: 'dashed', opacity: 0.6 } },
      { id: 'bfR', name: 'BF prior close', type: 'line', yAxisIndex: 1, data: col(r, 2), symbol: 'none', lineStyle: { color: tok.s3, width: 1, type: 'dashed', opacity: 0.6 } },
    );
  }
  return {
    ...base(tok),
    grid: { left: 44, right: 44, top: 26, bottom: 26 },
    legend: { top: 0, left: 40, itemWidth: 12, itemHeight: 6, textStyle: { color: tok['ink-2'], fontSize: 10.5 }, data: ['ATM', '25Δ RR', '25Δ BF'] },
    xAxis: { type: 'category', data: cats, boundaryGap: false, ...axis(tok) },
    yAxis: [
      { type: 'value', scale: true, ...axis(tok) },
      { type: 'value', scale: true, ...axis(tok), splitLine: { show: false } },
    ],
    tooltip: { ...base(tok).tooltip, valueFormatter: (x: unknown) => (typeof x === 'number' ? x.toFixed(2) : String(x)) },
    series: series as EChartsOption['series'],
  };
}

function ladderOption(v: View, at: AsOf, tok: Tokens, focus: Focus, greekK: ReturnType<typeof greekDef>, models: Record<ModelId, boolean>): EChartsOption | null {
  if (!at.snap || !at.S) return null;
  const x = ctxAt(v.cfg, focus, v.rates, at.t, at.S, at.snap.x);
  if (!x) return null;
  const w = Math.max(0.01, 2.5 * x.p.atm * Math.sqrt(x.T));
  const xs = Array.from({ length: 41 }, (_, i) => at.S! * (1 - w + (2 * w * i) / 40));
  const series = MODELS.filter((m) => models[m.id]).map((m) => ({
    id: m.id,
    name: m.name,
    type: 'line' as const,
    symbol: 'none',
    lineStyle: { color: tok[m.tok as keyof Tokens], width: 2 },
    itemStyle: { color: tok[m.tok as keyof Tokens] },
    data: xs.map((s) => {
      try {
        return [s, greekK.f(greeks(m.id, x, s), focus.N, v.cfg.pipFactor)];
      } catch {
        return [s, null];
      }
    }),
    markLine:
      m.id === MODELS.find((mm) => models[mm.id])!.id
        ? {
            silent: true,
            symbol: 'none',
            label: { color: tok.muted, fontSize: 10, fontFamily: tok.mono, formatter: (p: { name: string }) => p.name },
            lineStyle: { color: tok['ink-2'], type: 'solid' as const, width: 1 },
            data: [{ xAxis: at.S!, name: 'spot' }, { xAxis: focus.K, name: 'K', lineStyle: { color: tok.border } }],
          }
        : undefined,
  }));
  return {
    ...base(tok),
    grid: { left: 60, right: 18, top: 14, bottom: 30 },
    xAxis: { type: 'value', min: xs[0], max: xs[xs.length - 1], ...axis(tok), axisLabel: { ...axis(tok).axisLabel, hideOverlap: true, formatter: (s: number) => s.toFixed(Math.min(v.cfg.dp, 4)) } },
    yAxis: { type: 'value', scale: true, ...axis(tok), axisLabel: { ...axis(tok).axisLabel, formatter: (y: number) => (greekK.amt ? famt(y) : y.toFixed(greekK.d ?? 2)) } },
    tooltip: { ...base(tok).tooltip, valueFormatter: (y: unknown) => (typeof y === 'number' ? (greekK.amt ? famt(y) : y.toFixed(greekK.d ?? 2)) : '—') },
    series: series as EChartsOption['series'],
  };
}

function GreeksTable({ v, at, focus }: { v: View; at: AsOf; focus: Focus }) {
  const { models, R, set } = useUi();
  const c = v.cfg;
  const x = at.snap && at.S ? ctxAt(c, focus, v.rates, at.t, at.S, at.snap.x) : null;
  const data = useMemo(() => {
    if (!x) return null;
    const ms = MODELS.filter((m) => models[m.id]);
    const G: Partial<Record<ModelId, Greeks>> = {};
    for (const m of ms) G[m.id] = greeks(m.id, x);
    return { ms, G, pv: pillarVegas(at.snap!.x, x), sabr: x.sabr };
  }, [x, models, at.snap]);
  if (!x || !data) return <div className="empty">The focus option has expired at this as-of time. Pick a later time or a longer expiry.</div>;
  const { ms, G, pv, sabr } = data;
  const N = focus.N;
  const q = c.quote;
  const ef = Math.exp(v.rates.rf * x.T);
  const rows: [string, string, (g: Greeks) => string][] = [
    ['Vol used', '%', (g) => fx(impliedVolGK(g.p0, g.S, focus.K, x.T, v.rates.rd, v.rates.rf, focus.call) * 100, 2)],
    ['Premium', `${q} pips`, (g) => fx(g.p0 * c.pipFactor, 1)],
    ['Premium', q, (g) => famt(g.p0 * N)],
    ['Delta, spot', '%', (g) => fx(g.delta * 100, 1)],
    ['Delta, forward', '%', (g) => fx(g.delta * ef * 100, 1)],
    ['Delta, premium-adj.', '%', (g) => fx((g.delta - g.p0 / g.S) * 100, 1)],
    ['Delta hedge', c.base, (g) => famt(-g.delta * N)],
    ['Gamma', 'Δ% per 1%', (g) => fx(g.gamma * g.S, 2)],
    ['Vega', `${q} per vol pt`, (g) => famt(g.vega * N)],
    ['Vanna', 'Δ% per vol pt', (g) => fx(g.vanna * 100, 2)],
    ['Volga', `${q} vega per vol pt`, (g) => famt(g.volga * N)],
    ['Theta', `${q} per day`, (g) => famt(g.theta * N)],
    ['Charm', 'Δ% per day', (g) => fx(g.charm * 100, 2)],
  ];
  const dR = deltaR(x, R);
  return (
    <>
      <div className="panel-sub" style={{ paddingLeft: 2 }}>
        <ModelToggles />
      </div>
      <table className="grid compact">
        <thead>
          <tr>
            <th>Greek</th>
            {ms.map((m) => (
              <th key={m.id} title={m.name}>
                <i className="swl" style={{ background: `var(--${m.tok})` }} />
                {m.short}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td className="lbl">
                {r[0]}
                <small>{r[1]}</small>
              </td>
              {ms.map((m) => (
                <td key={m.id}>{r[2](G[m.id]!)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="panel-sub" style={{ paddingLeft: 4 }}>
        <span className="r-slider">
          <label htmlFor="rS">Smile dynamics R</label>
          <input id="rS" type="range" min={0} max={2} step={0.05} value={R} onChange={(e) => set({ R: Number(e.target.value) })} />
          <span className="num">{R.toFixed(2)}</span>
        </span>
        <span>
          Δ<sub>R</sub> <b className="num">{fx(dR * 100, 2)}%</b>
        </span>
        <span className="dim">R = 0 sticky delta · 1 sticky strike · ≈2 local vol</span>
      </div>
      <table className="grid compact">
        <thead>
          <tr>
            <th>Vega by pillar</th>
            <th>ATM</th>
            <th>25 RR</th>
            <th>25 BF</th>
            <th>10 RR</th>
            <th>10 BF</th>
          </tr>
        </thead>
        <tbody>
          {pv.map((r) => (
            <tr key={r.tenor}>
              <td className="lbl">
                {r.tenor}
                <small>{q} per vol pt</small>
              </td>
              <td>{famt(r.atm * N)}</td>
              <td>{famt(r.rr25 * N)}</td>
              <td>{famt(r.bf25 * N)}</td>
              <td>{famt(r.rr10 * N)}</td>
              <td>{famt(r.bf10 * N)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="foot">
        <b>T</b> {(x.T * 365).toFixed(1)}d · <b>spot</b> {at.S!.toFixed(c.dp)} · <b>fwd</b> {x.F0.toFixed(c.dp)} · <b>r<sub>d</sub></b> {fx(v.rates.rd * 100, 2)}% · <b>r<sub>f</sub>+basis</b> {fx(v.rates.rf * 100, 2)}%
        {sabr ? ` · SABR α ${sabr.a.toFixed(4)} ρ ${sabr.rho.toFixed(2)} ν ${sabr.nu.toFixed(2)} (RMSE ${(sabr.rmse * 1e4).toFixed(1)} bp)` : ''}
        <br />
        {ms.map((m) => (
          <span key={m.id}>
            <b>{m.name}:</b> {m.note}{' '}
          </span>
        ))}
        <br />
        <b>Market convention:</b>{' '}
        {c.premiumAdjusted ? `premium in ${c.base}, so dealers quote premium-adjusted delta for this pair.` : `premium in ${c.quote}, so spot delta is not premium-adjusted for this pair.`} Greeks are finite differences on each model&apos;s own pricer: spot ±0.1%, vol ±1 pt (parallel), one calendar day.
      </div>
    </>
  );
}

export function AnalysisPanel({ v, at }: { v: View; at: AsOf }) {
  const tok = useTokens();
  const { tabR, tenor, models, focus, greek, set, pair } = useUi();
  const gk = greekDef(greek);
  const built = useMemo(() => {
    if (!tok) return null;
    if (tabR === 'smile') {
      const r = smileOption(v, at, tok, tenor, models);
      return r && { option: r.option, sub: <><span className="ttl">{tenor} smile</span><span className="dim">{r.note}</span></> };
    }
    if (tabR === 'term') {
      const o = termOption(v, at, tok);
      return o && { option: o, sub: <><span className="ttl">Term structure</span><span className="dim">pillar tenors · ATM ±1σ{v.daily ? '' : ' · dashed = prior close'}</span></> };
    }
    if (tabR === 'ladder' && focus) {
      const o = ladderOption(v, at, tok, focus, gk, models);
      return o && { option: o, sub: <><span className="ttl">{gk.label}</span><span className="dim">across spot · each model&apos;s own smile dynamics</span><ModelToggles /></> };
    }
    return null;
  }, [tok, tabR, v, at, tenor, models, focus, gk]);

  return (
    <section className="panel">
      <div className="panel-head">
        <div className="tabs" role="tablist" aria-label="Smile and greeks views">
          {TABS.map((t) => (
            <button key={t.k} className="tab" role="tab" aria-selected={tabR === t.k} onClick={() => set({ tabR: t.k })}>
              {t.label}
            </button>
          ))}
        </div>
      </div>
      {tabR === 'greeks' ? (
        <>
          <div className="panel-sub">
            <span className="ttl">Greeks by model</span>
            {focus && <span className="dim">{focusLabel(v, focus)} · {v.daily ? dmy(at.t) : `${hhmm(at.t)} UTC`}</span>}
          </div>
          <div className="table-wrap">{focus ? <GreeksTable v={v} at={at} focus={focus} /> : <div className="empty">Pick a print or set a focus option.</div>}</div>
        </>
      ) : (
        <>
          <div className="panel-sub">{built?.sub ?? <span className="dim">{tabR === 'ladder' ? 'The focus option has expired at this as-of time.' : 'No surface yet for this time.'}</span>}</div>
          <div className="plot">{built && <EChart option={built.option} resetKey={`${pair}:${tabR}`} />}</div>
        </>
      )}
    </section>
  );
}

export function focusLabel(v: View, f: Focus): string {
  const c = v.cfg;
  return `${c.base} ${f.call ? 'call' : 'put'} ${f.K.toFixed(c.kDp)} · ${dmy(f.expTs)} · ${c.base} ${famt(f.N)}`;
}

