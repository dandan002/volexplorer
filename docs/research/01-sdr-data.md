# 01 — CFTC SDR data for FX options: access, schema, quality, ingestion

| | |
|---|---|
| **Status** | Draft research for planning |
| **Date** | 2026-12-03. Every endpoint and file below was fetched on this date unless marked otherwise. |
| **Scope** | Getting FX option prints out of the CFTC Part 43 swap data repositories (SDRs) and judging how usable they are. Spot and rates data, pricing models and app architecture are covered in `02-market-data.md`, `03-models-greeks.md` and `04-architecture.md`. |
| **Evidence tags** | **[V]** verified by fetching or downloading. **[D]** derived from my own analysis of the downloaded samples. **[B]** believed but not confirmed. |

---

## 0. TL;DR

- **DTCC DDR is effectively the whole dataset.** DTCC published about 3,000–4,250 new FX option prints a day across the sample days from Dec 2024 to Dec 2026 [D]. Over all of November 2026, CME SDR published 14 FX option prints [V/D]. In the last month of KOR's ticker, all 15,000 ticks were commodities, with no FX [V]. ICE Trade Vault's FX share is unknown (§1).
- **Access is keyless and simple.** The data is zipped CSVs on a public S3 bucket, `kgc0418-tdw-data-0`, which is the same bucket DTCC's own dashboard reads.
  - Intraday "slice" files arrive about every 10–20 s.
  - A per-day "cumulative" (EOD) file lands at about 00:15 UTC the next day.
  - Each FX file has 110 columns.
  - EOD history on S3 runs continuously from **2024-12-01**, and slices from **2024-09-04**. That is a rolling window of roughly two years, so **older history is gone from the public source**. The backfill should start now [V].
- **Implied vol can be backed out of these prints.** The vanilla prints carry strike, expiry, a call and put amount with currencies, the notional per leg, and the premium with its currency. Premium is filled on 99.7% of option rows.
  - Using only the SDR file, I backed out forwards by put-call parity on same-strike straddles and solved for vol.
  - The results were tight and plausible: EURUSD ≈ 6.3%, USDJPY ≈ 8.0%, GBPUSD ≈ 6.6%, USDCAD ≈ 4.7%, USDMXN ≈ 11.3% (p10–p90 within about ±1 vol) [D].
- **Biggest risks:**
  1. **Packages and delta-exchanged trades.** About 60% of vanilla prints are flagged as packages. The hedge spot is never disclosed, and some reporters split one package premium evenly across the legs.
  2. **Direction and labels.** Buyer/seller direction is never shown. Put/call and pair labels conflict in about 8% of rows.
  3. **Caps.** Notional caps hide size, and capped rows sometimes blank the call/put amounts too.
  4. **Missing terms for exotics and style.** There is no exercise-style field and no barrier level or digital payout, so exotics can't be used.
  5. **Reposts and mass cancels.** Cumulative files are sometimes reposted, and mass EROR events arrive without product fields.
  6. **Licensing.** DTCC's site terms forbid scraping and redistribution without written consent (§2.1.6).

---

## 1. Which SDRs disseminate FX options, and their share

| SDR | Status for FX (checked 2026-12-03) | FX option volume seen | Share of FX options |
|---|---|---|---|
| **DTCC Data Repository (U.S.) LLC ("DDR")**, via the PPD dashboard | Active. `CFTC_FX` files are published continuously [V]. | 3,202 to 4,250 option `NEWT/TRAD` rows a day, across 7 sample days in Nov–Dec 2026 [D] | **About 99%+** [D, against CME and KOR; ICE unknown] |
| **CME SDR** | Still active for FX. The FTP tree `ftp://ftp.cmegroup.com/sdr/fx/` holds folders from 2009 to 2026, with hourly files up to 2026-12-03 [V]. The CME web pages return 403 to scripts. | **14** `NA/O Van` rows in all of November 2026, out of 5,398 FX rows (mostly MXN and XAU) [V/D] | ≈0.02% |
| **ICE Trade Vault** | Its ticker guide (dated Dec 2022) says it disseminates "Credit, Foreign Exchange, Interest Rates and Other Commodities" [V]. The ticker is at `https://tradevault.ice.com/tvcftc/ticker/` [V]. | **Not measured.** Every data call needs a bearer token, and the token response says that using it means you accept ICE's Terms. I did not accept them on your behalf. | Unknown. I believe it is small, because ICE's SDR is mainly used for ICE-executed commodity and credit swaps [B]. |
| **KOR Reporting** (provisionally registered as a CFTC SDR in 2022) | Has a public CFTC ticker API at `https://ticker.cftc.korfinancial.com/ticks` (no key, documented in an OpenAPI spec) [V] | 0 FX. The last 15,000 ticks (2026-10-30 to 2026-12-03) were all `CO` [V]. | 0% |

Other notes:
- SEC (SBSR) and Canadian PPD feeds carry no FX. Their PPD keys are only `CA_CR/EQ/IR` and `SEC_CR/EQ/IR` [V].
- **US-reported is not the same as global.** Part 43 covers only swaps within CFTC jurisdiction (US persons and registered swap dealers). Clarus's quarterly blogs, built on DTCC data, size SDR-reported FX options at about $6–7tn of notional a quarter in 2026 [B, from search snippets of clarusft.com, not read in full].

---

## 2. Access mechanics

### 2.1 DTCC PPD (the primary source)

#### 2.1.1 Endpoints [V]

The dashboard at `https://pddata.dtcc.com/ppd/cftcdashboard` is an Angular single-page app. I found these endpoints by reading its JS bundle and then calling each one.

| Purpose | URL | Notes |
|---|---|---|
| Bucket name | `https://pddata.dtcc.com/ppd/api/general/bucketname` | Returns `kgc0418-tdw-data-0`. Re-read it if downloads start failing. |
| Region | `https://pddata.dtcc.com/ppd/api/general/regionname` | Returns `prod`. |
| **Slice listing, FX only** | `https://pddata.dtcc.com/ppd/api/slice/CFTC/FX` | JSON array, about 1 MB, rolling last ~24 h. Case-sensitive: `cftc/FX` returns 204 and `CFTC/FOREX` returns 400. |
| **EOD listing, FX only** | `https://pddata.dtcc.com/ppd/api/cumulative/CFTC/FX` | JSON array of the last 366 days. |
| Slice listing, all regulators and asset classes | `https://kgc0418-tdw-data-0.s3.amazonaws.com/dashboard/Slice.json` | About 3.7 MB. Keys: `CFTC_FX`, `CFTC_IR`, `CFTC_CO`, `CFTC_CR`, `CFTC_EQ`, `SEC_*`, `CA_*`. |
| EOD listing, all | `https://kgc0418-tdw-data-0.s3.amazonaws.com/dashboard/Cumulative.json` | About 1.1 MB. |
| Ticker (last 100 records) | `https://pddata.dtcc.com/ppd/api/ticker/CFTC/FOREIGNEXCHANGE`, or `.../dashboard/Ticker.json` on S3 | JSON. **This is the only place with an exact `disseminationTimestamp`.** 100 records covered about 2.7 minutes at 05:20 UTC. `.../ticker/CFTC/FX` returns error 1012. |
| **Slice file** | `https://kgc0418-tdw-data-0.s3.amazonaws.com/cftc/slices/CFTC_SLICE_FOREX_{YYYY}_{MM}_{DD}_{n}.zip` | `n` counts up from 1 each UTC day with no gaps [V]. Also served at `https://pddata.dtcc.com/ppd/api/report/intraday/cftc/{fileName}`. |
| **EOD file** | `https://kgc0418-tdw-data-0.s3.amazonaws.com/cftc/eod/CFTC_CUMULATIVE_FOREX_{YYYY}_{MM}_{DD}.zip` | Also at `https://pddata.dtcc.com/ppd/api/report/cumulative/cftc/{fileName}`. |
| Notices | `https://pddata.dtcc.com/ppd/api/report/intraday/ca/INFO_CENTER.HTML` | Lists file errors, reposts and planned downtime (see §5). |

