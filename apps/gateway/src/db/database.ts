import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type {
  BenchmarkScenarioResult,
  ClientTier,
  ComputeLocus,
  FsmState,
  Incident,
  IncidentCompact,
  IncidentSector,
  IncidentSeverity,
  IncidentStatus,
  IncidentStep,
  MediaTier,
  MutationItemResult,
  SyncMode,
  TelemetrySnapshot,
} from '@webpulse/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

export const DEFAULT_DB_PATH = path.resolve(__dirname, '../../data/webpulse.sqlite');

interface IncidentRow {
  id: string;
  title: string;
  sector: string;
  severity: string;
  status: string;
  assignee: string;
  notes: string;
  latitude: number;
  longitude: number;
  sla_age_minutes: number;
  impacted_population: number;
  media_asset_id: string;
  version: number;
  field_timestamps_json: string;
  updated_at: number;
}

interface IncidentStepRow {
  id: string;
  incident_id: string;
  step_order: number;
  title: string;
  instructions: string;
  completed: number;
  updated_at: number;
}

interface AppliedMutationRow {
  idempotency_key: string;
  client_id: string;
  causal_seq: number;
  incident_id: string;
  status: string;
  result_json: string;
  applied_at: number;
}

interface TelemetryRow {
  run_id: string;
  client_tier: string;
  ts_ms: number;
  fsm_state: string;
  p_degrade: number;
  rtt_ms: number;
  jitter_ms: number;
  throughput_kbps: number;
  compute_locus: string;
  compute_ms: number;
  sync_mode: string;
  sync_interval_ms: number;
  media_tier: string;
  prefetch_used_bytes: number;
  wal_depth: number;
  dlq_depth: number;
  bytes_tx: number;
  bytes_rx: number;
  raw_bytes_before_opt: number;
}

interface BenchmarkRunRow {
  run_id: string;
  scenario: string;
  started_at: number;
  completed_at: number;
  summary_json: string;
}

function mapStepRow(row: IncidentStepRow): IncidentStep {
  return {
    id: row.id,
    incidentId: row.incident_id,
    stepOrder: row.step_order,
    title: row.title,
    instructions: row.instructions,
    completed: row.completed === 1,
    updatedAt: row.updated_at,
  };
}

function mapIncidentRow(row: IncidentRow, steps?: IncidentStep[]): Incident {
  return {
    id: row.id,
    title: row.title,
    sector: row.sector as IncidentSector,
    severity: row.severity as IncidentSeverity,
    status: row.status as IncidentStatus,
    assignee: row.assignee,
    notes: row.notes,
    latitude: row.latitude,
    longitude: row.longitude,
    slaAgeMinutes: row.sla_age_minutes,
    impactedPopulation: row.impacted_population,
    mediaAssetId: row.media_asset_id,
    version: row.version,
    fieldTimestamps: JSON.parse(row.field_timestamps_json) as Record<string, number>,
    updatedAt: row.updated_at,
    ...(steps ? { steps } : {}),
  };
}

