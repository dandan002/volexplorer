-- volexplorer schema (plan §7). All times UTC. Vols are decimals (0.072 = 7.2%).

create table public.allowed_users (
  email text primary key,
  added_at timestamptz not null default now()
);

-- raw provenance: one row per DTCC file (the zip itself lives in Storage)
create table public.sdr_files (
  file_name text primary key,
  kind text not null check (kind in ('slice', 'eod')),
  day date not null,
  n int,
  etag text,
  sha256 text,
  bytes int,
  row_count int,
  option_rows int,
  storage_path text,
  last_modified timestamptz,
  fetched_at timestamptz not null default now()
);
create index sdr_files_kind_day on public.sdr_files (kind, day, n);

-- one row per disseminated option record (key columns only)
create table public.sdr_events (
  dissemination_id text primary key,
  original_id text,
  root_id text not null,
  action text not null,
  event_type text,
  event_ts timestamptz,
  exec_ts timestamptz,
  dissem_ts timestamptz,
  file_name text references public.sdr_files (file_name),
  file_row int,
  product text,
  pair text,
  row_sha256 text,
  first_seen timestamptz not null default now()
);
create index sdr_events_root on public.sdr_events (root_id);
create index sdr_events_pair_exec on public.sdr_events (pair, exec_ts);

-- normalized option prints, keyed by the root (NEWT) id; terms come from the latest correction
create table public.option_prints (
  dissemination_id text primary key,
  terms_id text not null,
  pair text not null,
  base text not null,
  quote text not null,
  product text not null,
  is_call boolean not null,
  alt_is_call boolean,
  strike double precision not null,
  expiry_date date not null,
  delivery_date date,
  exec_ts timestamptz not null,
  dissem_ts timestamptz,
  base_amounts double precision[] not null default '{}',
  quote_amounts double precision[] not null default '{}',
  notional_base double precision,
  capped boolean not null default false,
  premium double precision,
  premium_ccy text,
  package_flag boolean,
  package_key text,
  platform text,
  cleared text,
  flags int not null default 0,
  lifecycle text not null default 'LIVE',
  -- pricing (plan §4.2 step 6)
  priced_at timestamptz,
  spot double precision,
  spot_src text,
  spot_gap real,
  fwd double precision,
  rd real,
  rf real,
  expiry_ts timestamptz,
  tau double precision,
  tau_d real,
  notional_usd double precision,
  iv real,
  iv_alt real,
  iv_code text,
  iv_err real,
  iv_spread real,
  xc real,
  eligible boolean,
  reason text,
  -- filter outcome
  surf_vol real,
  innovation_z real,
  applied boolean,
  used_alt boolean,
  filter_kind text,
  status text not null default 'provisional' check (status in ('provisional', 'final')),
  eod_confirmed boolean not null default false,
  updated_at timestamptz not null default now()
);
create index option_prints_pair_exec on public.option_prints (pair, exec_ts);
create index option_prints_pair_expiry on public.option_prints (pair, expiry_date);
create index option_prints_unpriced on public.option_prints (pair, exec_ts) where priced_at is null;

create table public.spot_ticks (
  pair text not null,
  ts timestamptz not null,
  bid double precision not null,
  ask double precision not null,
  src text not null,
  primary key (pair, ts)
);

create table public.spot_1m (
  pair text not null,
  ts timestamptz not null,
  o double precision not null,
  h double precision not null,
  l double precision not null,
  c double precision not null,
  spread real,
  src text not null,
  primary key (pair, ts)
);

-- New York 17:00 close-to-close daily bars, for long history charts
create table public.spot_daily (
  pair text not null,
  d date not null,
  o double precision not null,
  h double precision not null,
  l double precision not null,
  c double precision not null,
  src text not null,
  primary key (pair, d)
);

create table public.rates_daily (
  ccy text not null,
  d date not null,
  rate double precision not null,
  src text not null,
  primary key (ccy, d)
);

-- filter state: 'intraday' (settled through t) and 'daily' (the EOD model's latest day)
create table public.kf_state (
  pair text not null,
  kind text not null check (kind in ('intraday', 'daily')),
  t timestamptz not null,
  x double precision[] not null,
  p double precision[] not null,
  meta jsonb not null,
  model_version text not null,
  updated_at timestamptz not null default now(),
  primary key (pair, kind)
);

-- the EOD model's filtered state per trade date (anchor for windowed re-smoothing)
create table public.kf_daily (
  pair text not null,
  d date not null,
  t timestamptz not null,
  x double precision[] not null,
  p real[] not null,
  meta jsonb not null,
  n_applied int not null,
  n_gated int not null,
  model_version text not null,
  primary key (pair, d)
);

create table public.surface_snapshots (
  pair text not null,
  ts timestamptz not null,
  kind text not null check (kind in ('intraday', 'eod_filtered', 'eod_smoothed')),
  settled boolean not null default true,
  x real[] not null,
  sd real[] not null,
  stale boolean[] not null,
  arb_flags int not null default 0,
  spot double precision,
  n_applied int,
  model_version text not null,
  created_at timestamptz not null default now(),
  primary key (pair, ts, kind)
);
create index surface_snapshots_recent on public.surface_snapshots (pair, kind, ts desc);

-- one row per print the filter saw (applied or gated); x/sd are the state after it
create table public.kf_events (
  pair text not null,
  exec_ts timestamptz not null,
  dissemination_id text not null,
  settled boolean not null,
  kind text not null,
  applied boolean not null,
  z real,
  h real,
  obs real,
  xc real,
  tau real,
  tenor smallint,
  used_alt boolean,
  x real[],
  sd real[],
  primary key (pair, exec_ts, dissemination_id)
);

create table public.ingest_runs (
  id bigserial primary key,
  job text not null,
  started timestamptz not null default now(),
  finished timestamptz,
  ok boolean,
  stats jsonb,
  error text
);
create index ingest_runs_job on public.ingest_runs (job, started desc);

-- small key/value store for job cursors (next slice number per day, EOD done markers)
create table public.job_cursors (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