Example listing entry, verbatim:

```json
{"dissemDTM":"2026-12-03T05:12:29Z","endTs":"2026-12-03T05:12:29Z","fileName":"CFTC_SLICE_FOREX_2026_12_03_826.zip",
 "fullFilePath":"https://kgc0418-tdw-data-0.s3.amazonaws.com/cftc/slices/CFTC_SLICE_FOREX_2026_12_03_826.zip",
 "rowCount":16,"sliceId":35168916,"startTs":"2026-12-03T05:12:19Z"}
```

#### 2.1.2 Format [V]

- Each zip holds one CSV with the same base name. The cumulative file for 2026-12-02 is 2.38 MB zipped, 30.5 MB unzipped, with 55,625 rows.
- The file is UTF-8 with LF line endings and every field quoted. Files from 2024–2025 have an unquoted header but the same 110 columns in the same order.
- Notional and premium amounts carry thousands separators (`"24,754,658"`). Call and put amounts do not (`"24754658"`).
- A capped amount ends in `+` (`"150,000,000+"`).
- Booleans appear as `TRUE`/`FALSE` and also `true`/`false`, sometimes in the same file.
- Slice and cumulative files share an identical header.

#### 2.1.3 Cadence [V/D]

- Over the 24 h listing window there were **about 3,500 FX slices a day**. The median gap between slice publications was **20 s** and the longest was 527 s.
- Each slice covers a window of about 10 s, and `dissemDTM` is about `endTs + 1 s`.
- No zero-row slices are published.
- Slice numbering resets at 00:00 UTC. For example, `..._2026_12_03_1` started at 00:01:19Z.
- The EOD file for UTC day D is written at about **00:15 UTC on D+1**. Its listed `startTs` was 00:15:06Z and its S3 `Last-Modified` was 00:15:31 GMT.
- All 5,633 rows from the 294 sampled 12-02 slices appear byte-identical in the 12-02 EOD file. **However, EOD row order is not dissemination order** (correlation ≈ 0), and **the CSV has no dissemination-timestamp column**, even though the CFTC tech spec makes it mandatory as data element D3.
  - Exact dissemination time therefore survives only in the ticker JSON. Slice metadata gives it to about ±10 s.

#### 2.1.4 History and retention [V]

I scanned every day from 2024-01-01 to 2025-12-10 for EOD files, and June–Dec 2024 for slices.

- **EOD files:** continuous from **2024-12-01**. Before that only scattered weekend files exist (Sep–Nov 2024), and nothing before 2024-09-07. Earlier dates return 403 on S3 and 404 on the API.
- **Slices:** continuous from **2024-09-04**.
- The dashboard listing shows only 366 days, but S3 keeps about 2 years. The `ak2k/dtcc-sdr` project independently says DTCC serves files "for about two years and then archives it".
- Pre-2024-09 data, including the December 2022 rewrite go-live and the January 2024 UPI switch, **is not publicly downloadable from DTCC any more**. I also tried old naming patterns on `kgc0418-tdw-data2-0` and got 403.

#### 2.1.5 Auth and rate limits [V]

- No auth, cookies or key are needed.
- S3 bucket listing is denied (`ListBucket` returns AccessDenied), so you must use the JSON listings or predict file names.
- No rate-limit headers were returned. 15 back-to-back API calls all returned 200, and about 900 S3 range requests at concurrency 6 got one connection reset.
- `pddata.dtcc.com` sits behind Akamai (`akamai-grn` header, `server: DTCCSRV`). S3 is plain AWS.
- S3 supports `If-None-Match`/ETag (I got a **304**). Versioning is on (`x-amz-version-id`).

#### 2.1.6 Terms of use [V, fetched from https://www.dtcc.com/terms in a browser, "Last updated March 11, 2026"]

These terms govern the DTCC Site and its "Content", including data. Key text:

> "Except as otherwise expressly authorized in writing by DTCC, you may not license, sell, modify, adapt, copy, distribute, reproduce, publish, republish, redistribute, … compile the Content into a database or information service, create any derivative of the Content for commercial distribution … In addition, you may not use any automated device, computer program, tool, algorithm, bot or similar process to mine or systematically scrape or extract data from the DTCC Site."

The CFTC rule cuts the other way:

> 17 CFR 43.3(c)(2) [V via eCFR]: "Swap transaction and pricing data that is publicly disseminated pursuant to this paragraph shall be made available free of charge."
>
> §43.2: dissemination must allow the data "to be downloaded, saved, and analyzed."

The terms permit "personal" use. Automated polling and any public or commercial redistribution (for example, a shared dashboard showing raw prints) are a **legal grey zone**.
- **Action:** get written permission from DTCC (the terms point to `marketingcommunications@dtcc.com`) or a legal review before anything leaves private use.
- Other projects, such as `ak2k/dtcc-sdr` and `pipeworx-io/mcp-dtcc-swaps`, poll and mirror the data anyway and rely on §43.3(c)(2). That is their position, not a legal opinion.

### 2.2 CME SDR [V]

- **Daily file:** `ftp://ftp.cmegroup.com/sdr/fx/{YYYY}/{MM}/RT.FX.{YYYYMMDD}.csv.zip` (anonymous FTP).
- **Hourly file:** `RT.FX.{YYYYMMDD}.{HHMM}.csv.zip`. Hourly files are published only for hours with trades, so expect gaps.
- **History:** folders from 2009 to 2026.
- **Format:** 148 camelCase columns, for example `disseminationTimestamp`, `leg1CallAmount`, `optionStrikePrice`, `optionPremiumAmount`, `upi`, `fisn`, `notionalCapIndicator`.
  - Unlike DTCC, CME does include a dissemination timestamp and an explicit cap flag.
- **Quirks:** placeholder notionals of `99999999999999999999.99999`, and an `exchangeRate` that is not a rate (values like `0.0958` on a USD/MXN option).
- **Verdict:** worth ingesting only for completeness, since volume is negligible.

### 2.3 ICE Trade Vault [V for mechanics, not exercised]

Found in the guide PDF and the `tickercftc` JS bundle:
- `POST https://tradevault.ice.com/tvcftc/ticker/webpi/getToken` returns a JWT, along with the message "By using this token you acknowledge acceptance of 'Terms'".
- With that token you can call `GET .../webpi/getConfig`, `GET .../webpi/listTicks?sinceDateTime=…&<filters>` and `GET .../webpi/exportTicks?date=YYYY-MM-DD` (the historical export).
- The disclaimer at `https://tradevault.ice.com/tvcftc/ticker/disclaimer.htm` says: "You may not copy, publish, distribute or reproduce any of the information contained on this Website in any form without the prior written consent of ICE Trade Vault."
- **Decision for you:** do you want to accept these terms? If you do, a single `exportTicks` call for one day would settle ICE's FX option share.

### 2.4 KOR [V]

- `GET https://ticker.cftc.korfinancial.com/ticks?pageSize=1000&cursor=…` is keyless, with an OpenAPI spec at `/v3/api-docs`.
- The `query` parameter rejects `assetClass:FX`; I didn't find its syntax.
- No FX in the last month. Ignore it for now, but re-check every quarter.

---

## 3. Schema (DTCC CFTC FX, post-rewrite and post-UPI) [V]

The same 110 columns appear in every file I checked: 2024-12-02, 2025-06-02, and 2026-11-16 to 2026-12-03, for both slices and EOD. Fill rates below are for the **4,654 `NA/O …` option rows in the 2026-12-02 EOD file** [D].

