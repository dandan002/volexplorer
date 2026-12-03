# 03 — Models, Greeks and Vol-Surface Construction

| | |
|---|---|
| **Status** | Draft plan for review (research only; nothing built) |
| **Date** | 2026-12-03 |
| **Scope** | The maths: FX conventions that touch pricing, implied-vol inversion from SDR prints, surface construction from sparse prints, greeks under several models, aggregate analytics, where computation runs, and how to validate it. Data sourcing (SDR fields, spot and rates vendors) and the app architecture are covered by the sibling docs. `04-architecture.md` is referenced where the two meet. |
| **Evidence** | Formulas are cited to the literature. Every number marked *measured* was produced for this doc on an Apple M1 Pro (10 cores) with Python 3.12, numpy 2.5.5, scipy, numba 0.68.1, jax 0.12.1, QuantLib-Python 1.44, py_vollib_vectorized, and node v26.14. Scripts are in the session scratchpad, not the repo. |

---

## 0. TL;DR

1. **Conventions are the biggest source of silent error.** Pricing uses Garman–Kohlhagen with **two clocks**: vol time runs from execution to the expiry cut, and discounting runs from the spot date to the delivery date. Every SDR premium is normalised to **DOM pips per unit of FOR notional**, then to an undiscounted forward price, before inversion. Prints are placed on the smile in **the pair's market delta convention** (premium-adjusted when the premium currency is CCY1; spot delta up to 1Y and forward delta beyond for G10). Forward rates come from **FX forward points**, not from two OIS curves, because only forward points include cross-currency basis.
2. **IV inversion:** use Jäckel's *Let's Be Rational* (LBR) on the Black-76 form. *Measured:* 0.5 µs per option with numba, so 100k prints take 51 ms. Before inverting, check the arbitrage bounds. After inverting, attach a **per-print vol uncertainty** built from notional rounding, spot timing, rates and cut-time errors (§2.3). That uncertainty drives both the outlier filter and the weight the print gets in the fit.
3. **Surface:** a **Kalman filter on pillar vols** per pair: ATM, 25D RR, 25D BF, 10D RR and 10D BF at standard tenors. Each print is a scalar observation through a Malz-type delta basis, which is linear in the pillars. The previous snapshot is the prior. This handles expiries with 1–3 prints, recency (through process noise), notional (through observation noise) and uncertainty bands in one framework. Each snapshot is then **rendered into arbitrage-checked smiles**: eSSVI slices for the canonical surface and local vol, SABR (β=1) per tenor for SABR greeks, and vanna-volga straight from the pillars. Snapshot every 5 minutes (aligned with `04-architecture.md`) plus a canonical end of day at 17:00 New York, with an RTS-smoothed re-estimate of the history.
4. **Greeks:** delta under any smile dynamics fits one formula parameterised by Bergomi's skew-stickiness ratio $R$: $\Delta=\Delta_{BS}+\mathcal V\,(R-1)\,\partial_{\ln K}\sigma/S$. Sticky-strike is $R=1$. Sticky-delta (the FX market convention, and also SABR-Hagan with β=1) is $R=0$. Local vol and SABR-Bartlett have $R\approx 2$ at short maturities (*measured* for SABR: 2.0 at 1W, 1.98 at 3Y). **Recommended comparison set:** (1) GK sticky-strike, (2) GK sticky-delta, (3) SABR β=1 with the Bartlett delta, and (4) a vanna-volga pillar-risk view (vega in ATM/RR/BF). Add a client-side **R slider** with an empirical-R marker. Local vol and Heston run server-side as research and validation models.
5. **Aggregates:** SDR has no trade direction. The defensible views are unsigned: notional and vega heatmaps, a traded-notional-outstanding proxy, "big expiries" by strike, and gross gamma concentration. Signed dealer exposure goes behind a toggle, with stated scenarios and a probabilistic "vol-tick" classifier, and is labelled as an assumption.
6. **Compute split:** the server (Python, numpy/numba, JAX for AD, QuantLib for calendars and reference values) does ingest, inversion, filtering, fits, calibration, local-vol PDEs and aggregates. The client (TypeScript, Web Worker) does closed-form what-ifs: GK greeks on a 200-point spot ladder (*measured* in V8: 1,000 options × 200 points in 12 ms), R-dynamics deltas, pillar-shift scenarios, and evaluating parametric smiles from shipped parameters.

---

## Notation

| Symbol | Meaning |
|---|---|
| FOR/DOM | CCY1/CCY2 of the market-convention pair. Spot $S$ is DOM per 1 FOR (EURUSD 1.08 means USD per EUR). |
| $\omega$ | +1 for a FOR call (DOM put), −1 for a FOR put (DOM call) |
| $t,\ t_s,\ T_e,\ T_d$ | Execution time, spot (premium settlement) date, expiry (date + cut time), delivery date |
| $\tau_e$ | Vol time from $t$ to $T_e$ (§1.6) |
| $\tau_d$ | Rate time from $t_s$ to $T_d$ |
| $DF_d,\ DF_f$ | Discount factors $P_d(t_s,T_d)$, $P_f(t_s,T_d)$, with $r_{d,f}=-\ln DF_{d,f}/\tau_d$ (continuous, ACT/365F) |
| $F$ | Outright forward $=S\,DF_f/DF_d$ |
| $k$ | $\ln(K/F)$, log-forward moneyness |
| $w$ | Total implied variance $\sigma^2\tau_e$ |
| $n,\ N$ | Standard normal pdf and cdf |

---

## 1. FX market conventions that affect the pipeline

### 1.1 Garman–Kohlhagen with two clocks

Garman & Kohlhagen (1983) is Black–Scholes with the foreign rate playing the dividend yield. The production form separates the expiry clock from the settlement clock (Clark 2011, ch. 1–2; Wystup 2017, ch. 1):

$$
V=\omega\big[S\,DF_f\,N(\omega d_1)-K\,DF_d\,N(\omega d_2)\big]=DF_d\,\omega\big[F N(\omega d_1)-K N(\omega d_2)\big],
\qquad d_{1,2}=\frac{\ln(F/K)\pm\tfrac12\sigma^2\tau_e}{\sigma\sqrt{\tau_e}} .
$$

$V$ is the value **in DOM per 1 unit of FOR notional, paid on the spot date** $t_s$. If the premium is paid on another date $t_p$ (forward-starting or deferred premium), re-discount: $V_{t_p}=V/P_d(t_s,t_p)$. A premium paid at delivery equals the undiscounted $V/DF_d$.

Why the two clocks matter: the option can only be exercised until the cut time on the expiry date, so variance accrues over $\tau_e$. Cash moves between spot and delivery, so discounting runs over $\tau_d$. With $\tau_e\approx\tau_d$ the error is small for long tenors. Intraday, it matters for short tenors: vol time has to be measured to the minute (§1.6).

**Rates.** Take $DF_d$ and $DF_f$ from **FX forward points**. For a USD pair, use the USD SOFR OIS curve for the USD leg and imply the other currency's DF from $F_{mkt}=S\,DF_f/DF_d$. Forwards built from two OIS curves miss the **cross-currency basis**, while options trade off market forwards. For a 1Y ATM option, a 10 bp error in $r_d-r_f$ moves the inverted vol by about 0.12 vol (§2.3). Price crosses through USD triangulation ($F_{EURJPY}=F_{EURUSD}\cdot F_{USDJPY}$).

### 1.2 Premium conventions, and converting an SDR premium to a vol

A vanilla's value can be quoted four ways (Wystup 2017, §1.x; Reiswich & Wystup 2010). With $v$ the GK value in DOM per unit of FOR:

| Quote style | Meaning | From $v$ |
|---|---|---|
| **DOM pips** | DOM per 1 FOR notional (EURUSD "USD pips") | $v$ |
| **FOR %** | FOR premium as a fraction of FOR notional (USDJPY "USD %") | $v/S$ |
| **DOM %** | DOM premium as a fraction of DOM notional ($N_{dom}=K N_{for}$) | $v/K$ |
| **FOR pips** | FOR per 1 DOM notional | $v/(SK)$ |

The market's default **premium currency** is USD when USD is in the pair, and CCY1 otherwise (Clark 2011, Table 3.2). That gives premium-adjusted deltas for USDJPY, USDCHF, USDCAD, USDNOK, USDSEK and all EUR, GBP and AUD crosses (§1.3). The vol inversion itself does not care which currency the premium was paid in. It only needs a correct conversion.

**SDR print to implied vol: the algorithm.** Field names are the data agent's call; this lists the logic.

```text
input : legs (ccy1,N1),(ccy2,N2); strike K_raw; call/put (+ call/put currency if disseminated);
        premium P in ccy_P; expiry date (+ settlement date if present); execution timestamp t;
        style; product type; package flag
1. Keep vanilla, European, non-package rows only (packages are handled separately, see §2.4).
2. Orient the pair to market convention FOR/DOM using the priority list
   EUR > GBP > AUD > NZD > USD > CAD > CHF > NOK > SEK > JPY (G10).
   N_for and N_dom are the legs in those currencies.
3. Normalise the strike: K = K_raw or 1/K_raw, whichever is closer to S(t) in log terms.
   Cross-check: N_dom/N_for ≈ K within the rounding tolerance of both legs (§2.3).
4. omega = +1 if the call currency is FOR, -1 if the call currency is DOM.
   If only "Call/Put" is available, use the data agent's resolved rule. Otherwise try both,
   keep the one whose vol is plausible and closest to the current surface, and flag it "inferred".
5. Convert the premium to DOM pips per unit FOR:
      ccy_P == DOM : v = P / N_for
      ccy_P == FOR : v = P * S(t) / N_for
      other X      : v = P * S_{X/DOM}(t) / N_for
6. Undiscounted forward price: c = v / DF_d   (premium assumed paid on the spot date of t)
7. Bounds (section 2.1). Invert sigma = LBR(c, F, K, tau_e, omega)        (section 2.2)
8. Attach: the deltas in all four conventions, vega, and the uncertainty s_sigma (section 2.3).
```

