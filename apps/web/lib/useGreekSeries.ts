'use client';
import { useEffect, useRef, useState } from 'react';
import type { ModelId } from '@volexplorer/quant';
import { computeGreekSeries, type Focus, type GreekInput, type GreekSeries } from './focus';
import type { GreekKey } from './greekdefs';
import { lastAtOrBefore } from './surface';
import type { View } from './view';

let worker: Worker | null | undefined;
let seq = 0;
const pending = new Map<number, (out: GreekSeries | null) => void>();

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = new Worker(new URL('../workers/greeks.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ id: number; out?: GreekSeries; error?: string }>) => {
      pending.get(e.data.id)?.(e.data.out ?? null);
      pending.delete(e.data.id);
    };
    worker.onerror = () => {
      worker = null;
      for (const [, r] of pending) r(null);
      pending.clear();
    };
  } catch {
    worker = null;
  }
  return worker;
}

function run(input: GreekInput): Promise<GreekSeries> {
  const w = getWorker();
  if (!w) return Promise.resolve(computeGreekSeries(input));
  const id = ++seq;
  return new Promise((resolve) => {
    pending.set(id, (out) => resolve(out ?? computeGreekSeries(input)));
    w.postMessage({ id, input });
  });
}

const MAX_PTS = 360;

/** The focus option's greek along the snapshot timeline, one series per enabled model. */
export function useGreekSeries(v: View | null, focus: Focus | null, greek: GreekKey, models: Record<ModelId, boolean>): GreekSeries | null {
  const [out, setOut] = useState<GreekSeries | null>(null);
  const latest = useRef(0);
  useEffect(() => {
    if (!v || !focus || !v.snaps.length) {
      setOut(null);
      return;
    }
    const stride = Math.max(1, Math.ceil(v.snaps.length / MAX_PTS));
    const pts: GreekInput['pts'] = [];
    for (let i = 0; i < v.snaps.length; i += stride) {
      const s = v.snaps[i];
      const S = s.spot ?? lastAtOrBefore(v.bars, s.t)?.c;
      if (S) pts.push({ t: s.t, S, x: s.x });
    }
    const last = v.snaps[v.snaps.length - 1];
    if (pts.length && pts[pts.length - 1].t !== last.t) {
      const S = last.spot ?? lastAtOrBefore(v.bars, last.t)?.c;
      if (S) pts.push({ t: last.t, S, x: last.x });
    }
    const ms = (Object.keys(models) as ModelId[]).filter((m) => models[m]);
    const id = ++latest.current;
    const timer = setTimeout(() => {
      run({ pair: v.cfg, focus, rates: v.rates, greek, models: ms, pts }).then((r) => {
        if (id === latest.current) setOut(r);
      });
    }, 60);
    return () => clearTimeout(timer);
  }, [v, focus, greek, models]);
  return out;
}