### 3.1 Columns that matter for options

| Column (exact header) | Fill | Notes |
|---|---|---|
| `Dissemination Identifier` | 100% | Unique within the file. Treat it as a string: the format changed from 10 digits (2024, e.g. `1267886535`) to 19 digits (2026, e.g. `6674027939000000301`). The first 10 digits rise with dissemination time (correlation 0.98) but are not a timestamp. |
| `Original Dissemination Identifier` | 27% | Filled on every non-NEWT row. It points to the **root NEWT**, not the previous event (see §4). |
| `Action type` | 100% | `NEWT`, `MODI`, `CORR`, `EROR`, `TERM`, `REVI` (and `PRTO` in the spec). |
| `Event type` | 87% | `TRAD`, `NOVA`, `COMP`, `ETRM`, `EXER`, `CLRG`. Blank on CORR, EROR and REVI. |
| `Event timestamp`, `Execution Timestamp` | 100% | ISO-8601 UTC to the second. CORR rows keep the original's event timestamp. |
| `Amendment indicator` | 9% | Filled only on MODI and some NEWTs. |
| `Cleared` | 99.9% | `N` or `I`. |
| `Platform identifier` | 100% | A MIC: `BILT` (54%), `XOFF` (off-facility), `BGCD`, `TPSE`, `GSEF`, `IMFD`, `XXXX`, … |
| `Block trade election indicator`, `Large notional off-facility swap election indicator` | 99.6% / 78% | |
| `Prime brokerage transaction indicator`, `Non-standardized term indicator` | 99.8% / 98% | |
| `Notional amount-Leg 1/2`, `Notional currency-Leg 1/2` | 99.6% / 97.6% | Leg 2 ÷ Leg 1 ≈ strike on **99.7%** of vanillas. 95% of rows have at least one leg in round millions (the dealt amount). `+` marks a cap. |
| `Call amount`, `Call currency`, `Put amount`, `Put currency` | ≈90% | Which currency is called and which is put. Usually unrounded (e.g. `26999905`). Can also be capped (`150000000+`) or blank on capped rows. |
| `Strike Price` | 99.6% | For FX this is "the rate of exchange from converting the unit currency into the quoted currency" (tech spec). In practice it is almost always quoted in market convention (§5.4). |
| `Strike price currency/currency pair` | 91% | Blank whenever `Strike price notation` = `3`. Sometimes mislabelled (§5.4). |
| `Strike price notation` | 99.6% | `1` = monetary amount (91%), `3` = decimal (9%). Both carry the same quoted level. |
| `Exchange rate`, `Exchange rate basis` | 95% | **For options this equals the strike in 94% of rows. It is not the spot.** |
| `Expiration Date`, `First exercise date` | 100% | First exercise = expiration on 100% of vanilla and NDO rows (see style, §5.6). |
| `Maturity date of the underlier` | 29% | Settlement/delivery date when given. |
| `Option Premium Amount`, `Option Premium Currency` | 99.7% / 97% | Thousands separators, up to 5 decimals. `0` on 2.2% of option rows (1.2% of vanilla NEWTs). |
| `Settlement currency-Leg 1` | 22% | Filled for NDOs and cash-settled options. |
| `Package indicator` | 99.6% | `TRUE` on about 60% of vanilla NEWTs. |
| `Package transaction price` (+ currency, notation, spread) | 51% | **`9.9999999999` is a placeholder** (35% of package legs). Notation `3` values like `0.0825` often look like a quoted vol, and notation `1` values are net premiums, sometimes negative. The meaning isn't standardised. |
| `Unique Product Identifier`, `UPI FISN`, `UPI Underlier Name` | 100% | **This is how you identify the product, call/put and pair** (§3.2). |
| `Product name`, `Option Type`, `Option Style`, `Delivery Type`, `Embedded Option type` | **0%** | Always empty for FX. Since UPI adoption (tech spec v3.2, 2023-03-01) these are UPI reference-data attributes, not reported fields. |

Always empty for FX options: every quantity/UOM field, fixed rate, spread, price, day-count, reset/payment frequency, collateralisation, index factor, underlier ID/name/subtype, and physical delivery location. **No buyer/seller, payer/receiver or direction field exists anywhere in the 110 columns**, and Part 43 deliberately hides it [V].

### 3.2 Parsing the UPI FISN [D]

The pattern is `NA/O {Type} {Put|Call|O} {CCY1} {CCY2}`, and the two currencies are always in **alphabetical order**: `EUR USD`, `JPY USD`, `USD ZAR`, `CAD JPY`. Put/Call refers to **CCY1**. So `NA/O Van Put JPY USD` is a JPY put, which is a **USDJPY call**.

Types seen on 2026-12-02 (all actions):

| FISN prefix | Rows |
|---|---|
| `NA/O Van` | 3,634 |
| `NA/O NDO` | 723 |
| `NA/O Bar` | 141 |
| `NA/O Dig` | 124 |
| `NA/O DigBar` | 14 |
| `NA/O Targ` (TARF) | 14 |
| `NA/O Fwd Vol` | 4 |

Not covered by `NA/O`:
- **`NA/FX O Nstd {CCY} {CCY}`: 321 rows.** These are options booked on a "non-standard" UPI. 204 USDCNY NEWTs alone, which makes it most of the USDCNY option flow.
- **`NA/FX Op Spt …`: 14 rows** (e.g. `NA/FX Op Spt EuPt DgBr Cs`).

So filter options by UPI instrument type, or by `NA/O ` / `NA/FX O ` / `NA/FX Op `, and not by `NA/O ` alone.

Each FISN maps to about two UPIs. The second is the cash-settled variant: it has `Settlement currency-Leg 1` filled. For example, `QZ4162MFLGDC` is the cash-settled `Van Call JPY USD` and `QZZPW7DB2WT2` is the physical one. Exercise style needs a UPI reference-data lookup at ANNA DSB. A free "Registered" tier exists, and API tiers are paid [B, search snippets only].

### 3.3 Sample rows [V] (2026-12-02 EOD, key columns only)

