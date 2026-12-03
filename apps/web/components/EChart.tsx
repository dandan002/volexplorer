'use client';
import { useEffect, useRef, useState } from 'react';
import type { ECharts, EChartsOption, SetOptionOpts } from 'echarts';

type EchartsModule = typeof import('echarts');

let loader: Promise<EchartsModule> | null = null;
let glLoader: Promise<unknown> | null = null;
function loadEcharts(gl: boolean): Promise<EchartsModule> {
  loader ??= import('echarts');
  if (!gl) return loader;
  glLoader ??= loader.then(() => import('echarts-gl'));
  return glLoader.then(() => loader!);
}

export interface EChartProps {
  option: EChartsOption | null;
  /** Remount the chart instance when this changes (pair/timeframe switch). */
  resetKey?: string;
  gl?: boolean;
  setOpts?: SetOptionOpts;
  onReady?: (chart: ECharts, echarts: EchartsModule) => void | (() => void);
  className?: string;
  style?: React.CSSProperties;
  ariaLabel?: string;
}

/** Thin ECharts host: lazy-loads the library on the client, resizes with its box, disposes on unmount. */
export function EChart({ option, resetKey, gl = false, setOpts, onReady, className, style, ariaLabel }: EChartProps) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);
  const [ready, setReady] = useState(0);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  useEffect(() => {
    let disposed = false;
    let cleanup: void | (() => void);
    let ro: ResizeObserver | null = null;
    loadEcharts(gl).then((ec) => {
      if (disposed || !el.current) return;
      const c = ec.init(el.current, undefined, { renderer: 'canvas' });
      chart.current = c;
      ro = new ResizeObserver(() => c.resize());
      ro.observe(el.current);
      cleanup = onReadyRef.current?.(c, ec);
      setReady((n) => n + 1);
    });
    return () => {
      disposed = true;
      ro?.disconnect();
      if (typeof cleanup === 'function') cleanup();
      chart.current?.dispose();
      chart.current = null;
    };
  }, [gl, resetKey]);

  useEffect(() => {
    if (chart.current && option) chart.current.setOption(option, setOpts ?? { notMerge: true, lazyUpdate: true });
  }, [option, ready, setOpts]);

  return <div ref={el} className={className} style={style ?? { position: 'absolute', inset: 0 }} role="img" aria-label={ariaLabel} />;
}