**Worked example** (*measured*, LBR). EURUSD, EUR call/USD put. Execution 2025-03-10 14:32:05 UTC; expiry 2025-06-10 at NY cut (14:00 UTC); spot date 2025-03-12; delivery 2025-06-12. $S=1.0850$, $r_{USD}=4.30\%$, implied $r_{EUR}=2.55\%$. $N_{EUR}=25$ mm, $K=1.1000$, premium USD 298,000.
$\tau_e=0.251994$, $\tau_d=0.252055$, $F=1.089796$. $v=119.20$ USD pips, giving **σ = 7.5970 %**. The same trade paid in EUR (EUR 274,654.38, or 1.0986 % FOR) gives the same 7.5970 %.
The print's deltas are spot 0.4082, forward 0.4109, PA-spot 0.3973 and PA-forward 0.3998. If the reported 25 mm is a rounded value (true notional anywhere in 24.5–25.5 mm), the vol ranges from 7.4859 % to 7.7125 %. That is ±0.11 vol, five times the 2-pip spot-timing error (0.04 vol).

### 1.3 Delta conventions

From Reiswich & Wystup (2010, 2012) and Clark (2011, ch. 3):

| Convention | Formula | Used when |
|---|---|---|
| Spot delta | $\Delta_S=\omega\,DF_f\,N(\omega d_1)$ | Premium in DOM (EURUSD, GBPUSD, AUDUSD, NZDUSD), tenor ≤ 1Y |
| Forward delta | $\Delta_F=\omega\,N(\omega d_1)$ | Same pairs, tenor > 1Y. EM pairs at all tenors. |
| PA spot delta | $\Delta_{S,pa}=\omega\,DF_f\,\tfrac{K}{F}\,N(\omega d_2)=\Delta_S-V/S$ | Premium in FOR (USDJPY, USDCHF, USDCAD, EUR crosses, …), tenor ≤ 1Y |
| PA forward delta | $\Delta_{F,pa}=\omega\,\tfrac{K}{F}\,N(\omega d_2)$ | Same pairs, tenor > 1Y, and EM pairs with a CCY1 premium |

Points that bite:

- **PA call delta is not monotone in $K$.** It rises again for deep ITM strikes. To solve strike-from-delta, bracket the root on the OTM branch: $K\in[K_{min},K_{max}]$, where $K_{max}$ is the non-PA strike for the same delta and $K_{min}$ solves $\sigma\sqrt{\tau}\,N(d_2)=n(d_2)$ (Reiswich & Wystup 2012). Place prints in **OTM delta space** (put deltas below ATM, call deltas above) so the bad branch never appears.
- Parity identities used in the tests: $\Delta_{S,C}-\Delta_{S,P}=DF_f$; $\Delta_{F,C}-\Delta_{F,P}=1$; $\Delta_{S,pa,C}-\Delta_{S,pa,P}=DF_f K/F$.
- Smile coordinates depend on vol: delta needs σ, and σ needs delta. For **a print** this is not a problem, because its own σ is known after inversion, so its delta is explicit. For **evaluating a model at a delta**, solve the fixed point with 2–5 Newton iterations; QuantLib's `BlackDeltaCalculator` is the reference implementation.

### 1.4 ATM conventions

| ATM type | Strike | Notes |
|---|---|---|
| ATMF | $K=F$ | Some EM pairs, some long-dated quoting |
| ATM delta-neutral straddle (DNS), non-PA delta | $K=F\,e^{+\frac12\sigma^2\tau_e}$ | G10 default for pairs quoted with non-PA delta |
| ATM DNS, PA delta | $K=F\,e^{-\frac12\sigma^2\tau_e}$ | G10 default for pairs quoted with PA delta |
| ATM spot | $K=S$ | Rare. Retail only. |

*Measured check* (QuantLib `BlackDeltaCalculator`; $S=1.56$, $\sigma=12\%$, $r_d=6\%$, $r_f=8\%$, 182 days): $F=1.544520$; non-PA DNS 1.550075; PA DNS 1.538985. Both match the closed forms. The ATM DNS strike is the same for spot and forward delta (Bossens et al. 2010).

### 1.5 Smile quotes: RR, BF and the strangle trap

- $RR_{25}=\sigma_{25C}-\sigma_{25P}$. Smile butterfly: $BF_{25}^{smile}=\tfrac12(\sigma_{25C}+\sigma_{25P})-\sigma_{ATM}$. So $\sigma_{25C/P}=\sigma_{ATM}+BF^{smile}\pm\tfrac12 RR$.
- **Brokers quote the market strangle (one-vol BF), which is not the smile BF.** The quote means: price a 25D strangle at the single vol $\sigma_{ATM}+BF^{mkt}$, at strikes solved with that vol. The smile must reproduce **that premium** at **those strikes**. When |RR| is large (USDJPY, AUDJPY, EM), treating $BF^{mkt}$ as $BF^{smile}$ is a real error (Clark 2011 §3.7; Reiswich & Wystup 2012; Bossens et al. 2010, which treat the two as equal only when |RR| < about 1 vol).
- This only matters when **consuming an external quote anchor** (§3.5). volexplorer derives its own surface from prints, so it reports **smile** RR/BF and labels them as such. Converting an anchor's market BF needs a 1-D root solve on $BF^{smile}$ wrapped around the smile model:

```python
def smile_bf_from_market_bf(atm, rr, bf_mkt, conv, smile_model):
    s1 = atm + bf_mkt
    Kc, Kp = strike_from_delta(+0.25, s1, conv), strike_from_delta(-0.25, s1, conv)
    target = gk(Kc, s1, +1) + gk(Kp, s1, -1)               # one-vol strangle premium
    f = lambda bf_s: (gk(Kc, smile_model(atm, rr, bf_s)(Kc), +1)
                      + gk(Kp, smile_model(atm, rr, bf_s)(Kp), -1) - target)
    return brentq(f, bf_mkt - 0.02, bf_mkt + 0.02)
```

### 1.6 Dates, cut times, vol time and day counts

**Spot lag:** T+2 for most pairs, T+1 for USDCAD (and USDTRY, USDRUB, USDPHP). The spot date must be a good business day in both currencies, and for crosses it cannot be a USD holiday. Use QuantLib `JointCalendar` plus a tested `spot_date()` function. That function belongs to the shared calendar module the data agent will also use.

**Tenor to dates** (Clark 2011 ch. 1; Wystup 2017 ch. 1):

| Tenor | Expiry | Delivery |
|---|---|---|
| O/N | Next good business day | spot(expiry) |
| n days or weeks | Trade date + n days/weeks, rolled forward to a good day | spot(expiry) |
| n months or years | The business day whose spot date equals the delivery date (search backwards) | spot(trade date) + n months, modified following, with the end-of-month rule |

SDR prints carry their own expiry date (and possibly a settlement date), so these rules are only needed to **define constant-maturity pillars** (1W, 1M, …) and to read anchor quotes. When the settlement date is missing, take delivery = spot(expiry).

**Cut times.** NY cut is 10:00 New York, the G10 interbank standard (CME moved its FX option expiries to 10:00 NY in 2019 to match it). TOK cut is 15:00 Tokyo, common for JPY and Asia-centric flow. Some EM pairs use local fixings. SDR does not obviously carry the cut, so **assume NY cut per pair, with a configurable override**. The cost of getting it wrong: TOK cut falls 8–9 hours before NY cut on the same date, and the relative vol error is about $\tfrac12\,\delta\tau/\tau$. That is roughly 2.5 % of the vol level at 1W (about 0.2 vol), 0.6 % at 1M, and severe for O/N.

**Vol time.** v1 uses $\tau_e=(T_e-t)/365$ days at second resolution (ACT/365F calendar time). v2 adds **business/event time**: weekend days weighted about 0.1–0.3, holidays down-weighted, and macro events (FOMC, NFP, ECB, BoJ) up-weighted. This matters for ≤1M theta and for 1W–1M interpolation (Clark 2011 discusses volatility time and event weights). Python and TS must share **one** `vol_time()` function, covered by golden tests.

**Day counts** apply only when DFs are built from quoted money-market rates. Internally, keep DFs and continuously compounded ACT/365F zero rates, and define $\rho_d,\rho_f$ against those zero rates.

| CCY | Overnight index (day count) | CCY | Overnight index (day count) |
|---|---|---|---|
| USD | SOFR (ACT/360) | CHF | SARON (ACT/360) |
| EUR | €STR (ACT/360) | CAD | CORRA (ACT/365F) |
| GBP | SONIA (ACT/365F) | NOK | NOWA (ACT/365F) |
| JPY | TONA (ACT/365F) | SEK | SWESTR (ACT/360) |
| AUD | AONIA (ACT/365F) | NZD | NZ OCR/overnight (ACT/365F) |

### 1.7 Per-pair convention table (G10)

Sources: Clark (2011) Tables 3.1–3.2; Reiswich & Wystup (2010, 2012); Bossens et al. (2010). The general rule is that **PA delta applies iff the premium currency is CCY1**, and G10 uses **spot delta to 1Y inclusive and forward delta beyond**. Vendors differ on edge cases (whether 1Y itself is spot or forward, and switching at 2Y instead), so every column must be **configurable per pair** and checked against the anchor source.

| Pair | Spot lag | Default premium (quote) | Delta ≤ 1Y | Delta > 1Y | ATM | Typical cut | Notes |
|---|---|---|---|---|---|---|---|
| EURUSD | T+2 | USD pips (DOM pips) | Spot | Forward | DNS, $Fe^{+\sigma^2\tau/2}$ | NY | EUR % also seen; fold into step 5 |
| GBPUSD | T+2 | USD pips | Spot | Forward | DNS non-PA | NY | |
| AUDUSD | T+2 | USD pips | Spot | Forward | DNS non-PA | NY (TOK seen) | |
| NZDUSD | T+2 | USD pips | Spot | Forward | DNS non-PA | NY (TOK seen) | |
| USDJPY | T+2 | USD % (FOR %) | PA spot | PA forward | DNS PA, $Fe^{-\sigma^2\tau/2}$ | NY; TOK common | Large RR: market vs smile BF matters |
| USDCHF | T+2 | USD % | PA spot | PA forward | DNS PA | NY | |
| USDCAD | **T+1** | USD % | PA spot | PA forward | DNS PA | NY | |
| USDNOK, USDSEK | T+2 | USD % | PA spot | PA forward | DNS PA | NY | |
| EURJPY | T+2 | EUR % | PA spot | PA forward | DNS PA | NY / TOK | Triangulate forwards via USD |
| EURGBP | T+2 | EUR % | PA spot | PA forward | DNS PA | NY | |
| EURCHF | T+2 | EUR % | PA spot | PA forward | DNS PA | NY | |
| EURNOK, EURSEK | T+2 | EUR % | PA spot | PA forward | DNS PA | NY | |
| AUDJPY, GBPJPY | T+2 | AUD % / GBP % | PA spot | PA forward | DNS PA | TOK / NY | |
| *EM (reference)* | mostly T+2 | USD % | PA forward | PA forward | DNS PA, or ATMF | Local fixings | NDF/NDO handling is out of scope for v1 |

