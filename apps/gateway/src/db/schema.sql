PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  sector TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL,
  assignee TEXT NOT NULL,
  notes TEXT NOT NULL,
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  sla_age_minutes INTEGER NOT NULL,
  impacted_population INTEGER NOT NULL,
  media_asset_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  field_timestamps_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_incidents_version ON incidents(version);
CREATE INDEX IF NOT EXISTS idx_incidents_sector_severity ON incidents(sector, severity);

CREATE TABLE IF NOT EXISTS incident_steps (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  step_order INTEGER NOT NULL,
  title TEXT NOT NULL,
  instructions TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_incident_steps_incident_order
  ON incident_steps(incident_id, step_order);

CREATE TABLE IF NOT EXISTS applied_mutations (
  idempotency_key TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  causal_seq INTEGER NOT NULL,
  incident_id TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_applied_mutations_client_seq
  ON applied_mutations(client_id, causal_seq);

CREATE TABLE IF NOT EXISTS telemetry_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  client_tier TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  fsm_state TEXT NOT NULL,
  p_degrade REAL NOT NULL,
  rtt_ms REAL NOT NULL,
  jitter_ms REAL NOT NULL,
  throughput_kbps REAL NOT NULL,
  compute_locus TEXT NOT NULL,
  compute_ms REAL NOT NULL,
  sync_mode TEXT NOT NULL,
  sync_interval_ms INTEGER NOT NULL,
  media_tier TEXT NOT NULL,
  prefetch_used_bytes INTEGER NOT NULL,
  wal_depth INTEGER NOT NULL,
  dlq_depth INTEGER NOT NULL,
  bytes_tx INTEGER NOT NULL,
  bytes_rx INTEGER NOT NULL,
  raw_bytes_before_opt INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_run_tier_ts
  ON telemetry_events(run_id, client_tier, ts_ms);

CREATE TABLE IF NOT EXISTS benchmark_runs (
  run_id TEXT PRIMARY KEY,
  scenario TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER NOT NULL,
  summary_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_benchmark_runs_started
  ON benchmark_runs(started_at DESC);
