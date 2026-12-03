'use client';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { TenorKey } from '@volexplorer/quant';
import { ago, dmy, hhmm } from '@/lib/format';
import { useUi } from '@/lib/store';
import type { Tf } from '@/lib/types';
import type { View } from '@/lib/view';

const TFS: Tf[] = ['1m', '5m', '15m', '1H'];
const TENOR_KEYS: TenorKey[] = ['1W', '1M', '3M', '6M', '1Y'];

function fxOpen(t: number): boolean {
  const d = new Date(t * 1000);
  const dow = d.getUTCDay();
  const h = d.getUTCHours();
  if (dow === 6) return false;
  if (dow === 5 && h >= 22) return false;
  if (dow === 0 && h < 21) return false;
  return true;
}

function Clock() {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now() / 1000);
    const id = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(id);
  }, []);
  if (now === null) return <span className="clock">&nbsp;</span>;
  const d = new Date(now * 1000);
  return <span className="clock">{d.toISOString().slice(11, 19)} UTC</span>;
}

function Status({ v }: { v: View | null }) {
  const { asOf, jobs, error } = useUi();
  if (error) return <div className="status err" title={error}><span className="dot" />Data error</div>;
  if (!v) return <div className="status replay"><span className="dot" />Loading</div>;
  if (asOf !== null) return <div className="status replay"><span className="dot" />Replay</div>;
  const now = Date.now() / 1000;
  const lag = now - v.head;
  const failing = jobs.filter((j) => j.ok === false);
  const title = [
    `Surface head ${dmy(v.head)} ${hhmm(v.head)} UTC (${ago(lag)} ago)`,
    v.settledThrough ? `Settled through ${hhmm(v.settledThrough)} UTC; later snapshots are provisional` : '',
    'SDR data reaches DTCC with a short delay and is published in ~20 s slices; prints are settled after 45 minutes.',
    ...jobs.map((j) => `${j.job}: ${j.ok === false ? 'FAILED' : j.ok ? 'ok' : 'running'} ${ago(now - (j.finished ?? j.started))} ago${j.error ? ' — ' + j.error : ''}`),
  ]
    .filter(Boolean)
    .join('\n');
  if (v.daily) return <div className="status" title={title}><span className="dot" />EOD · {dmy(v.head)}</div>;
  if (!fxOpen(now)) return <div className="status replay" title={title}><span className="dot" />Market closed · last {dmy(v.head)} {hhmm(v.head)}</div>;
  const cls = failing.length ? 'status err' : lag > 40 * 60 ? 'status stale' : 'status';
  const label = failing.length ? `${failing.length} job${failing.length > 1 ? 's' : ''} failing` : lag > 40 * 60 ? 'Delayed' : 'Live';
  return (
    <div className={cls} title={title}>
      <span className="dot" />
      {label} · surface {hhmm(v.head)}
    </div>
  );
}

export function TopBar({ v, pairs, email }: { v: View | null; pairs: { id: string; name: string; desc: string }[]; email: string | null }) {
  const { pair, tf, tenor, set } = useUi();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const cur = pairs.find((p) => p.id === pair) ?? pairs[0];
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  return (
    <header className="topbar panel">
      <div className="brand" aria-label="volexplorer">
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <path d="M2 6 Q10 13 18 4" fill="none" stroke="var(--s1)" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M2 10 Q10 16 18 8.5" fill="none" stroke="var(--ink-2)" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M2 14 Q10 19 18 13" fill="none" stroke="var(--muted)" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
        <span className="wordmark">volexplorer</span>
      </div>
      <div className="pair-wrap" ref={wrap}>
        <button className="pair-btn" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
          <strong>{cur.name}</strong>
          <span className="desc">{cur.desc} · OTC options</span>
          <span className="caret">▼</span>
        </button>
        {open && (
          <div className="menu" role="listbox">
            {pairs.map((p) => (
              <button
                key={p.id}
                role="option"
                aria-selected={p.id === pair}
                onClick={() => {
                  setOpen(false);
                  if (p.id !== pair) router.push(`/${p.id}`);
                }}
              >
                <span>{p.name}</span>
                <span>{p.desc}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="seg" role="group" aria-label="Timeframe">
        {TFS.map((t) => (
          <button key={t} aria-pressed={tf === t} onClick={() => set({ tf: t, asOf: null, playing: false })}>
            {t}
          </button>
        ))}
        <span className="seg-div" />
        <button aria-pressed={tf === '1D'} onClick={() => set({ tf: '1D', asOf: null, playing: false })}>
          1D
        </button>
      </div>
      <div className="seg" role="group" aria-label="Tenor">
        <span className="seg-lbl">Tenor</span>
        {TENOR_KEYS.map((k) => (
          <button key={k} aria-pressed={tenor === k} onClick={() => set({ tenor: k })}>
            {k}
          </button>
        ))}
      </div>
      <div className="spacer" />
      <Status v={v} />
      <Clock />
      {email && (
        <form action="/auth/signout" method="post">
          <button className="signout" type="submit" title={`Signed in as ${email}`}>
            Sign out
          </button>
        </form>
      )}
    </header>
  );
}
