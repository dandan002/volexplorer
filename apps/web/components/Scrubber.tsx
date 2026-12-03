'use client';
import { dayLbl, dmy, hhmm, ago } from '@/lib/format';
import { useUi } from '@/lib/store';
import type { AsOf, View } from '@/lib/view';

export function Scrubber({ v, at }: { v: View; at: AsOf }) {
  const { asOf, playing, set } = useUi();
  const n = v.steps.length;
  const idx = asOf === null ? n - 1 : Math.max(0, at.idx);
  const label = v.daily ? dmy(at.t) : `${hhmm(at.t)} UTC`;
  const sub = asOf === null ? 'live' : v.daily ? `${Math.round((v.head - at.t) / 86400)}d before head` : `${dayLbl(at.t)} · ${ago(v.head - at.t)} before head`;
  return (
    <div className="scrubber panel">
      <button className="icon-btn" aria-label={playing ? 'Pause replay' : 'Play replay'} title="Play replay (Space)" onClick={() => set(playing ? { playing: false } : { playing: true, asOf: asOf === null || idx >= n - 1 ? v.steps[Math.max(0, n - 1 - Math.min(n - 1, v.daily ? 60 : 144))] : asOf })}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          {playing ? (
            <>
              <rect x="2.5" y="1.5" width="2.6" height="9" fill="var(--ink)" />
              <rect x="6.9" y="1.5" width="2.6" height="9" fill="var(--ink)" />
            </>
          ) : (
            <path d="M3 1.5v9l7.5-4.5z" fill="var(--ink)" />
          )}
        </svg>
      </button>
      <div className="track">
        <input
          type="range"
          min={0}
          max={Math.max(0, n - 1)}
          step={1}
          value={idx}
          aria-label="As-of time"
          disabled={n < 2}
          onChange={(e) => {
            const i = Number(e.target.value);
            set({ asOf: i >= n - 1 ? null : v.steps[i], playing: false });
          }}
        />
      </div>
      <div className="asof-read">
        <span className="lbl">As of</span>
        <span className="t">{label}</span>
        <span className="d">{sub}</span>
      </div>
      <button className="btn" disabled={asOf === null} onClick={() => set({ asOf: null, playing: false })}>
        Go live
      </button>
      <span className="kbd">
        <kbd>←</kbd>
        <kbd>→</kbd> step · <kbd>Space</kbd> play · <kbd>L</kbd> live · click chart to pin
      </span>
    </div>
  );
}
