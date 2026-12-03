'use client';
import { create } from 'zustand';
import type { ModelId, TenorKey } from '@volexplorer/quant';
import type { Focus } from './focus';
import type { GreekKey } from './greekdefs';
import type { DailyPayload, IntradayPayload, Tf, WatchRow, JobStatus } from './types';

export type TabL = 'surface' | 'change' | 'flow';
export type TabR = 'smile' | 'term' | 'greeks' | 'ladder';
export type ChangeRef = '1h' | 'close' | '1d';

export interface UiState {
  pair: string;
  tf: Tf;
  tenor: TenorKey;
  /** As-of time (epoch s), null = live head. */
  asOf: number | null;
  playing: boolean;
  hoverT: number | null;
  tabL: TabL;
  tabR: TabR;
  greek: GreekKey;
  models: Record<ModelId, boolean>;
  changeRef: ChangeRef;
  R: number;
  focus: Focus | null;
  intraday: IntradayPayload | null;
  daily: DailyPayload | null;
  watch: WatchRow[];
  jobs: JobStatus[];
  loading: boolean;
  error: string | null;
  set: (p: Partial<UiState>) => void;
}

export const useUi = create<UiState>((set) => ({
  pair: 'EURUSD',
  tf: '5m',
  tenor: '1M',
  asOf: null,
  playing: false,
  hoverT: null,
  tabL: 'surface',
  tabR: 'smile',
  greek: 'dS',
  models: { flat: true, ss: true, sd: true, vv: true, sabr: true },
  changeRef: 'close',
  R: 0,
  focus: null,
  intraday: null,
  daily: null,
  watch: [],
  jobs: [],
  loading: true,
  error: null,
  set: (p) => set(p),
}));