```
did,odid,act,evt,evt_ts,exec_ts,expiry,plat,blk,lnofs,notl1,ccy1,notl2,ccy2,call_amt,call_ccy,put_amt,put_ccy,xr,xrb,strike,k_pair,k_not,prem,prem_ccy,pkg,pkg_px,upi,fisn
6685375841000000401,,NEWT,TRAD,2026-12-02T14:44:15Z,2026-12-02T14:44:15Z,2027-03-02,XOFF,FALSE,TRUE,"6,000,000",USD,"957,359,736",JPY,6000000,USD,900000000,JPY,159.56,USD/JPY,159.56,,3,"97,199.97103",USD,FALSE,,QZC9W262L0XC,NA/O Van Put JPY USD
6674027939000000301,,NEWT,TRAD,2026-12-02T08:42:21Z,2026-12-02T08:42:20Z,2027-03-02,XOFF,FALSE,FALSE,"24,754,658",EUR,"27,000,000",USD,24754658,EUR,26999905,USD,1.0907,USD/EUR,1.0907,EUR/USD,1,"321,869.81475",USD,FALSE,,QZZB5FDZ539X,NA/O Van Call EUR USD
6674035029000000201,,NEWT,TRAD,2026-12-02T08:42:21Z,2026-12-02T08:42:20Z,2027-03-02,XOFF,FALSE,FALSE,"24,754,658",EUR,"27,000,000",USD,26999905,USD,24754658,EUR,1.0907,EUR/USD,1.0907,EUR/USD,1,"318,588.72314",USD,FALSE,,QZTG5N9T1NQH,NA/O Van Put EUR USD
6686285576000000201,,NEWT,TRAD,2026-12-02T15:56:32Z,2026-12-02T15:56:32Z,2027-03-02,BILT,FALSE,FALSE,"1,582,717",USD,"9,000,000",BRL,8999962,BRL,1582717,USD,5.6864,USD/BRL,5.6864,USD/BRL,1,"46,041.23416",USD,TRUE,9.9999999999,QZFTSJ59VM6P,NA/O NDO Call BRL USD
6669728801000000101,,NEWT,TRAD,2026-12-02T06:47:58Z,2026-12-02T06:47:58Z,2027-12-02,BILT,FALSE,TRUE,"150,000,000+",USD,"1,155,000,000",HKD,,,150000000+,USD,7.7,USD/HKD,7.7,USD/HKD,1,"330,000",USD,FALSE,,QZ06JJW154WP,NA/O Van Call HKD USD
6678916892000000101,,NEWT,TRAD,2026-12-02T10:29:10Z,2026-12-02T10:29:10Z,2026-12-17,BILT,FALSE,FALSE,"100,228,000",EUR,"110,000,000",USD,100228000,EUR,110000230,USD,1.0975,EUR/USD,1.0975,EUR/USD,1,"122,278.16",EUR,TRUE,9.9999999999,QZFW9P9SBT16,NA/O Bar Call EUR USD
6678929262000000101,6678916892000000101,CORR,,2026-12-02T10:29:10Z,2026-12-02T10:29:10Z,2026-12-17,BILT,FALSE,FALSE,"100,228,000",EUR,"110,000,000",USD,100228000,EUR,110000230,USD,1.0975,EUR/USD,1.0975,EUR/USD,1,"122,278.16",EUR,FALSE,,QZFW9P9SBT16,NA/O Bar Call EUR USD
6679035605000000301,6678916892000000101,EROR,,2026-12-02T10:31:57Z,2026-12-02T10:29:10Z,2026-12-17,BILT,FALSE,FALSE,"100,228,000",EUR,"110,000,000",USD,100228000,EUR,110000230,USD,1.0975,EUR/USD,1.0975,EUR/USD,1,0,,FALSE,,QZFW9P9SBT16,NA/O Bar Call EUR USD
6669241396000000401,5077695623000000101,TERM,EXER,2026-12-02T06:00:52Z,2026-09-02T03:57:08Z,2026-12-02,BILT,FALSE,FALSE,"4,347,850",AUD,"3,000,000",USD,3000017,USD,4347850,AUD,0.69,AUD/USD,0.69,AUD/USD,1,"14,547.9061",USD,TRUE,9.9999999999,QZP2D20CSPS7,NA/O Van Put AUD USD
```

What these rows show:
- **Rows 2–3** are one EURUSD straddle. The `Exchange rate basis` is `USD/EUR` on one leg and `EUR/USD` on the other, with the same 1.0907.
- **Row 5** is capped and its call amount is blanked.
- **Rows 6–8** are one barrier's NEWT, then CORR, then EROR. The **barrier level is not disseminated anywhere**.
- **Row 9** is an exercise whose root NEWT was 3 months earlier.

One raw line, verbatim. This is a MODI that flips the prime-brokerage flag on row 2:

```
"6676467906000000201","6674027939000000301","MODI","TRAD","2026-12-02T09:27:49Z","TRUE","FX","","N","FALSE","2026-12-02T08:42:20Z","2026-12-02","2027-03-02","","FALSE","XOFF","TRUE","FALSE","FALSE","24,754,658","27,000,000","EUR","USD","","","","","","","","","","","","","","","","","24754658","EUR","26999905","USD","1.0907","USD/EUR","2027-03-02","","","321,869.81475","USD","","","","","","","1.0907","EUR/USD","false","","","","","1","","","","","","","","","","","","","","","","","","","","","","","","false","","","","","","","","","","","FALSE","","","","","","","","","QZZB5FDZ539X","NA/O Van Call EUR USD","EUR USD"
```

---

## 4. Lifecycle, dedupe and open interest

**Codes** [V, CFTC Tech Spec v3.3 (2023-12-13), retrieved via web.archive.org because cftc.gov blocks scripts]:
- Action types: `NEWT` new, `MODI` modify (new terms; `Amendment indicator` TRUE means newly negotiated), `CORR` correct (fixes data and resends **all** fields), `EROR` error (cancels the whole trade, e.g. one that never existed or a duplicate), `TERM` terminate, `REVI` revive (undoes an EROR, TERM or wrong expiry), `PRTO` transfer out.
- Event types: `TRAD`, `NOVA`, `COMP`, `ETRM`, `EXER`, `CLRG`, `ALOC`, `CLAL`, `CREV`, `PTNG`, `CORP`, `UPDT`.
- Per the spec, Original Dissemination Identifier is required for `CORR`, `EROR`, `TERM` and `REVI`, and for `MODI` when Amendment = True.

**Option rows on 2026-12-02** [D]:

| Action/Event | Rows | ODID points to a NEWT in the same file |
|---|---|---|
| NEWT/TRAD | 3,202 | n/a |
| NEWT/COMP | 176 | n/a |
| NEWT/NOVA | 29 | n/a |
| CORR | 519 | 400 (others point to earlier days) |
| TERM/ETRM | 237 | 34 |
| TERM/EXER | 208 | 11 |
| TERM/NOVA | 75 | 2 |
| MODI/TRAD | 111 | 70 |
| MODI/NOVA | 6 | 0 |
| EROR | 87 | 66 |
| REVI | 4 | 0 |

In about 98% of the cases where the target is in the same file (583 of 593), the ODID is a **NEWT**, so chains are flat: every later event points at the root. One original had 7 follow-ups.

**Dedupe and reconcile (recommended):**
1. **Event key:** `(source, dissemination_id)`. It is globally unique and idempotent. Slices and EOD carry identical rows (verified on 5,633 rows).
2. **Trade key:** `root_id = coalesce(original_dissemination_id, dissemination_id)`. If an ODID points at a non-NEWT, resolve it recursively.
3. **Event order within a root:** use `dissem_ts` (from slice metadata) when known, then the numeric 10-digit ID prefix, then file row number.
   - Don't order by `Event timestamp` alone: a CORR repeats its NEWT's event timestamp.
4. **Fold the events into the current state:**
   - NEWT sets the terms.
   - MODI and CORR replace them, since both carry full terms.
   - EROR sets status to cancelled.
   - REVI reinstates.
   - TERM ETRM, EXER, NOVA and CLRG close the trade (NOVA and CLRG come with a NEWT NOVA or NEWT CLRG elsewhere, so they are risk transfers, not new risk).
   - NEWT COMP is compression output.
   - For a vol-surface print series, use **NEWT/TRAD that is not later cancelled by EROR**, with CORRs applied, and `exec_ts` as the time axis.
5. **EROR rows can lack product fields.** On 2026-11-20 there were **110,732 `EROR` rows with null UPI/FISN and notional**. They are a mass cancel of trades executed back to 2024-01-29. Keep every non-NEWT row whatever its product, and join on the ODID.
6. **Late reports:** 3% of option NEWTs in a day's file have earlier execution dates (back to 2026-09). Some EOD rows' execution dates are months old.

