# 04 — Architecture & UI Tech Stack

| | |
|---|---|
| **Status** | Draft recommendation for review |
| **Date** | 2026-12-03 (all versions checked against npm, PyPI, GitHub and endoflife.date on this date) |
| **Scope** | Software architecture, storage, API, deployment and UI stack. Data sources (SDR, spot vendor) and pricing models are covered by the sibling research docs in this folder. This doc treats them as black boxes: a *poller that yields normalized trades*, a *feed that yields ticks*, and a *pure-Python quant package*. |
| **Audience** | Solo developer building and running the app |

---

## 0. TL;DR

**Architecture: a modular monolith.** One Python process (`core`) runs FastAPI, APScheduler, the spot-stream consumer and a single DuckDB writer. Pricing and calibration run in a process pool. The browser app is a static Vite + React SPA. Everything ships as one `docker compose` stack on one small VPS.

| Layer | Pick | Why (one line) |
|---|---|---|
| Time-series charts | **TradingView Lightweight Charts 5.3.0** (Apache-2.0) | TradingView look and feel, panes, plugins, tiny, fast `update()`. Advanced Charts is not available to a personal or private project. |
| Smile / term structure / matrix heatmaps | **Apache ECharts 6.1.0** | Canvas, fast `setOption` updates, good dark theming, scatter + line + heatmap in one library. |
| 3D vol surface | **Plotly.js 4.3.1, `plotly.js-gl3d-dist-min`, lazy-loaded** | The fastest path to a good interactive surface. Move to react-three-fiber only if scrubbing falls under 30 fps. |
| Docking layout | **dockview 8.11.0 (`dockview-react`)** | Zero dependencies, tabs, splits, floating groups, popout windows, `toJSON`/`fromJSON`, actively released. |
| Frontend | **React 19.3 + Vite 8.4 + TypeScript 7.0**, Zustand 5.1, TanStack Query 5.108, TanStack Router 1.170 | Data-heavy SPA. Server rendering adds nothing here. |
| Backend | **Python 3.14 + FastAPI 0.165 + Uvicorn 0.55** | The quant code is Python. Async WebSockets, native SSE, OpenAPI out of the box. |
| Jobs | **APScheduler 3.11.3** in-process, plus a Typer CLI for backfills | No extra services. Dagster is the upgrade path if backfills grow. |
| Storage | **DuckDB 2.0.1 + hive-partitioned Parquet (pyarrow 26)** | Volumes are a few GB to a few tens of GB a year. Embedded, zero-ops, the best analytics over years of history, ASOF JOIN, notebooks can read the lake directly. |
| Transport | REST (JSON, plus Arrow IPC for large columnar payloads) and one multiplexed WebSocket | |
| Hosting | One VPS (2 vCPU / 4–8 GB) with Caddy, behind Cloudflare Access or Tailscale. Nightly backups of the Parquet lake to Cloudflare R2. | Roughly €5–25 a month. |

---

## 1. Workload characteristics that drive the design

| Stream | Rate | Latency need | Retention |
|---|---|---|---|
| SDR FX option trades | A few thousand rows/day, polled files. Corrections and cancels arrive later. | Minutes (bounded by the poll interval) | Forever. Small. |
| FX spot | Ticks (1–50/s per pair depending on vendor) plus historical bars | Sub-second for the live UI | 1s bars forever. Raw ticks in a rolling window. |
| Surface snapshots | Every 5 min per pair per model, ~10 tenors × 5–10 pillars | Seconds | Forever (intraday plus EOD) |
| Per-trade analytics | Once at trade time per model, plus an EOD re-mark | Seconds | Forever (at-trade), EOD re-marks |
| UI interactions | Scrubbing at 30–60 fps, live ticks at ≤10 Hz | Frame-level, client-side | n/a |

Consequences:

1. **Writes are tiny. Reads are analytical** (years of history, group-bys, ASOF joins of trades to spot). This favors a columnar engine over an OLTP database.
2. **One writer is enough.** All ingest happens on one box, so the "single writer process" constraint of embedded DuckDB costs nothing if the process model respects it.
3. **The hard performance problems are in the browser**: scrubbing a surface through time, syncing many panels, absorbing live ticks without React re-render storms. The frontend architecture keeps React out of the hot path.
4. **Time semantics matter more than throughput.** Every query is "as of T", and replay must never show the future. That includes SDR corrections disseminated after T (see §2.4).

---

## 2. System architecture

### 2.1 System diagram

```mermaid
flowchart LR
  subgraph EXT["External"]
    SDR[("CFTC SDR public<br/>dissemination files")]
    FXH[("FX spot history<br/>vendor files / REST")]
    FXL[["FX live stream<br/>vendor WS / FIX"]]
  end

  subgraph CORE["core: one Python 3.14 process"]
    direction TB
    SCH["APScheduler jobs<br/>sdr_poll · surface_snapshot · eod_remark · compaction"]
    FEED["Spot consumer task<br/>ticks to 1s bars, ring buffers"]
    POOL[["ProcessPool workers<br/>volexplorer_quant: IV, greeks, calibration"]]
    WRITER["Single DB writer<br/>(asyncio queue to thread)"]
    BUS{{"In-process pub/sub bus"}}
    ALERT["Alert evaluator"]
    REST["REST /api/v1/*"]
    WSH["WS hub /ws/stream"]
  end

  subgraph DATA["/data volume"]
    DDB[("volexplorer.duckdb<br/>hot tables, mutable state, views")]
    LAKE[("Parquet lake<br/>hive-partitioned, immutable")]
    RAW[("raw/<br/>original SDR files")]
  end

  subgraph WEB["Browser: Vite + React SPA"]
    direction TB
    WSC["WS client<br/>(partysocket)"]
    QC["TanStack Query cache"]
    CLK["Clock / crosshair stores<br/>(Zustand vanilla)"]
    PAN["dockview panels<br/>LWC · ECharts · Plotly · tape"]
    WK[["Web workers<br/>GK greeks, Arrow decode"]]
  end

  SDR -->|poll| SCH
  FXH -->|backfill CLI| SCH
  FXL --> FEED
  SCH --> POOL
  FEED --> WRITER
  SCH --> WRITER
  POOL --> SCH
  WRITER --> DDB
  SCH -->|nightly COPY| LAKE
  SCH --> RAW
  REST -->|read cursors| DDB
  DDB -. views over .-> LAKE
  FEED --> BUS
  SCH --> BUS
  BUS --> WSH
  BUS --> ALERT
  ALERT --> BUS
  CADDY["Caddy<br/>TLS, static SPA, /api and /ws proxy"]
  REST --- CADDY
  WSH --- CADDY
  CADDY --- WSC
  CADDY --- QC
  WSC --> CLK
  QC --> PAN
  CLK --> PAN
  PAN <--> WK
  NB["Jupyter / notebooks"] -. read-only .-> LAKE
```

### 2.2 Components

| Component | Responsibility | Notes |
|---|---|---|
| `core` FastAPI app | REST, WebSocket hub, lifespan management | **Must run as exactly one Uvicorn worker.** Each worker is a process, and only one process may hold the DuckDB file read-write. |
| Scheduler (APScheduler `AsyncIOScheduler`) | SDR polling every 1–5 min, surface snapshots every 5 min, EOD re-mark, nightly Parquet compaction and backup | Jobs are idempotent and keyed by `(job, partition)` in an `ingest_runs` table. A Typer CLI (`vx backfill …`) calls the same functions. |
| Spot consumer | Long-running asyncio task: vendor stream to normalized ticks, then a per-pair ring buffer and a 1s bar aggregator | Publishes throttled updates to the bus. Micro-batches writes to DuckDB once a second. |
| Quant process pool | `concurrent.futures.ProcessPoolExecutor` running `packages/quant` (numpy/numba/QuantLib) | Keeps CPU-bound calibration off the event loop. Workers warm the numba cache at start (`NUMBA_CACHE_DIR` on a volume). They return numpy or Arrow; they never touch the DB. |
| Single writer | All inserts and upserts go through one queue to one thread with one DuckDB connection | Avoids DuckDB optimistic-concurrency conflicts. Readers use `con.cursor()` per request in the threadpool. |
| Bus | `asyncio` fan-out keyed by topic (`spot.EURUSD`, `surface.EURUSD.sabr`, …) | Replace with Valkey/Redis pub/sub only when splitting into several processes. |
| Alert evaluator | Subscribes to bus events and evaluates rules | Phase 5. |
| Caddy 2.11 | TLS, static SPA hosting, reverse proxy for `/api` and `/ws`, zstd/gzip | |

**Why a monolith:** a solo developer pays for every extra process in deploy, observe and debug time. Ingest, analytics and serving share data models, and the data volumes fit in one box with large margins. The seams (bus, writer queue, quant pool) are explicit, so splitting later is mechanical (§6.6).

### 2.3 Key data flow: a new SDR trade reaches the screen

```mermaid
sequenceDiagram
  autonumber
  participant S as SDR site
  participant J as sdr_poll job
  participant P as Quant pool
  participant W as DB writer
  participant B as Bus
  participant H as WS hub
  participant UI as Browser
  J->>S: fetch new slice files (since cursor)
  S-->>J: CSV/ZIP
  J->>J: archive raw, parse, normalize, dedupe by dissemination id
  J->>W: upsert sdr_trade_events (append) + current view
  J->>P: price(trades, spot ASOF exec time, surface asof) for each model
  P-->>J: implied vol, greeks per model
  J->>W: insert trade_analytics
  J->>B: publish trades.EURUSD (new, amend or cancel)
  B->>H: fan-out to subscribers
  H-->>UI: WS message topic trades.EURUSD with seq and data
  UI->>UI: tape inserts row, smile scatter adds point (rAF-batched)
```

