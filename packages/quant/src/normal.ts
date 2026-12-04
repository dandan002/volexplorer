// Standard normal helpers. erfc is the Numerical Recipes Chebyshev fit (|err| < 1.2e-7),
// carried over from the prototype; ncdfPrecise is used where tests need more digits.

const SQ2PI = Math.sqrt(2 * Math.PI);

export function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? r : 2 - r;
}

/**
 * Normal CDF accurate to ~1e-15 (W. J. Cody's rational approximations via erfc,
 * as used by most numerical libraries). The quant code uses this everywhere so
 * golden tests can be asserted tightly.
 */
export function ncdf(x: number): number {
  return 0.5 * erfcPrecise(-x / Math.SQRT2);
}

export function npdf(x: number): number {
  return Math.exp(-0.5 * x * x) / SQ2PI;
}

// W. J. Cody (1969) CALERF, double precision erfc.
const CA = [3.1611237438705656, 113.86415415105016, 377.48523768530202, 3209.3775891384695, 0.18577770618460315];
const CB = [23.601290952344122, 244.02463793444417, 1282.6165260773723, 2844.2368334391706];
const CC = [0.56418849698867008, 8.8831497943883759, 66.11919063714163, 298.63513819740013, 881.95222124176909, 1712.0476126340707, 2051.0783778260716, 1230.3393547979972, 2.1531153547440383e-8];
const CD = [15.744926110709835, 117.6939508913125, 537.18110186200986, 1621.3895745666903, 3290.7992357334597, 4362.6190901432472, 3439.3676741437216, 1230.3393548037495];
const CP = [0.30532663496123236, 0.36034489994980445, 0.12578172611122926, 0.016083785148742275, 6.5874916152983678e-4, 0.016315387137302097];
const CQ = [2.5685201922898682, 1.8729528499234604, 0.52790510295142217, 0.060518341312441320, 0.0023352049762686918];
const SQRPI = 0.56418958354775628695;

function erfcPrecise(x: number): number {
  const y = Math.abs(x);
  let r: number;
  if (y <= 0.46875) {
    const ysq = y > 1.11e-16 ? y * y : 0;
    let xnum = CA[4] * ysq;
    let xden = ysq;
    for (let i = 0; i < 3; i++) {
      xnum = (xnum + CA[i]) * ysq;
      xden = (xden + CB[i]) * ysq;
    }
    return 1 - (x * (xnum + CA[3])) / (xden + CB[3]);
  }
  if (y <= 4) {
    let xnum = CC[8] * y;
    let xden = y;
    for (let i = 0; i < 7; i++) {
      xnum = (xnum + CC[i]) * y;
      xden = (xden + CD[i]) * y;
    }
    r = (xnum + CC[7]) / (xden + CD[7]);
  } else {
    if (y >= 26.6) return x < 0 ? 2 : 0;
    const ysq = 1 / (y * y);
    let xnum = CP[5] * ysq;
    let xden = ysq;
    for (let i = 0; i < 4; i++) {
      xnum = (xnum + CP[i]) * ysq;
      xden = (xden + CQ[i]) * ysq;
    }
    r = (ysq * (xnum + CP[4])) / (xden + CQ[4]);
    r = (SQRPI - r) / y;
  }
  const ysq = Math.trunc(y * 16) / 16;
  const del = (y - ysq) * (y + ysq);
  r = Math.exp(-ysq * ysq) * Math.exp(-del) * r;
  return x < 0 ? 2 - r : r;
}

/** Inverse normal CDF (Acklam), refined with one Halley step to ~1e-15. */
export function ninv(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  let x: number;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= 1 - pl) {
    const q = p - 0.5;
    const r = q * q;
    x = ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  // Halley refinement
  const e = ncdf(x) - p;
  const u = e * SQ2PI * Math.exp(0.5 * x * x);
  return x - u / (1 + 0.5 * x * u);
}