---

## 2. Implied vol from a single print

### 2.1 Pre-checks and no-arbitrage bounds

Work in undiscounted Black-76 form with $c=v/DF_d$:

- Bounds: $\max(\omega(F-K),0)\le c<F$ for a call and $<K$ for a put. Reject anything outside them; the usual causes are a wrong ω, a wrong strike orientation, a wrong premium currency or a stale spot.
- **Convert to the OTM option via parity first**: $c_{OTM}=c_\omega-\omega(F-K)$ when the print is ITM. Then require **time value** $c_{OTM}>\epsilon\cdot F$, with ε around 1e-7. *Measured edge case:* a deep-ITM 1Y call (F=1.08, K=0.50) priced in float64 lands exactly on intrinsic and inverts to σ=0. Deep-ITM prints carry no vol information and must be dropped, not inverted.
- $\tau_e>0$. Prints executed after the cut on expiry day are dropped.
- $|k|/(\sigma_{ref}\sqrt{\tau_e})<6$, where $\sigma_{ref}$ is the current ATM vol; anything further out is a data error or a lottery ticket.

### 2.2 Solver

- **Primary: Jäckel, "Let's Be Rational" (Wilmott, 2015).** A rational initial guess followed by two third-order Householder steps reaches full double precision over the whole domain, including extreme wings. It works on the normalised Black price, so the GK case reduces to it via $(c, F, K, \tau_e, \omega)$.
  *Measured:* `py_vollib_vectorized` (numba LBR) inverts 100k random prints (vol 4–30 %, T from 2 days to 2 years, ±1.5 sd moneyness) in **51 ms (0.51 µs per option)**. The pure-Python `py_lets_be_rational` takes **15.5 µs per option** with max error 5e-11.
- **Fallback (and the TS implementation): safeguarded Newton.** Newton in σ on the OTM price, keeping the bracket $[\sigma_{lo},\sigma_{hi}]=[10^{-6},5]$ updated from the sign of the residual, with a bisection step whenever Newton leaves the bracket. Seed with Brenner–Subrahmanyam, $\sigma_0=\sqrt{2\pi/\tau}\,c/F$. *Measured:* a vectorised numpy version takes 235 ms per 100k (2.4 µs per option) because it iterates the whole vector to the slowest element. That is fine as a fallback and for unit tests; Brent with the same bracket is equally robust and slower.
- Return `NaN` plus a reason code (`BELOW_INTRINSIC`, `ABOVE_MAX`, `NO_TIME_VALUE`, `NOT_CONVERGED`) rather than clipping.

### 2.3 Information content and the per-print error budget

A print's vol is only as good as its inputs. To first order, $\delta\sigma=\delta V/\mathcal V$. *Measured sensitivities* (vol points; EURUSD with S=1.08, σ=7.5 %, $r_d$=4.3 %, $r_f$=2.5 %; USDJPY with S=150, σ=10 %):

| Pair, tenor | ATM: 1 % premium / 1 pip spot / 10 bp rate diff | 25D put | 10D put |
|---|---|---|---|
| EURUSD 1W | 0.075 / 0.084 / 0.017 | 0.035 / 0.053 / 0.011 | 0.020 / 0.038 / 0.008 |
| EURUSD 1M | 0.076 / 0.040 / 0.036 | 0.036 / 0.025 / 0.023 | 0.020 / 0.018 / 0.016 |
| EURUSD 3M | 0.077 / 0.023 / 0.063 | 0.036 / 0.015 / 0.039 | 0.021 / 0.011 / 0.029 |
| EURUSD 1Y | 0.079 / 0.012 / 0.125 | 0.037 / 0.007 / 0.080 | 0.021 / 0.005 / 0.057 |
| USDJPY 1W | 0.101 / 0.060 / 0.017 | 0.047 / 0.038 / 0.011 | 0.027 / 0.027 / 0.008 |
| USDJPY 1M | 0.102 / 0.029 / 0.036 | 0.048 / 0.018 / 0.023 | 0.027 / 0.013 / 0.016 |
| USDJPY 1Y | 0.107 / 0.008 / 0.125 | 0.051 / 0.005 / 0.080 | 0.029 / 0.004 / 0.058 |

What this implies:

1. **Notional rounding dominates for small tickets.** Under 17 CFR §43.4(f), notionals from 1 mm up to 100 mm are rounded to the nearest 1 mm, 100–500 mm to the nearest 10 mm, and 500 mm–1 bn to the nearest 50 mm. If the premium is disseminated unrounded (the data agent to confirm), the worst-case premium-ratio error is ±33 % at 1.5 mm, ±10 % at 5 mm, ±5 % at 10 mm, ±2 % at 25 mm and ±0.5 % at 99 mm. At 10 mm that is about ±0.4 vol ATM. **Capped notionals** (the initial FX cap in §43.4(g) is USD 250 mm; post-initial caps are set separately) make $P/N$ meaningless: invert those prints only if the true notional is recoverable, and otherwise use them for direction-free volume stats only. Two mitigations:
   - **Interval intersection.** Both legs are rounded independently, and $N_{dom}\approx K N_{for}$. Intersect $[N_{for}\pm h_1]$ with $[(N_{dom}\pm h_2)/K]$.
   - **Round-notional prior.** Real tickets tend to be multiples of 0.5 mm or 1 mm. Use the resulting candidate set only to widen or narrow $s_\sigma$, never to pick a single value.
2. **Spot timing matters for short tenors.** One pip is 0.08 vol on a 1W ATM EURUSD print, so using a 1-minute bar (often 5–10 pips of range) risks errors of up to 0.4–0.8 vol. Join spot at **≤1-second resolution**, using the mid at the execution timestamp.
3. **Rates matter for long tenors.** 10 bp is 0.125 vol at 1Y ATM. Use market forward points (§1.1).
4. Cut-time uncertainty: §1.6.

Per print, store:
$$s_{\sigma,i}^2=\Big(\tfrac{V}{\mathcal V}\cdot\tfrac{h_N}{\sqrt3 N}\Big)^2+\Big(\tfrac{|\Delta_S|\,\delta S}{\mathcal V}\Big)^2+\Big(\tfrac{|\Delta_S| S\,\delta r\,\tau_d}{\mathcal V}\Big)^2+\Big(\tfrac{\sigma\,\delta\tau}{2\tau}\Big)^2+s_{spread}^2(\text{tenor},\Delta,N)$$
where $h_N$ is the rounding half-width.

$s_{spread}$ stands for the unknown side: each print sits at someone's bid or offer. It is about half the bid–offer in vol. Illustrative starting values are 0.1–0.2 vol for G10 ATM ≤3M, 0.3–0.5 vol for 10D wings, and wider for tickets under 5 mm. Re-estimate them from Kalman innovations (§3.6).

### 2.4 Outlier filter

| Stage | Rule | Action |
|---|---|---|
| Hard | Non-vanilla, exotic, non-European, missing fields, $P\le0$, outside bounds, no time value, $\tau_e\le0$, $\lvert k\rvert>6$ sd | Drop with a reason code |
| Hard | σ outside a pair band (G10 1 %–80 %) | Drop |
| Information | $s_{\sigma,i}>$ 1.5 vol, or capped notional | Keep for volume stats, exclude from the fit |
| Dedup | Corrections and cancellations (action type) | Last-state-wins (see the bitemporal rules in `04-architecture.md` §2.4) |
| Model-relative | Innovation $z_i=(\sigma_i-\hat\sigma_i^-)/\sqrt{H P^- H^\top+s_{\sigma,i}^2}$ against the Kalman prediction **before** the update; $\lvert z_i\rvert>4$ | Do not update the state; flag the print "off-market" and keep it visible on the smile scatter |
| Regime | 3 or more same-sign $\lvert z\rvert>3$ prints in one tenor bucket within 30 min | Inflate $P$ for that tenor and accept (a real repricing, not noise) |
| Batch (EOD) | Robust z by MAD within (pair, tenor bucket, delta bucket, 30-min window) | Down-weight |

**Packages** (straddles, strangles, risk reversals and spreads reported as linked legs at the same timestamp) carry useful information. A straddle at ATM DNS observes ATM directly, and an RR package's two legs bracket the skew. v1 treats each leg as an independent print with inflated $s_{spread}$. v2 inverts the **package premium** as a joint observation (for example, an RR price observes $\sigma_{25C}-\sigma_{25P}$ with much less spread noise).

---

## 3. Surface construction from sparse, noisy prints

### 3.1 Design

```text
print → IV + delta + s_σ ──► Kalman update of pillar state x (per pair)  ──► snapshot every 5 min, plus EOD 17:00 NY
                                   │  x = {ATM, RR25, BF25, RR10, BF10} × {1W,2W,1M,2M,3M,6M,9M,1Y,18M,2Y}
                                   │  P = covariance  (uncertainty bands, staleness)
                                   ▼
             render each snapshot:  pillars → strikes (pair convention) → per-tenor smile fits
                 ├─ eSSVI slices (canonical; calendar/butterfly checked; feeds local vol)
                 ├─ SABR β=1 (α, ρ, ν) per tenor (SABR greeks)
                 └─ vanna-volga from the 25D pillars (closed form; pillar-vega decomposition)
```

Keep two concerns apart:
- A **surface model** decides how the smile is built (VV, SABR, eSSVI).
- A **dynamics model** decides how greeks are taken (sticky-strike, sticky-delta, SABR-Bartlett, local vol).

`04-architecture.md` keys snapshots by "model". This doc recommends storing the **pillar state once**, storing the **rendered parameters per surface model**, and choosing dynamics at greek time.

### 3.2 Delta space or strike space?