### 2.4 Time semantics (cross-cutting rules)

- **All timestamps are UTC.** Store them as `TIMESTAMPTZ` in DuckDB; APIs use epoch milliseconds (`int64`). Lightweight Charts wants **seconds** (`UTCTimestamp`), so convert at the chart boundary.
- **The FX trading date** uses the New York 17:00 cut. Materialize it as an `fx_date` column at ingest so daily roll-ups never recompute it.
- **Bitemporal SDR.** Keep `executed_at`, `disseminated_at` and `ingested_at`. An "as-of T" view shows trades and amendments whose **`disseminated_at ≤ T`**, never `executed_at ≤ T`. Store SDR events append-only (`sdr_trade_events`) and derive `sdr_trades_current` as a view. This is what makes replay honest.
- **Snapshots** carry `asof` (the market time they represent) and `computed_at` (wall clock). Recomputing history with a new model version writes a new `model_version`; nothing is overwritten.

---

## 3. Charting

### 3.1 Lightweight Charts vs Advanced Charts (Charting Library)

| | **Lightweight Charts 5.3.0** | **Advanced Charts** (formerly "Charting Library") |
|---|---|---|
| License | **Apache-2.0**, open source, npm `lightweight-charts` | Proprietary. "Free" only under conditions. |
| Who can use it | Anyone, including personal projects | Only **companies**, for **public** web projects or apps. TradingView states it does not provide Advanced Charts or Trading Platform "for personal use, hobbies, studies, or testing". The docs say it is free "provided that the TradingView attribution remains visible and the implementation environment is public (not for private use or behind a paywall)". Access to the private GitHub repo is gated by application. |
| Attribution | Must include the NOTICE text ("TradingView Lightweight Charts™ Copyright (c) 2025 TradingView, Inc.") and a link to tradingview.com on a page your users can reach. The `attributionLogo` chart option (default `true`) satisfies the link requirement on its own. | TradingView logo must remain visible |
| Size | About 35 KB base (TradingView's figure). The full ESM production build measured about 59 KB gzipped. | About 670 KB |
| Features | Series (line, area, candle, bar, histogram, baseline), **multi-pane** (v5: `addPane`, `moveToPane`, `swapPanes`, `removePane`, `setStretchFactor`), **custom series** (`addCustomSeries`), **series and pane primitives** (plugins), chart variants `createChart`, `createYieldCurveChart`, `createOptionsChart` (price x-axis), `createChartEx` (custom horizontal scale), data conflation (5.1+), hit testing (5.2+), crosshair API (`subscribeCrosshairMove`, `setCrosshairPosition`, `clearCrosshairPosition`) | 100+ indicators, 80–110+ drawing tools, up to 8 price scales, built-in symbol search, multi-chart layouts, datafeed API |
| What you build yourself | Layout manager, symbol search, drawing tools, replay, indicator UI | Less, but it is built for OHLC instruments. Smiles and surfaces still need other libraries. |

**Decision: Lightweight Charts.** A personal, private, solo project is not eligible for Advanced Charts, and even if it were, Advanced Charts only solves the OHLC price chart. A vol tool's distinctive views (smile, term structure, surface) live in other libraries anyway.

LWC usage in volexplorer:

- **One chart, several panes** for the "instrument" view: spot (candles from 1s or 1m bars), ATM vol by tenor, 25Δ RR / BF, SDR notional histogram. Panes share one time scale, so the crosshair syncs inside the chart for free.
- **Custom series**: (a) a time × tenor **heatmap** series (TradingView's plugin examples include a heatmap); (b) a "trade bubble" series whose marker size follows notional.
- **Primitives**: (a) an **as-of vertical line** on every time chart; (b) a **future mask** (a translucent rectangle over `t > asOf` in replay, like TradingView's bar replay); (c) price lines for strikes.
- Gotchas: times are **seconds**. Ticks below one second need aggregation or a custom horizontal scale through `createChartEx`. Data must be strictly ascending. Timezone display needs custom `timeFormatter`/`tickMarkFormatter` (NY cut). 5.3.0 requires zero-padded `YYYY-MM-DD` business-day strings. **Use `series.update()` for live data, never `setData()` per tick.**

### 3.2 3D vol surface

| | **Plotly.js 4.3.1** (`surface`) | **ECharts-GL 2.1.0** (`surface` in `grid3D`) | **deck.gl 9.4.2** | **three.js 0.187 / R3F 9.8.2** |
|---|---|---|---|---|
| Effort to a good surface | **Lowest.** Axes, hover readout (x, y, z), colorscale, contour projections and camera are all built in. | Low, especially if you already use ECharts | High. No built-in surface layer for arbitrary grids, so you write a custom layer or mesh. Map-centric. | Highest. Axes, ticks, labels, picking and tooltips are all on you. |
| Bundle (gzipped, measured) | `plotly.js-gl3d-dist-min` **548 KB**. Full bundle 1,446 KB. | 170 KB on top of ECharts (359 KB full, tree-shakable) | Moderate (luma.gl + core) | three core plus R3F. Tree-shakable. |
| Update path | `Plotly.react` (diffs the figure). `Plotly.animate` **only smoothly transitions scatter traces**. Surfaces update instantly per frame. | `setOption`, which animates the transition | Attribute updates (very fast) | Mutate the `BufferGeometry` position attribute: the fastest and smoothest option (60 fps morphing) |
| Maintenance | Very active (4.x in 2026, TypeScript types) | **Weak.** 2.0.9 in 2022, then 2.1.0 in May 2026 for ECharts 6 compatibility. | Active | Very active |
| License | MIT | MIT | MIT | MIT |

**Decision: Plotly gl3d bundle, code-split** (`React.lazy` loads it only when a Surface panel opens). Grids are tiny (10 × 10, or about 40 × 40 after interpolation), so `Plotly.react` per frame is cheap enough for scrubbing. Phase 4 has an explicit benchmark gate: **if scrubbing sustains < 30 fps on the target laptop, replace the panel with an R3F surface** (same data contract, about 300–500 lines). ECharts-GL is the "smallest bundle" fallback, but its maintenance record makes it a risky dependency.

### 3.3 Smile and term structure (2D, non-time x-axis)

**Use ECharts 6.1.0** with tree-shaken imports (`echarts/core` plus `LineChart`, `ScatterChart`, `HeatmapChart`, `CanvasRenderer`):

- Smile: x is delta pillars (10ΔP … ATM … 10ΔC) or strike. Draw lines for the as-of surface (one per model) and a comparison as-of (dashed), and overlay a **scatter of SDR trades** (implied vol at trade, size by notional, colour by age).
- Term structure: ATM, RR and BF by tenor, with comparison overlays.
- Alternatives considered: LWC's `createOptionsChart` and `createYieldCurveChart` can draw a price-axis smile and a tenor axis. They are weak at scatter overlays and categorical delta axes, so they are not worth contorting. Plotly 2D is heavier and SVG-based for scatter, and its theming is harder to match to the TradingView look.

### 3.4 Heatmaps

| Use case | Recommended | Why |
|---|---|---|
| Time × tenor (for example ATM vol term structure through time) or time × strike-bucket SDR flow | **LWC custom series** | Shares the time axis, crosshair, zoom and as-of line with the other time charts |
| Static matrices: tenor × delta vol grid, greeks exposure by expiry × delta bucket, model-diff grids | **ECharts heatmap** with `visualMap` | Canvas-rendered, handles 10⁴–10⁵ cells, built-in colour legend and tooltips |
| Not recommended | deck.gl `HeatmapLayer` (geospatial kernel-density, not grid cells); Plotly heatmap (fine, but a third library for 2D) | |

### 3.5 Performance with frequently updating data

Rules for every panel:

1. **Ingest rate ≠ render rate.** WS messages go into typed-array ring buffers outside React. Each panel runs **one `requestAnimationFrame` loop** that pulls the latest state when it is dirty.
2. **The server conflates**: at most 10 Hz per spot topic (last value wins, plus OHLC of the window). Surfaces push once per snapshot.
3. **LWC**: `update()` for the last bar. Prepend history in chunks. Turn on `enableConflation` for multi-year 1-minute series.
4. **ECharts**: `setOption(partial, {lazyUpdate: true})`, `animation: false` for live panels, typed arrays in `dataset`.
5. **Plotly**: `Plotly.react` only (never `newPlot` after mount). Keep the figure object stable and replace only `z`.
6. **React**: panels are thin shells. Chart instances live in refs. State that changes per frame (clock, crosshair) is read through `store.subscribe`, not hooks.
7. **Hidden panels pause.** dockview reports visibility, and a panel that is not visible skips its rAF loop.

### 3.6 Animating the surface through time (frame scrubbing)

```mermaid
flowchart LR
  SCR["Scrubber / play loop"] -->|setAsOf ms| CLK["clock store (vanilla Zustand)"]
  CLK -->|subscribe| P1["Surface panel"]
  CLK -->|subscribe| P2["Smile panel"]
  CLK -->|subscribe| P3["LWC as-of line"]
  CLK -->|subscribe| P4["Trade tape filter"]
  P1 --> IDX["binary search ts[] to frame i (or i, i+1, alpha)"]
  IDX --> FR["Float32Array view: frames[i*N .. (i+1)*N]"]
  FR --> RAF["rAF: Plotly.react z=frame"]
```

- **Data shape:** fetch `/surface/history` as Arrow: `ts: int64[T]` and `vol: float32[T × nTenor × nPillar]`. One intraday day is 288 × 100 floats ≈ **115 KB**. One year of EOD frames is 260 × 100 ≈ **104 KB**. Everything you can scrub fits in memory.
- **Chunking:** TanStack Query keys per chunk (`['surfaceFrames', pair, model, 'intraday', '2026-12-02']`, `['surfaceFrames', pair, model, 'daily', 2025]`) with `staleTime: Infinity` for closed periods. Prefetch the neighbouring chunks.
- **Resolution switches with zoom:** a multi-year scrubber uses daily frames. Zooming the timeline below about 3 days switches to 5-minute frames.
- **Smooth play:** at high playback speed, optionally lerp between frames `i` and `i+1` on the client (`alpha` from the clock). Turn this off when stepping.
- **Missing chunk:** render the nearest loaded frame plus a loading badge. Never block the scrubber.
- **Keyboard:** `←/→` steps one frame, `Shift+←/→` one hour or one day, `Space` plays or pauses, `L` returns to live.

---

## 4. Layout & workspace UX

### 4.1 Docking library comparison

| | **dockview 8.11.0** | **FlexLayout 0.11.2** | golden-layout 2.6.0 | react-mosaic 7.2.1 | react-grid-layout 2.4.0 |
|---|---|---|---|---|---|
| Model | IDE-style docking: tabs, groups, splits, grids | IDE-style docking: tabsets, splits, **borders** (edge-docked panels) | Docking | Tiling window manager (n-ary tree in v7, tab nodes) | Dashboard grid (drag/resize cards) |
| Floating and popout windows | **Yes and yes** (`addFloatingGroup`, `addPopoutGroup`) | Yes and yes | Popouts | No | No |
| Save/restore | `api.toJSON()` / `fromJSON()` | `model.toJson()` / `Model.fromJson()` | JSON config | Controlled tree value | Layout array |
| Dependencies | **Zero** (vanilla core plus `dockview-react`) | React only | Framework-agnostic; React needs portal glue | react-dnd | React |
| Activity | Release 2026-11-29 | Release 2026-11-16 | **Last npm release 2022-09-26** | Release 2026-09 | Release 2026-12 |
| License | MIT | MIT | MIT | Apache-2.0 | MIT |
| Fit for a TradingView-like terminal | **Best** | Very good | Stale | OK, but no tear-off windows | Wrong paradigm (no tabs or docking) |

**Decision: dockview (`dockview-react` 8.11.0).** Popout windows are a real asset for a multi-monitor vol desk. Zero dependencies and a vanilla core lower the lock-in risk. **FlexLayout** is the runner-up; its "borders" make TradingView-style side rails trivial. With dockview, the fixed chrome (top toolbar, right watchlist rail, bottom timeline) lives outside the dock area using `react-resizable-panels` 4.27.0, and dockview owns only the centre workspace.

### 4.2 Screen anatomy

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ [EURUSD ▾ ⌘K] [Model: SABR ▾] [1m 5m 1h 1D] [● LIVE | ⏸ 2026-12-02 14:35 NY] ☰ │  toolbar
├───────────────────────────────────────────────────────────────┬──────────────┤
│  dockview workspace (tabs / splits / floating / popout)       │ Watchlist    │
│  ┌───────────────────────┬───────────────────────────────┐    │ EURUSD 1M 7.9│
│  │ Spot + ATM/RR/BF panes│ Smile (ECharts) + SDR scatter │    │ USDJPY 1M 9.8│
│  │ (LWC, one chart)      ├───────────────────────────────┤    │ …            │
│  │                       │ Term structure (ECharts)      │    ├──────────────┤
│  ├───────────────────────┴───────────────────────────────┤    │ Trade detail │
│  │ Trade tape (virtualized)        │ Surface 3D (Plotly) │    │ (selected)   │
│  └─────────────────────────────────┴─────────────────────┘    │              │
├───────────────────────────────────────────────────────────────┴──────────────┤
│ ◀◀ ◀ ▶ ▶▶  1x ▾  |━━━━━━━━━━━━━━━━━━━●━━━━━━━━━━━━━━━|  2026-12-02 14:35     │  timeline scrubber
├──────────────────────────────────────────────────────────────────────────────┤
│ WS ● connected · spot lag 120 ms · SDR polled 14:33:05 · surface 14:35        │  status bar
└──────────────────────────────────────────────────────────────────────────────┘
```

### 4.3 Global "as-of" clock, crosshair sync and link groups

There are two separate concepts. Mixing them up is the most common source of bugs in synced dashboards.

| Concept | Meaning | Store | Who writes | Who reads |
|---|---|---|---|---|
| **As-of clock** | The moment the world is shown in. Drives surface, smile, tape filter, greeks and the as-of line. | `clockStore` (Zustand vanilla, persisted to the URL) | Timeline scrubber, play loop, live ticker, keyboard, clicking a time chart | Every panel |
| **Crosshair cursor** | A transient hover position | `crosshairStore` (vanilla, not persisted) | Whichever time chart the mouse is over | Other time charts (`setCrosshairPosition`), optionally a "hover preview" in the smile |

```mermaid
stateDiagram-v2
  [*] --> Live
  Live --> Paused: scrub, click chart, pick date
  Paused --> Replaying: Space or play
  Replaying --> Paused: Space or end of data
  Paused --> Live: L or Go live button
  Replaying --> Live: L
```

- `clockStore` state: `{ mode: 'live'|'paused'|'replay', asOf: number /*ms*/, speed: number, range: [from, to] }`. In `live` mode `asOf` follows server time (driven by the WS heartbeat), and panels append data instead of re-querying.
- **Crosshair sync across separate charts:** each LWC instance subscribes with `subscribeCrosshairMove` and writes `{time, sourceId}`. The others call `setCrosshairPosition(price, time, series)`, or `clearCrosshairPosition()` when the time is out of range. Guard against echo loops with `sourceId`.
- **Visible-range sync:** sync on **time range** (`subscribeVisibleTimeRangeChange` / `setVisibleRange`), not logical range, because panels have different bar densities. Only charts in the same link group sync.
- **Link groups** (TradingView's coloured "symbol sync"): each panel carries `linkGroup: 'red'|'blue'|…|null`. Panels in a group share pair and model; unlinked panels keep their own. **The clock is global** by default, with a per-panel "pin to time" override for side-by-side comparisons.
- **URL as state:** `/?ws=default&pair=EURUSD&model=sabr&asof=2026-12-02T19:35:00Z`, via TanStack Router typed search params. Deep links reproduce the view.

### 4.4 Watchlist, symbol search, shortcuts, saved layouts

- **Watchlist rail:** a virtualized list of pairs with live ATM 1M vol, its change versus prior close, and 25Δ RR, all fed by `surface.*` WS topics. Clicking sets the pair for the active link group.
- **Symbol and command palette:** `cmdk` 1.1.1 on `⌘K` / `/`. It searches pairs, panels ("add Surface 3D"), layouts and actions ("Go live", "Jump to date…").
- **Shortcuts:** `tinykeys` 4.0.1 (tiny, framework-agnostic) bound at app level, with a registry for a `?` help overlay. Proposed: `⌘K` palette, `Space` play/pause, `←/→` step, `Shift+←/→` big step, `L` live, `Alt+1..9` switch layout, `⌘S` save layout, `Esc` close floating panel.
- **Saved layouts:** `api.toJSON()` from dockview plus per-panel config (`{type, pair?, model?, linkGroup, options}`) wrapped in `{schemaVersion, name, updatedAt}`. Save locally (Zustand `persist` to `localStorage`) and sync to the server (`PUT /api/v1/layouts/{name}`). Write a `migrate(schemaVersion)` function from day one.

---

## 5. Frontend stack

### 5.1 React + Vite vs Next.js

| Criterion | **Vite 8.4 SPA** | Next.js 16.5 |
|---|---|---|
| Rendering need | Everything is client-side canvas and WebGL behind auth | Server components and SSR are wasted. Chart libraries need `'use client'` or `ssr:false` everywhere. |
| WebSockets | Talk to FastAPI directly | Route handlers don't host WebSockets on serverless platforms. You'd still need FastAPI. |
| Deploy | Static files served by Caddy or a CDN | A Node server process, or Vercel |
| Dev speed | Vite 8 uses **Rolldown** (Rust) as its single bundler. Fast HMR. Needs Node 20.19+ / 22.12+. | Good, but more concepts |

**Decision: Vite 8.4.1 + `@vitejs/plugin-react` 6.3.1, React 19.3.1, TypeScript 7.0.2.**
Tooling note: `typescript-eslint` 8.74 still requires TS < 6.1. Use **Biome 2.6.9** for lint and format, which has no TypeScript dependency, or pin TS 6.0.3 if you insist on ESLint.

### 5.2 State management

| Kind of state | Tool | Notes |
|---|---|---|
| Server state (history, snapshots, trades) | **TanStack Query 5.108.4** | Chunked keys, `staleTime: Infinity` for closed periods, `setQueryData` to merge live WS deltas into "today" chunks |
| Global app state (clock, crosshair, workspace, watchlist, preferences) | **Zustand 5.1.0** | Works **outside React** (`createStore` plus `subscribe`), which imperative chart sync needs. `persist` middleware for preferences. |
| High-frequency live buffers | Plain typed-array ring buffers in a `LiveDataStore` module | Not React state, ever |
| Per-panel local UI state | `useState` / Zustand slice keyed by panel id | |

Jotai 3.1.0 (a new major in Sept 2026) is fine for fine-grained atoms but adds a second mental model. Zustand covers everything here.

### 5.3 Data access layer

- **Typed client:** `openapi-typescript` 7.13.0 generates types from FastAPI's `/openapi.json` (committed snapshot in `packages/contracts`). `openapi-fetch` 0.17.0 is the thin typed fetch. A CI check regenerates the types and fails on diff.
- **Large payloads:** `apache-arrow` 21.2.0 decodes `application/vnd.apache.arrow.stream` responses (bars, surface history) straight into typed arrays with no JSON parse. Decode in a worker when payloads exceed about 5 MB.

### 5.4 WebSocket client pattern

```ts
// One socket per tab, multiplexed by topic.
const ws = new ReconnectingWebSocket(url)            // partysocket 1.3.0: backoff + jitter
ws.send({op:'sub', req, topics:['spot.EURUSD','trades.EURUSD','surface.EURUSD.sabr']})
// server -> {topic, seq, kind:'snapshot'|'delta', data}
onMessage(m) {
  if (m.seq !== lastSeq[m.topic] + 1 && m.kind !== 'snapshot') resync(m.topic) // REST refetch since last ts
  lastSeq[m.topic] = m.seq
  router[m.topic.split('.')[0]](m)   // write into ring buffer or Query cache; never setState per message
}
```

- **Ref-counted subscriptions:** panels call `useTopic('spot.EURUSD')`. The manager subscribes on the first reference and unsubscribes 5 s after the last, which avoids churn when panels re-mount.
- **On reconnect:** re-send all active subscriptions. The server replies with a `snapshot` per topic. The client reconciles each topic with REST using the last seen `ts`.
- **Heartbeat:** the server pings every 15 s with server time (this also drives the live clock). The client treats 2 missed pings as dead.
- Show the connection state in the status bar, and grey out live panels while disconnected.

### 5.5 Web workers for client-side greeks

- **`greeks.worker.ts`** (Comlink 4.4.2, transferable `Float64Array`s): a vectorized Garman–Kohlhagen price, delta, gamma, vega, vanna and volga for the open SDR trades of the selected pair. It re-runs on each live spot update (≤ 4 Hz) to show "live" book exposures between server snapshots. Closed-form GK is cheap: expect roughly 10⁶ option evaluations per second per worker in plain TS (an estimate to confirm in Phase 4), so tens of thousands of trades per update is fine.
- The **canonical** numbers (SABR, VV, calibrated surfaces) stay server-side. The client only does GK re-marks with the surface vol held fixed and spot bumped.
- **Parity:** the Python quant package exports **golden vectors** (`packages/contracts/golden/gk.json`), and Vitest asserts that the TS port matches to 1e-10. This stops silent drift.
- Not recommended: Pyodide (MBs of download for a few formulas) or DuckDB-Wasm (3+ MB; the server already does this better).

### 5.6 Other UI libraries

| Need | Pick | Version |
|---|---|---|
| Trade tape / blotters | **TanStack Table + TanStack Virtual** (headless, small) | `@tanstack/react-table` 9.3.1, `@tanstack/react-virtual` 3.14.31 |
| …if you want batteries (column menus, filters, CSV export) | AG Grid Community (MIT). The full build measured 477 KB gzipped; register only the modules you need, or lazy-load it. | `ag-grid-community` 36.3.0 |
| Routing (typed search params) | TanStack Router | `@tanstack/react-router` 1.170.46 |
| Styling | Tailwind CSS (optional) or CSS modules with design tokens | `tailwindcss` 4.3.5 |
| Validation of WS payloads (dev only) | Zod | `zod` 4.6.7 |
| Unit / e2e tests | Vitest / Playwright (screenshot diffs for charts) | 5.1.2 / 1.65.2 |

**Bundle budget:** initial route at most about 400 KB gzipped (React, dockview about 107 KB, LWC about 59 KB, tree-shaken ECharts, TanStack). Plotly (548 KB) and AG Grid load lazily.

---

## 6. Backend

### 6.1 Framework

| | **FastAPI 0.165.0** | Litestar 2.25.0 | Starlette 1.10 (bare) | Go/Rust gateway |
|---|---|---|---|---|
| WebSockets | Yes (Starlette) | Yes | Yes | Excellent |
| SSE | **Native** (`fastapi.sse.EventSourceResponse`) | Yes | Manual | Yes |
| Serialization | Pydantic 2.14 now serializes **straight to JSON bytes** when a response model or return type is set. `ORJSONResponse` is deprecated. | msgspec-native (fast) | Manual | Fast |
| OpenAPI to TS types | Built in | Built in | No | Manual |
| Same language as quant code | Yes | Yes | Yes | **No** (a second runtime to own) |
| Ecosystem and docs | Largest | Smaller | n/a | n/a |

**Decision: FastAPI 0.165.0 on Uvicorn 0.55.0 (`uvicorn[standard]`), Python 3.14.10.**
Why 3.14 rather than 3.15: every key wheel (numpy 2.5.5, numba 0.68.1, QuantLib 1.44, DuckDB 2.0.1 abi3) exists for cp314 on macOS arm64 and Linux x86_64/aarch64. Dagster still caps at `<3.15`, so 3.14 keeps that upgrade path open.

Implementation notes:
- DuckDB's Python API is synchronous. Run reads with `anyio.to_thread.run_sync` on per-request `cursor()`s; DuckDB releases the GIL while executing. Route writes through the single writer queue.
- CPU-heavy work goes to `ProcessPoolExecutor(max_workers=cores-1, mp_context=spawn)`. numba functions use `cache=True, nogil=True`.
- `structlog` 26.1.0 JSON logs. A `/health` endpoint reports feed lag, last SDR poll and last snapshot per pair, which also feeds the status bar.

### 6.2 Job scheduler

| | **APScheduler 3.11.3** | Prefect 3.9.6 | Dagster 1.13.31 | Plain cron |
|---|---|---|---|---|
| Extra services | None (in-process) | Prefect server, its DB, workers | Webserver, daemon, storage | None |
| Fit to "poll every 2 min + 5-min snapshots + EOD" | **Native** (interval and cron triggers, `max_instances=1`, `coalesce`) | Good | Good (sensors and schedules) | Good, but each run is a cold process, with no shared live state and no overlap protection without locks |
| Backfills across years and models | DIY: CLI loops over partitions | Good | **Excellent** (partitioned assets, lineage) | DIY |
| UI | None (use the `ingest_runs` table plus a small admin page) | Yes | Yes | No |
| Notes | **4.0 is still alpha** (4.0.0a6, Apr 2025). Stay on 3.11.x. | Python < 3.16 | Python < 3.15 | |

**Decision: APScheduler 3.11.3** inside `core`, with jobs written as plain functions `run(partition) -> RunResult` that are idempotent and partition-keyed. A Typer 0.29.3 CLI (`vx`) exposes the same functions for backfills (`vx backfill sdr --from 2021-01-01`, `vx rebuild surfaces --model sabr --from …`). **Revisit Dagster** once multi-model historical rebuilds become a routine workflow (Phase 3–4). The partition-keyed job design ports to Dagster assets directly.

### 6.3 Storage options

| | **DuckDB 2.0.1 + Parquet** | TimescaleDB 2.32.2 (PG 18) | QuestDB 10.2.0 | ClickHouse 26.9 |
|---|---|---|---|---|
| Ops | **Embedded library.** One file plus a folder of Parquet. Nothing to run. | A Postgres server to tune, vacuum and back up | A JVM server | A server cluster mindset; memory-hungry |
| Write model | One read-write process. Appends never conflict inside the process. Multi-process writes go through the new **Quack** client/server protocol (2.0) or DuckLake with a Postgres catalog. | Many concurrent writers | Very high-rate ingest (ILP, and QWP in 10.x) | Batch inserts. Small inserts are an anti-pattern. |
| Analytics over years | **Excellent** (vectorized, Parquet-native, zero-copy to Arrow, numpy and polars) | Good with compression and continuous aggregates | Excellent for time-series shapes | Excellent at billions of rows |
| ASOF JOIN (trade to spot at exec time) | Yes | Via `LATERAL … ORDER BY ts DESC LIMIT 1` (fine with indexes) | Yes, native | Yes |
| Upserts (SDR corrections) | `INSERT … ON CONFLICT`. We use append-only events plus a view anyway. | Yes | `DEDUP UPSERT KEYS` | `ReplacingMergeTree` (eventual) |
| Notebooks | Read Parquet directly, any time | SQL client | SQL / PG wire | SQL client |
| License | MIT | Apache-2 core, plus TSL "Community" features (fine for self-hosting, not for resale as a DBaaS) | Apache-2.0 (Enterprise is separate) | Apache-2.0 |
| Verdict | **Pick** | Upgrade path if you need many writer processes or multiple app replicas | Overkill until raw ticks for many pairs at full depth | Overkill |

### 6.4 Data volume estimates

Assumptions: 10 pairs, 260 trading days/yr, FX trading 24 h on weekdays, 8 ticks/s average per pair (vendor-dependent; ECN feeds can be 5× higher), 3 models, Parquet with ZSTD, sorted by `(pair, ts)`.

| Dataset | Rows/day | Rows/year | Est. compressed size/yr | Policy |
|---|---|---|---|---|
| (a) Spot **raw ticks** | 8 × 86,400 × 10 ≈ **6.9 M** | ≈ 1.8 B | ≈ 14–22 GB (8–12 B/row) | Keep a **rolling 30–90 days** (replay fidelity). Archive older ticks to R2 or drop them. |
| (a) Spot **1s bars** (mid OHLC, spread, count) | 864 k | ≈ 225 M | ≈ 3.5–5.5 GB (upper bound; quiet seconds compress well) | Keep forever |
| (a) Spot **1m bars** | 14.4 k | ≈ 3.7 M | < 0.1 GB | Keep forever. This drives multi-year charts. |
| (b) **SDR trades** (normalized) | 3–5 k | ≈ 1.3 M | ≈ 0.2–0.4 GB, plus 1–3 GB of raw archive | Forever. Append-only events. |
| (c) **Surface snapshots**, 5-min, 100 points, 3 models | 288 × 100 × 3 × 10 ≈ 864 k points | ≈ 225 M points | ≈ 1.5–2.5 GB | Forever. EOD-only history back-years are negligible (≈ 0.8 M points/yr). |
| (d) **Per-trade analytics at trade time** (3 models) | ≈ 15 k | ≈ 4 M | ≈ 0.2 GB | Forever |
| (d) **EOD re-mark of the open book** (≈ 225 k open trades, assuming 45-day average remaining life) | ≈ 675 k (3 models) | ≈ 175 M | ≈ 3–5 GB (≈ 1–1.5 GB with the default model only) | Re-mark with the **default model only** at EOD. Other models on demand. |
| (d) **Intraday per-trade greeks** | 225 k × 288 × 3 ≈ 194 M | — | — | **Do not persist.** Compute on demand (server or client worker). Persist only **aggregated exposure buckets** per snapshot (expiry × delta bucket × greek ≈ 500 values/pair/snapshot ≈ 1–3 GB/yr). |

**Total:** about **6–12 GB a year without raw-tick retention**, about 20–35 GB with it. This is comfortable for DuckDB on a single 80–160 GB VPS disk for years, with the lake mirrored to R2.

### 6.5 Storage layout: hot/cold with DuckDB + Parquet

```
/data
├── volexplorer.duckdb            # catalog, views, hot tables (today), small mutable tables
├── lake/                         # immutable, hive-partitioned Parquet (ZSTD, row groups ~128k rows)
│   ├── spot_bars_1s/pair=EURUSD/date=2026-12-02/part-0.parquet
│   ├── spot_bars_1m/pair=EURUSD/year=2026/part-0.parquet
│   ├── spot_ticks/pair=EURUSD/date=2026-12-02/part-0.parquet        # rolling retention
│   ├── sdr_trade_events/fx_date=2026-12-02/part-0.parquet
│   ├── surface_points/pair=EURUSD/model=sabr/year=2026/month=12/part-*.parquet
│   ├── surface_snapshots/…                                          # header rows: fit stats, params (VARIANT/JSON)
│   ├── trade_analytics/model=gk/fx_date=2026-12-02/part-0.parquet
│   └── exposure_buckets/pair=EURUSD/model=gk/year=2026/month=12/part-*.parquet
└── raw/sdr/<source>/<yyyy>/<mm>/<dd>/<original-file>.zip           # never modified; enables re-parse
```

- **Hot tables** in the DuckDB file hold "today" (`spot_ticks_hot`, `spot_bars_1s_hot`, `surface_points_hot`, …). The **nightly `compaction` job** runs `COPY (SELECT … WHERE fx_date = D ORDER BY pair, ts) TO 'lake/…' (FORMAT parquet, COMPRESSION zstd)`, verifies row counts, then deletes D from hot.
- **Unified views:** `CREATE VIEW spot_bars_1s AS SELECT * FROM read_parquet('lake/spot_bars_1s/**/*.parquet', hive_partitioning=true) UNION ALL BY NAME SELECT * FROM spot_bars_1s_hot;`. The API queries only views.
- **Small mutable tables** live only in DuckDB: `pairs`, `ingest_cursors`, `ingest_runs`, `layouts`, `alert_rules`, `alert_events`, `model_versions`.
- **Surfaces in tidy (long) format** (`pair, model, model_version, asof, tenor, pillar, vol`) plus a header table. This is easy to query for single-point time series (`1M 25RR over 3 years`) and pivots cheaply into frames for the 3D view.
- **The DuckDB file is rebuildable** from `lake/` and `raw/`. The format risk of a young 2.0 major is therefore low. Note that DuckDB 2.0 files cannot be opened by versions below 2.0. 2.0 is an LTS release supported until at least Oct 2027.
- **Notebooks** read `lake/` directly at any time. For live hot data, use DuckDB 2.0's Quack (`CALL quack_serve(token=…)` in `core`, then `ATTACH 'quack:localhost' AS live (TOKEN …)` from a notebook). Keep it localhost-only.

### 6.6 When to change the storage or process model (explicit triggers)

| Trigger | Change |
|---|---|
| You want API and ingest in separate containers (independent restarts, or 2+ API replicas) | Make `core-worker` own DuckDB and serve **Quack**. The API attaches via Quack read paths and reads `lake/` directly. Swap the in-process bus for Valkey 9.2 pub/sub. |
| Concurrent writers from several machines, or a managed DB is wanted | Move hot and mutable tables to **Postgres 18 + TimescaleDB 2.32** (`timescale/timescaledb:2.32.2-pg18`) and keep Parquet for history. Alternatively, DuckLake with a Postgres catalog. |
| Full-depth ticks for 20+ pairs with tick-level replay as a core feature | Put ticks into **QuestDB 10.x**. Keep everything else as is. |

---

## 7. API design

### 7.1 Conventions

- Base path `/api/v1`. Times are epoch **milliseconds UTC** (`int`) or ISO-8601. Ranges are half-open `[from, to)`.
- `asof` means **"as known at T"**: snapshot with `asof_ts ≤ T`, trades with `disseminated_at ≤ T`.
- Series use **columnar JSON** (`{"t":[…],"v":[…]}`), which is about 2–3× smaller than arrays of objects and maps straight onto typed arrays. Send `Accept: application/vnd.apache.arrow.stream` to get Arrow IPC for any series or history endpoint.
- Every response carries `meta: {asof?, generated_at, data_version}`. `data_version` increments when a partition is rewritten and feeds the ETag.
- Pagination uses keyset cursors (`cursor=<disseminated_at,id>`), never offsets.
- Errors follow RFC 9457 `application/problem+json`.

### 7.2 REST endpoints

| Method & path | Purpose | Key params |
|---|---|---|
| `GET /health` | Liveness plus ingest lag | — |
| `GET /pairs` | Universe and metadata | — |
| `GET /models` | Available models and versions | — |
| `GET /spot/bars` | OHLC bars | `pair, from, to, res=1s\|1m\|5m\|1h\|1d` |
| `GET /spot/last` | Last tick per pair (for the watchlist cold start) | `pairs=EURUSD,USDJPY` |
| `GET /trades` | SDR trade tape with at-trade analytics | `pair, from, to, asof?, model=gk, min_notional?, tenor?, cursor?, limit≤5000` |
| `GET /trades/{id}` | One trade: event history (new, amend, cancel) plus analytics for all models | — |
| `GET /surface` | Nearest snapshot at or before `asof` | `pair, model, asof` |
| `GET /surface/history` | Frames for scrubbing and animation | `pair, model, from, to, step=5m\|1d, fields=vols\|quotes` |
| `GET /surface/series` | Time series of one surface point or quote | `pair, model, tenor=1M, pillar=ATM\|25RR\|25BF\|10P…, from, to, res` |
| `GET /greeks` | Aggregated exposures at an as-of | `pair, model, asof, group_by=expiry,delta_bucket` |
| `GET /greeks/trades` | Per-trade greeks at an as-of (computed on demand, cached) | `pair, model, asof, open_only=true, cursor` |
| `GET/PUT/DELETE /layouts[/{name}]` | Saved workspaces | — |
| `GET/POST/PATCH/DELETE /alerts[/{id}]`, `GET /alerts/events` | Alert rules and history (Phase 5) | — |
| `GET /admin/ingest-runs` | Job audit for an admin panel | `job, from` |

### 7.3 Payload shapes

```jsonc
// GET /api/v1/pairs
{"data":[{"pair":"EURUSD","base":"EUR","quote":"USD","pip":0.0001,
          "tenors":["1W","2W","1M","2M","3M","6M","9M","1Y","18M","2Y"],
          "pillars":["10P","25P","ATM","25C","10C"],
          "models":["gk","vv","sabr"],"live":true,"history_from":"2019-01-02"}]}

// GET /api/v1/surface?pair=EURUSD&model=sabr&asof=1764704100000
{"meta":{"asof":1764704100000,"generated_at":1764704102311,"data_version":"2026-12-02.3"},
 "data":{"pair":"EURUSD","model":"sabr","model_version":"sabr-1.2.0",
         "snapshot_ts":1764704100000,"spot":1.0523,"fwd_points":[…],
         "tenors":["1W",…],"pillars":["10P","25P","ATM","25C","10C"],
         "vols":[[8.12,7.65,7.40,7.58,7.98], …],              // [tenor][pillar], vol %
         "quotes":{"atm":[…],"rr25":[…],"bf25":[…],"rr10":[…],"bf10":[…]},
         "fit":{"rmse_vol":0.18,"n_trades":143,"status":"ok"},
         "params":{"1M":{"alpha":0.074,"rho":-0.12,"nu":0.95}, …}}}

// GET /api/v1/surface/history?…&step=5m   (JSON variant; Arrow preferred)
{"data":{"tenors":[…],"pillars":[…],"ts":[1764633600000, …],          // T
         "vols":[ /* flat float32 T*nTenor*nPillar, row-major */ ]}}

// GET /api/v1/trades?pair=EURUSD&from=…&to=…&model=gk
{"data":{"rows":[{"id":"sdr:DTCC:123456789","event":"new","executed_at":…,"disseminated_at":…,
          "pair":"EURUSD","option_type":"call","strike":1.06,"expiry":"2027-01-29","tenor_bucket":"2M",
          "notional_base":50000000,"premium":…,"premium_ccy":"USD",
          "spot_at_exec":1.0519,"iv":7.82,"delta":0.31,"vega":…,"moneyness_bucket":"25C",
          "flags":{"block":false,"package":false,"amended":false}}],
          "next_cursor":"1764704051000,sdr:DTCC:123456790"}}

// GET /api/v1/greeks?pair=EURUSD&model=gk&asof=…&group_by=expiry,delta_bucket
{"data":{"expiries":["1W","1M","3M",…],"delta_buckets":["<10P","10-25P","25P-ATM",…],
         "vega":[[…]],"gamma":[[…]],"vanna":[[…]],"volga":[[…]],"n_trades":[[…]],
         "caveat":"SDR is anonymized; open positions are approximated from new trades minus expiries"}}
```

### 7.4 WebSocket `/ws/stream`

One socket per tab, multiplexed by topic.

| Topic | Payload (`data`) | Rate |
|---|---|---|
| `spot.{PAIR}` | `{t, bid, ask, mid, o, h, l, c}` (window OHLC since last message) | ≤ 10 Hz, conflated |
| `bar1s.{PAIR}` | Closed 1s bar | 1 Hz |
| `trades.{PAIR}` | `{kind:'new'\|'amend'\|'cancel', trade:{…as REST row…}}` | On SDR poll |
| `surface.{PAIR}.{MODEL}` | Full `/surface` `data` object (about 1–2 KB) | Every snapshot (5 min) |
| `greeks.{PAIR}.{MODEL}` | Aggregated buckets | Every snapshot |
| `alerts` | `{rule_id, fired_at, message, context}` | On fire |
| `system` | `{feed_lag_ms, sdr_last_poll, surface_last:{pair:ts}}` | 0.2 Hz |

```jsonc
// client -> server
{"op":"sub","req":7,"topics":["spot.EURUSD","surface.EURUSD.sabr"]}
{"op":"unsub","req":8,"topics":["spot.EURUSD"]}
// server -> client
{"op":"ack","req":7}
{"topic":"spot.EURUSD","seq":0,"kind":"snapshot","data":{…}}   // sent on every (re)subscribe
{"topic":"spot.EURUSD","seq":1,"kind":"delta","data":{…}}
{"op":"ping","server_time":1764704100123}                       // every 15 s
{"op":"error","req":7,"code":"unknown_topic","detail":"…"}
```

**Server-side backpressure:** each connection has a bounded queue **per topic** with "latest wins" conflation for `spot` and `surface`, and is lossless for `trades` and `alerts`. If a lossless queue overflows, send `{"op":"resync","topic":…}` and drop the backlog. The client then refetches through REST.

**SSE alternative:** FastAPI now has native SSE, and `EventSource` gives automatic reconnect with `Last-Event-ID`. It is a valid fallback (for example behind proxies that dislike WebSockets), with topics passed as query params.

### 7.5 Caching strategy

| Layer | What | How |
|---|---|---|
| HTTP / browser / CDN | **Closed periods are immutable.** Any request whose `to` (or `asof`) is before today's NY cut | `Cache-Control: public, max-age=31536000, immutable` plus an ETag from `data_version`. Bumping a partition's `data_version` (a reprocess) changes the URL query (`&v=`), so caches never need invalidating. |
| HTTP for "today" | Ranges that include the live day | `Cache-Control: no-cache` plus an ETag (cheap 304s). Live deltas come over the WS. |
| Server | Hot queries (`/surface?asof`, `/greeks`) | **Snap `asof` to the snapshot grid** (5 min) before cache lookup, so keys collide. Use an in-process `cachetools.TTLCache` (8.0.5) for today and an LRU for history. Persisted 1m/5m/1h/1d bars mean no on-the-fly downsampling of ticks. |
| Client | TanStack Query | Day, month or year **chunk keys**. `staleTime: Infinity` and `gcTime` of about 30 min for history. WS events `setQueryData` into the current-day chunk. Prefetch neighbouring chunks when scrubbing. |
| Transport | Compression | Caddy `encode zstd gzip`. Arrow IPC for anything over about 50 k values. |

---

## 8. Deployment

### 8.1 Local-first development

- **Native for speed:** `uv run vx serve --reload` (backend on :8000) and `pnpm --filter web dev` (Vite on :5173, proxying `/api` and `/ws` to :8000).
- **Compose for parity:** `infra/compose.yaml`:

```yaml
services:
  core:
    build: { context: ., dockerfile: infra/docker/core.Dockerfile }   # python:3.14-slim + uv
    command: ["uvicorn", "volexplorer_core.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
    env_file: .env
    environment: { VX_DATA_DIR: /data, NUMBA_CACHE_DIR: /data/.numba }
    volumes: [ "./data:/data" ]
    restart: unless-stopped
  caddy:
    image: caddy:2.11
    ports: [ "80:80", "443:443" ]
    volumes:
      - ./infra/caddy/Caddyfile:/etc/caddy/Caddyfile:ro
      - ./apps/web/dist:/srv/web:ro          # built SPA
      - caddy_data:/data
    depends_on: [ core ]
  # notebook: (optional profile) jupyter with /data mounted read-only
volumes: { caddy_data: {} }
```

- Seed data: `vx seed --pair EURUSD --days 30` pulls a small fixture set so the UI works offline and in CI.

### 8.2 Hosting options (solo, cheap)

| Option | Monthly cost (approx.) | Pros | Cons |
|---|---|---|---|
| **Single VPS + compose** (Hetzner, DigitalOcean, OVH, …) | About €5–25 for 2–4 vCPU / 4–8 GB. Hetzner raised prices in Apr and Jun 2026 and has reported limited availability; verify current pricing. | Persistent disk for DuckDB, long-lived WS and feed connections, full control, ARM works (wheels exist for numba, QuantLib and DuckDB on aarch64) | You patch the OS (use unattended upgrades) |
| Fly.io / Railway / Render (container plus volume) | About $5–30 | Easy deploys | Volume semantics and pricing are fiddlier, and always-on machines cost the same as a VPS anyway |
| Vercel / Netlify / Lambda for the backend | — | — | **Unsuitable**: no long-lived WebSockets or feed consumers, no persistent local disk for DuckDB |
| Static SPA on Cloudflare (Workers static assets / Pages) | Free | Global CDN | A second deploy target. Caddy on the VPS is fine for one user. |

**Recommendation:** one VPS running `core` and `caddy`, with the SPA served by Caddy. Put it behind **Cloudflare Access** (Zero Trust is free for up to 50 users) or **Tailscale**, because spot-vendor licences almost certainly forbid public redistribution. Nightly `rclone sync /data/lake` and `raw/` to **Cloudflare R2** (10 GB-month free, then $0.015/GB-month, **zero egress fees**), plus a DuckDB backup (`CHECKPOINT`, then copy the file, or `EXPORT DATABASE`). Restore tests are part of Phase 5.

Live ingestion has to run around the clock on weekdays, so the VPS becomes necessary in **Phase 2**, not at the end.

### 8.3 CI/CD

GitHub Actions:
- Python: `ruff` 0.17.6, `mypy` 2.4.1 or `pyright` 1.1.414 (Astral's `ty` hit 1.0.0 on 2026-12-01; worth trying later), `pytest` 9.2.0 + `pytest-asyncio` 1.5.0 + `hypothesis`.
- Web: `biome check`, `tsc --noEmit`, `vitest run`, a Playwright smoke test against `vx seed` data.
- Contract check: regenerate `openapi.json` and TS types, and fail on diff.
- Build the `core` image and push it to GHCR. Deploy = `ssh vps 'cd /opt/vx && docker compose pull && docker compose up -d'`.

---

## 9. Phased roadmap

Each phase ends with a demo-able increment. "Acceptance" items are the definition of done.

### Phase 0: Foundations (about 1–2 weeks)
**Deliverables**
- Monorepo skeleton (§10) with uv and pnpm workspaces, Biome, Ruff, a CI pipeline, compose stack, Caddyfile.
- `core` app factory with lifespan, `/health`, DuckDB bootstrap plus SQL migrations (numbered `.sql` files applied at startup and tracked in a `schema_migrations` table), the lake path helpers, the single writer and the bus.
- Contracts: committed `openapi.json`, generated TS client, golden-vector pipeline from `packages/quant`.
- `vx` CLI skeleton (`seed`, `backfill`, `compact`).

**Acceptance**
- `docker compose up` serves the SPA shell at `https://localhost` and `/api/v1/health` returns 200.
- CI is green on lint, types, tests and the contract diff.
- `vx seed` produces fixture partitions, and `SELECT count(*) FROM sdr_trade_events` works through the view.

### Phase 1: MVP, end of day, one pair (EURUSD) (about 3–5 weeks)
**Deliverables**
- SDR EOD ingest plus a historical backfill (target: 2+ years) with raw archive and append-only events.
- Spot history: daily and 1m bars (vendor backfill).
- At-trade analytics with **GK only**: implied vol and greeks per trade (spot via ASOF JOIN at execution time).
- EOD surface (ATM, RR, BF per tenor, per the pricing doc's method) stored in tidy format.
- REST: `/pairs`, `/spot/bars`, `/trades`, `/surface`, `/surface/series`, `/layouts`.
- UI: dockview workspace with **Smile** (ECharts, with SDR scatter), **Term structure** (ECharts), **ATM / 25RR history** (LWC with panes), **Trade tape** (TanStack Table, virtualized). Global **as-of date picker**. Layout save and restore. LWC attribution in place.

**Acceptance**
- Choosing any date in the backfilled history renders all four panels in **< 1 s cold and < 200 ms cached** on the local machine.
- Per-trade IV and delta match `packages/quant` reference outputs to 1e-8 on a 1,000-trade sample. The TS GK port matches the golden vectors to 1e-10.
- Re-running the EOD job for a date is idempotent (same row counts and checksums).
- Reloading the browser restores the layout exactly.
- The tape for date D shows no event with `disseminated_at` after the end of D (test).

### Phase 2: Intraday + live (about 3–5 weeks)
**Deliverables**
- Live spot consumer (ticks to 1s bars, plus rolling tick retention), intraday SDR polling (1–5 min), **5-minute surface snapshots**.
- `/ws/stream` with the topics in §7.4, sequence numbers, snapshot on subscribe, conflation, heartbeats.
- UI: clock store with **Live and Paused** modes, live spot pane, tape inserts, smile and term-structure updates, cross-chart **crosshair and time-range sync**, status bar, reconnect with gap recovery.
- Nightly compaction (hot tables to the lake) and backup to R2. **Deploy to the VPS** behind Access or Tailscale.

**Acceptance**
- A new SDR trade appears in the tape within *poll interval + 10 s* of publication.
- Spot pane latency from server receipt to paint is **≤ 250 ms p95**.
- Killing the network for 60 s triggers automatic reconnect and fills the gap with **no duplicate or missing trades** (test against the DB).
- An 8-hour soak shows flat browser memory (±10 %) and steady `core` RSS.
- Snapshots land every 5 min ± 15 s for 24 h, and compaction moves the day to Parquet with row counts verified.

### Phase 3: Multi-pair, multi-model, 3D (about 4–6 weeks)
**Deliverables**
- Pair universe (5–10 pairs), **watchlist rail**, **⌘K symbol and command palette**, link groups.
- Additional models from the pricing doc (for example Vanna-Volga and SABR) selectable per panel, a model-comparison overlay and a model-diff heatmap.
- **Surface 3D panel** (Plotly gl3d, lazy), **tenor × delta heatmap** (ECharts), **ATM-through-time heatmap** (LWC custom series), **greeks exposure** panel (aggregated buckets).
- `vx rebuild surfaces --model …` for historical multi-model backfill (evaluate Dagster here).

**Acceptance**
- Switching pair updates all linked panels in **< 500 ms** (cached).
- The initial JS stays **≤ 400 KB gz**. The Plotly chunk loads only when a Surface panel opens.
- Every model's snapshot exposes fit diagnostics, and calibration failures surface in the UI without breaking other panels.
- The watchlist keeps ≥ 10 pairs live with main-thread long tasks under 50 ms.

### Phase 4: Replay & scrubbing (about 3–4 weeks)
**Deliverables**
- Timeline scrubber with play, pause, speed and step, plus the **Replay** clock mode and future-masking primitives on LWC charts.
- Chunked preload of frames (5-min intraday, daily over years), optional frame interpolation.
- Client-side **GK greeks worker** for live re-marks between snapshots.
- Deep links (`?asof=`), the keyboard shortcuts in §4.4, and a help overlay.

**Acceptance**
- Scrubbing a full day (288 frames) of the 3D surface sustains **≥ 30 fps** on the target laptop. **If not, swap to R3F** (gate).
- At any as-of, every panel shows the same `asof` badge, and an automated test asserts **no look-ahead** in tape, smile scatter, surface and greeks.
- Pasting a deep link reproduces the exact view (pair, model, layout, as-of).
- Worker greeks for 20 k trades finish in under 50 ms per update.

### Phase 5: Alerts, hardening, polish (about 2–4 weeks)
**Deliverables**
- Alert rules: vol level or change (absolute or z-score), RR sign flip, large SDR trade (notional or vega threshold), trade IV vs surface residual. Cooldowns and dedupe. Delivery over WS toast, browser notification and an optional webhook (email or Telegram).
- Alert history panel. Auth hardening. Uptime check on `/health`. Tested backup restore. Admin page for `ingest_runs`.

**Acceptance**
- An alert fires within **5 s** of the triggering event and does not refire inside its cooldown.
- A restore drill rebuilds a working instance from R2 in under 1 hour.
- Missed SDR polls or feed outages raise a "system" alert within 5 minutes.

---

## 10. Proposed monorepo layout

```
volexplorer/
├── README.md
├── pyproject.toml                 # uv workspace root: [tool.uv.workspace] members = ["apps/core", "packages/quant"]
├── uv.lock
├── package.json                   # pnpm root scripts (dev, build, check)
├── pnpm-workspace.yaml            # packages: ["apps/web", "packages/contracts"]
├── pnpm-lock.yaml
├── biome.json
├── .python-version                # 3.14
├── .nvmrc                         # 26
├── .env.example
├── docs/
│   ├── research/                  # 01..04 research docs (this file is 04)
│   └── adr/                       # 0001-use-duckdb.md, 0002-lwc-not-advanced-charts.md, …
├── apps/
│   ├── core/                      # Python service: API + scheduler + ingest + writer
│   │   ├── pyproject.toml
│   │   ├── src/volexplorer_core/
│   │   │   ├── main.py            # app factory, lifespan (scheduler, feed, pool, writer)
│   │   │   ├── settings.py        # pydantic-settings
│   │   │   ├── api/               # pairs.py trades.py spot.py surface.py greeks.py layouts.py alerts.py admin.py
│   │   │   ├── ws/                # hub.py (topics, conflation, seq), protocol.py
│   │   │   ├── schemas/           # pydantic DTOs (source of OpenAPI)
│   │   │   ├── jobs/              # scheduler.py sdr_poll.py surface_snapshot.py eod_remark.py compaction.py backup.py
│   │   │   ├── ingest/
│   │   │   │   ├── sdr/           # fetch.py parse.py normalize.py (per data-source doc)
│   │   │   │   └── spot/          # feed.py (vendor adapter), bars.py, ringbuffer.py
│   │   │   ├── store/             # db.py (connections, writer), lake.py, views.sql, migrations/0001_init.sql …
│   │   │   ├── analytics/         # orchestration around packages/quant (pool, batching, exposures)
│   │   │   ├── alerts/            # rules.py evaluator.py delivery.py
│   │   │   ├── bus.py
│   │   │   └── cli.py             # Typer: vx serve|seed|backfill|rebuild|compact|backup
│   │   └── tests/
│   └── web/                       # Vite + React SPA
│       ├── index.html
│       ├── vite.config.ts
│       ├── src/
│       │   ├── main.tsx
│       │   ├── app/               # router, providers, QueryClient, theme
│       │   ├── chrome/            # Toolbar, WatchlistRail, Timeline, StatusBar, CommandPalette
│       │   ├── workspace/         # dockview setup, panel registry, layout persistence + migrations
│       │   ├── panels/            # spot-chart/ smile/ term-structure/ surface3d/ heatmap/ vol-timeseries/ trade-tape/ greeks/ trade-detail/
│       │   ├── charts/
│       │   │   ├── lwc/           # chart factory, sync helpers, plugins/ (asof-line, future-mask, heatmap-series, bubbles)
│       │   │   ├── echarts/       # tree-shaken registry, theme
│       │   │   └── plotly/        # lazy surface component
│       │   ├── state/             # clock.ts crosshair.ts workspace.ts watchlist.ts prefs.ts (Zustand)
│       │   ├── data/
│       │   │   ├── api/           # generated types + openapi-fetch client
│       │   │   ├── queries/       # TanStack Query keys/fetchers (chunked)
│       │   │   ├── ws/            # socket.ts topics.ts live-store.ts (ring buffers)
│       │   │   └── arrow.ts
│       │   ├── workers/           # greeks.worker.ts decode.worker.ts
│       │   ├── quant/             # gk.ts (TS port) + parity tests vs golden vectors
│       │   ├── shortcuts/         # tinykeys registry + help overlay
│       │   └── styles/
│       └── tests/                 # vitest unit, e2e/ (playwright)
├── packages/
│   ├── quant/                     # volexplorer_quant: pure pricing/IV/calibration (no I/O), owned by the pricing workstream
│   │   ├── pyproject.toml
│   │   ├── src/volexplorer_quant/
│   │   └── tests/
│   └── contracts/                 # openapi.json snapshot, ws-messages.schema.json, golden/*.json (vectors)
├── notebooks/                     # research; read data/lake read-only
├── infra/
│   ├── compose.yaml
│   ├── compose.prod.yaml
│   ├── docker/core.Dockerfile
│   ├── caddy/Caddyfile
│   └── scripts/                   # deploy.sh backup.sh restore.sh
├── data/                          # .gitignored: volexplorer.duckdb, lake/, raw/
└── .github/workflows/ci.yml
```

---

## 11. Verified versions (2026-12-03)

Pin exact versions in lockfiles and let Renovate propose bumps. A few packages were released in the last 48 hours (Vite 8.4.1, Next 16.5.0, ty 1.0.0); if the first install hits a regression, drop back one patch.

### 11.1 Runtimes & images

| Item | Version | Notes |
|---|---|---|
| Python | **3.14.10** | 3.15.2 exists. 3.14 is chosen for the widest wheel and tool support (Dagster < 3.15). |
| Node.js | **26.x LTS** (26.14.0) | LTS since 2026-10-28. Vite 8 needs ≥ 20.19 / 22.12. |
| pnpm | 12.25.1 | |
| uv | 0.13.12 | |
| Caddy | 2.11.9 (`caddy:2.11`) | |
| DuckDB | 2.0.1 (2.0.0 LTS released 2026-10-21) | |
| TimescaleDB (if needed) | 2.32.2 (`timescale/timescaledb:2.32.2-pg18`) | No pg19 image yet (PostgreSQL 19.0 released 2026-11-19) |
| QuestDB (if needed) | 10.2.0 | |
| ClickHouse (reference) | 26.9 stable | |
| Valkey (if needed) | 9.2.1 | |

### 11.2 Frontend (npm)

| Package | Version | Released | License |
|---|---|---|---|
| react / react-dom | 19.3.1 | 2026-10-14 | MIT |
| vite | 8.4.1 | 2026-12-02 | MIT |
| @vitejs/plugin-react | 6.3.1 | 2026-12-02 | MIT |
| typescript | 7.0.2 | 2026-07-08 | Apache-2.0 |
| @biomejs/biome | 2.6.9 | 2026-11-24 | MIT OR Apache-2.0 |
| lightweight-charts | **5.3.0** | 2026-11-10 | Apache-2.0 |
| echarts | **6.1.0** | 2026-05-19 | Apache-2.0 |
| plotly.js-gl3d-dist-min | **4.3.1** | 2026-11-27 | MIT |
| echarts-gl (fallback) | 2.1.0 | 2026-05-28 | MIT |
| three / @react-three/fiber / @react-three/drei (fallback) | 0.187.0 / 9.8.2 / 10.7.9 | 2026-10 | MIT |
| deck.gl (not chosen) | 9.4.2 | 2026-11-24 | MIT |
| dockview-react (+ dockview, dockview-core) | **8.11.0** | 2026-11-29 | MIT |
| flexlayout-react (runner-up) | 0.11.2 | 2026-11-16 | MIT |
| react-resizable-panels | 4.27.0 | 2026-11-28 | MIT |
| zustand | **5.1.0** | 2026-11-06 | MIT |
| @tanstack/react-query (+ devtools) | **5.108.4** | 2026-11-23 | MIT |
| @tanstack/react-router | 1.170.46 | 2026-10-22 | MIT |
| @tanstack/react-table | 9.3.1 | 2026-10-12 | MIT |
| @tanstack/react-virtual | 3.14.31 | 2026-11-30 | MIT |
| ag-grid-community (optional) | 36.3.0 | 2026-11-04 | MIT |
| partysocket | 1.3.0 | 2026-06-23 | MIT |
| comlink | 4.4.2 | 2024-11-07 (stable, unchanged) | Apache-2.0 |
| apache-arrow | 21.2.0 | 2026-07-21 | Apache-2.0 |
| openapi-typescript / openapi-fetch | 7.13.0 / 0.17.0 | 2026-02-11 | MIT |
| cmdk | 1.1.1 | 2025-03-14 | MIT |
| tinykeys | 4.0.1 | 2026-09-25 | MIT |
| zod | 4.6.7 | 2026-10-12 | MIT |
| tailwindcss (optional) | 4.3.5 | 2026-11-06 | MIT |
| vitest / @playwright/test | 5.1.2 / 1.65.2 | 2026-11 / 2026-12 | MIT / Apache-2.0 |

### 11.3 Backend (PyPI)

| Package | Version | Released | License |
|---|---|---|---|
| fastapi | **0.165.0** | 2026-11-18 | MIT |
| uvicorn[standard] | 0.55.0 | 2026-11-28 | BSD-3 |
| starlette (transitive) | 1.10.0 | 2026-10-24 | BSD-3 |
| pydantic / pydantic-settings | 2.14.4 / 2.16.3 | 2026-11 | MIT |
| duckdb | **2.0.1** | 2026-11-20 | MIT |
| pyarrow | 26.0.1 | 2026-11-03 | Apache-2.0 |
| polars | 2.2.0 | 2026-11-24 | MIT |
| numpy | 2.5.5 | 2026-11-15 | BSD-3 |
| numba | 0.68.1 | 2026-10-27 | BSD |
| QuantLib | 1.44 | 2026-10-13 | BSD-3 |
| scipy | 1.18.1 | 2026-08-21 | BSD-3 |
| apscheduler | **3.11.3** | 2026-06-28 | MIT |
| typer | 0.29.3 | 2026-11-26 | MIT |
| httpx | 0.29.0 | 2026-11-26 | BSD-3 |
| tenacity | 9.2.1 | 2026-10-07 | Apache-2.0 |
| structlog | 26.1.0 | 2026-06-06 | MIT/Apache |
| cachetools | 8.0.5 | 2026-12-01 | MIT |
| ruff | 0.17.6 | 2026-11-19 | MIT |
| mypy / pyright | 2.4.1 / 1.1.414 | 2026-10 / 2026-09 | MIT |
| pytest / pytest-asyncio / hypothesis | 9.2.0 / 1.5.0 / 6.170.27 | 2026-10/11 | MIT / Apache / MPL-2.0 |
| prefect / dagster (not chosen now) | 3.9.6 / 1.13.31 | 2026-11 | Apache-2.0 |
| litestar (alternative) | 2.25.0 | 2026-10-18 | MIT |

---

## 12. Risks and open questions

**Risks**
1. **Spot data licensing** may forbid storing ticks long-term or showing them to anyone but you. This dictates auth, retention and hosting (§8.2).
2. **DuckDB 2.0 is a young major** (Oct 2026). Mitigation: the Parquet lake is the source of truth and the DB file can be rebuilt. 1.5.x is supported to Mar 2027 as a fallback.
3. **Single-process constraint.** Starting a second Uvicorn worker would break writes. Enforce `--workers 1` in the CLI and image, and fail fast if the DB lock is taken.
4. **Plotly scrubbing performance** is unproven at 30+ fps with interpolation. There is an explicit gate and fallback (R3F) in Phase 4.
5. **SDR semantics** (anonymized, capped notionals, packages, corrections) limit "book" greeks to an approximation. The UI must label it.

**Open questions (need answers before Phase 1–2)**
1. Which **spot vendor** (tick vs 1s granularity, history depth, licence terms), and how many **pairs** at launch?
2. Is the app strictly **private/single-user**, or will it ever be public or multi-user? This affects auth, per-user layouts and alerts, and data licensing. Advanced Charts stays off the table either way unless a company with a public product is involved.
3. **Surface method and cadence:** are surfaces built purely from SDR trades (sparse intraday) or anchored on an external vol source? Is 5 min the right snapshot interval for every pair? (Pricing doc.)
4. **Rates and forward points source** for GK and forwards, at what frequency? (Data-source doc.)
5. **Raw tick retention:** 30, 90 days, or forever for the main pair? This drives disk from about 10 GB/yr to about 30 GB/yr.
6. **Which models persist intraday** versus on demand (cost of 3 models × 5-min × N pairs)?
7. **Open-book approximation** rule for SDR exposures (expiry only? decay heuristics?) for the greeks panel.
8. **Hosting budget and region** (latency to the vendor feed), and is Cloudflare Access or Tailscale acceptable for access?

---

## 13. Sources

- Lightweight Charts: [GitHub repo & license](https://github.com/tradingview/lightweight-charts) · [Docs 5.3](https://tradingview.github.io/lightweight-charts/docs) · [Release notes](https://tradingview.github.io/lightweight-charts/docs/release-notes) · [Chart types](https://tradingview.github.io/lightweight-charts/docs/chart-types) · [Panes](https://tradingview.github.io/lightweight-charts/docs/panes) · [Plugins intro](https://tradingview.github.io/lightweight-charts/docs/plugins/intro) · [NOTICE](https://raw.githubusercontent.com/tradingview/lightweight-charts/master/NOTICE) · `typings.d.ts` in the 5.3.0 npm tarball (`attributionLogo`, pane and crosshair APIs, `UTCTimestamp` in seconds)
- Advanced Charts licensing: [Free charting libraries comparison & FAQ](https://www.tradingview.com/free-charting-libraries/) · [Advanced Charts docs: introduction](https://www.tradingview.com/charting-library-docs/latest/introduction/) · [Advanced Charts FAQ](https://www.tradingview.com/charting-library-docs/latest/getting_started/Frequently-Asked-Questions/)
- Plotly: [Releases (4.x)](https://github.com/plotly/plotly.js/releases) · [Animations: only scatter traces transition smoothly](https://plotly.com/javascript/animations/)
- ECharts: [ECharts 6 features](https://echarts.apache.org/handbook/en/basics/release-note/v6-feature) · [Changelog](https://echarts.apache.org/changelog.html)
- dockview: [dockview.dev](https://dockview.dev/) · `dockview-core` 8.11.0 typings (`toJSON`/`fromJSON`, `addFloatingGroup`, `addPopoutGroup`)
- FlexLayout: [caplin/FlexLayout](https://github.com/caplin/FlexLayout) · react-mosaic: [nomcopter/react-mosaic](https://github.com/nomcopter/react-mosaic)
- Vite 8: [Announcing Vite 8](https://vite.dev/blog/announcing-vite8) · [Migration guide](https://vite.dev/guide/migration.html)
- DuckDB: [Announcing DuckDB 2.0.0 LTS](https://duckdb.org/2026/10/21/announcing-duckdb-200) · [Concurrency (2.0 docs)](https://duckdb.org/docs/2.0/connect/concurrency.html)
- TimescaleDB editions/licensing: [Tiger Data: TimescaleDB editions](https://www.tigerdata.com/docs/about/latest/timescaledb-editions) · [Timescale License](https://www.tigerdata.com/legal/licenses)
- QuestDB: [QuestDB 10.0 release](https://questdb.com/blog/questdb-10-release/) · [Release notes](https://questdb.com/release-notes)
- FastAPI: `fastapi` 0.165.0 wheel (`fastapi/sse.py` EventSourceResponse; `ORJSONResponse` deprecation notice) · [Release notes](https://fastapi.tiangolo.com/release-notes/)
- Hosting/pricing: [Hetzner price adjustment coverage (heise)](https://heise.de/-11333037) · [Tom's Hardware on Hetzner increases](https://www.tomshardware.com/tech-industry/hetzner-to-raise-prices-by-up-to-37-percent-from-april-1) · [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/) · [Cloudflare Zero Trust plans](https://www.cloudflare.com/plans/sase-zero-trust.md)
- Versions: npm registry (`registry.npmjs.org/<pkg>`), PyPI JSON API (`pypi.org/pypi/<pkg>/json`), GitHub Releases API, Docker Hub tags, [endoflife.date](https://endoflife.date) (Python, Node.js, PostgreSQL), all queried 2026-12-03. Bundle sizes were measured by gzip -9 of the published minified files.