function mapCompactRow(row: IncidentRow): IncidentCompact {
  return {
    id: row.id,
    title: row.title,
    sector: row.sector as IncidentSector,
    severity: row.severity as IncidentSeverity,
    status: row.status as IncidentStatus,
    assignee: row.assignee,
    slaAgeMinutes: row.sla_age_minutes,
    impactedPopulation: row.impacted_population,
    mediaAssetId: row.media_asset_id,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

export class GatewayDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath: string = DEFAULT_DB_PATH) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  public initSchema(): void {
    const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
    this.db.exec(schemaSql);
  }

  public transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public clearAllTables(): void {
    this.transaction(() => {
      this.db.exec('DELETE FROM incident_steps');
      this.db.exec('DELETE FROM incidents');
      this.db.exec('DELETE FROM applied_mutations');
      this.db.exec('DELETE FROM telemetry_events');
      this.db.exec('DELETE FROM benchmark_runs');
    });
  }

  public insertSeedData(incidents: readonly Incident[], steps: readonly IncidentStep[]): void {
    const insertIncident = this.db.prepare(`
      INSERT INTO incidents (
        id, title, sector, severity, status, assignee, notes,
        latitude, longitude, sla_age_minutes, impacted_population,
        media_asset_id, version, field_timestamps_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertStep = this.db.prepare(`
      INSERT INTO incident_steps (
        id, incident_id, step_order, title, instructions, completed, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    this.transaction(() => {
      for (const inc of incidents) {
        insertIncident.run(
          inc.id,
          inc.title,
          inc.sector,
          inc.severity,
          inc.status,
          inc.assignee,
          inc.notes,
          inc.latitude,
          inc.longitude,
          inc.slaAgeMinutes,
          inc.impactedPopulation,
          inc.mediaAssetId,
          inc.version,
          JSON.stringify(inc.fieldTimestamps),
          inc.updatedAt,
        );
      }

      for (const step of steps) {
        insertStep.run(
          step.id,
          step.incidentId,
          step.stepOrder,
          step.title,
          step.instructions,
          step.completed ? 1 : 0,
          step.updatedAt,
        );
      }
    });
  }

  public countIncidents(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM incidents').get() as { count: number };
    return row.count;
  }

  public getMaxIncidentVersion(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(version), 0) AS maxVersion FROM incidents').get() as {
      maxVersion: number;
    };
    return row.maxVersion;
  }

  public listIncidentsFull(sinceVersion?: number, includeSteps = true): Incident[] {
    const rows = (
      sinceVersion !== undefined
        ? this.db
            .prepare('SELECT * FROM incidents WHERE version > ? ORDER BY id ASC')
            .all(sinceVersion)
        : this.db.prepare('SELECT * FROM incidents ORDER BY id ASC').all()
    ) as unknown as IncidentRow[];

    if (!includeSteps || rows.length === 0) {
      return rows.map((r) => mapIncidentRow(r));
    }

    const stepRows = this.db
      .prepare('SELECT * FROM incident_steps ORDER BY incident_id ASC, step_order ASC')
      .all() as unknown as IncidentStepRow[];

    const stepsByIncident = new Map<string, IncidentStep[]>();
    for (const s of stepRows) {
      const list = stepsByIncident.get(s.incident_id) ?? [];
      list.push(mapStepRow(s));
      stepsByIncident.set(s.incident_id, list);
    }

    return rows.map((r) => mapIncidentRow(r, stepsByIncident.get(r.id) ?? []));
  }

  public listIncidentsCompact(sinceVersion?: number): IncidentCompact[] {
    const rows = (
      sinceVersion !== undefined
        ? this.db
            .prepare('SELECT * FROM incidents WHERE version > ? ORDER BY id ASC')
            .all(sinceVersion)
        : this.db.prepare('SELECT * FROM incidents ORDER BY id ASC').all()
    ) as unknown as IncidentRow[];

    return rows.map(mapCompactRow);
  }

  public getIncidentById(id: string): Incident | null {
    const row = this.db.prepare('SELECT * FROM incidents WHERE id = ?').get(id) as
      | IncidentRow
      | undefined;
    if (!row) {
      return null;
    }
    const stepRows = this.db
      .prepare('SELECT * FROM incident_steps WHERE incident_id = ? ORDER BY step_order ASC')
      .all(id) as unknown as IncidentStepRow[];
    return mapIncidentRow(row, stepRows.map(mapStepRow));
  }

  public getAppliedMutation(idempotencyKey: string): MutationItemResult | null {
    const row = this.db
      .prepare('SELECT * FROM applied_mutations WHERE idempotency_key = ?')
      .get(idempotencyKey) as AppliedMutationRow | undefined;
    if (!row) {
      return null;
    }
    return JSON.parse(row.result_json) as MutationItemResult;
  }

  public recordAppliedMutation(
    idempotencyKey: string,
    clientId: string,
    causalSeq: number,
    incidentId: string,
    result: MutationItemResult,
    appliedAt: number,
  ): void {
    this.db
      .prepare(`
        INSERT OR IGNORE INTO applied_mutations (
          idempotency_key, client_id, causal_seq, incident_id, status, result_json, applied_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        idempotencyKey,
        clientId,
        causalSeq,
        incidentId,
        result.status,
        JSON.stringify(result),
        appliedAt,
      );
  }

  public updateIncident(incident: Incident): void {
    this.db
      .prepare(`
        UPDATE incidents
        SET title = ?,
            severity = ?,
            status = ?,
            assignee = ?,
            notes = ?,
            version = ?,
            field_timestamps_json = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        incident.title,
        incident.severity,
        incident.status,
        incident.assignee,
        incident.notes,
        incident.version,
        JSON.stringify(incident.fieldTimestamps),
        incident.updatedAt,
        incident.id,
      );
  }

  public updateIncidentStep(
    incidentId: string,
    stepId: string,
    completed: boolean,
    updatedAt: number,
  ): boolean {
    const res = this.db
      .prepare(`
        UPDATE incident_steps
        SET completed = ?, updated_at = ?
        WHERE id = ? AND incident_id = ?
      `)
      .run(completed ? 1 : 0, updatedAt, stepId, incidentId);
    return Number(res.changes) > 0;
  }

  public insertTelemetryBatch(events: readonly TelemetrySnapshot[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO telemetry_events (
        run_id, client_tier, ts_ms, fsm_state, p_degrade,
        rtt_ms, jitter_ms, throughput_kbps, compute_locus, compute_ms,
        sync_mode, sync_interval_ms, media_tier, prefetch_used_bytes,
        wal_depth, dlq_depth, bytes_tx, bytes_rx, raw_bytes_before_opt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.transaction(() => {
      for (const e of events) {
        stmt.run(
          e.runId,
          e.clientTier,
          e.tsMs,
          e.fsmState,
          e.pDegrade,
          e.rttMs,
          e.jitterMs,
          e.throughputKbps,
          e.computeLocus,
          e.computeMs,
          e.syncMode,
          e.syncIntervalMs,
          e.mediaTier,
          e.prefetchUsedBytes,
          e.walDepth,
          e.dlqDepth,
          e.bytesTx,
          e.bytesRx,
          e.rawBytesBeforeOpt,
        );
      }
    });
  }

  public listTelemetryEvents(runId: string, clientTier?: ClientTier): TelemetrySnapshot[] {
    const rows = (
      clientTier
        ? this.db
            .prepare(
              'SELECT * FROM telemetry_events WHERE run_id = ? AND client_tier = ? ORDER BY ts_ms ASC',
            )
            .all(runId, clientTier)
        : this.db
            .prepare('SELECT * FROM telemetry_events WHERE run_id = ? ORDER BY ts_ms ASC')
            .all(runId)
    ) as unknown as TelemetryRow[];

    return rows.map((r) => ({
      runId: r.run_id,
      clientTier: r.client_tier as ClientTier,
      tsMs: r.ts_ms,
      fsmState: r.fsm_state as FsmState,
      pDegrade: r.p_degrade,
      rttMs: r.rtt_ms,
      jitterMs: r.jitter_ms,
      throughputKbps: r.throughput_kbps,
      computeLocus: r.compute_locus as ComputeLocus,
      computeMs: r.compute_ms,
      syncMode: r.sync_mode as SyncMode,
      syncIntervalMs: r.sync_interval_ms,
      mediaTier: r.media_tier as MediaTier,
      prefetchUsedBytes: r.prefetch_used_bytes,
      walDepth: r.wal_depth,
      dlqDepth: r.dlq_depth,
      bytesTx: r.bytes_tx,
      bytesRx: r.bytes_rx,
      rawBytesBeforeOpt: r.raw_bytes_before_opt,
    }));
  }

  public saveBenchmarkRun(runId: string, result: BenchmarkScenarioResult): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO benchmark_runs (run_id, scenario, started_at, completed_at, summary_json)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(
        runId,
        result.scenarioId,
        result.startedAt,
        result.completedAt,
        JSON.stringify(result),
      );
  }

  public listBenchmarkRuns(limit = 25): Array<{ runId: string; result: BenchmarkScenarioResult }> {
    const rows = this.db
      .prepare('SELECT * FROM benchmark_runs ORDER BY started_at DESC LIMIT ?')
      .all(limit) as unknown as BenchmarkRunRow[];

    return rows.map((r) => ({
      runId: r.run_id,
      result: JSON.parse(r.summary_json) as BenchmarkScenarioResult,
    }));
  }

  public close(): void {
    this.db.close();
  }
}