| | Delta-pillar space | Log-moneyness / total-variance space |
|---|---|---|
| Market comparability | Native (ATM/RR/BF), comparable across days, spots and pairs | Needs conversion |
| Dynamics | Sticky-delta is the default: pillars stay put when spot moves | The smile must be re-centred |
| Coordinate | Depends on vol (fixed point); PA delta is non-monotone | Explicit |
| Wings | 10D–1D squeezed together; extrapolation is awkward | Natural (SVI linear wings, Lee moment bounds) |
| No-arbitrage checks | Indirect | Direct (Gatheral–Jacquier $g(k)\ge0$, monotone $w$ in T at fixed $k$) |
| Linear in the state? | **Yes**: pillar vols enter linearly (Malz 1997) | Model parameters enter non-linearly |

**Recommendation:** use **delta pillars for the state, priors, Kalman filter and display** (RR/BF time series), and **log-moneyness and total variance for model fits, evaluation and arbitrage checks**. The map between them is deterministic, given each pair's delta and ATM convention.

### 3.3 Per-expiry smile models

**Vanna-volga** (Castagna & Mercurio 2007; Castagna 2010; Wystup 2017). Take three pillars $K_1<K_2<K_3$ (25D put, ATM, 25D call) with vols $\sigma_1,\sigma_2,\sigma_3$. The price is
$V^{VV}(K)=V^{BS}(K,\sigma_2)+\sum_i x_i(K)\,[V^{BS}(K_i,\sigma_i)-V^{BS}(K_i,\sigma_2)]$, with weights
$x_1=\frac{\mathcal V(K)}{\mathcal V(K_1)}\frac{\ln\frac{K_2}{K}\ln\frac{K_3}{K}}{\ln\frac{K_2}{K_1}\ln\frac{K_3}{K_1}}$ (and cyclically for $x_2,x_3$).

First-order implied vol: $\sigma^{(1)}(K)=\sum_i y_i(K)\sigma_i$, with $y_i$ the log-strike Lagrange weights above but without the vega ratio. Second-order (Castagna & Mercurio 2007):
$$\sigma(K)\approx\sigma_2+\frac{-\sigma_2+\sqrt{\sigma_2^2+d_1d_2\,(2\sigma_2D_1+D_2)}}{d_1d_2},\quad D_1=\sigma^{(1)}(K)-\sigma_2,\quad D_2=\sum_{i\in\{1,3\}}y_i(K)\,d_1(K_i)d_2(K_i)(\sigma_i-\sigma_2)^2,$$
**where every $d_1,d_2$, including those at $K_i$, is evaluated at the ATM vol $\sigma_2$**. With that choice the formula reproduces all three pillars exactly.
*Measured (EURUSD-like 3M smile: ATM 7.5, RR −0.6, BF 0.25):* the second-order formula matches the exact VV-price implied vol to within 0.0002 vol between the 25D pillars and 0.012 vol at 3 % beyond them. The first-order formula is off by up to 0.29 vol in the wings. Use the second-order formula. VV is fast, exact at its pillars and FX-native. It extends to 10D only through a 5-point variant, and it is not arbitrage-free by construction, so check it.

**SABR** (Hagan, Kumar, Lesniewski & Woodward 2002). For FX, fix **β=1** (lognormal backbone; Clark 2011). Then
$$\sigma_B(K)=\alpha\,\frac{z}{x(z)}\Big[1+\Big(\tfrac14\rho\nu\alpha+\tfrac{2-3\rho^2}{24}\nu^2\Big)\tau\Big],\quad z=\tfrac{\nu}{\alpha}\ln\tfrac FK,\quad x(z)=\ln\frac{\sqrt{1-2\rho z+z^2}+z-\rho}{1-\rho}.$$
With three parameters, α sets the level, ρ the skew (RR) and ν the convexity (BF). The β=1 formula needs no Obłój (2008) correction. Wing arbitrage at long tenors or high ν is possible: check the density, or switch to arbitrage-free SABR (Hagan et al. 2014) if it is flagged.
*Measured:* a β=1 slice fit with `scipy.least_squares` takes about 1 ms for 5 to 100 points. The vols agree with QuantLib `sabrVolatility` to 1e-12.

**SVI, SSVI and eSSVI** (Gatheral 2004, 2006; Gatheral & Jacquier 2014; Hendriks & Martini 2019).
- Raw SVI: $w(k)=a+b\{\rho(k-m)+\sqrt{(k-m)^2+\sigma^2}\}$.
- SSVI: $w(k,\theta)=\tfrac\theta2\{1+\rho\varphi(\theta)k+\sqrt{(\varphi(\theta)k+\rho)^2+1-\rho^2}\}$.
  - Calendar-free if $\partial_t\theta\ge0$ and $0\le\partial_\theta(\theta\varphi)\le\frac{1}{\rho^2}(1+\sqrt{1-\rho^2})\varphi$ (Thm 4.1).
  - Butterfly-free if $\theta\varphi(1+|\rho|)<4$ and $\theta\varphi^2(1+|\rho|)\le4$ (Thm 4.2).
  - $\varphi(\theta)=\eta/(\theta^\gamma(1+\theta)^{1-\gamma})$ with $\eta(1+|\rho|)\le2$ gives a surface completely free of static arbitrage.
- eSSVI lets ρ vary by tenor: each slice is $(\theta_i,\psi_i=\theta_i\varphi_i,\rho_i)$.
  - Butterfly: $\psi_i(1+|\rho_i|)<4$ and $\psi_i^2(1+|\rho_i|)\le4\theta_i$.
  - Calendar, necessary condition: $\theta_{i+1}\ge\theta_i$, $\psi_{i+1}\ge\psi_i$ and $|\rho_{i+1}\psi_{i+1}-\rho_i\psi_i|\le\psi_{i+1}-\psi_i$ (Hendriks & Martini 2019, Prop. 3.1). The full characterisation is their Prop. 3.5, refined by Mingone (2022). **Also verify numerically on a k-grid.**

*Measured:*
- **Raw SVI on 5–20 points is ill-posed.** It hit the 500-evaluation cap taking 75–84 ms per slice. That is why it should not be used per-slice on sparse data. If needed, use the quasi-explicit calibration (De Marco & Martini 2009) or SVI-JW with priors.
- A **whole SSVI surface** (8 tenors × 15 noisy prints, 11 parameters, θ monotone by construction) fits in **2.3 ms** and recovers ρ, η and γ to within 3 %.

| Model | Params/slice | Exact at 5 pillars | Arbitrage control | Speed | Role in volexplorer |
|---|---|---|---|---|---|
| VV (2nd order) | 0 (3 pillar vols) | 3 of 5 | Check only | ~µs | Pillar-risk lens; quick smile from pillars |
| SABR β=1 | 3 | ~ (least squares) | Check (rare issues) | ~1 ms | SABR greeks, interpretable ρ/ν history |
| eSSVI | 3 | ATM exact, wings least squares | **By construction** (plus grid check) | ~ms per surface | **Canonical surface**, local vol input |
| Raw SVI | 5 | Yes | Hard across tenors | Poor when sparse | Fallback only if eSSVI wing residual > 0.3 vol |
| Polynomial / spline in delta | 3–5 | Yes | None | ~µs | Kalman observation basis only |

### 3.4 Across tenors

- Interpolate **total variance** $w$ in vol time, at **constant forward delta** (FX convention) or constant $k/\sqrt{w}$, between neighbouring pillar tenors. With eSSVI, interpolate $(\theta,\psi,\rho\psi)$ linearly in $\theta$ between slices, which keeps calendar no-arbitrage (Corbetta et al. 2019).
- Calendar no-arbitrage at fixed $k$: $w(k,T_{i+1})\ge w(k,T_i)$. Show **forward variance** $\sigma_{fwd}^2=(w_2-w_1)/(\tau_2-\tau_1)$; a negative value is an arbitrage flag.
- **Event premia** (v2): a 1W that spans an FOMC carries extra variance. Model it as $w(T)=\int\sigma^2_{base}\,d\tau_{bus}+\sum_{e<T}\sigma_e^2$ and estimate the event jump variance from the step in $w$ across the event date.
- Extrapolation: flat vol in delta before 1W (weighted to O/N); flat forward variance beyond the last observed tenor, toward the prior.

### 3.5 Expiries with only 1–3 prints: priors

The state-space approach (§3.6) is the answer. A single print updates the dimensions it informs, through the Kalman gain $K=P^-H^\top/(HP^-H^\top+R)$, and leaves the rest near the prior. Prior sources, in order:

1. **The previous snapshot**, propagated with process noise. For illiquid tenors, add **mean reversion** to a slow anchor, $x_t=\mu+\Phi(x_{t-1}-\mu)$, so a stale value does not persist forever.
2. **An external anchor**, as pseudo-observations at session start with their own $R$. Candidates for the data agent: CME FX options settlement vols (EUR, JPY, GBP, AUD, CAD, CHF futures options, European weeklies and monthlies, 10:00 NY expiries), CME CVOL indices (30-day ATM-like level and skew), or a vendor surface.
3. **Structural priors**: ATM term-structure smoothness, RR(T) and BF(T) varying slowly in $\sqrt T$, and the SABR scaling $\nu(T)\propto T^{-1/2}$.

For a one-off batch fit without the Kalman filter (for example an EOD rebuild), the equivalent is a **MAP fit**:
$\min_\theta\sum_i\frac{(\sigma_{model}(K_i;\theta)-\sigma_i)^2}{s_{\sigma,i}^2}\,e^{-\lambda\,age_i}+(\theta-\theta_0)^\top\Sigma_0^{-1}(\theta-\theta_0)$.
*Measured:* a SABR MAP fit from **2 prints** (truth α=.080, ρ=−.20, ν=.80; prior .070, −.15, .70) gives .0795, −.164, .763. The level is learned from the data and the shape stays near the prior. Pitfall: scale the data residuals by $s_\sigma$. Unscaled, the prior swamped the data and the fit returned the prior exactly.

### 3.6 Intraday updating: a Kalman filter on pillar vols

**State** per pair: $x\in\mathbb R^{5\times n_T}$ = {ATM, RR25, BF25, RR10, BF10} at the standard tenors (50 dimensions for 10 tenors), in the **pair's market delta convention**, plus covariance $P$.