**Can open interest by strike and expiry be rebuilt?** Partially [D/B]:
- Natural expiry produces no event. TERM EXER appears only when an option is exercised (208 a day), and out-of-the-money expiries are silent. So treat a trade as live until its `Expiration Date`.
- **Caps** make the notional of capped trades unknown (lower bound only). On 12-02, 2.3% of option rows were capped, and they are the largest trades.
- Coverage is **US-reportable trades only**.
- History before 2024-09 is unavailable. Most FX options are under 1y tenor, so OI for expiries from about Q1 2026 on can be rebuilt from 2024-12 history. Long-dated OI cannot.
- 82% of ETRM roots and 95% of EXER roots aren't in the same day's file, so you need the whole archive to net terminations.
- **Verdict:** "SDR-observed outstanding notional by expiry/strike bucket" is feasible as an *indicator* with explicit caveats: a cap-adjusted lower bound and US-only. It is not a true OI.

---

## 5. Data quality

### 5.1 Caps and rounding [V/D]

- **Rule:** FX swaps are capped at the greater of USD 250M and the block size until post-initial caps apply. For FX the cap is "the lower of the notional amount of either currency's cap size" [V, eCFR §43.4(g)–(h)].
- **Observed option caps** (2026-12-02):
  - Vanilla: `200,000,000+`, `150,000,000+`, `160,000,000+` and `170,000,000+` USD.
  - NDO: `60,000,000+` and `51,000,000+` USD.
  - Non-USD caps appear as converted amounts: `127,070,992+` CHF, `196,287,005+` AUD, `303,962,959+` EUR.
  - Across all FX rows: `4,717,548,355+` INR and `171,939,477,304+` COP.
- **Caps depend on FX conversion rates.** DTCC regenerated EOD files after bad rates. The notice says: "CFTC FX cumulative files posted … on 09/28/2026 & 10/13/2026 contained errors due to incorrect DKK … conversion rates. Corrected cumulative files were regenerated … on 10/22/26". The S3 `Last-Modified` for 10-13 is 2026-10-22 14:41 GMT [V].
- On capped rows the call and put amounts are blank or also carry `+`. The premium is **never** capped, so **premium ÷ capped notional is wrong**: drop capped prints from IV.
- **Rounding:** §43.4(f) requires rounding (for example, to the nearest 1M between 1M and 100M). **In practice it isn't applied consistently.** Only 50% of leg-1 amounts between 1M and 100M are round millions, and the call/put amounts look unrounded (e.g. `26999905`). Leg 2 ÷ leg 1 = strike to within 0.2% on 99.7% of rows, so the dealt notional is recoverable to within rounding.

### 5.2 Dissemination delays [D]

Measured as slice `dissemDTM` minus `Execution Timestamp` on 525 option NEWT/TRAD rows from 294 sampled 12-02 slices:

| Population | n | p10 | p50 | p90 | Rule [V eCFR §43.5] |
|---|---|---|---|---|---|
| Not block, not LNOFS | 353 | 1.6 min | 2.2 min | 5–23 min | As soon as technologically practicable |
| SEF block | 4 (all FX: 7) | 15.4 min | 15.4 min | 15.4 min | 15 min, §43.5(d) |
| LNOFS (off-facility, swap-dealer counterparty, not mandatorily cleared) | 86 | 30.2 min | 30.4 min | 31 min | 30 min, §43.5(f) |

- Neither-party-is-a-swap-dealer LNOFS trades get 24 business hours (§43.5(h)). About 1% of rows have lags over 24 h, which are late reports.
- **About 23% of option NEWTs carry the LNOFS flag**, so intraday charts must expect a 30-minute backfill tail.

### 5.3 Direction

None is shown, confirmed: there is no side field in the schema [V]. Premium sign is always ≥ 0. Package net premiums (notation 1) can be negative, but that is not trade direction.

### 5.4 Pair and strike conventions [D]

- Use `UPI Underlier Name` (alphabetical, e.g. `JPY USD`) for the pair. Map it to market convention with a currency-priority list (EUR > GBP > AUD > NZD > USD > CAD > CHF > JPY, then USD before EM).
- **The strike is almost always quoted in market convention** whatever the labels say. USD/JPY strikes ran 126–180 even on 22 rows labelled `JPY/USD`, and EUR/USD strikes 0.96–1.28.
- **The labels are unreliable:**
  - `Strike price currency/currency pair` and `Exchange rate basis` disagree on direction (`EUR/USD` vs `USD/EUR`, `USD/JPY` vs `JPY/USD`, `USD/BRL` vs `BRL/USD`).
  - Some labels are nonsense (`CAD/CAD`).
  - The pair is blank whenever notation = 3.
- **Normalise numerically:** if the strike is far from the market-convention spot but close to 1/spot, invert it and flag the row.
- **Put/call:** the FISN side and the Call/Put currency fields agree on 3,045 vanillas and **disagree on 258 (7.8% of the 3,303 with both)**. The currency fields are blank on 331 (9% of 3,634). I don't yet know which source is right in the conflicts. Resolve by pricing both ways (§7) and flag.

### 5.5 Premium [D]

- Filled on 100% of vanilla NEWT/TRAD rows. `0` on 30 of 2,598 (1.2%).
- Premium ÷ notional in premium currency: p1 0.03%, p50 0.53%, p99 4.6%, so it is an amount in currency, not pips or a percentage.
- The premium currency is usually the quote currency or USD (USDJPY: 613 rows in USD). EUR premiums on EURUSD are common (112 rows).
- 27 vanilla rows have a premium currency that is in neither leg. Convert or drop them.

### 5.6 Product coverage [D]

- **Vanillas** dominate (78% of option rows). **NDOs** are 16%, and they make up most of the BRL, INR, TWD, KRW, COP and IDR flow, with `Settlement currency-Leg 1` set.
- **Barriers, digitals, digital-barriers and TARFs** are about 6%. They are **unpriceable**: no barrier level, trigger, payout or window is disseminated.
- **Exercise style is not disseminated.** First exercise date = expiry on 100% of vanillas, which is consistent with European, but that is a proxy. Confirm via UPI reference data.

### 5.7 Packages and strategies [D]

- `Package indicator` is TRUE on **1,554 of 2,598 vanilla NEWT/TRAD** (60%).
- **There is no package ID.** Group legs heuristically by `(exec_ts, underlier, expiry)`. Of 987 package groups on 12-02:
  - 501 have **one option leg**. These are most likely options delta-exchanged against spot or forward; spot FX isn't reportable, so the hedge leg isn't in the file.
  - 264 are 2-leg, same-strike call+put (**straddles**).
  - 105 are 2-leg, 2-strike call+put (**risk reversals or strangles**).
  - 58 are same-type 2-strike (**spreads**).
  - The rest have 3–4 legs (flies, seagulls).
  - Only 98 groups have a forward or swap leg at the same timestamp.
- So strategies **are reported as separate legs, each with its own strike and premium**. But:
  - **Premium allocation.** In 40 of 45 USDMXN straddles and 16 of 18 EURMXN straddles, the call and put premiums are **identical**: the package price was split 50/50, so per-leg prices are meaningless. It is rare in G10 (2/65 EURUSD, 12/78 USDJPY).
  - The package transaction price is a placeholder (`9.9999999999`) on 35% of package legs, and its meaning varies otherwise.

### 5.8 Operational [V]

