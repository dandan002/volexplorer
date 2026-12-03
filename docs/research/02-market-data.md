# 02 — Market data inputs (spot, rates/forwards, independent vols)

Status: research / planning draft
Date of research: 2026-12-03 (all "today" statements refer to this date)
Scope: market data **other than** the CFTC SDR prints: (A) intraday FX spot, (B) rates and forwards, (C) independent implied-vol data, (D) recommended stack and costs. The SDR data, pricing models and frontend are covered in other docs.

## How to read the evidence tags

Every non-obvious claim carries one of these tags.

| Tag | Meaning |
|---|---|
| **[V]** | Verified by fetching the endpoint myself today (curl, no credentials, no sign-up). The sample output is in the Appendix or in the samples directory. |
| **[D]** | Read today from the vendor's own docs or pricing page. |
| **[S]** | From a search-result snippet or a third-party page. I did not open the primary page, or the page would not render. |
| **[U]** | Unverified: from memory, or my own inference. Confirm it before relying on it. |

Raw samples (untrusted data, not committed) are in
`/private/tmp/claude-501/-Users-dandan-Desktop-Projects-volexplorer/0d75f26a-2fb4-4874-b1dc-eee3846ebbe7/scratchpad/mkt-samples/`.

---

## 0. TL;DR

1. **Historical spot for matching SDR prints:** use **Dukascopy tick data** (bid/ask to the millisecond). The free per-hour `datafeed.dukascopy.com` URLs still work but are now throttled: curl's default user-agent gets HTTP 429 or 503 **[V]**. The supported bulk route is a **requester-pays S3 bucket**, which their wiki prices at about $0.06 for EUR/USD's full history and about $16 for the whole archive **[D]**. Cross-check against the free **FXCM m1 bid/ask candles** (public through at least week 45 of 2026 **[V]**) and **TrueFX** monthly tick files (free login **[D]**).
2. **Live spot:** for $0, use **TrueFX's unauthenticated snapshot** of 10 majors (real-time, ms timestamps **[V]**) or **Tiingo's free FX websocket** (needs a free token; internal use only **[D]**). For $49/month you get **Massive (ex-Polygon.io) Currencies Starter**: real-time, websockets, quotes, second bars, 10+ years of history, individual use only **[D]**. Polygon.io was **renamed Massive on 2025-10-30** **[S]**; `polygon.io` now returns a 301 redirect to `massive.com` and `api.polygon.io` still answers **[V]**.
3. **Rates:** every G10 overnight RFR can be fetched free and without a key from the central bank: SOFR, €STR, SONIA, TONA, SARON, CORRA and AONIA **[V]**. The BoJ API is new (Feb 2026) **[D][V]**. The only free *OIS term curve* is the **Bank of England's** SONIA OIS curve **[V]**. For the other currencies, government bill and bond curves are the free proxy.
4. **Forwards:** no credible free source of G10 forward points exists. **Deliverable FX forwards and swaps are not publicly disseminated** under the CFTC regime (they are exempt from real-time reporting); NDFs are **[D]**. The best cheap route is **forwards implied from CME FX futures** via Databento (history to 2010, about $0 to $20 a month usage-based, or $199 a month for live) **[D]**.
5. **Cross-currency basis:** for EUR and GBP it is near zero today, and ignoring it costs well under 0.1 vol at 1y. For JPY (and possibly CHF), a 30–50 bp basis biases IVs backed out of premiums by about **0.25 vol at 3m and 0.5 vol at 1y** for ATM. It also creates a **spurious risk reversal**, because call and put IVs are biased in opposite directions. Model the **forward curve directly** and derive the "foreign rate" from it.
6. **Independent vols:** **Cboe EVZ is discontinued** (last FRED value 2025-03-11 **[V]**), and the NY Fed FX implied-vol survey ended in 2013 **[D]**. What a solo developer can realistically get is **CME options on FX futures** through Databento (settlements in the `statistics` schema, plus intraday quotes) **[D]**. You compute your own IVs and use them as the anchor. Paid upgrades are **CME CVOL** (EUVL, JPVL, …) and **TFS-ICAP FX options** (ATM and 10/25-delta RR/BF, overnight to 1y, 51 pairs, from 2003), both through CME DataMine with prices on request **[D]**.
7. **Cost:** the MVP costs about **$0–70 a month**. A private "pro" setup costs about **$250–300 a month** plus DataMine quotes. A **public** website that shows vendor data needs business or display licences, about **$2–4k+ a month**. Licensing, not technology, is the binding constraint.

---

## 1. What the pricer actually needs, and how precise it must be

For each SDR print (pair, strike, expiry, execution time `t`), the pricer needs:

- spot `S(t)`: mid, plus bid/ask for quality flags
- the forward `F(t, T)`, or equivalently the domestic and foreign rates (the forward already contains any basis)
- the domestic discount factor `DF_d(t, T)`, used to discount the premium
- for validation: independent vol quotes near `t`

**Precision needed for spot (my calculation):** I use ATM-forward vega per vol point, roughly 0.4·F·√T·0.01. A spot error of δS (relative) biases the backed-out IV by about Δ·δS / vega.

| Tenor | Vega per 1 vol (as a fraction of F) | IV error per 1 bp (≈1 pip EURUSD) of spot error, ATM |
|---|---|---|
| 1w | 0.00055 | 0.09 vol |
| 1m | 0.00115 | 0.04 vol |
| 3m | 0.00199 | 0.025 vol |
| 1y | 0.00399 | 0.013 vol |

At 7% EURUSD vol, a typical 1-minute move is about 1.2 bp. **Minute bars are therefore good enough for tenors of 1m and longer in normal markets.** Around data releases (NFP, CPI, central bank decisions), spot can move 20–40 pips inside a minute. That is 2–3 vols of error on a 1-week option. **Short tenors and event windows need tick or 1-second data, joined as-of the execution second.**