**Observation** for print $i$, with expiry $\tau_i$ between pillars $a<b$ and OTM delta $\delta_i$ computed from its own vol in the pair convention:
- Within a tenor, the smile is linear in the pillars through a delta basis. For the 25D pillars, Malz (1997) gives $\sigma_a(\delta)=ATM-2RR_{25}(\delta-\tfrac12)+16BF_{25}(\delta-\tfrac12)^2$, with δ the call delta. With 10D pillars, use the 5-point Lagrange or natural-spline basis on δ ∈ {0.10, 0.25, 0.50, 0.75, 0.90}, which is still linear in $x$. Clamp it outside 10D (linear to 5D, then flat) and inflate $R$ for prints beyond 10D.
- Across tenors, use total variance: $\sigma_i^2\tau_i=(1-\lambda)\sigma_a(\delta_i)^2\tau_a+\lambda\,\sigma_b(\delta_i)^2\tau_b$, with $\lambda=(\tau_i-\tau_a)/(\tau_b-\tau_a)$. Linearise this (EKF): $H_i=\partial\sigma_i/\partial x$ evaluated at $x^-$.
- $R_i=s_{\sigma,i}^2$ from §2.3. **This is where notional enters**: small tickets mean more rounding and more spread, so a larger $R$ and less influence. No ad-hoc notional weights are needed, and no single huge print can dominate.

**Dynamics:** $x_t=x_{t-1}+B\,\Delta\ln S_t+\eta_t$, with $\eta\sim N(0,Q\,\Delta\tau_{bus})$.
- **This is where recency enters**: the longer since the last print, the larger $P^-$ grows, and the more a new print moves the state.
- $Q$ comes from the covariance of daily changes in our own EOD pillars. Adjacent-tenor ATM correlations are high, and RR and BF are less volatile than ATM. Bootstrap with conservative diagonal values for the first months, then estimate. Scale up overnight, at weekends and on event days.
- $B$ is the spot–vol coupling (regression of pillar changes on $\Delta\ln S$; for example ATM and RR in USDJPY rise when spot falls). $B=0$ means pure sticky-delta pillars. Estimating $B$ is the same exercise as estimating the empirical SSR (§5.9).

**Update** (scalar per print, Joseph form for numerical stability):

```python
def kf_update(x, P, h_fn, sigma_obs, R):
    h, H = h_fn(x)                      # predicted vol and its gradient (1 x n)
    S = H @ P @ H.T + R
    z = (sigma_obs - h) / np.sqrt(S)    # innovation z-score -> outlier gate (section 2.4)
    if abs(z) > 4: return x, P, z, False
    K = (P @ H.T) / S
    x = x + K[:, 0] * (sigma_obs - h)
    I_KH = np.eye(len(x)) - K @ H
    P = I_KH @ P @ I_KH.T + R * (K @ K.T)
    return x, P, z, True
```

Cost: $O(n^2)$ with $n=50$, about 10 µs per print in numpy (estimate). Throughput is not a concern.

**Robustness:** innovation gating as above. Add adaptive $R$: track the running variance of $z$ per (tenor, delta bucket), and if it stays above 1, scale $s_{spread}$ up. That is also how the illustrative spread defaults get replaced by estimates. Optionally switch to Student-t observation noise (variational Kalman) in v2.

**Outputs per snapshot:** the pillar means, $\pm1\sigma$ bands from $\sqrt{\mathrm{diag}\,P}$, and a **staleness flag** (time since the last informative print, and $\sqrt{P_{ii}}$ above a threshold). The UI shows uncertainty bands on RR and BF series and greys out stale tenors.

**Snapshot cadence:**

| Product | Cadence | Source |
|---|---|---|
| Event log | Every accepted print: $(x^+,\ \mathrm{diag}P)$ plus the innovation | Kalman filter, for exact replay |
| Intraday surfaces | **Every 5 min** (288 a day; matches `04-architecture.md`) | Filtered state, rendered |
| Intraday pillar bars | 5-min OHLC of key pillars | Event log |
| **EOD (canonical daily)** | **17:00 New York** (the FX value-date roll) | Filtered, plus **RTS-smoothed** (Rauch–Tung–Striebel) re-estimate after the close |
| NY-cut snapshot | 10:00 NY (optional) | For "what expired at what vol" |

Keep both the *filtered* EOD (what was known at the time; honest for replay) and the *smoothed* EOD (best estimate, used for the long history charts), each with its own `model_version`.

### 3.7 Arbitrage checks run on every rendered snapshot

