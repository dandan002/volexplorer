import { cholesky, cholSolve, symmetrize, zeros } from './linalg';
import { pillarsToArray, type Pillars } from './smile';
import { idx, NQ, NT, NX, observe, TENORS } from './surface';

/**
 * Kalman filter on the pillar state (plan §5, research 03 §3.6).
 * x: 40 = 8 tenors × [ATM, RR25, BF25, RR10, BF10] (decimals). P: 40×40 row-major.
 */
export interface KfState {
  x: Float64Array;
  P: Float64Array;
}

export function cloneState(s: KfState): KfState {
  return { x: new Float64Array(s.x), P: new Float64Array(s.P) };
}

/** Per-quote standard deviations (decimals) at the 1M tenor, scaled across tenors by (T/1M)^exponent. */
export interface CovSpec {
  sd: Pillars;
  tenorExponent: Pillars;
  /** Correlation length in ln(T) for the same quote across tenors (exp kernel). */
  tenorCorrLength: number;
  /** Correlation between RR25 and RR10, and between BF25 and BF10. */
  rrCorr: number;
  bfCorr: number;
}

const T1M = 30 / 365;

/** Q (per business day) or a prior covariance from a CovSpec: D·(C_tenor ⊗ C_quote)·D. */
export function buildCov(spec: CovSpec): Float64Array {
  const sdArr = pillarsToArray(spec.sd);
  const exArr = pillarsToArray(spec.tenorExponent);
  const Cq = [
    [1, 0, 0, 0, 0],
    [0, 1, 0, spec.rrCorr, 0],
    [0, 0, 1, 0, spec.bfCorr],
    [0, spec.rrCorr, 0, 1, 0],
    [0, 0, spec.bfCorr, 0, 1],
  ];
  const d = new Float64Array(NX);
  for (let t = 0; t < NT; t++) for (let q = 0; q < NQ; q++) d[idx(t, q)] = sdArr[q] * Math.pow(TENORS[t].T / T1M, exArr[q]);
  const M = zeros(NX);
  for (let ti = 0; ti < NT; ti++)
    for (let tj = 0; tj < NT; tj++) {
      const ct = Math.exp(-Math.abs(Math.log(TENORS[ti].T / TENORS[tj].T)) / spec.tenorCorrLength);
      for (let qi = 0; qi < NQ; qi++)
        for (let qj = 0; qj < NQ; qj++) {
          const c = ct * Cq[qi][qj];
          if (c === 0) continue;
          const i = idx(ti, qi);
          const j = idx(tj, qj);
          M[i * NX + j] = d[i] * d[j] * c;
        }
    }
  return M;
}

/** Initial state: the same pillars at every tenor, covariance from spec. */
export function priorState(prior: Pillars | Pillars[], cov: CovSpec): KfState {
  const x = new Float64Array(NX);
  for (let t = 0; t < NT; t++) {
    const p = Array.isArray(prior) ? prior[t] : prior;
    x.set(pillarsToArray(p), t * NQ);
  }
  return { x, P: buildCov(cov) };
}

/**
 * Prediction: x ← x + B·Δln S; P ← P + Q·Δt_bus (business days).
 * Untraded tenors drift toward wider uncertainty, so the next print moves them more.
 */
export function predict(s: KfState, Q: Float64Array, dtBusDays: number, B?: Float64Array | null, dlnS = 0): void {
  if (B && dlnS !== 0) for (let i = 0; i < NX; i++) s.x[i] += B[i] * dlnS;
  if (dtBusDays > 0) for (let i = 0; i < NX * NX; i++) s.P[i] += Q[i] * dtBusDays;
}

export interface UpdateResult {
  applied: boolean;
  /** Innovation z-score against the prediction before the update. */
  z: number;
  /** Predicted vol at the print (decimal). */
  h: number;
  /** Innovation variance H P Hᵀ + R. */
  S: number;
  /** Prior predictive sd of the surface at the print, sqrt(H P Hᵀ). */
  sdSurface: number;
}

/**
 * Scalar measurement update in Joseph form. Prints with |z| > gate are not applied.
 * obs: print IV (decimal); R: its variance s_σ²; tau: vol time; xc: smile coordinate of the print.
 */