Tick density check **[V]**: Dukascopy EUR/USD on 2026-11-02 between 13:00 and 14:00 UTC has 8,001 ticks. 2,581 of the 3,600 seconds have at least one tick, and the busiest second has 12. A per-second as-of join therefore needs forward-fill with a staleness guard, for example rejecting a match if the last tick is more than 5 s old in liquid hours.

---

## 2. (A) Intraday FX spot

### 2.1 Comparison table

| Source | Granularity | History depth | Realtime / WS | Cost tiers (USD/month) | Rate limits | Auth | Storage / display terms | Evidence |
|---|---|---|---|---|---|---|---|---|
| **Dukascopy** (historical) | Ticks: bid, ask, bid/ask volume, ms timestamps | Majors from about 2003 **[U]**. Recent hours verified **[V]** | No REST or WS. Live only via JForex SDK (Java) with a free demo account **[U]** | Free legacy URLs. S3 requester-pays: about $0.06 for EUR/USD full history, about $16 for the full ~400 GB archive **[D]** | Legacy endpoint returns 429 or 503 to scripted clients **[V]**. S3: none stated **[D]** | None (legacy). AWS credentials (S3) | No explicit data licence found. Site disclaimer only **[S]**. Assume personal/research use; get written permission before showing it publicly **[U]** | V/D |
| **TrueFX** (Integral OCX) | Top of book, ms timestamps | Monthly tick CSVs (free login) **[D]**. Start year **[U]** (2009?) | HTTP polling. Unauthenticated snapshot of 10 majors **[V]**. Free registered session adds pairs and incremental updates **[S]** | Free | Not documented. Session timeout about 70 s **[S]** | None, or a free account | Terms not shown on the downloads page **[D]**. Ask before redistributing | V/D |
| **OANDA v20** | Candles down to **S5** (5 s), bid/ask/mid **[D]**. Pricing stream | Back to 2005 **[S]**. Max 5,000 candles per request **[U]** | Yes: `stream-fxpractice.oanda.com` HTTP streaming **[D]** | Free with a practice account (needs sign-up) | 120 req/s per IP, 20 streams, 2 new connections/s **[D]** | Bearer token (401 without one **[V]**) | API licence: "facilitating your own personal trading" **[S]**. No redistribution. Owned by FTMO since 2025-12-01 **[S]** | D/S |
| **Massive** (Polygon.io renamed 2025-10-30) | Quotes; second and minute aggregates | Basic: 2 years. Starter and Business: 10+ years **[D]** | Starter and above: websockets **[D]** | Basic $0 (EOD only, minute aggregates, 5 calls/min). **Starter $49** (real-time, WS, quotes, second bars, flat files, unlimited calls). **Business $999** **[D]** | Basic 5/min. Paid unlimited **[D]**. Up to 3 concurrent WS **[D]** | API key (401 without **[V]**) | Individual plans: non-professional personal use only. Redistribution or display needs a Business plan **[S]** | D/V |
| **Twelve Data** | 1-min bars (and coarser) **[V]**. Quote stream | EUR/USD 1-min earliest 2020-04-07 **[V]** | WS on Pro and above (500+ WS credits). Grow has only an 8-credit trial **[D]** | Basic $0 (8/min, 800/day). Grow $29–79. Pro $99–229. Ultra $329–999. Business "Venture" $149–499 **[D]** | Credits per minute by tier **[D]** | API key. `apikey=demo` works for EUR/USD and USD/JPY **[V]** | Individual: "personal or internal use". Basic: no commercial use. **Venture adds external display**. Redistribution needs a separate agreement **[D]** | V/D |
| **Finnhub** | Forex candles and quotes **[S]** | **[U]** | WS on the free tier (50 symbols) **[S]** | Forex Basic $49.99 and Standard $129.99, billed quarterly, personal use **[S]** | Free tier about 60 calls/min **[S]** | Token (401 without **[V]**) | Personal-use plans **[S]** | S |
| **Alpha Vantage** | FX_INTRADAY (premium) **[D]** | **[U]** | No WS **[D]** | Free: 25 requests/day. Premium $49.99 (75 rpm) to $249.99 (1,200 rpm) **[D]** | As per tier | API key (`demo` works for documented examples **[V]**) | Commercial use not addressed **[D]** | V/D |
| **Tiingo FX** | Top of book (bid/ask/size). Intraday bars via `resampleFreq` **[D]** | **[U]** | **WS `wss://api.tiingo.com/fx`**, available on the **Free** plan too. `thresholdLevel=5` = all top-of-book updates **[D]** | Free. Power $30. Commercial internal use $50 **[D]** | Free: 50 req/h, 1,000/day, 1 GB/month **[D]** | Token (403 without **[V]**) | "Internal use only … for your own personal use". Redistribution priced separately **[D]**. FX endpoints are "in beta" **[D]** | D/V |
| **Databento — CME Globex** (FX futures as spot proxy, plus CME FX Spot+) | MBO, MBP-1/10, trades, OHLCV-1s/1m, statistics, definitions **[D]** | All CME futures and options since June 2010 **[D]** | Live on Standard and above **[D]** | Usage-based historical, with a $125 credit for new users **[D]**, "from $0.50/GB" **[S]**. **Standard $199** (live, 16y L0, 1y L1, 1m L2/L3). Plus $1,750 (external distribution). Unlimited $4,500 **[D]** | — | API key | Standard: "no license fees", internal use. **External distribution needs Plus** **[D]** | D |
| **Interactive Brokers** | IDEALPRO quotes. Historical MIDPOINT/BID/ASK bars (FX has no TRADES) **[S]** | 1-s bars: at most 30 min per request. Bars of 30 s or less older than 6 months are unavailable **[S]** | Yes (TWS/Gateway API) | IDEALPRO FX data is **free** once trading permissions are set **[S]**. Needs a funded account **[U]** | About 60 small-bar requests per 10 min (pacing) **[S]** | Account login via TWS/Gateway | Personal, non-display. No redistribution **[U]** | S |
| **FXCM** | Public **m1 bid/ask OHLC**, weekly CSV.gz **[V]** | Candles from 2012 **[S]**. Still updated (2026 week 45 **[V]**) | Live only via an FXCM account API **[U]** | Free | — | None for candles. **Tick files now behind a Cloudflare Access login** (302 **[V]**) | "For personal use … abides by our EULA" **[S]** | V/S |
| **Swissquote public BBO** | Live bid/ask per spread profile, ms `ts` | None | Polling | Free | Unknown | None **[V]** | Undocumented endpoint. Terms unknown. **Use only as a sanity check** | V |
| **ECB reference rates / Frankfurter** | Daily (about 14:15 CET fix) | Since 1999 | No | Free | — | None **[V]** | ECB reuse policy is permissive **[U]** | V |
| **Cboe FX** (ECN) | Top of book, depth, trades **[S]** | Historical via sales **[S]** | Yes (institutional) | Sales quote | — | Contract | Institutional licence | S |
| **LSEG / Bloomberg** | Everything | Decades | Yes | Thousands per month per seat **[U]** | — | Contract | Strict. Display and redistribution licensed separately **[U]** | U |

