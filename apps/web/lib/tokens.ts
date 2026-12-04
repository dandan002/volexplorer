'use client';
import { useEffect, useState } from 'react';

export type Tokens = Record<
  'bg' | 'surface' | 'surface-2' | 'surface-3' | 'hair' | 'border' | 'ink' | 'ink-2' | 'muted' | 'up' | 'down' | 'good' | 's1' | 's2' | 's3' | 's4' | 's5',
  string
> & { mono: string; ui: string };

const NAMES = ['bg', 'surface', 'surface-2', 'surface-3', 'hair', 'border', 'ink', 'ink-2', 'muted', 'up', 'down', 'good', 's1', 's2', 's3', 's4', 's5'] as const;

export function readTokens(): Tokens {
  const cs = getComputedStyle(document.documentElement);
  const t = {} as Tokens;
  for (const n of NAMES) t[n] = cs.getPropertyValue(`--${n}`).trim();
  t.mono = cs.getPropertyValue('--font-num').trim();
  t.ui = cs.getPropertyValue('--font-ui').trim();
  return t;
}

/** Design tokens from CSS variables; re-read when the colour scheme flips. */
export function useTokens(): Tokens | null {
  const [tok, setTok] = useState<Tokens | null>(null);
  useEffect(() => {
    setTok(readTokens());
    const mq = matchMedia('(prefers-color-scheme: light)');
    const on = () => setTok(readTokens());
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return tok;
}

export function hexA(hex: string, a: number): string {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