1. Butterfly: $g(k)=\big(1-\frac{kw'}{2w}\big)^2-\frac{w'^2}{4}\big(\frac1w+\frac14\big)+\frac{w''}{2}\ge0$ on a k-grid (Gatheral & Jacquier 2014, Lemma 2.2). Equivalently, the Breeden–Litzenberger density $\partial^2_KC\ge0$.
2. Calendar: $w(k,T)$ non-decreasing in $T$ at fixed $k$.
3. Call prices decrease in $K$, are convex, and $C\in[(F-K)^+,F]$ (undiscounted).
4. Local variance from Dupire is positive and finite (§4).

If a check fails: re-fit with the eSSVI constraints active, inflate the prior on the offending slice, and set `arb_flag` on the snapshot. Never silently clip.

---

## 4. Greeks by model

### 4.1 GK closed forms (single clock, as in the literature)

With $D_d=e^{-r_d\tau}$, $D_f=e^{-r_f\tau}$ and $\theta$ for calendar time ($\tau$ decreasing):

| Greek | Formula |
|---|---|
| Value | $V=\omega[SD_fN(\omega d_1)-KD_dN(\omega d_2)]$ |
| Spot delta | $\Delta_S=\omega D_fN(\omega d_1)$ |
| Forward delta | $\Delta_F=\omega N(\omega d_1)$ |
| PA spot delta | $\Delta_{S,pa}=\omega D_f\frac KF N(\omega d_2)=\Delta_S-V/S$ |
| PA forward delta | $\Delta_{F,pa}=\omega\frac KF N(\omega d_2)$ |
| Gamma | $\Gamma=\dfrac{D_f\,n(d_1)}{S\sigma\sqrt\tau}$ |
| Vega | $\mathcal V=SD_f\,n(d_1)\sqrt\tau=KD_d\,n(d_2)\sqrt\tau$ |
| Theta | $\Theta=-\dfrac{SD_fn(d_1)\sigma}{2\sqrt\tau}+\omega\big[r_fSD_fN(\omega d_1)-r_dKD_dN(\omega d_2)\big]$ |
| Rho (domestic) | $\rho_d=\omega K\tau D_dN(\omega d_2)$ |
| Rho (foreign) | $\rho_f=-\omega S\tau D_fN(\omega d_1)$ |
| Vanna | $\partial^2V/\partial S\partial\sigma=-D_f\,n(d_1)\,d_2/\sigma$ |
| Volga | $\partial^2V/\partial\sigma^2=\mathcal V\,d_1d_2/\sigma$ |
| Charm | $\partial\Delta_S/\partial t=\omega r_fD_fN(\omega d_1)-D_fn(d_1)\dfrac{2(r_d-r_f)\tau-d_2\sigma\sqrt\tau}{2\tau\sigma\sqrt\tau}$ |
| Speed | $\partial\Gamma/\partial S=-\dfrac{\Gamma}{S}\Big(1+\dfrac{d_1}{\sigma\sqrt\tau}\Big)$ |
| Dual delta | $\partial V/\partial K=-\omega D_dN(\omega d_2)$ |

**Two-clock version:** replace $D_{d,f}$ with $DF_{d,f}$ (spot to delivery), $\sigma\sqrt\tau$ with $\sigma\sqrt{\tau_e}$, and the $\tau$ in the rhos with $\tau_d$. **Theta in production** is a *1-day revaluation*: roll the valuation datetime by one day, recompute both clocks (the spot date jumps over weekends), hold spot and the smile under the chosen dynamics, and reprice. The closed form above is the per-annum instantaneous reference.

**Display units (desk-standard):** delta as % of FOR notional; gamma as the change in delta per 1 % spot move ($\Gamma S/100$); vega per 1 vol point ($\mathcal V/100$); theta per day; and all of them also in USD for aggregation.

*Measured validation:* all 14 formulas agree with central finite differences ($h=10^{-4}$) to a relative error ≤ 1.2e-6. The price and the first-order greeks agree with QuantLib's `AnalyticEuropeanEngine` + `GarmanKohlagenProcess` to 1e-12 (§7.1). JAX AD greeks agree with the closed forms to ≤ 8e-14.

### 4.2 Smile dynamics: one formula for delta

If the smile moves with spot, the model delta of an option priced at smile vol $\sigma(K;S)$ is
$\Delta=\Delta_{BS}+\mathcal V\,\partial_S\sigma(K;S)$. Parameterise the smile's response with Bergomi's **skew stickiness ratio** $R=\frac{d\sigma_{ATM}/d\ln S}{\partial\sigma/\partial\ln K|_{ATM}}$ (Bergomi 2016, ch. 2; Friz & Gatheral 2024). Then $\partial_{\ln S}\sigma(K)=(R-1)\,\partial_{\ln K}\sigma(K)$ and

$$\boxed{\Delta_R=\Delta_{BS}+\frac{\mathcal V}{S}\,(R-1)\,\frac{\partial\sigma}{\partial\ln K}},\qquad
\Gamma_R=\Gamma_{BS}+2\,\text{Vanna}\,\sigma_S+\text{Volga}\,\sigma_S^2+\mathcal V\,\sigma_{SS}.$$

| Regime | $R$ | $\partial_S\sigma(K)$ | Who uses it |
|---|---|---|---|
| Sticky strike | 1 | 0 | "Black greeks with smile vol"; equity desks |
| Sticky delta / sticky moneyness | 0 | $-\frac KS\sigma_K$ | **FX quoting convention**; SABR-Hagan delta with β=1 (α held fixed) |
| Local vol | ≈2 (exactly 2 in the short-maturity limit) | $\approx+\sigma_K$ | Dupire; Derman's "half rule" |
| Diffusive SV, e.g. SABR with the Bartlett delta | ≈2 at short maturities | | *Measured* for SABR β=1, ρ=−.25, ν=.8: R = 2.00 at 1W, 1.99 at 1Y, 1.98 at 3Y |
| Empirical | estimated, often between 1 and 2 for equity indices (Bergomi reports ~1.5) | | Minimum-variance delta (Hull & White 2017) |

*Measured (EURUSD-like 3M VV smile, ATM 7.5, RR −0.6, BF 0.25; spot call deltas):*

| Strike | σ (%) | ∂σ/∂K | Sticky strike (R=1) | Sticky delta (R=0) | LV / Bartlett (R≈2) |
|---|---|---|---|---|---|
| 1.0569 (25D put strike) | 8.049 | −0.272 | 0.744 | 0.789 | 0.697 |
| 1.0713 | 7.712 | −0.193 | 0.632 | 0.670 | 0.593 |
| 1.0856 (ATM) | 7.500 | −0.102 | 0.497 | 0.519 | 0.475 |
| 1.0993 | 7.418 | −0.018 | 0.365 | 0.369 | 0.362 |
| 1.1130 (25D call strike) | 7.450 | +0.064 | 0.250 | 0.239 | 0.261 |

With a negative RR, the three regimes are 4–5 delta points apart on low strikes. That is the whole story the comparison view must tell. A separate QuantLib check on a SABR-generated surface, for a 3M 102 % call: sticky-strike delta 0.3497 against PDE local-vol delta 0.3362, in the direction the formula predicts.

### 4.3 Model by model: which greeks are available and how

| Model | Δ / Γ | Vega definition | Vanna / Volga | Θ | ρ_d / ρ_f | Method and cost |
|---|---|---|---|---|---|---|
| **GK flat vol** (ATM vol for all K) | Closed form | ∂V/∂σ | Closed form | Closed form, or 1-day reval | Closed form | ~7 ns (numba) to ~60 ns (numpy, V8) per option per point (*measured*, see §6.3) |
| **GK sticky strike** | Closed form at σ(K) | Parallel surface shift = BS vega at σ(K); **bucketed** pillar vegas by chain rule ∂σ(K)/∂pillar | Closed form | 1-day reval (smile fixed in K) | Closed form (vols held) | Same as above, plus a smile evaluation |
| **GK sticky delta** | $\Delta_{R=0}$, $\Gamma_{R=0}$ from §4.2, using analytic smile derivatives (VV/SABR/eSSVI) or AD | Pillar vegas (pillars are the state) | BS vanna/volga plus smile terms (AD) | 1-day reval with pillars fixed in delta, which includes **smile roll-down** | Holding pillars, delta coordinates shift with F | Closed form plus AD; µs |
| **Vanna-volga** | Under sticky-delta pillars, the same as above | **ATM/RR/BF vegas**: $\partial_{ATM}=\sum_i\partial_{\sigma_i}$, $\partial_{RR}=\tfrac12(\partial_{\sigma_3}-\partial_{\sigma_1})$, $\partial_{BF}=\partial_{\sigma_1}+\partial_{\sigma_3}$ (Bossens et al. 2010) | From the VV hedge weights | Reval | Reval | Closed form, µs |
| **SABR β=1** | Hagan: ∂V/∂F at fixed α (R=0). **Bartlett (2006)**: $\Delta=\partial_FV+\partial_{\sigma_B}V\big(\partial_F\sigma_B+\tfrac{\rho\nu}{F^\beta}\partial_\alpha\sigma_B\big)$ (R≈2) | Bartlett vega $\partial_{\sigma_B}V\big(\partial_\alpha\sigma_B+\tfrac{\rho F^\beta}{\nu}\partial_F\sigma_B\big)$, plus Hagan's "vanna" ∂V/∂ρ and "volga" ∂V/∂ν | Analytic derivatives of $\sigma_B$, or JAX AD | Reval with (α, ρ, ν) fixed | Through F | Closed form plus AD; ~µs |
| **Heston** (Heston 1993; FX: Janek et al. 2011) | Semi-analytic: differentiate under the CF integral (Albrecher et al. 2007 "little trap" form; COS, Fang & Oosterlee 2008). Minimum-variance $\Delta_{MV}=\Delta+\frac{\rho\xi}{S}\partial_vV$ | ∂V/∂v₀, ∂V/∂θ, or a "parallel vega" that bumps v₀ and θ consistently to move ATM by 1 vol | AD through the CF, or FD | Analytic in τ | Analytic | Calibration ~70 ms per surface (*measured*, QuantLib, 25 options); pricing ~10–50 µs per option (estimate) |
| **Dupire local vol** (Dupire 1994; Gatheral 2006 eq. 1.10) | **From the PDE grid**: one solve gives V(S) on the whole spot ladder, so Δ and Γ are free (R≈2) | Bump implied surface → rebuild LV → re-solve (a parallel bump, or 5 × n_T pillar bumps) | Nested bumps | From the grid in t | Bump and re-solve | *Measured* numba Crank–Nicolson: 0.12 ms (200×50), 0.44 ms (400×100), 1.7 ms (800×200) per option, ladder included. QuantLib FD with `LocalVolSurface`: 34–553 ms. |

Local variance from the eSSVI total variance (analytic derivatives):
$\sigma_{loc}^2(k,T)=\dfrac{\partial_Tw}{1-\frac kw\partial_kw+\frac14\left(-\frac14-\frac1w+\frac{k^2}{w^2}\right)(\partial_kw)^2+\frac12\partial^2_kw}$.
Use Rannacher start-up steps (2–4 implicit steps) before Crank–Nicolson so gamma near the strike does not oscillate.

### 4.4 How the greeks differ (what users should learn)

- **Delta** (§4.2): with a put skew, sticky delta > sticky strike > LV/SV for low strikes, and the order flips for high strikes. In FX the market quotes sticky delta, but hedging performance is an empirical question, which is why §5.9 measures R.
- **Gamma:** the smile terms $2\,\text{Vanna}\,\sigma_S+\text{Volga}\,\sigma_S^2$ shift the gamma peak and make it asymmetric. LV gamma is not symmetric around ATM.
- **Vega:** models disagree on *what is being bumped*. Sticky strike bumps a parallel σ shift. SABR has three (α, ρ, ν). Heston bumps v₀ and θ, and long-dated vega under v₀ decays because of mean reversion. LV can bump anything implied. For an FX audience the common currency is **pillar vega (ATM/RR/BF per tenor)**. Map every model's risk onto it by the chain rule, pillars → surface parameters → price (JAX makes this one `jax.grad`).
- **Theta:** sticky-delta theta includes smile roll-down (the option's delta coordinate drifts as τ shrinks). Sticky-strike theta does not. For short-dated wings the difference is visible.
- **Long-dated and exotic behaviour** (forward-smile flattening in LV, vol-of-vol in SV) does not change *vanilla* greeks much. It is the reason LV and SV are kept for research and not for the headline view.

### 4.5 Recommended comparison set (3–4 models)

| # | Model (dynamics) | Why it earns a slot |
|---|---|---|
| 1 | **GK sticky-strike** (R=1) | The baseline every user knows. Black greeks at each option's own smile vol. |
| 2 | **GK sticky-delta** (R=0) | **The FX market convention.** Pillars are quoted in delta and risk systems default to it. The gap to #1 shows the smile's contribution to delta and gamma. |
| 3 | **SABR β=1 with the Bartlett delta** (R≈2, plus α/ρ/ν risk) | A smile-consistent stochastic-vol model that is closed form (cheap, client-capable). It covers the local-vol side of the range for vanilla deltas, and ρ and ν give interpretable skew and vol-of-vol time series. |
| 4 | **Vanna-volga pillar-risk view** | Not a new dynamics. It re-expresses any position or flow as **ATM vega, RR vega and BF vega per tenor**, which is how FX traders read risk ("today's SDR flow was +X vega, −Y RR"). |

Supporting pieces:
- A client-side **R slider** (0 to 2) that interpolates #1–#3 continuously, with a marker at the **empirical R** (§5.9) and a flat-vol GK overlay as a free reference.
- **Dupire local vol** server-side: validates the R≈2 approximation and is ready for barriers later.
- **Heston** as a daily calibration whose **parameter history** (κ, θ, ξ, ρ) is shown as regime indicators. It is not a headline greek model: in testing it fit a 1W–1Y smile only to 0.28 vol RMS.

---

## 5. Aggregate analytics without trade direction

### 5.1 Units

- USD-equivalent notional: $N_{USD}$.
- **Vega notional** (USD per vol point): $N_{for}\,\mathcal V/100$ converted to USD. A 10D option has a fraction of an ATM option's vega, so vega is the honest measure of risk transferred.
- Delta-equivalent notional: $N_{for}\Delta$.
- 1 % gamma: $N_{for}\Gamma S^2/100$ in DOM, then USD.
- Every aggregate carries a coverage label: "CFTC-reported trades only (US-person nexus); excludes capped excess notional".

### 5.2 Heatmaps

Expiry bucket × delta bucket (10P, 25P, ATM, 25C, 10C), or expiry × strike for the expiry ladder. Each cell shows notional, vega notional, count, and the median print vol against the surface (a rich/cheap signature). Toggles: calls/puts, ticket-size class (above or below 50 mm), window (today, 5D, 20D).

### 5.3 Open-interest proxy

$\text{TNO}(K,T)=\sum(\text{new})-\sum(\text{identifiable terminations, exercises, compressions})$ until expiry, by pair, strike bucket and expiry. Label it **"traded notional outstanding"**, not open interest, because:
- offsetting trades look like new trades (no direction), so TNO is an **upper bound**;
- caps understate large trades;
- lifecycle events are only partly reported;
- trades before the data start are missing (so show a warm-up period).

### 5.4 Big expiries (high value, low assumption)

For today and the next five days, list the strikes with the largest TNO expiring at NY cut. Show the distance to spot in pips and in σ-units ($\ln(K/F)/(\sigma\sqrt{\tau_e})$), and the risk-neutral probability of expiring ITM, $N(\omega d_2)$. This is the well-known "FX option expiries" product, built from public data.

### 5.5 Gamma and vega exposure profiles (state the assumptions)

Per trade $i$, compute $\Gamma\$_i(S)=N_i\Gamma_i(S;\tau_i,\sigma_i)S^2/100$ on a 200-point spot grid (±5σ of 1M), then:

$$G(S)=\sum_i s_i\,\Gamma\$_i(S),\qquad \text{Vega}(S)=\sum_i s_i\,N_i\mathcal V_i(S)/100 .$$

| Mode | $s_i$ | Status |
|---|---|---|
| **Gross (default)** | +1 | Defensible: shows where convexity is concentrated and where hedging flows could cluster. No sign claim. |
| Scenario A: "dealers short everything" (clients net buyers) | −1 | Assumption. Note that B is the exact mirror. |
| Scenario B: "dealers long everything" | +1 (labelled as dealer) | Assumption |
| Scenario C: **vol-tick classifier** | $2p_i-1$, with $p_i=\Phi\big((\sigma_i-\hat\sigma^-_i)/\sqrt{HP^-H^\top+s_{\sigma,i}^2}\big)$, where $\hat\sigma^-_i$ is the Kalman mid predicted *before* print $i$. A print above mid is probably a client buy. | Data-driven but noisy. It is the option analogue of Lee & Ready (1991). Show it with bands from the variance of $p_i$. |

**Printed next to every signed chart (the plain-language caveats):**
1. SDR carries no buyer or seller. The sign of every bar is an **assumption**, and A and B are each other's mirror image.
2. Coverage is partial: only trades with a CFTC reporting nexus are included. The global book is larger and may be positioned differently.
3. Inter-dealer trades net to zero but appear as flow here.
4. Positions from before the data start, unwinds, and hedges with exotics, spot or forwards are invisible.
5. Capped notionals understate the largest trades.
6. The classifier's mid is our own noisy estimate. Misclassification near mid is close to 50 %.

Treat signed profiles as **hypotheses to check against spot behaviour**, not as positioning data. Default to Gross.

### 5.6 Risk-reversal and butterfly time series

25D and 10D RR and **smile** BF per tenor (1W, 1M, 3M, 1Y), intraday (5-min) and daily (smoothed EOD), with ±1σ Kalman bands. Also show normalised skew RR/ATM and the SABR ρ and ν histories. Label BF as "smile BF". If an anchor's market BF is overlaid, convert it first (§1.5).

### 5.7 Realised versus implied

- **Realised vol:** 5-min log returns, $RV=\sqrt{\sum_j r_j^2/\Delta\tau}$, where $\Delta\tau$ is the window length in years of vol time (Andersen, Bollerslev, Diebold & Labys 2003). Use Parkinson or Garman–Klass on 1-min bars as robust alternatives, and two-scale RV (Zhang, Mykland & Aït-Sahalia 2005) if tick noise matters.
- **Annualise in the same time measure as implied vol**: divide the window variance by its length in ACT/365 vol time (or business time in v2). Mixing a 252-day realised convention with ACT/365 implieds is a classic bias.
- Show the trailing spread $\sigma^{1M}_{imp}(t)-RV(t-1M,t)$ and the ex-post premium $\sigma^{1M}_{imp}(t)-RV(t,t+1M)$, which is drawn lagged.
- Show the **implied daily breakeven** $S\sigma\sqrt{1/365}$ in pips, next to realised daily ranges.

### 5.8 Term structure

- Slopes: $ATM_{3M}-ATM_{1M}$ and $ATM_{1Y}-ATM_{1W}$, plus a fitted $a+b\ln T$.
- An inversion flag (stress).
- **Forward vols** between pillars, where a negative forward variance is an arbitrage flag.
- Event premia in v2 (§3.4).
- A fixed-expiry view (for example "the 19-Dec expiry's vol over its life") next to constant-maturity series.

### 5.9 Smile-dynamics regime: empirical SSR

Per tenor, over a rolling 20-day window of 5-min or daily changes:
$\hat R=\dfrac{\mathrm{Cov}(\Delta\sigma_{ATM},\Delta\ln S)}{\mathrm{Var}(\Delta\ln S)\cdot\partial_{\ln K}\sigma|_{ATM}}$.
This one number says which delta in §4.5 the market is honouring right now. It drives the R-slider marker, and it closes the loop with the Kalman coupling $B$ (§3.6). It is cheap to compute and rarely shown anywhere.

---

## 6. Implementation recommendation

### 6.1 Libraries

| Use | Python (server) | TypeScript (client) |
|---|---|---|
| Arrays and loops | numpy; **numba** (`parallel=True`, `cache=True`) for the hot loops | `Float64Array` kernels in a Web Worker |
| Normal cdf / erfc | `scipy.special.ndtr` (machine precision) | **A full-precision port** (Cody's erfc, e.g. `@stdlib/math-base-special-erfc`, or Jäckel's). The common 1.2e-7 approximation fails the 1e-10 golden-vector gate in `04-architecture.md`. |
| IV inversion | `py_vollib_vectorized` (numba LBR), or our own numba port of Jäckel's reference code (check the licence) | Safeguarded Newton (§2.2). Inversion is rarely needed client-side. |
| AD greeks | **JAX** (`jit(vmap(grad))`, x64): SABR, eSSVI, Heston and the pillar-vega chain rule | Analytic derivatives only |
| Calendars, conventions, reference engines | **QuantLib-Python 1.44**: `JointCalendar`, `BlackDeltaCalculator`, `AnalyticHestonEngine`, `sabrVolatility` as oracles. Not in the hot path: its LV FD engine took 34–553 ms per option here. | — |
| Fitting | `scipy.optimize.least_squares` (TRF, bounds) | — |
| Kalman filter | Hand-rolled numpy, about 50 lines (Joseph form, RTS smoother) | — |

### 6.2 Server/client split

| Computation | Where | Why |
|---|---|---|
| SDR normalisation, conventions, IV inversion, error budget, outlier filter | Server | Needs spot ticks, rates and calendars; canonical results |
| Kalman updates, snapshots, RTS smoother, eSSVI/SABR rendering, arbitrage checks | Server | Stateful and canonical |
| Heston daily calibration; LV construction and PDE greeks; empirical SSR; RV | Server | Heavier, and needs history |
| Aggregates (heatmaps, TNO, big expiries, classifier $p_i$) | Server (precomputed per snapshot) | History-wide joins |
| Evaluating smiles from shipped parameters (eSSVI, SABR, VV) | **Client** | Microseconds; enables smooth scrubbing |
| GK greeks of the open book on the spot ladder; the R-slider deltas; spot × vol scenario grids | **Client (worker)** | Interactive at 60 fps for ≲1k options; worker for 10k |
| Pillar-shift what-ifs ("RR −0.5 vol") → VV/SABR re-evaluation → greeks | **Client** | Closed form |
| Signed exposure under the user's chosen scenario | Client (from shipped per-trade $N,K,\tau,\omega,\sigma_i,p_i$) | Assumption toggles are cheap to re-run |
| Heston and LV what-ifs | Server on demand (≤100 ms), cached | Too heavy or too complex for JS in v1; WASM later if needed |

**Data contract per snapshot per pair** (aligned with `04-architecture.md` §7): spot; $DF_d, DF_f$ at pillar dates; per tenor $\tau_e$, the five pillars and their σ, the SABR (α, ρ, ν), eSSVI (θ, ψ, ρ) and fit residuals; and the flags (`arb_flag`, `stale`). That is about 130 numbers, ≈1–2 KB of JSON. Per-trade rows for client-side profiles are about 8 floats per open trade.

### 6.3 Performance (*measured*, Apple M1 Pro)

| Task | Size | Time |
|---|---|---|
| GK price + 6 greeks on the spot ladder, numpy | 1,000 options × 200 points | 10.9 ms (10k × 200: 104 ms) |
| Same, numba parallel | 1,000 × 200 | **1.5 ms** (10k × 200: 15 ms) |
| Same, JAX `jit(vmap(grad))`, price + 8 AD greeks | 1,000 × 200 | 3.3 ms (10k × 200: 36 ms) |
| Same, **TypeScript/V8 single thread** (node 26) | 1,000 × 200 | **11.9 ms** (100 × 200: 1.2 ms; 10k × 200: 119 ms) |
| IV inversion, LBR numba | 100,000 prints | **51 ms** |
| IV inversion, pure-Python LBR / numpy Newton | per option | 15.5 µs / 2.4 µs |
| SABR β=1 slice fit | 5–100 points | ≈1 ms → 30 pairs × 10 tenors ≈ 0.3 s on one core |
| SSVI whole-surface fit | 8 tenors × 15 prints | 2.3 ms |
| Raw SVI slice fit | 5–20 / 100 points | 75–84 ms (non-convergent) / 7 ms |
| Heston calibration (QuantLib analytic, LM) | 25 options | 71 ms |
| Local vol: numba CN, full spot ladder | 400 × 100 grid | 0.44 ms per option |
| Local vol: QuantLib FD + `LocalVolSurface` | 100 × 200 grid | 139 ms per option |

The JS timing uses a cheap erfc approximation; a full-precision erfc port will cost more (budget 1.5–2×, an estimate). Even so, V8 runs about 17 M option-evaluations per second (7 outputs each) on one thread. That is well above the 10⁶ per second planning estimate in `04-architecture.md` §5.5, so a 1k-trade book on a 200-point ladder re-renders within one frame.

---

## 7. Validation and test plan

### 7.1 Golden reference values (all reproduced for this doc)

**GK (Haug 2007 example):** $S=1.56$, $K=1.60$, $\tau=0.5$, $r_d=6\%$, $r_f=8\%$, $\sigma=12\%$. Haug reports a call value of 0.0291.

| | Call | Put |
|---|---|---|
| Value | 0.0290992531 | 0.0829805817 |
| Spot Δ / forward Δ | 0.3403859092 / 0.3542773217 | −0.6204035299 / −0.6457226783 |
| PA spot Δ / PA forward Δ | 0.3217325418 / 0.3348626959 | −0.6735962105 / −0.7010861934 |
| Γ / vega | 2.7002660835 / 0.3942820525 | same |
| Θ (per year) | −0.0349478507 | −0.0616916015 |
| ρ_d / ρ_f | 0.2509513826 / −0.2655010092 | −0.5254050442 / 0.4839147533 |
| Vanna / volga | 1.3661496803 / 0.5633065521 | same |
| Charm / speed | −0.0524587871 / 5.8942846637 | −0.1293219422 / 5.8942846637 |

The QuantLib cross-check at τ = 182/365 matched value, Δ, Γ, vega, Θ, ρ_d and ρ_f to 12 decimals (call 0.029051331575).

**Strikes** (same inputs, τ = 182/365, QuantLib `BlackDeltaCalculator`). The 25D call strike is 1.636848 (spot), 1.641249 (forward), 1.631092 (PA spot) and 1.635664 (PA forward). ATM DNS is 1.550075 (non-PA) and 1.538985 (PA).

**SABR** (Hagan 2002, our implementation = QuantLib to 1e-12):

| Case | K → σ_B |
|---|---|
| F=1.10, τ=1, α=.08, β=1, ρ=−.15, ν=.60 | 0.95→0.099831568979; 1.05→0.085792054363; 1.10→0.082175000000; 1.20→0.083817610331; 1.30→0.092596731210 |
| F=150, τ=.25, α=.10, β=1, ρ=−.30, ν=1.0 | 135→0.127540024872; 150→0.101614583333; 160→0.098750349084 |
| F=.05, τ=5, α=.03, β=.5, ρ=−.3, ν=.4 | 0.03→0.213188235922; 0.05→0.140676652676; 0.07→0.132438913881 |

**Heston** (Fang & Oosterlee 2008 test case): S=K=100, τ=1, r=q=0, κ=1.5768, θ=0.0398, ξ=0.5751, ρ=−0.5711, v₀=0.0175. Reference **5.785155450**; QuantLib `AnalyticHestonEngine` gives 5.785155434.

**Vanna-volga:** reproduces the three pillars exactly; second-order versus exact-VV agreement as in §3.3.

### 7.2 Identities (property-based tests with Hypothesis, over random inputs)

- Put–call parity, $C-P=DF_d(F-K)$, and the delta parities in §1.3.
- **FOR/DOM symmetry:** $C_{EURUSD}(S,K;r_d,r_f)=S\,K\,P_{USDEUR}(1/S,1/K;r_f,r_d)$. *Measured* to 1e-16.
- Premium-convention round trips (§1.2) and the quote-currency invariance of the inverted vol (the EUR and USD premiums in the §1.2 example give the same vol).
- Equal gamma and vega for calls and puts; $\mathcal V=SDF_fn(d_1)\sqrt\tau=KDF_dn(d_2)\sqrt\tau$.
- ATM DNS: $\Delta_C+\Delta_P=0$ in the pair's convention.

### 7.3 Finite-difference checks of every closed-form and AD greek

Central differences with relative bump $10^{-4}$ (spot) and $10^{-4}$ absolute (σ, r, τ), and tolerance 1e-5 relative. Observed worst case is 1.2e-6 (volga). Cover all convention variants, $\tau$ from 1 day to 5 years, and |k| up to 4 sd. Repeat for the R-dynamics deltas (bump S and re-evaluate the smile under that R) and for SABR Bartlett (bump F and α together).

### 7.4 IV inversion

- Round trip on a grid: σ ∈ [1 %, 200 %], τ ∈ [1 h, 10 y], |k| ≤ 6 sd. Require |error| < 1e-10 wherever the relative vega is above 1e-8, and a clean reason code elsewhere.
- Agreement between LBR and the Newton fallback.
- Bound violations raise the right codes.
- Deep-ITM handling via parity (§2.1).

### 7.5 Surfaces

- Butterfly $g(k)\ge0$ on a 401-point k-grid, calendar monotonicity of $w$, a positive and finite local variance, and price monotonicity and convexity in K.
- **Pillar round trip:** pillars → rendered model → re-read pillars, within 0.01 vol (eSSVI wing residuals are reported, not asserted).
- Market-BF ↔ smile-BF conversion reproduces the strangle premium to 1e-10.

### 7.6 End-to-end, simulation-based

Generate a synthetic day from a known eSSVI or SABR surface that evolves as a random walk (with a known R). Sample prints with realistic tenor, delta and notional mixes. Then apply **SDR-style corruption**: notional rounding per §43.4(f), caps, ±half-spread noise, spot-timestamp jitter and wrong-cut cases.

Run the full pipeline and assert:
- pillar RMSE below a threshold;
- Kalman $z$-scores are about N(0,1) (calibrated uncertainty);
- outliers injected at 5 % are caught at >90 % recall;
- the vol-tick classifier's accuracy versus the true side is reported (for the docs, not as a pass/fail);
- $\hat R$ recovers the true R.

This is the main regression test for model changes.

### 7.7 Cross-language golden vectors

`packages/contracts/golden/*.json` holds inputs and outputs for GK (all conventions), strike-from-delta, ATM strikes, VV, SABR (Hagan and Bartlett) and eSSVI. Python generates them; Vitest asserts the TS port to 1e-10 (`04-architecture.md` §5.5).

### 7.8 Live monitoring

Per pair and tenor, track the innovation $z$ statistics, the share of prints gated, staleness, `arb_flag` counts, and the difference between the fitted ATM and the anchor (CME settlement or CVOL) where one exists. Alert on drift.

---

## 8. Open questions and dependencies

1. **SDR fields (data agent).** Is the call/put currency disseminated, or only "Call/Put"? Which way is the strike quoted? Is the premium rounded or capped like the notional, and what are the current post-initial FX cap sizes? Is the premium payment date available? Are package or strategy links present? Is the cut time ever reported? Each answer changes §1.2 steps 3–6 and the error budget.
2. **Spot granularity:** ≤1 s mids at the execution timestamp are needed for ≤1M tenors (§2.3). Is that affordable from the chosen vendor?
3. **Forward points:** source and tenor grid for each pair (needed for the DFs and the basis, §1.1).
4. **Anchor surface:** CME settlement vols or CVOL (free or delayed?) or a vendor. This affects priors for illiquid tenors and live validation.
5. **Vol time:** ship v1 with ACT/365 calendar time, or start with business and event time?
6. **Pair scope:** G10 only for v1? EM needs forward-PA deltas, ATMF and local cuts, and NDO handling.
7. **Signed exposures:** show them at all? The product owner should decide given how misleading they can be. If yes, validate the vol-tick classifier somewhere with known aggressor side (for example CME FX options market data) before release.
8. **Bootstrap Q and R:** default process and observation noise until three or more months of our own EOD history exist; acceptable to tune by hand?
9. **Snapshot storage:** 5-minute intraday surfaces are cheap (`04-architecture.md` §6), but keep both filtered and smoothed EOD under separate model versions?

---

## References

- Albrecher, H., Mayer, P., Schoutens, W., Tistaert, J. (2007). The little Heston trap. *Wilmott*, Jan, 83–92.
- Andersen, T., Bollerslev, T., Diebold, F., Labys, P. (2003). Modeling and forecasting realized volatility. *Econometrica* 71(2), 579–625.
- Bartlett, B. (2006). Hedging under SABR model. *Wilmott*, Jul/Aug, 2–4.
- Bergomi, L. (2005). Smile dynamics II. *Risk*, Oct. — (2016). *Stochastic Volatility Modeling*. CRC Press, ch. 2 (SSR).
- Bossens, F., Rayée, G., Skantzos, N., Deelstra, G. (2010). Vanna-volga methods applied to FX derivatives: from theory to market practice. *IJTAF* 13(8). arXiv:0904.1074.
- Castagna, A., Mercurio, F. (2007). The vanna-volga method for implied volatilities. *Risk*, Jan, 106–111. — Castagna, A. (2010). *FX Options and Smile Risk*. Wiley.
- CFTC. 17 CFR Part 43 (real-time public reporting), §43.4 (rounding and caps); Parts 43/45 Technical Specification.
- Clark, I. J. (2011). *Foreign Exchange Option Pricing: A Practitioner's Guide*. Wiley (ch. 1 dates; ch. 3 conventions, Tables 3.1–3.2; smile construction, SABR, LV, SV).
- CME Group (2019). Expiration time change for CME FX options to 10:00 a.m. New York.
- Corbetta, J., Cohort, P., Laachir, I., Martini, C. (2019). Robust calibration and arbitrage-free interpolation of SSVI slices. *Decisions in Economics and Finance*. arXiv:1804.04924.
- Daglish, T., Hull, J., Suo, W. (2007). Volatility surfaces: theory, rules of thumb, and empirical evidence. *Quantitative Finance* 7(5).
- De Marco, S., Martini, C. (2009). Quasi-explicit calibration of Gatheral's SVI model. Zeliade white paper.
- Derman, E. (1999). Regimes of volatility. *Risk*, Apr.
- Dupire, B. (1994). Pricing with a smile. *Risk* 7(1), 18–20.
- Fang, F., Oosterlee, C. (2008). A novel pricing method for European options based on Fourier-cosine series expansions. *SIAM J. Sci. Comput.* 31(2).
- Friz, P., Gatheral, J. (2024). Computing the SSR. arXiv:2406.16131.
- Garman, M., Kohlhagen, S. (1983). Foreign currency option values. *J. Int. Money and Finance* 2(3), 231–237.
- Gatheral, J. (2004). A parsimonious arbitrage-free implied volatility parameterization (SVI). Global Derivatives. — (2006). *The Volatility Surface: A Practitioner's Guide*. Wiley.
- Gatheral, J., Jacquier, A. (2014). Arbitrage-free SVI volatility surfaces. *Quantitative Finance* 14(1), 59–71. arXiv:1204.0646.
- Hagan, P., Kumar, D., Lesniewski, A., Woodward, D. (2002). Managing smile risk. *Wilmott*, Sep, 84–108. — (2014). Arbitrage-free SABR. *Wilmott*, Jan.
- Haug, E. G. (2007). *The Complete Guide to Option Pricing Formulas*, 2nd ed. McGraw-Hill.
- Hendriks, S., Martini, C. (2019). The extended SSVI volatility surface. *J. Computational Finance*.
- Heston, S. (1993). A closed-form solution for options with stochastic volatility. *RFS* 6(2), 327–343.
- Hull, J., White, A. (2017). Optimal delta hedging for options. *J. Banking & Finance* 82, 180–190.
- Jäckel, P. (2015). Let's be rational. *Wilmott*, Jan, 40–53.
- Janek, A., Kluge, T., Weron, R., Wystup, U. (2011). FX smile in the Heston model. In *Statistical Tools for Finance and Insurance*, Springer.
- Lee, C., Ready, M. (1991). Inferring trade direction from intraday data. *J. Finance* 46(2).
- Malz, A. (1997). Estimating the probability distribution of the future exchange rate from option prices. *J. Derivatives* 5(2), 18–36.
- Mingone, A. (2022). No arbitrage global parametrization for the eSSVI volatility surface. arXiv:2204.00312.
- Obłój, J. (2008). Fine-tune your smile: correction to Hagan et al. *Wilmott*.
- Rauch, H., Tung, F., Striebel, C. (1965). Maximum likelihood estimates of linear dynamic systems. *AIAA J.* 3(8).
- Reiswich, D., Wystup, U. (2010). A guide to FX options quoting conventions. *J. Derivatives* 18(2), 58–68. — (2012). FX volatility smile construction. *Wilmott* 2012(60), 58–69.
- Wystup, U. (2017). *FX Options and Structured Products*, 2nd ed. Wiley.
- Zhang, L., Mykland, P., Aït-Sahalia, Y. (2005). A tale of two time scales. *JASA* 100(472).