Other options, not investigated in depth: HistData.com (free M1 and ticks, personal use **[U]**), EODHD (forex 1-min "from 2009", WS on paid plans **[S]**), Financial Modeling Prep, TraderMade.

### 2.2 Notes per source

**Dukascopy (recommended historical source)**
- Legacy URL pattern (months are 0-indexed), one LZMA file per hour:
  `https://datafeed.dukascopy.com/datafeed/EURUSD/2026/10/02/13h_ticks.bi5` = 2026-11-02 13:00–14:00 UTC.
- Behaviour observed today **[V]**:
  - Default curl user-agent: `429 {"error": "Too Many Requests. For instructions, see: https://wiki.dukascopy.com/en/development/data-export/"}`.
  - Browser-like user-agent: 200 for tick files, but 503 on the next requests (candle file, 2003 file).
  - Treat the legacy endpoint as best-effort, not a pipeline dependency.
- Official bulk route **[D]**: `s3://cfg-public-proper-wallaby/` (eu-west-1, **requester pays**: you need an AWS account and pay request and egress costs).
  - Daily files `SYMBOL/YYYY/MM(0-based)/DD_ticks.bi5`. Timestamps are ms since start of **day**; older files may be ms since start of hour.
  - Records are 20 bytes, big-endian: `uint32 ms, uint32 ask, uint32 bid, float32 askVol, float32 bidVol`. The price scale is 1e5 (1e3 for JPY pairs).
  - Anonymous access returns `AccessDenied … Requester Pays` **[V]**.
- Decoded sample: see Appendix A1.

**TrueFX:** `https://webrates.truefx.com/rates/connect.html?f=csv` returns 10 majors with ms epoch timestamps, without login **[V]**. The quotes were seconds old when fetched: timestamp `1796274784190` = 2026-12-03 05:13:04 UTC, fetched at 05:13:20 UTC. Prices are split into "big figure" and "points" columns. The third-party R package docs say the csv and html formats swap the High and Low columns **[S]**. Good enough for a $0 live ticker on the majors. Pairs are limited, and an authenticated session is needed for more.

**OANDA v20:** granularities S5, S10, S15, S30, M1, … are confirmed in the instrument definitions **[D]**. Two caveats:
- OANDA says historical and live prices can differ by pricing segment **[S]**.
- The licence is for personal trading **[S]**.

Good for 5-second bid/ask back to 2005 if you are willing to open a practice account.

**Massive (ex-Polygon.io):**
- Ticker format `C:EURUSD`.
- REST: `https://api.massive.com/v2/aggs/ticker/C:EURUSD/range/1/second/{from}/{to}`. The 401 message `"API Key was not provided"` is identical on `api.polygon.io` **[V]**.
- WS host `wss://socket.massive.com/forex` **[U]** (previously `socket.polygon.io`).
- Starter at $49 is the cheapest "proper" live plus deep-history feed, but only for individual, non-professional use.

**Twelve Data:**
- `https://api.twelvedata.com/time_series?symbol=EUR/USD&interval=1min&apikey=…`.
- **Gotcha [V]:** without `&timezone=UTC`, forex timestamps came back about 11 hours ahead of UTC (`16:12` when it was 05:12 UTC). Always pass `timezone=UTC`.
- Older bars come back with 4-decimal precision (e.g. `1.083400` in 2024) **[V]**.

**Databento / CME:**
- FX futures (6E, 6J, 6B, 6A, 6C, 6S, 6N, 6M, …) are forwards to the IMM date, not spot. Spot ≈ futures ÷ (forward factor). That makes them a spot *proxy* that needs the rates you are trying to estimate, so they work better as a **forward** source (section 3.4).
- **CME FX Spot+** (actual spot instruments on Globex, launched 2025-04-14) covers EUR/USD, GBP/USD, AUD/USD, NZD/USD, USD/JPY, USD/CAD, USD/CHF and USD/MXN **[S]**. Databento's docs mention FX spot instruments in GLBX.MDP3 with `instrument_class = X` **[D]**. Coverage and licensing on Databento still need confirming **[U]**.
- **CME website scraping is actively blocked.** My one scripted request to a Daily Bulletin PDF got `403 "This IP address is blocked due to suspected web scraping activity … strictly prohibited by CME Group's website Data Terms of Use"` **[V]**. Do not build on cmegroup.com pages.

**Interactive Brokers:** solid if you already have an account. IDEALPRO quotes are free **[S]**. The historical API is slow for second bars (30-minute windows, pacing limits, 6-month age limit **[S]**), so it is not a practical backfill source.

**FXCM:** `https://candledata.fxcorporate.com/m1/EURUSD/2026/45.csv.gz` (weekly, ISO week numbers, UTC, bid and ask OHLC) **[V]**. A useful free second source for checking Dukascopy at minute resolution.

### 2.3 Pitfalls to design for