- **Reposts:** DTCC sometimes regenerates EOD files days later (10-13, 9-28, 1-20) or pulls slice files (EQ, 6-8). Treat EOD as authoritative and re-check ETags.
- **Downtime:** for example, "scheduled downtime between 5 PM ET to 11:55 PM ET Friday, December 04th, 2026", with messages queued and disseminated afterwards.
- **Format drift:** header quoting, boolean case and dissemination-ID width all changed between 2024 and 2026. Parse defensively.
- **Holidays:** BRL options fell to 6 on 2026-11-20 (Brazil's Black Consciousness Day), so pair-level counts follow local holidays.

---

## 6. Typical volume [D]

These are NEWT/TRAD rows with FISN `NA/O Van` or `NA/O NDO`, counted per daily EOD file. Each leg counts as one row, so a straddle is 2, and about 3% are late reports of earlier trades.

| Pair | 2024-12-02 | 2025-06-02 | Median of 7 days, Nov 16 – Dec 2 2026 | Range (those 7 days) |
|---|---|---|---|---|
| EURUSD | 443 | 551 | **482** | 401–554 |
| USDJPY | 370 | 472 | **383** | 300–625 |
| AUDUSD | 189 | 229 | **240** | 153–315 |
| USDCAD | 208 | 258 | **207** | 135–290 |
| GBPUSD | 93 | 66 | **156** | 134–168 |
| USDCHF | 26 | 75 | **94** | 74–119 |
| NZDUSD | 44 | 65 | **72** | 53–85 |
| USDMXN | 77 | 138 | **210** | 150–444 |
| USDBRL (mostly NDO) | 188 | 179 | **208** | 6–444 |
| USDZAR | 33 | 43 | **95** | 51–182 |
| USDINR (mostly NDO) | 100 | 48 | **89** | 45–110 |
| USDTWD (NDO) | 27 | 61 | **65** | 51–97 |
| USDKRW (NDO) | 40 | 43 | **47** | 34–65 |
| USDCNY (Van/NDO only; add about 150–200 a day of `NA/FX O Nstd CNY USD`) | 147 | 45 | **51** | 24–94 |
| USDCLP / USDCOP / USDIDR / USDPHP | 6 / 4 / 7 / 1 | 0 / 0 / 14 / 0 | **36 / 27 / 20 / 11** | |
| EURJPY / EURGBP | 71 / 30 | 28 / 27 | **36 / 62** | |
| **All option NEWT/TRAD** | 3,163 | 2,994 | **3,550** | 3,202–4,250 |

**Shape of one day (2026-12-02)** for options executed that day:

| Pair | ≤1d | 1w | 2w | 1m | 2m | 3m | 6m | > 8m |
|---|---|---|---|---|---|---|---|---|
| USDJPY | 43 | 123 | 99 | 130 | 112 | 49 | 39 | 45 |
| EURUSD | 41 | 82 | 115 | 86 | 16 | 62 | 31 | 80 |

Activity runs around the clock, 00–21 UTC, peaking at **14–16 UTC** (≈95 an hour for EURUSD and USDJPY combined) with a secondary peak in Asia (02–03 UTC). **That is enough for a daily ATM term structure and a rough smile in the top 6–8 pairs, and for hourly ATM points in EURUSD and USDJPY. It is too thin for a dense intraday surface.**

---

## 7. Implied vol from a print

**What a print gives you:**
- Strike, expiry date (delivery date sometimes)
- Call/put side and currency
- Base and quote notionals (rounded, plus unrounded call/put amounts)
- Premium amount and currency
- Execution time to the second
- Cash or physical settlement (UPI or `Settlement currency`)

**What you must bring:** spot or forward at the execution second, both currencies' rates or the forward points, an expiry cut and time convention, and a delivery date when it isn't filled (spot + expiry → settlement lag).

**Test** [D, script at `scratchpad/scripts/ivcheck.py`]: for same-strike call+put pairs (straddles) on 12-02, I solved put-call parity for the forward, `F = K + (C − P)` per unit of base (undiscounted), then solved Black-76 for σ. I used no outside data.

| Pair | Straddles | IV p10 | IV p50 | IV p90 |
|---|---|---|---|---|
| USDJPY | 69 | 7.58% | 7.97% | 8.75% |
| EURUSD | 62 | 5.98% | 6.35% | 7.15% |
| USDMXN | 40 | 11.01% | 11.32% | 11.60% |
| USDCAD | 32 | 4.70% | 4.73% | 4.85% |
| GBPUSD | 26 | 6.17% | 6.56% | 7.22% |
| USDCHF | 17 | 7.09% | 7.33% | 8.15% |

Example: the EURUSD straddle at 08:42:20Z, K=1.0907, expiring 2027-03-02, with premiums 321,869.81 and 318,588.72 USD on EUR 24.75M, gives F≈1.09083 and σ≈5.98%.

**What enables a clean IV:** a vanilla that is not capped, premium > 0, Call/Put currencies present and consistent, either not a package or a straddle (parity forward), and a non-allocated premium.

**What breaks it:**
1. **Capped notional.** The premium belongs to an unknown larger size.
2. **Delta-exchanged single legs** (most "package, one option leg" rows). The premium was agreed against an undisclosed hedge rate. Using market spot at `exec_ts` adds noise of roughly the trade's delta × (hedge − spot). Expect about ±0.1–0.3 vol in G10 [B].
3. **Allocated package premiums**, where call = put (common in MXN).
4. **Put/call conflicts** (7.8%). Price both ways and keep the plausible one.
5. **Exotics.** The terms aren't disseminated.
6. **Premium currency outside the pair**, or a zero premium.
7. **Spot timing.** Execution timestamps are reported to the second, but some reporters stamp them late. I believe this, but couldn't confirm it.
8. **Unknown exercise style** (assume European).
9. **NDOs.** They need the NDF forward and the fixing date, and the fixing date is not in the file.

**Recommended:** use straddles (ATM, parity forward) as anchors. Price single legs off a forward interpolated from the anchors plus outside spot, as `02-market-data.md` sets out. Drop or flag anything in the list above.

---

## 8. Existing open-source and public tools [V, GitHub via `gh`]

| Project | What it does | Gotchas it documents |
|---|---|---|
| `mayank201181/Claudemacrotrades` (`scripts/marketpack/marketpack.py`, updated 2026-12-03) | Pulls DTCC FX EOD files plus same-day slices (from `Slice.json`, numbered 1..N). Backs out IV from vanilla prints using Yahoo 5-minute spot and straddle parity. Reports NDF and strike "magnets". | Skip capped legs (`+`). "Leg 2 notional = Leg 1 x strike". Use the call/put currencies only for the side. Dedupe slices by `Dissemination Identifier`. Treat a single print over USD 5bn as an error. The EOD file lands at about 00:15 UTC. |
| `ak2k/dtcc-sdr` (2026-11) | Mirrors DTCC **rates** EOD files to Parquet on HuggingFace. | ~2-year S3 retention. Conditional GET with ETag/304. A 30-day recheck window for reposts. Parses `160,000,000+` into a value plus a `_capped` flag. Daily run at 02:00 UTC. |
| `pipeworx-io/mcp-dtcc-swaps` | MCP wrapper over `Ticker.json`, `Slice.json` and `Cumulative.json`. | Treat the feed as an append-only event log (CORR, EROR, MODI and TERM are new rows). It claims "5-minute slices" and "directory listing enabled". **Both are contradicted by my checks:** FX slices come every 10–20 s and `ListBucket` is denied. |
| `yieldcurvemonkey/ARBS`, `yieldcurvemonkey/Curvy-CUSIPs` | DTCC rates fetchers (`DTCCFetcher`) with slice-retention probes. | Slices are reachable via both the PPD API and S3. |
| `xbowery/SDR-parser` | Streamlit viewer of DTCC daily cumulative files, with GitHub Actions scrape jobs. | n/a |
| `imanuelcostigan/dataonderivatives` (R, CRAN; last push 2022) | DDR, BSDR and CME SDR downloaders for the **pre-2022 schema**. | Stale for the current schema. |
| `dado0583/SDRScraper` (2017) | Old DTCC scraper. | Stale. |
| Clarus SDRView (commercial) and clarusft.com blog | Quarterly "FX derivatives volumes" posts built on DTCC SDR data. | Useful for checking our aggregates [B]. |

I found no public project that publishes FX option IV surfaces from SDR data.

---

## 9. Recommended ingestion design

### 9.1 Sources and cadence

| Job | Cadence | Mechanics |
|---|---|---|
| **Slice poller (DTCC FX)** | Every **15 s**, all day, every day | Keep `next_n` per UTC day and GET `cftc/slices/CFTC_SLICE_FOREX_{day}_{next_n}.zip` from S3. A 403 means not yet published. On success, increment and loop at once to drain the backlog. At the UTC rollover, switch to `{day+1}_1` once it exists. Every 5 minutes, reconcile against `ppd/api/slice/CFTC/FX` (fileName, rowCount, startTs, endTs, dissemDTM) to catch gaps and record slice timestamps. |
| Ticker (optional, for exact `dissem_ts`) | Every 30–60 s | `ppd/api/ticker/CFTC/FOREIGNEXCHANGE` (last 100 rows). Upsert `dissem_ts` by dissemination ID. It can miss rows in bursts, so it is only an enrichment. |
| **EOD fetch** | Daily at **00:45 UTC**, retry every 15 min until present | `cftc/eod/CFTC_CUMULATIVE_FOREX_{D}.zip`. Check the row count against the listing. EOD is **authoritative** for day D: upsert by ID, mark slice-only IDs as missing, and keep the slice-derived `dissem_ts`. |
| **Repost check** | Daily | Conditional GET (`If-None-Match`) on the last 30 EOD files. If the ETag changes, re-ingest the day and log a diff. |
| CME FX | Daily (optional) | `ftp://ftp.cmegroup.com/sdr/fx/YYYY/MM/RT.FX.YYYYMMDD.csv.zip` (148 cols, has `disseminationTimestamp`). Negligible volume, so it is low priority. |
| ICE | — | Blocked on your decision about its Terms (§2.3). |
| Retention watch | Weekly | Probe the oldest EOD and slice dates. Alert when they move or the bucket name changes (`ppd/api/general/bucketname`). |

**Store the raw zips** (object storage, keyed by file name + ETag + sha256) before parsing. That lets you re-parse later without depending on DTCC's rolling window.

### 9.2 Backfill (start now, because the window rolls)

1. Mirror every EOD file from **2024-12-01 to today**: about 735 files × ~2.5 MB ≈ **2 GB zipped**. Use concurrency ≤ 4 with jitter.
2. Optionally rebuild **2024-09-04 to 2024-11-30** from slices. That is about 3,000 small files a day × 88 days ≈ 260k GETs, so throttle it and run it over days.
3. Parse into `raw_fx_event`, then build the normalised tables. Re-runs are idempotent through the keys below.
4. Pre-2024-09 history isn't available from DTCC. It would need a commercial source (e.g. Clarus) or a third-party archive.

### 9.3 Keys

- `raw_fx_event` PK: `(source, dissemination_id)`. The content hash `row_sha256` detects reposts.
- Trade key: `root_id` (§4). Event order: `(dissem_ts, id_prefix_num, file_row)`.
- Package grouping key (heuristic): `hash(exec_ts, underlier_name, expiry_date, package_flag)`. Store it; don't trust it.

### 9.4 Tables (DuckDB/Parquet types, to fit `04-architecture.md`)

```sql
-- 1) Raw: one row per disseminated record, never mutated (append + supersede via file provenance)
CREATE TABLE raw_fx_event (
  source            VARCHAR,          -- 'DTCC' | 'CME' | 'ICE'
  dissemination_id  VARCHAR,          -- keep as text (format changed 2024→2026)
  orig_dissem_id    VARCHAR,
  action_type       VARCHAR,          -- NEWT/MODI/CORR/EROR/TERM/REVI/PRTO
  event_type        VARCHAR,          -- TRAD/NOVA/COMP/ETRM/EXER/CLRG/...; NULL for CORR/EROR/REVI
  event_ts          TIMESTAMPTZ,
  exec_ts           TIMESTAMPTZ,
  dissem_ts         TIMESTAMPTZ,      -- ticker exact, else slice dissemDTM, else NULL
  dissem_ts_src     VARCHAR,          -- 'ticker' | 'slice' | 'cme' | NULL
  upi               VARCHAR,
  upi_fisn          VARCHAR,
  upi_underlier     VARCHAR,
  file_name         VARCHAR,          -- CFTC_SLICE_FOREX_2026_12_02_844.zip / CFTC_CUMULATIVE_...
  file_kind         VARCHAR,          -- 'slice' | 'eod'
  file_etag         VARCHAR,
  file_row          INTEGER,
  row_sha256        VARCHAR,
  ingested_at       TIMESTAMPTZ,
  payload           MAP(VARCHAR, VARCHAR)  -- all 110 original columns, verbatim strings
);  -- partition by event date (UTC) of file

-- 2) Normalized option leg events (only option UPIs/FISNs: 'NA/O %', 'NA/FX O %', 'NA/FX Op %')
CREATE TABLE fx_option_event (
  dissemination_id  VARCHAR PRIMARY KEY,
  root_id           VARCHAR,
  action_type       VARCHAR,
  event_type        VARCHAR,
  event_ts          TIMESTAMPTZ,
  exec_ts           TIMESTAMPTZ,
  dissem_ts         TIMESTAMPTZ,
  pair              VARCHAR,          -- market convention, e.g. 'EURUSD','USDJPY'
  base_ccy          VARCHAR, quote_ccy VARCHAR,
  product           VARCHAR,          -- VANILLA | NDO | BARRIER | DIGITAL | DIGITAL_BARRIER | TARF | FWD_VOL | NONSTD | OTHER
  is_call_on_base   BOOLEAN,
  side_source       VARCHAR,          -- 'callput_ccy' | 'fisn' | 'repriced'
  side_conflict     BOOLEAN,
  strike            DOUBLE,           -- quote per 1 base
  strike_raw        VARCHAR,
  strike_inverted   BOOLEAN,
  expiry_date       DATE,
  first_exercise_dt DATE,
  delivery_date     DATE,             -- 'Maturity date of the underlier' when present
  exercise_style    VARCHAR,          -- from UPI ref data; else 'EUROPEAN?' proxy
  notional_base     DOUBLE,           -- lower bound if capped
  notional_quote    DOUBLE,
  notional_capped   BOOLEAN,
  premium_amt       DOUBLE,
  premium_ccy       VARCHAR,
  premium_quote_per_base DOUBLE,      -- normalized unit price (needs fwd if premium in base)
  settle_ccy        VARCHAR,          -- NDO / cash settled
  cleared           VARCHAR,          -- 'N' | 'I' | 'Y'
  platform_mic      VARCHAR,
  on_sef            BOOLEAN,          -- platform NOT IN ('XOFF','XXXX')
  block_flag        BOOLEAN,
  lnofs_flag        BOOLEAN,
  prime_brokerage   BOOLEAN,
  nonstd_terms      BOOLEAN,
  package_flag      BOOLEAN,
  package_px        DOUBLE,           -- NULL when 9.9999999999 placeholder
  package_px_notation SMALLINT,
  package_group_key VARCHAR,
  upi               VARCHAR,
  upi_fisn          VARCHAR,
  quality_flags     VARCHAR[]         -- CAPPED, ZERO_PREMIUM, SIDE_CONFLICT, LABEL_MISMATCH, LATE_REPORT,
                                      -- EQUAL_LEG_PREMIUM, PREMIUM_CCY_OUTSIDE_PAIR, EXOTIC_TERMS_MISSING
);

-- 3) Current state per trade (rebuilt incrementally from fx_option_event)
CREATE TABLE fx_option_trade (
  root_id VARCHAR PRIMARY KEY,
  status  VARCHAR,                    -- LIVE | CANCELLED | TERMINATED | EXERCISED | NOVATED | EXPIRED
  last_dissemination_id VARCHAR,
  -- latest economic terms copied from the winning event (same columns as fx_option_event) ...
  first_exec_ts TIMESTAMPTZ, last_event_ts TIMESTAMPTZ
);
```

Downstream, the pricing side (`03-models-greeks.md`) consumes `fx_option_trade` rows with status ≠ CANCELLED, filtered on `quality_flags`, and writes IV and greeks keyed by `root_id`.

### 9.5 Parsing rules (summary)

- **Numbers:** strip `,`. A trailing `+` sets a cap flag and keeps the value as a lower bound. Treat `9.9999999999` as NULL.
- **Booleans:** compare case-insensitively.
- **Options filter:** `upi_fisn LIKE 'NA/O %' OR LIKE 'NA/FX O %' OR LIKE 'NA/FX Op %'`. Later, move to UPI reference data.
- **Side:** use the Call/Put currency fields first and the FISN (ccy1 = first alphabetical) second. When they disagree, flag the row and reprice.
- **Pair:** take it from `UPI Underlier Name` and apply market-convention priority.
- **Strike:** normalise to quote-per-base by checking magnitude against spot. Never trust `Strike price currency/currency pair` or `Exchange rate basis` labels.

---

## 10. Open questions

1. **ICE Trade Vault:** do you accept its ticker Terms so we can measure its FX option share? It is one `exportTicks?date=` call. And if we do, does its no-copy clause rule it out anyway?
2. **DTCC licensing:** is volexplorer private-use only, or will it be shared or public? If shared, should we ask DTCC for written permission before launch?
3. **UPI reference data:** register with ANNA DSB (free tier) to get exercise style and delivery type per UPI, or accept the first-exercise-date proxy?
4. **Put/call conflicts (7.8%):** which field is right? Settle it empirically by repricing with real spot once `02-market-data.md` supplies it.
5. **Retention:** is the ~2-year S3 window a fixed policy? Watch whether the oldest file (today 2024-12-01 for EOD) moves daily.
6. **Pre-2024-09 history:** is it needed (for example, for multi-year surfaces)? If so, budget for a commercial source.
7. **Delta-exchange noise:** measure it once spot is available. Compare IV from single-leg package prints with IV from non-package prints at the same tenor and time.

---

## Appendix A. Artifacts (scratchpad, not in the repo; may be cleared on reboot)

Root: `/private/tmp/claude-501/-Users-dandan-Desktop-Projects-volexplorer/0d75f26a-2fb4-4874-b1dc-eee3846ebbe7/scratchpad/`

- `sdr-samples/dtcc/CFTC_CUMULATIVE_FOREX_2026_12_02.zip` and `extracted/`: main sample.
- `sdr-samples/dtcc/multi/`: EOD files for 2024-12-02, 2025-06-02, 2026-11-16..20 and 2026-12-01.
- `sdr-samples/dtcc/slices_1202/`: 294 slices from 2026-12-02, plus `manifest.tsv`.
- `sdr-samples/dtcc/s3_Slice.json`, `s3_Cumulative.json`, `s3_Ticker.json`, `api_ticker_CFTC_FOREIGNEXCHANGE.json`.
- `sdr-samples/cme/`: `RT.FX.20261202*.zip` and `nov/` (all November 2026 daily files).
- `sdr-samples/ice/ICE_Trade_Vault_Real-Time_Ticker_Regulatory_Guide.pdf`, `js_tickercftc.js`.
- `sdr-samples/kor/`: ticker API responses and the query guide PDF.
- `sdr-samples/cftc/techspec_v3_3_20231213.pdf` (CFTC Parts 43/45 Tech Spec v3.3) and `ecfr_part43.txt` (17 CFR 43 as of 2026-11-01).
- `scripts/`: `fill.py`, `analyze.sql`, `a2..a5.sql`, `pkg.sql`, `delay.sql`, `ivcheck.py` (DuckDB/Python analysis behind the [D] numbers).
- `eod_avail.txt`, `slice_avail.txt`: retention scans.

## Appendix B. All 110 DTCC CFTC FX columns (in order) [V]

`Dissemination Identifier`, `Original Dissemination Identifier`, `Action type`, `Event type`, `Event timestamp`, `Amendment indicator`, `Asset Class`, `Product name`, `Cleared`, `Mandatory clearing indicator`, `Execution Timestamp`, `Effective Date`, `Expiration Date`, `Maturity date of the underlier`, `Non-standardized term indicator`, `Platform identifier`, `Prime brokerage transaction indicator`, `Block trade election indicator`, `Large notional off-facility swap election indicator`, `Notional amount-Leg 1`, `Notional amount-Leg 2`, `Notional currency-Leg 1`, `Notional currency-Leg 2`, `Notional quantity-Leg 1`, `Notional quantity-Leg 2`, `Total notional quantity-Leg 1`, `Total notional quantity-Leg 2`, `Quantity frequency multiplier-Leg 1`, `Quantity frequency multiplier-Leg 2`, `Quantity unit of measure-Leg 1`, `Quantity unit of measure-Leg 2`, `Quantity frequency-Leg 1`, `Quantity frequency-Leg 2`, `Notional amount in effect on associated effective date-Leg 1`, `Notional amount in effect on associated effective date-Leg 2`, `Effective date of the notional amount-Leg 1`, `Effective date of the notional amount-Leg 2`, `End date of the notional amount-Leg 1`, `End date of the notional amount-Leg 2`, `Call amount`, `Call currency`, `Put amount`, `Put currency`, `Exchange rate`, `Exchange rate basis`, `First exercise date`, `Fixed rate-Leg 1`, `Fixed rate-Leg 2`, `Option Premium Amount`, `Option Premium Currency`, `Price`, `Price unit of measure`, `Spread-Leg 1`, `Spread-Leg 2`, `Spread currency-Leg 1`, `Spread currency-Leg 2`, `Strike Price`, `Strike price currency/currency pair`, `Post-priced swap indicator`, `Price currency`, `Price notation`, `Spread notation-Leg 1`, `Spread notation-Leg 2`, `Strike price notation`, `Fixed rate day count convention-leg 1`, `Fixed rate day count convention-leg 2`, `Floating rate day count convention-leg 1`, `Floating rate day count convention-leg 2`, `Floating rate reset frequency period-leg 1`, `Floating rate reset frequency period-leg 2`, `Floating rate reset frequency period multiplier-leg 1`, `Floating rate reset frequency period multiplier-leg 2`, `Other payment amount`, `Fixed rate payment frequency period-Leg 1`, `Floating rate payment frequency period-Leg 1`, `Fixed rate payment frequency period-Leg 2`, `Floating rate payment frequency period-Leg 2`, `Fixed rate payment frequency period multiplier-Leg 1`, `Floating rate payment frequency period multiplier-Leg 1`, `Fixed rate payment frequency period multiplier-Leg 2`, `Floating rate payment frequency period multiplier-Leg 2`, `Other payment type`, `Other payment currency`, `Settlement currency-Leg 1`, `Settlement currency-Leg 2`, `Settlement location`, `Collateralisation category`, `Custom basket indicator`, `Index factor`, `Underlier ID-Leg 1`, `Underlier ID-Leg 2`, `Underlier ID source-Leg 1`, `Underlying Asset Name`, `Underlying asset subtype or underlying contract subtype-Leg 1`, `Underlying asset subtype or underlying contract subtype-Leg 2`, `Embedded Option type`, `Option Type`, `Option Style`, `Package indicator`, `Package transaction price`, `Package transaction price currency`, `Package transaction price notation`, `Package transaction spread`, `Package transaction spread currency`, `Package transaction spread notation`, `Physical delivery location-Leg 1`, `Delivery Type`, `Unique Product Identifier`, `UPI FISN`, `UPI Underlier Name`
