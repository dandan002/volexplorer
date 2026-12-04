'use client';
import { useMemo } from 'react';
import { addDays, expiryTs, isoDate, pillarsAt, tenorLabel, TENORS, atmDnsStrike } from '@volexplorer/quant';
import { useRouter } from 'next/navigation';
import { dmy, famt, fs, fx, hhmm, hhmmss } from '@/lib/format';
import type { Focus } from '@/lib/focus';
import { useUi } from '@/lib/store';
import { fwd, YEAR } from '@/lib/surface';
import { knownAt, type AsOf, type View } from '@/lib/view';
import type { Print } from '@/lib/types';

export function Watchlist({ pairs }: { pairs: { id: string; name: string }[] }) {
  const { watch, pair } = useUi();
  const router = useRouter();
  const go = (id: string) => id !== pair && router.push(`/${id}`);
  return (
    <section className="panel">
      <div className="side-head">
        <h2>Watchlist</h2>
        <span className="meta">G10 · OTC</span>
      </div>
      <table className="watch">
        <thead>
          <tr>
            <th>Pair</th>
            <th>Last</th>
            <th>Chg</th>
            <th>ATM 1M</th>
            <th>RR 1M</th>
          </tr>
        </thead>
        <tbody>
          {pairs.map((p) => {
            const w = watch.find((r) => r.pair === p.id);
            const dp = p.id.includes('JPY') ? 3 : 5;
            return (
              <tr key={p.id} aria-selected={p.id === pair} tabIndex={0} onClick={() => go(p.id)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), go(p.id))}>
                <td>{p.name}</td>
                <td>{w?.spot ? w.spot.toFixed(dp) : '—'}</td>
                <td className={w?.chg == null ? '' : w.chg >= 0 ? 'upc' : 'dnc'}>{w?.chg == null ? '—' : `${fs(w.chg * 100, 2)}%`}</td>
                <td>{w?.atm1m ? fx(w.atm1m * 100, 2) : '—'}</td>
                <td>{w?.rr1m != null ? fs(w.rr1m * 100, 2) : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

export function atmFocus(v: View, at: AsOf, call: boolean, expTs: number, N: number): Focus | null {
  if (!at.snap || !at.S) return null;
  const T = (expTs - at.t) / YEAR;
  if (T <= 0) return null;
  const p = pillarsAt(at.snap.x, T);
  const K = atmDnsStrike(fwd(at.S, v.rates, T), p.atm, T, v.cfg.premiumAdjusted);
  return { call, K: Math.round(K / v.cfg.kTick) * v.cfg.kTick, expTs, N, printId: null };
}

export function tenorExpiry(v: View, t: number, days: number): number {
  return expiryTs(addDays(isoDate(t), days), v.cfg.cut);
}

export function FocusOption({ v, at }: { v: View; at: AsOf }) {
  const { focus, set } = useUi();
  const c = v.cfg;
  const opts = useMemo(() => {
    const o = TENORS.map((tn) => {
      const e = tenorExpiry(v, at.t, tn.d);
      return { v: e, l: `${tn.k} · ${dmy(e)}` };
    });
    if (focus && !o.some((x) => x.v === focus.expTs)) o.unshift({ v: focus.expTs, l: `${dmy(focus.expTs)} (print)` });
    return o;
  }, [v, at.t, focus]);
  if (!focus) return null;
  const upd = (p: Partial<Focus>) => set({ focus: { ...focus, ...p, printId: null } });
  const days = (focus.expTs - at.t) / 86400;
  const pr = focus.printId ? v.prints.find((q) => q.id === focus.printId) : null;
  return (
    <section className="panel">
      <div className="side-head">
        <h2>Focus option</h2>
        <button
          className="btn"
          title="Set strike to ATM (delta-neutral) at the as-of time"
          onClick={() => {
            const f = atmFocus(v, at, focus.call, focus.expTs, focus.N);
            if (f) set({ focus: f });
          }}
        >
          ATM strike
        </button>
      </div>
      <div className="focus-body">
        <div className="focus-sum">
          <b>
            {c.base} {focus.call ? 'call' : 'put'} / {c.quote} {focus.call ? 'put' : 'call'}
          </b>{' '}
          · K <b>{focus.K.toFixed(c.kDp)}</b>
          <br />
          Expires <b>{dmy(focus.expTs)}</b> {c.cut === 'NY' ? '10:00 NY' : '15:00 Tokyo'} cut ({days > 0 ? `${days.toFixed(1)}d` : 'expired'}) · <b>{c.base} {famt(focus.N)}</b>
        </div>
        <div className="focus-grid">
          <div className="field">
            <label>Type</label>
            <div className="seg">
              {[true, false].map((call) => (
                <button key={String(call)} aria-pressed={focus.call === call} onClick={() => upd({ call })}>
                  {c.base} {call ? 'call' : 'put'}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <label htmlFor="fExp">Expiry</label>
            <select id="fExp" value={focus.expTs} onChange={(e) => upd({ expTs: Number(e.target.value) })}>
              {opts.map((o) => (
                <option key={o.v} value={o.v}>{o.l}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="fK">Strike</label>
            <input
              id="fK"
              key={`k${focus.K}`}
              type="number"
              inputMode="decimal"
              step={c.kTick}
              defaultValue={focus.K.toFixed(c.kDp)}
              onBlur={(e) => {
                const k = parseFloat(e.target.value);
                if (k > 0 && k !== focus.K) upd({ K: k });
              }}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            />
          </div>
          <div className="field">
            <label htmlFor="fN">Notional ({c.base} m)</label>
            <input
              id="fN"
              key={`n${focus.N}`}
              type="number"
              min={1}
              step={5}
              inputMode="decimal"
              defaultValue={(focus.N / 1e6).toFixed(0)}
              onBlur={(e) => {
                const n = parseFloat(e.target.value);
                if (n > 0 && n * 1e6 !== focus.N) upd({ N: n * 1e6 });
              }}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            />
          </div>
        </div>
        <div className="src">
          {pr
            ? `From SDR print ${pr.id} at ${hhmm(pr.t)} UTC · ` +
              (pr.iv ? `traded at ${fx(pr.iv * 100, 2)}%${pr.surf ? ` (${fs((pr.iv - pr.surf) * 100, 2)} vs surface)` : ''}` : `no implied vol${pr.reason ? ` (${REASON[pr.reason] ?? pr.reason})` : ''}`)
            : 'Custom option. Click a print in the tape or on the chart to load it here.'}
        </div>
      </div>
    </section>
  );
}

const REASON: Record<string, string> = {
  NOT_VANILLA: 'not a vanilla (exotic or digital)',
  CAPPED: 'notional capped at dissemination, premium per unit unknown',
  NO_PREMIUM: 'no premium reported',
  PREMIUM_CCY: 'premium in a third currency',
  NO_SPOT: 'no spot at execution time',
  NO_RATES: 'no rate fixing yet',
  EXPIRED: 'already expired',
  TOO_SHORT: 'under 5 days to expiry',
  TOO_LONG: 'beyond the 1Y pillar',
  BAD_NOTIONAL: 'inconsistent notionals',
  IV_FAILED: 'premium outside no-arbitrage bounds',
  NONSTD: 'non-standard terms',
  IV_IMPLAUSIBLE: 'implied vol implausible vs the prior',
};

function tip(p: Print, v: View): string {
  const c = v.cfg;
  const lines = [
    `Dissemination ID ${p.id} · exec ${hhmmss(p.t)} UTC${p.dt ? ` · disseminated ${hhmmss(p.dt)}` : ''}`,
    `${p.product} ${p.call ? 'CALL' : 'PUT'} ${c.base} · K ${p.K} · expiry ${p.exp}`,
    `Notional ${c.base} ${p.N?.toLocaleString('en-US') ?? '—'}${p.capped ? '+ (capped)' : ''} · USD ${famt(p.usdN)}`,
    `Premium ${p.premCcy ?? ''} ${p.prem?.toLocaleString('en-US') ?? '—'}`,
  ];
  if (p.spot) lines.push(`Spot at exec ${p.spot.toFixed(c.dp)}${p.fwd ? ` · fwd ${p.fwd.toFixed(c.dp)}` : ''}`);
  if (p.iv) lines.push(`IV ${(p.iv * 100).toFixed(2)}% ± ${((p.ivErr ?? 0) * 100).toFixed(2)}${p.surf ? ` · surface ${(p.surf * 100).toFixed(2)}% · z ${fx(p.z, 1)}` : ''}`);
  if (p.eligible === false && p.reason) lines.push(`Not used: ${REASON[p.reason] ?? p.reason}`);
  if (p.applied === false) lines.push(`Gated by the filter (${p.kind ?? 'outlier'})`);
  if (p.pkg) lines.push('Part of a package');
  if (p.lifecycle !== 'LIVE') lines.push(`Lifecycle: ${p.lifecycle}`);
  lines.push(p.status === 'final' ? 'Final (confirmed by the EOD file)' : 'Provisional (from an intraday slice)');
  return lines.join('\n');
}

export function Tape({ v, at, onPick }: { v: View; at: AsOf; onPick: (p: Print) => void }) {
  const focus = useUi((s) => s.focus);
  const c = v.cfg;
  const rows = useMemo(() => {
    const out: Print[] = [];
    for (let i = v.prints.length - 1; i >= 0 && out.length < 400; i--) {
      const p = v.prints[i];
      if (knownAt(p, at.t)) out.push(p);
    }
    return out;
  }, [v.prints, at.t]);
  const known = useMemo(() => v.prints.filter((p) => knownAt(p, at.t) && p.lifecycle !== 'CANCELLED'), [v.prints, at.t]);
  const tot = known.reduce((a, p) => a + (p.usdN ?? 0), 0);
  return (
    <section className="panel tape">
      <div className="side-head">
        <h2>SDR prints</h2>
        <span className="meta">{v.daily ? '' : `${known.length} · USD ${famt(tot)}`}</span>
      </div>
      <div className="tape-scroll">
        <table className="tp">
          <thead>
            <tr>
              <th>Exec UTC</th>
              <th>Strike</th>
              <th>Expiry</th>
              <th title={`Notional, ${c.base} millions (+ = capped at dissemination)`}>Notl m</th>
              <th>IV</th>
              <th title="Print implied vol minus the filtered surface at that strike just before the print, in vol points">vs surf</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const edge = p.iv && p.surf ? (p.iv - p.surf) * 100 : null;
              const exp = p.expTs ?? Date.parse(p.exp) / 1000;
              const days = Number.isFinite(exp) ? Math.round((exp - p.t) / 86400) : null;
              const cls = [p.eligible === false || p.lifecycle === 'CANCELLED' ? 'dim' : '', p.applied === false ? 'gated' : '', p.status === 'provisional' ? 'prov' : ''].join(' ').trim();
              return (
                <tr key={p.id} aria-selected={p.id === focus?.printId} title={tip(p, v)} className={cls || undefined} onClick={() => onPick(p)}>
                  <td>
                    {hhmm(p.t)}
                    {p.pkg && <span className="flag">pkg</span>}
                    {p.lifecycle === 'CANCELLED' && <span className="flag">cxl</span>}
                  </td>
                  <td>
                    <span className="typ" title={p.call ? `${c.base} call` : `${c.base} put`}>
                      <i className={`sw ${p.call ? 'c' : 'p'}`} />
                      {p.K.toFixed(c.kDp)}
                    </span>
                  </td>
                  <td>{days !== null ? tenorLabel(days) : p.exp}</td>
                  <td>
                    {p.N ? (p.N / 1e6).toFixed(p.N < 1e7 ? 1 : 0) : '—'}
                    {p.capped ? '+' : ''}
                  </td>
                  <td>{p.iv ? fx(p.iv * 100, 2) : '—'}</td>
                  <td className={edge === null ? '' : edge > 0.5 ? 'edge-pos' : edge < -0.5 ? 'edge-neg' : ''}>{edge === null ? '' : fs(edge, 2)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!rows.length && <div className="empty">{v.daily ? 'Per-print history is shown on intraday timeframes. Daily SDR notional is in the flow pane of the chart.' : 'No prints yet at this as-of time.'}</div>}
      </div>
    </section>
  );
}