- **Time zones:** normalise everything to UTC at ingest. Twelve Data defaults to non-UTC **[V]**. FXCM and Dukascopy are UTC **[V]**.
- **Mid vs bid/ask:** price off the mid, and store the spread to flag illiquid moments (Sunday open, NY 5pm roll).
- **Venue differences:** each source is one liquidity pool (Dukascopy ECN, Integral, OANDA's own prices). Differences of 0.1–0.5 pip between them are normal. Today's snapshot agreed across sources:

  | Source | EUR/USD | Evidence |
  |---|---|---|
  | TrueFX | 1.08170 / 1.08175 | **[V]** |
  | Swissquote | mid about 1.08182 | **[V]** |
  | Twelve Data, last 1-minute close | 1.08171–1.08173 | **[V]** |
  | Alpha Vantage, last 5-minute bar | 1.0816 | **[V]** |

- **Weekends and holidays:** the market is closed from about Friday 22:00 to Sunday 22:00 UTC (21:00 UTC in northern summer). There are no ticks then, so a missing file is not an error **[D]**.
- **Storage:** Dukascopy EUR/USD in a busy hour is about 8k ticks × 20 bytes **[V]**. Roughly 25M ticks per pair-year, about 0.5 GB raw and a few hundred MB as Parquet **[U]**. Keep raw ticks, and derive 1-s and 1-min mid bars.

---

## 3. (B) Forwards and rates

### 3.1 What we need per pair and tenor

For GK and the other models: `F(t,T)` and `DF_d(t,T)`. The "foreign rate" is best treated as **implied**:
`r_f_impl(T) = r_d(T) − ln(F/S)/T`
This makes the forward consistent with the market, basis included. The rate-curve sources below are then needed for (a) `DF_d` and (b) building `F` when no market forward exists.

### 3.2 Overnight RFRs: all free, all verified today

| Ccy | Rate | Source / endpoint (no key unless noted) | Latest value seen | Evidence |
|---|---|---|---|---|
| USD | SOFR | NY Fed Markets API `https://markets.newyorkfed.org/api/rates/secured/sofr/last/2.json`. Also FRED `SOFR` | 4.02% (2026-12-01) | V |
| EUR | €STR | ECB Data Portal `https://data-api.ecb.europa.eu/service/data/EST/B.EU000A2X2A25.WT?format=csvdata&lastNObservations=2`. FRED `ECBESTRVOLWGTTRMDMNRT` | 2.444% (2026-12-01) | V |
| GBP | SONIA | BoE IADB `https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp?csv.x=yes&Datefrom=20/Nov/2026&Dateto=now&SeriesCodes=IUDSOIA&CSVF=TN&UsingCodes=Y&VPD=Y&VFD=N` (needs a browser-like UA). FRED `IUDSOIA` | 3.9855% (2026-11-30) | V |
| JPY | TONA (uncollateralised O/N call) | **BoJ API (launched 2026-02-18)** `https://www.stat-search.boj.or.jp/api/v1/getDataCode?format=json&lang=en&db=FM01&startDate=202611&endDate=202612&code=STRDCLUCON` | 1.227% (2026-12-01) | V/D |
| CHF | SARON | SNB data portal cube `zirepo`, item H0 (also SARON compound 1M/3M/6M as H6–H8) `https://data.snb.ch/api/cube/zirepo/data/csv/en?fromDate=2026-10` | −0.0366% (2026-11-13). **Lag: cube published 2026-11-23, last observation 2026-11-13**, so it is not suitable for a same-day feed. SIX (the administrator) publishes SARON daily, licensing **[U]** | V |
| CAD | CORRA | BoC Valet `https://www.bankofcanada.ca/valet/observations/AVG.INTWO/json?recent=2` | 2.55% (2026-12-01) | V |
| AUD | AONIA (interbank overnight cash rate) | RBA F1 CSV `https://www.rba.gov.au/statistics/tables/csv/f1-data.csv`, series `FIRMMCRID` | 4.85% (2026-12-02) | V |

Notes:
- FRED's `fredgraph.csv?id=…` download works without an API key **[V]**. The FRED API (`api.stlouisfed.org`) needs a free key **[U]**. FRED has a few copyrighted third-party series; check each series' notes **[U]**.
- Values above are untrusted samples, shown so you can see the shape of each response.

### 3.3 Term curves (1w–2y)

| Ccy | Best free term source | Type | Evidence |
|---|---|---|---|
| GBP | **BoE daily OIS (SONIA) curve**, `https://www.bankofengland.co.uk/-/media/boe/files/statistics/yield-curves/latest-yield-curve-data.zip` (current month) and `oisddata.zip` (archive). Monthly grid at the short end, out to 25y. Published by noon on the next business day **[D]** | **True OIS**. On 2026-12-01: 1m 4.07%, 3m 4.20%, 6m 4.37%, 12m 4.60% **[V]** | V/D |
| EUR | ECB AAA government spot curve, `YC/B.U2.EUR.4F.G_N_A.SV_C_YM.SR_1Y` (and SR_3M, SR_6M, …) **[V]**. Euribor: the ECB only has a **monthly** series (`FM/M.U2.EUR.RT.MM.EURIBOR3MD_.HSTA`). Daily Euribor is from EMMI, with a delay and licence **[U]** | Government proxy | V |
| USD | Treasury CMT via FRED: `DGS1MO`, `DGS3MO`, `DGS6MO`, `DGS1` **[V]**. Term SOFR is CME-licensed **[U]** | Government proxy. Bills vs SOFR OIS differ by about ±10 bp **[U]** | V |
| JPY | MOF JGB yields CSV **[U]**. BoJ API (other DBs) **[D]** | Government proxy | U |
| CHF | SNB data portal (Confederation yields) **[U]**. SARON compounded rates are backward-looking only **[V]** | Government proxy | U |
| CAD | BoC Valet T-bill and benchmark yields **[U]** | Government proxy | U |
| AUD | RBA F1 BAB/NCD 1m/3m/6m **[V]**. **RBA's free OIS columns stopped on 2022-12-01** (FENICS-sourced) **[V]** | Bank bills, which include credit spread | V |

Interest-rate swap rates are not free: FRED's ICE swap-rate series were withdrawn in 2022 **[U]**. Chatham Financial and Pensford publish curves for display on their websites, with no API **[U]**.

### 3.4 Sources of forwards and forward points

| Source | What you get | Cost | Notes | Evidence |
|---|---|---|---|---|
| **CME FX futures** (Databento GLBX.MDP3) | Outright forwards to the quarterly IMM dates. `ohlcv-1m` intraday, `statistics` settlements | Usage-based (with $125 credit), or $199/month for live | Liquid in the front 1–2 quarters. Back months are thin. Quoted as USD per foreign unit (e.g. 6J = USD/JPY inverted). Margining convexity is negligible. Contains the basis automatically | D |
| **SDR NDF prints** | Forward rates for EM NDF pairs (KRW, INR, BRL, TWD, …) | Free | The **Treasury determination exempts deliverable FX forwards and swaps from real-time reporting**, so **no G10 forward points come from the public tape**. NDFs and FX options are *not* exempt **[D]**. Coordinate with the SDR doc | D |
| **Put–call parity on SDR option prints** | Implied forward when a call and a put at the same strike and expiry print close together | Free | Opportunistic, but a good basis *estimator* and a sanity check | U |
| Barchart OnDemand `getForexForwardCurves` | Bid/ask/mid forward curve | Paid (quote) | The sample output looked odd; validate it first **[S]** | S |
| Eulerpool, OANDA Exchange Rates API, TraderMade | Claim spot and forward data | Free tier (Eulerpool claim) or trial | Not validated **[S]** | S |
| LSEG / Bloomberg / ICE | Full forward-points curves, intraday | $$$ | The pro option | U |
| CME "Cross-Currency Basis Watch" | Futures-implied basis vs SOFR | Free to view on the web | Scraping prohibited; CME blocked my request **[V]** | S/V |

### 3.5 Cross-currency basis: does it matter for this dashboard?

**What it is.** The market forward deviates from covered interest parity computed from OIS rates:
`F_mkt = S · exp((r_d − r_f − b)·T)`, so the relative forward error from ignoring b is about `b·T`.

**Size.**
- EUR/USD: roughly zero as of January 2026, according to an ING note **[S]**.
- USD/JPY: historically −20 to −60 bp at 1y, and much wider under stress. Q1 2026 had record JPY basis-swap volumes, and the Risk.net coverage reported widening **[S/U]**.

**Impact on backed-out IVs** (my calculation, ATM, forward delta ≈ 0.5):
`δσ ≈ 0.5·b·T / (0.399·√T) ≈ 1.25·b·√T`

| \|b\| | 1w | 1m | 3m | 1y |
|---|---|---|---|---|
| 5 bp (EUR-like today) | 0.01 | 0.02 | 0.03 | 0.06 vol |
| 40 bp (JPY-like) | 0.07 | 0.15 | 0.25 | 0.50 vol |

The bias has **opposite sign for calls and puts**. A wrong forward therefore shows up as a **fake risk reversal** of about 1.6·b·√T at 25-delta, i.e. about 0.6 vol at 1y for a 40 bp basis. That is comparable to real USD/JPY skew moves.

**Impact on greeks.** The spot-delta discount factor is affected only marginally. The shift in `d1` (= b·√T/σ) moves delta by about 1–2 delta points at 1y. Vega and gamma barely change. Strike-in-delta labelling (which bucket a print falls into) shifts by the same amount. Conclusion: **basis matters mainly for IV extraction and skew, at tenors of 3m and longer, for JPY (and probably CHF). For EUR and GBP it sits below SDR noise.**

### 3.6 Recommendation

**MVP**
1. Daily job pulls the seven RFRs plus the term proxies above (all free).
2. `F = S·exp((r_d − r_f − b_pair)·T)`, where `b_pair(T)` is a small hand-maintained config table: 0 for EUR, GBP, CAD and AUD to start, and a manual estimate for JPY and CHF.
3. Log the put–call-parity implied forwards whenever the SDR tape allows, and compare them with step 2. This is the cheapest basis monitor.
4. Store `F` per print, not just the rates, so models are fed consistently.

**Better (phase 2)**
1. Pull CME FX futures from Databento: `ohlcv-1m` history back to 2010, settlements from `statistics`, and live on Standard.
2. Convert each future to an implied yield differential at its IMM date. Interpolate the **differential** (not the forward) in T, anchored at spot (T+2 spot date) and the IMM dates.
3. Beyond the last liquid IMM date, extrapolate with the OIS differential plus the last observed basis.
4. Use SDR NDF prints for EM pairs.
5. **Pro:** a vendor forward-points feed (LSEG or Bloomberg) intraday, using the futures-implied curve as the fallback and validator.

---

## 4. (C) Independent implied-vol data

| Source | Status today | Content | Access / cost | Realistic for a solo developer? | Evidence |
|---|---|---|---|---|---|
| **CME options on FX futures** (EUR, JPY, GBP, AUD, CAD, CHF, …; monthly and weekly) via **Databento GLBX.MDP3** | Live | Settlements (`statistics` schema; the final message of the day is authoritative; a `stat_flags` field marks final vs preliminary). Intraday quotes and trades (MBP-1/TBBO/CBBO). Since June 2010 | Usage-based historical. $199/month for live (internal use) | **Yes. This is the primary anchor.** Compute IVs yourself with Black-76 on the future, and check American vs European exercise per product **[U]**. Liquidity is concentrated in short tenors (≤3–6m) and near ATM **[U]** | D |
| **CME DataMine** (settlement / End-of-Market files) | Live. CME moved settlement files off its public FTP (cut-over planned for 2024-04-01). Website settlement pages are free to view only after midnight CT **[S]** | Settlements, bulletins | End-of-Market Summary $105–$2,100/month by dataset **[S]**. History back to 1982 **[S]** | Possible, but Databento is cheaper and easier for this | S |
| **CME CVOL** FX indices (EUVL, JPVL, GBVL, ADVL, CAVL, FXVL, …) | Live. A CME notice gave 2026-08-17 values, e.g. EUVL 5.345 and JPVL 7.7168 **[S]** | 30-day CVOL plus skew/up/down variance components | DataMine licence, up to 9 years of history, price on request **[S]**. Free 15-minute delayed view on the web **[S]** (do not scrape) | Nice to have for a time-series overlay. Costs money | S |
| **TFS-ICAP FX Options** (via CME DataMine) | Live | **Indicative ATM straddles plus 10/25-delta RR and BF, overnight to 1y** (ATM to 20y for liquid pairs), about **51 pairs**, **since Sept 2003**, daily CSV (~2 MB) around 17:30 GMT | Price on request (not published) **[D]** | **The best paid OTC anchor** that a small shop can actually license | D |
| **Cboe EVZ** (Euro ETF vol index) | **Discontinued**: cessation consultation Jan 2025. FRED `EVZCLS` last value 10.68 on **2025-03-11** **[V]** | — | — | No | V/S |
| Cboe/CME EUVIX, JYVIX, BPVIX (launched 2015) | **Status unconfirmed**. No files at Cboe's index-history CDN path (403, while `VIX_History.csv` works) **[V]**. Treat as dead; CVOL is the CME successor | — | — | No | V/U |
| NY Fed FX implied-vol survey | **Discontinued 2013-09-30** **[D]** | Month-end ATM vols | — | Only for deep history | D |
| **Saxo OpenAPI** | Live | FX vanilla options are tradable and quoted (RFQ-style) **[S]** | Free 24-hour SIM tokens, but "market data … not available in SIM" **[S]**, so a live account is needed | Marginal | S |
| **IBKR** | Live | CME FX options quotes with IB-computed IV and greeks **[U]** | CME market-data subscription needed **[S]** | Workable for live spot checks, not for history | S/U |
| LSEG (FX VolSurf), Bloomberg (OVDV/BVOL), ICE, TraditionData, Parameta, Fenics | Live | Full OTC surfaces | $$$, contracts **[S/U]** | Pro tier only | S/U |

**Realistic plan for a solo developer**
1. MVP: compute a daily CME-implied smile per pair and expiry from Databento settlements, and convert it to delta space using our own forwards. Overlay it on the SDR-implied points. Expect basis between CME futures-options vols and OTC vols of a few tenths of a vol, from American exercise, the futures underlying and the different market **[U]**.
2. Phase 2: intraday CME quotes for the 2–3 front expiries as a live anchor (Databento Standard).
3. Pro: license TFS-ICAP via DataMine for genuine OTC ATM/RR/BF by tenor.

---

## 5. (D) Recommended stack and costs

### 5.1 MVP: private, single user (about $0–70/month)

| Need | Source | Monthly cost |
|---|---|---|
| Historical spot for SDR matching | **Dukascopy** ticks via the S3 requester-pays bucket (one-off backfill about $1–20 for G10 plus AWS egress **[D]/[U]**). Store raw ticks plus 1-s and 1-min mid bars in Parquet | about $0 ongoing |
| Cross-check and gap-fill | **FXCM** public m1 bid/ask (free). **TrueFX** monthly ticks (free login) | $0 |
| Live spot | **TrueFX** unauthenticated poll (10 majors, about 1 req/s), or **Tiingo** free WS (free token, internal use). Upgrade: **Massive Currencies Starter $49** | $0–49 |
| Rates | NY Fed, ECB, BoE (incl. OIS curve), BoJ API, SNB, BoC Valet, RBA, FRED | $0 |
| Forwards | Rate differential plus a per-pair basis config. Add CME futures-implied forwards from Databento historical | $0–20 (within the $125 credit at first) **[U]** |
| Vol anchor | CME FX options settlements via Databento usage-based; own IVs | included above |
| **Total** | | **about $0–70** |

### 5.2 Pro: private or internal use (about $250–300/month plus DataMine quotes)

- **Databento Standard $199/month**: live CME FX futures, options and (to confirm) FX Spot+; 1 year of L1 history; live intraday forwards and CME vols.
- OTC spot stream: **Massive Currencies Starter $49**, or Twelve Data Pro $99 (WS plus 1-minute bars).
- **CME DataMine: TFS-ICAP FX options** (OTC ATM/RR/BF) and CVOL EOD, prices on request.
- Optional: an LSEG Workspace or Bloomberg seat for forward points and surfaces (thousands per month **[U]**).

### 5.3 Public product (external display), about $2–4k+/month

- Spot: **Twelve Data Venture $149–499** (external display) or **Massive Business $999** **[D]**.
- CME: **Databento Plus $1,750/month** (external distribution) **[D]**, plus CME display or redistribution fees **[U]**.
- TFS-ICAP or CVOL: redistribution terms negotiated with CME **[U]**.
- Alternative to explore: show only **derived analytics** (IVs, greeks), never raw prices, and get each vendor's written position on derived data. Many vendors treat derived data more leniently, but this is not confirmed for any vendor here **[U]**.

### 5.4 Key terms-of-use constraints

- **Almost every retail-priced feed is personal or internal use only.** This applies to Massive individual plans, Twelve Data individual plans, Tiingo, Finnhub, OANDA and IBKR **[D/S]**. A public dashboard that shows their spot needs a business tier.
- **Dukascopy and TrueFX publish no clear data licence.** Fine for research. Get written permission before showing the data publicly or redistributing it **[U]**.
- **CME:** website scraping is prohibited and blocked **[V]**. Use Databento or DataMine. External display needs Plus (Databento) or CME licences.
- **Central-bank and FRED data:** free to reuse with attribution. Check FRED's copyrighted series **[U]**. BoJ asks users to avoid "excessive access frequency" **[D]**. Cache daily.
- **Undocumented endpoints** (the Swissquote BBO, TrueFX snapshot without an account, Dukascopy legacy URLs): use for sanity checks only. They can disappear or start throttling without notice; Dukascopy already throttles **[V]**.

---

## 6. Open questions

1. **Private tool or public site?** This single decision moves the budget from about $50/month to $2k+/month.
2. **Which pairs?** G10 only, or EM too? EM affects spot coverage (Dukascopy and FXCM are mostly majors and crosses) and forwards (NDFs come from the SDR, which is good news).
3. **Tenor mix of the SDR FX option prints** (SDR doc): if most are 3m or shorter, the basis handling can stay manual for longer.
4. **SDR timestamp precision and reliability** (SDR doc): if timestamps are only reliable to the minute, tick-level spot is wasted.
5. **Do SDR prints carry the premium?** If not, IVs cannot be backed out, and independent vols (CME or TFS-ICAP) become the *primary* surface rather than validation.
6. Dukascopy and TrueFX licence terms: email them and ask about storage plus derived display.
7. Databento: confirm (a) FX Spot+ symbology and coverage in GLBX.MDP3, (b) the actual cost of 2010–2026 `ohlcv-1m` and `statistics` for FX futures and options (`metadata.get_cost`), and (c) whether Standard covers derived-data display.
8. Quotes from CME DataMine for TFS-ICAP FX Options and CVOL EOD history, including redistribution terms.
9. Is the user willing to open accounts (AWS for requester pays, OANDA practice, IBKR)? None were opened for this research.

---

## Appendix A: sample responses (fetched 2026-12-03, untrusted, trimmed)

### A1. Dukascopy ticks, decoded **[V]**
Request: `GET https://datafeed.dukascopy.com/datafeed/EURUSD/2026/10/02/13h_ticks.bi5` (browser user-agent). Response: 200, 38,272 bytes of LZMA.
```
records=8001
2026-11-02T13:00:00.141 ask=1.12117 bid=1.12116 askVol=1.57 bidVol=0.90
2026-11-02T13:00:00.346 ask=1.12118 bid=1.12117 askVol=0.45 bidVol=2.02
...
2026-11-02T13:59:59.864 ask=1.12144 bid=1.12141 askVol=1.80 bidVol=2.02
seconds with >=1 tick: 2581 of 3600; max ticks in a second: 12
```
Decoder (illustrative):
```python
raw = lzma.decompress(open(p, "rb").read())            # raw LZMA stream
for i in range(0, len(raw), 20):
    ms, ask, bid, av, bv = struct.unpack(">IIIff", raw[i:i+20])
    t = hour_start + timedelta(milliseconds=ms); ask /= 1e5; bid /= 1e5   # 1e3 for JPY pairs
```

### A2. TrueFX unauthenticated snapshot **[V]**
```
GET https://webrates.truefx.com/rates/connect.html?f=csv
EUR/USD,1796274784190,1.08,170,1.08,175,1.08119,1.08463,1.08390
USD/JPY,1796274782522,160.,895,160.,901,160.586,160.916,160.863
... (10 majors)
```
Columns: pair, epoch ms, bid big figure, bid points, ask big figure, ask points, then low/high/open (csv order per the R package docs **[S]**).

### A3. Twelve Data with the public `demo` key **[V]**
```
GET https://api.twelvedata.com/time_series?symbol=EUR/USD&interval=1min&outputsize=3&timezone=UTC&apikey=demo
{"meta":{"symbol":"EUR/USD","interval":"1min",...},"values":[{"datetime":"2026-12-03 05:13:00","open":"1.08172","high":"1.08175","low":"1.08171","close":"1.08171"},...],"status":"ok"}
GET https://api.twelvedata.com/earliest_timestamp?symbol=EUR/USD&interval=1min&apikey=demo
{"datetime":"2020-04-07 16:54:00","unix_time":1586242440}
```

### A4. Alpha Vantage with the `demo` key **[V]**
```
GET https://www.alphavantage.co/query?function=CURRENCY_EXCHANGE_RATE&from_currency=USD&to_currency=JPY&apikey=demo
{"Realtime Currency Exchange Rate":{"5. Exchange Rate":"160.88868739","6. Last Refreshed":"2026-12-03 05:14:17","7. Time Zone":"UTC","8. Bid Price":"160.88443993","9. Ask Price":"160.89532405"}}
```
`FX_INTRADAY … interval=5min&apikey=demo` also returned 5-minute bars (UTC). For a real key it is a premium function **[D]**.

### A5. Keyed APIs called without credentials **[V]**
```
api.massive.com  -> 401 {"status":"ERROR","error":"API Key was not provided"}
api.polygon.io   -> 401 (same body)      polygon.io/pricing -> 301 https://massive.com/pricing
api-fxpractice.oanda.com/v3/instruments/EUR_USD/candles -> 401 {"errorMessage":"Insufficient authorization to perform request."}
finnhub.io/api/v1/forex/candle -> 401 {"error":"Please use an API key."}
api.tiingo.com/tiingo/fx/eurusd/prices -> 403 {"detail":"Please supply a token"}
```

### A6. FXCM public m1 candles **[V]**
```
GET https://candledata.fxcorporate.com/m1/EURUSD/2026/45.csv.gz  -> 200, 96 KB
DateTime,BidOpen,BidHigh,BidLow,BidClose,AskOpen,AskHigh,AskLow,AskClose
11/08/2026 22:24:00.000,1.1135,1.11376,1.1135,1.11376,1.11423,1.11466,1.11423,1.11466
...
11/13/2026 21:58:00.000,1.10234,1.10234,1.10207,1.1021,1.10238,1.10243,1.10215,1.10218
GET https://tickdata.fxcorporate.com/EURUSD/2024/23.csv.gz -> 302 to fxcorporate.cloudflareaccess.com (login)
```

### A7. Swissquote public BBO (undocumented) **[V]**
```
GET https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/EUR/USD
[{"topo":{"platform":"SwissquoteLtd","server":"Live5"},"spreadProfilePrices":[{"spreadProfile":"elite","bid":1.08181,"ask":1.08182},...],"ts":1796275250230},...]
```

### A8. Rates **[V]**
```
NY Fed:  {"refRates":[{"effectiveDate":"2026-12-01","type":"SOFR","percentRate":4.02,...,"volumeInBillions":3332}, ...]}
ECB EST: EST.B.EU000A2X2A25.WT,...,2026-12-01,2.444,...,Euro short-term rate
BoE:     DATE,IUDSOIA / 25 Nov 2026,3.9855
BoJ:     FM01/STRDCLUCON  ... (20261201, 1.227)
SNB:     "2026-10-01";"H0";"-0.038841"   (H0 = SARON close; H6/H7/H8 = SARON 1M/3M/6M compound)
BoC:     {"d":"2026-12-01","AVG.INTWO":{"v":"2.5500"}}
RBA F1:  02-Dec-2026,4.85,,4.85,...   (OIS columns end 01-Dec-2022)
FRED:    fredgraph.csv?id=SOFR -> observation_date,SOFR / 2026-12-01,4.02
         fredgraph.csv?id=EVZCLS -> last row 2025-03-11,10.68
BoE OIS spot (2026-12-01): 1m 4.0739, 3m 4.2020, 6m 4.3699, 12m 4.6048
```

### A9. CME website block **[V]**
```
GET https://www.cmegroup.com/daily_bulletin/current/Section31_Foreign_Exchange_Call_Options.pdf -> 403
{"message": "This IP address is blocked due to suspected web scraping activity ... strictly prohibited by CME Group's website Data Terms of Use ..."}
```

## Appendix B: references (opened or cited)

Spot
- Dukascopy data export (S3): https://wiki.dukascopy.com/en/development/data-export/
- TrueFX historical downloads: https://www.truefx.com/truefx-historical-downloads-2/ · developer guide (not opened): https://www.truefx.com/dev/data/TrueFX_MarketDataWebAPI_DeveloperGuide.pdf
- OANDA v20 development guide: https://developer.oanda.com/rest-live-v20/development-guide · instrument definitions: https://developer.oanda.com/rest-live-v20/instrument-df/ · FTMO acquisition: https://www.oanda.com/group/press-release/oanda-acquired-by-ftmo/
- Massive: https://massive.com/currencies · https://massive.com/business-currencies · https://massive.com/blog/polygon-is-now-massive · https://massive.com/legal/market-data-terms-of-service
- Twelve Data: https://twelvedata.com/pricing · https://twelvedata.com/pricing-business
- Finnhub forex pricing: https://www.finnhub.io/pricing-forex-api
- Alpha Vantage: https://www.alphavantage.co/premium/ · https://www.alphavantage.co/documentation/
- Tiingo: https://www.tiingo.com/about/pricing · https://www.tiingo.com/documentation/forex · https://www.tiingo.com/documentation/websockets/forex
- Databento: https://databento.com/pricing · https://databento.com/docs/venues-and-datasets/glbx-mdp3 · https://databento.com/blog/introducing-new-cme-pricing-plans
- IBKR: https://www.interactivebrokers.com/support/faq/content/market-data-package-need-see-74608048 · https://www.interactivebrokers.com/docs/tws-api/doc/market-data-historical/historical-data-limitations/introduction
- FXCM market data repo: https://github.com/fxcm/MarketData
- CME FX Spot+: https://www.cmegroup.com/articles/faqs/faq-fx-spot-plus.html · https://www.cmegroup.com/notices/ebs/2025/01/20250131.html
- Cboe FX market data: https://cboe.com/market_data_services/global/fx/

Rates and forwards
- NY Fed Markets API: https://markets.newyorkfed.org/api/rates/secured/sofr/last/2.json
- ECB Data Portal API: https://data-api.ecb.europa.eu/service/data/EST/B.EU000A2X2A25.WT
- BoE yield curves: https://www.bankofengland.co.uk/statistics/yield-curves
- BoJ API launch: https://www.boj.or.jp/en/statistics/outline/notice_2026/not260218a.htm · manual: https://www.stat-search.boj.or.jp/info/api_manual_en.pdf
- SNB data portal: https://data.snb.ch/api/cube/zirepo/dimensions/en
- BoC Valet: https://www.bankofcanada.ca/valet/observations/AVG.INTWO/json
- RBA F1: https://www.rba.gov.au/statistics/tables/csv/f1-data.csv
- Treasury FX swaps/forwards determination (no real-time reporting; NDFs and options not exempt): https://www.govinfo.gov/content/pkg/FR-2012-11-20/html/2012-28319.htm
- CME Cross-Currency Basis Watch: https://www.cmegroup.com/markets/interest-rates/cme-group-cross-currency-basis-watch.html
- ING G10 FX Outlook 2026 (EUR/USD basis about 0): https://think.ing.com/articles/g10-fx-outlook-2026/

Vols
- CME CVOL: https://www.cmegroup.com/cvol
- TFS-ICAP FX Options (DataMine): https://cmegroupclientsite.atlassian.net/wiki/spaces/EPICSANDBOX/pages/457093337/TFS-ICAP+FX+Options
- CME settlement data access FAQ: https://www.cmegroup.com/articles/faqs/access-to-cme-group-settlement-data-faq.html
- Cboe EVZ cessation: https://cdn.cboe.com/resources/release_notes/2025/20250113_Consultation-Results-Regarding-the-Cessation-of-the-RVOL-and-EVZ-Indices.pdf · FRED EVZCLS: https://fred.stlouisfed.org/series/EVZCLS
- NY Fed implied vol (discontinued): https://www.newyorkfed.org/markets/impliedvolatility.html
- Saxo OpenAPI environments: https://www.developer.saxo/openapi/learn/environments
- LSEG FX vol surfaces: https://www.lseg.com/en/data-catalogue/forex-and-money-market/derived/options-fx-option-volatility-surfaces
