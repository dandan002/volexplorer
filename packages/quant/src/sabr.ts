import { smileAtX, strikeAtX, type Slice } from './smile';

/** Hagan et al. (2002) lognormal SABR vol, β = 1. */
export function haganVol(F: number, K: number, T: number, a: number, rho: number, nu: number): number {
  const z = (nu / a) * Math.log(F / K);
  let zx: number;
  if (Math.abs(z) < 1e-7) zx = 1 - 0.5 * rho * z;
  else {
    const x = Math.log((Math.sqrt(1 - 2 * rho * z + z * z) + z - rho) / (1 - rho));
    zx = z / x;
  }
  return a * zx * (1 + (0.25 * rho * nu * a + ((2 - 3 * rho * rho) * nu * nu) / 24) * T);
}

/** General-β Hagan formula (for the golden tests and future use). */
export function haganVolBeta(F: number, K: number, T: number, a: number, beta: number, rho: number, nu: number): number {
  if (beta === 1) return haganVol(F, K, T, a, rho, nu);
  const omb = 1 - beta;
  const lfk = Math.log(F / K);
  const fkb = Math.pow(F * K, omb / 2);
  const z = (nu / a) * fkb * lfk;
  let zx: number;
  if (Math.abs(z) < 1e-7) zx = 1 - 0.5 * rho * z;
  else zx = z / Math.log((Math.sqrt(1 - 2 * rho * z + z * z) + z - rho) / (1 - rho));
  const den = fkb * (1 + (omb * omb * lfk * lfk) / 24 + (omb ** 4 * lfk ** 4) / 1920);
  const corr = 1 + ((omb * omb * a * a) / (24 * fkb * fkb) + (rho * beta * nu * a) / (4 * fkb) + ((2 - 3 * rho * rho) * nu * nu) / 24) * T;
  return (a / den) * zx * corr;
}

export function nelderMead(f: (q: number[]) => number, x0: number[], iters: number, step: number[]): number[] {
  const n = x0.length;
  let pts: number[][] = [x0.slice()];
  for (let i = 0; i < n; i++) {
    const p = x0.slice();
    p[i] += step[i];
    pts.push(p);
  }
  let vals = pts.map(f);
  for (let it = 0; it < iters; it++) {
    const ord = vals.map((_, i) => i).sort((a, b) => vals[a] - vals[b]);
    pts = ord.map((i) => pts[i]);
    vals = ord.map((i) => vals[i]);
    if (vals[n] - vals[0] < 1e-15) break;
    const c = new Array(n).fill(0);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) c[j] += pts[i][j] / n;
    const xr = c.map((cj, j) => 2 * cj - pts[n][j]);
    const fr = f(xr);
    if (fr < vals[0]) {
      const xe = c.map((cj, j) => 3 * cj - 2 * pts[n][j]);
      const fe = f(xe);
      if (fe < fr) {
        pts[n] = xe;
        vals[n] = fe;
      } else {
        pts[n] = xr;
        vals[n] = fr;
      }
    } else if (fr < vals[n - 1]) {
      pts[n] = xr;
      vals[n] = fr;
    } else {
      const xc = c.map((cj, j) => 0.5 * (cj + pts[n][j]));
      const fc = f(xc);
      if (fc < vals[n]) {
        pts[n] = xc;
        vals[n] = fc;
      } else
        for (let i = 1; i <= n; i++) {
          pts[i] = pts[i].map((v, j) => 0.5 * (v + pts[0][j]));
          vals[i] = f(pts[i]);
        }
    }
  }
  let b = 0;
  for (let i = 1; i <= n; i++) if (vals[i] < vals[b]) b = i;
  return pts[b];
}

export interface SabrFit {
  a: number;
  rho: number;
  nu: number;
  /** Model ATM (K = F) vol. */
  atm: number;
  /** Fit RMSE across the five pillar points (decimal vol). */
  rmse: number;
}

const clampRho = (r: number) => Math.max(-0.995, Math.min(0.995, r));
export const SABR_X = [0.4, 0.25, 0, -0.25, -0.4];

/** Fit β=1 SABR to the five pillar points of a slice (warm start optional). */
export function calibSABR(s: Slice, warm?: { a: number; rho: number; nu: number } | null): SabrFit {
  const F = s.F;
  const T = s.tau;
  const pts = SABR_X.map((x) => ({ K: strikeAtX(s, x), v: smileAtX(s.c, x) }));
  const unpack = (q: number[]) => [Math.exp(q[0]), clampRho(Math.tanh(q[1])), Math.exp(q[2])] as const;
  const f = (q: number[]) => {
    const [a, rho, nu] = unpack(q);
    let e = 0;
    for (const p of pts) {
      const d = haganVol(F, p.K, T, a, rho, nu) - p.v;
      e += d * d;
    }
    return Number.isFinite(e) ? e : 1e9;
  };
  const q0 = warm ? [Math.log(warm.a), Math.atanh(clampRho(warm.rho)), Math.log(warm.nu)] : [Math.log(s.c[0]), 0, Math.log(0.6)];
  const q = nelderMead(f, q0, warm ? 200 : 600, warm ? [0.02, 0.06, 0.06] : [0.1, 0.3, 0.4]);
  const [a, rho, nu] = unpack(q);
  return { a, rho, nu, atm: haganVol(F, F, T, a, rho, nu), rmse: Math.sqrt(f(q) / pts.length) };
}