export function update(s: KfState, tau: number, xc: number, obs: number, R: number, gate = 4): UpdateResult {
  const { h, H } = observe(s.x, tau, xc);
  const n = NX;
  const u = new Float64Array(n); // P Hᵀ
  for (let i = 0; i < n; i++) {
    let acc = 0;
    const row = i * n;
    for (let j = 0; j < n; j++) if (H[j] !== 0) acc += s.P[row + j] * H[j];
    u[i] = acc;
  }
  let hph = 0;
  for (let j = 0; j < n; j++) hph += H[j] * u[j];
  const S = hph + R;
  const innov = obs - h;
  const z = innov / Math.sqrt(S);
  const sdSurface = Math.sqrt(Math.max(0, hph));
  if (!(Math.abs(z) <= gate)) return { applied: false, z, h, S, sdSurface };
  const K = new Float64Array(n);
  for (let i = 0; i < n; i++) K[i] = u[i] / S;
  for (let i = 0; i < n; i++) s.x[i] += K[i] * innov;
  // Joseph form for a general gain: P' = P − K uᵀ − u Kᵀ + (H u + R) K Kᵀ
  for (let i = 0; i < n; i++) {
    const row = i * n;
    for (let j = 0; j < n; j++) s.P[row + j] += -K[i] * u[j] - u[i] * K[j] + S * K[i] * K[j];
  }
  symmetrize(s.P, n);
  return { applied: true, z, h, S, sdSurface };
}

/** Inflate the covariance of one tenor block (regime change detected by repeated same-sign outliers). */
export function inflateTenor(s: KfState, tenor: number, varianceFactor: number): void {
  const f = Math.sqrt(varianceFactor);
  for (let q = 0; q < NQ; q++) {
    const i = idx(tenor, q);
    for (let j = 0; j < NX; j++) {
      s.P[i * NX + j] *= f;
      s.P[j * NX + i] *= f;
    }
  }
}

export function stdDevs(P: Float64Array): Float64Array {
  const sd = new Float64Array(NX);
  for (let i = 0; i < NX; i++) sd[i] = Math.sqrt(Math.max(0, P[i * NX + i]));
  return sd;
}

/** One step of a filter run, for the RTS smoother: predicted (before the step's updates) and filtered (after). */
export interface FilterStep {
  xp: Float64Array;
  Pp: Float64Array;
  xf: Float64Array;
  Pf: Float64Array;
  /** Deterministic input applied in the prediction (B·Δln S), so the smoother can remove it. */
  u?: Float64Array | null;
}

/**
 * Rauch–Tung–Striebel smoother over a sequence of steps with identity transition.
 * x_s[k] = x_f[k] + C_k (x_s[k+1] − x_p[k+1]), C_k = P_f[k] P_p[k+1]⁻¹.
 */
export function rtsSmooth(steps: FilterStep[]): KfState[] {
  const n = NX;
  const N = steps.length;
  const out: KfState[] = new Array(N);
  if (N === 0) return out;
  out[N - 1] = { x: new Float64Array(steps[N - 1].xf), P: new Float64Array(steps[N - 1].Pf) };
  for (let k = N - 2; k >= 0; k--) {
    const Pf = steps[k].Pf;
    const nxt = steps[k + 1];
    // C = Pf · Pp⁻¹ → Cᵀ = Pp⁻¹ · Pf (Pp, Pf symmetric)
    const L = cholesky(nxt.Pp, n);
    const Ct = cholSolve(L, n, Pf, n);
    const C = zeros(n);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) C[i * n + j] = Ct[j * n + i];
    const dx = new Float64Array(n);
    for (let i = 0; i < n; i++) dx[i] = out[k + 1].x[i] - nxt.xp[i];
    const xs = new Float64Array(steps[k].xf);
    for (let i = 0; i < n; i++) {
      let acc = 0;
      for (let j = 0; j < n; j++) acc += C[i * n + j] * dx[j];
      xs[i] += acc;
    }
    const dP = zeros(n);
    for (let i = 0; i < n * n; i++) dP[i] = out[k + 1].P[i] - nxt.Pp[i];
    // Ps = Pf + C dP Cᵀ
    const CdP = zeros(n);
    for (let i = 0; i < n; i++)
      for (let l = 0; l < n; l++) {
        const c = C[i * n + l];
        if (c === 0) continue;
        for (let j = 0; j < n; j++) CdP[i * n + j] += c * dP[l * n + j];
      }
    const Ps = new Float64Array(Pf);
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++) {
        let acc = 0;
        for (let l = 0; l < n; l++) acc += CdP[i * n + l] * C[j * n + l];
        Ps[i * n + j] += acc;
      }
    symmetrize(Ps, n);
    out[k] = { x: xs, P: Ps };
  }
  return out;
}
