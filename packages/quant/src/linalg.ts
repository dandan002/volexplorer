// Small dense linear algebra on row-major Float64Arrays (n ≤ ~50).

export function zeros(n: number): Float64Array {
  return new Float64Array(n * n);
}

export function eye(n: number, s = 1): Float64Array {
  const m = zeros(n);
  for (let i = 0; i < n; i++) m[i * n + i] = s;
  return m;
}

export function symmetrize(P: Float64Array, n: number): void {
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const v = 0.5 * (P[i * n + j] + P[j * n + i]);
      P[i * n + j] = v;
      P[j * n + i] = v;
    }
}

/** A·B for n×n matrices. */
export function matmul(A: Float64Array, B: Float64Array, n: number): Float64Array {
  const C = zeros(n);
  for (let i = 0; i < n; i++)
    for (let k = 0; k < n; k++) {
      const a = A[i * n + k];
      if (a === 0) continue;
      for (let j = 0; j < n; j++) C[i * n + j] += a * B[k * n + j];
    }
  return C;
}

export function transpose(A: Float64Array, n: number): Float64Array {
  const T = zeros(n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) T[j * n + i] = A[i * n + j];
  return T;
}

/** Cholesky factor L (lower) of SPD A, with a small diagonal jitter if needed. */
export function cholesky(A: Float64Array, n: number): Float64Array {
  for (let attempt = 0; attempt < 6; attempt++) {
    const jitter = attempt === 0 ? 0 : 1e-14 * Math.pow(100, attempt) * maxDiag(A, n);
    const L = zeros(n);
    let ok = true;
    for (let i = 0; i < n && ok; i++) {
      for (let j = 0; j <= i; j++) {
        let s = A[i * n + j] + (i === j ? jitter : 0);
        for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
        if (i === j) {
          if (!(s > 0)) {
            ok = false;
            break;
          }
          L[i * n + i] = Math.sqrt(s);
        } else L[i * n + j] = s / L[j * n + j];
      }
    }
    if (ok) return L;
  }
  throw new Error('cholesky: matrix not positive definite');
}

function maxDiag(A: Float64Array, n: number): number {
  let m = 0;
  for (let i = 0; i < n; i++) m = Math.max(m, Math.abs(A[i * n + i]));
  return m || 1;
}

/** Solve A·X = B for X given A's Cholesky factor L; B is n×m row-major. */
export function cholSolve(L: Float64Array, n: number, B: Float64Array, m: number): Float64Array {
  const X = new Float64Array(B);
  // forward: L·Y = B
  for (let c = 0; c < m; c++) {
    for (let i = 0; i < n; i++) {
      let s = X[i * m + c];
      for (let k = 0; k < i; k++) s -= L[i * n + k] * X[k * m + c];
      X[i * m + c] = s / L[i * n + i];
    }
    // backward: Lᵀ·X = Y
    for (let i = n - 1; i >= 0; i--) {
      let s = X[i * m + c];
      for (let k = i + 1; k < n; k++) s -= L[k * n + i] * X[k * m + c];
      X[i * m + c] = s / L[i * n + i];
    }
  }
  return X;
}
