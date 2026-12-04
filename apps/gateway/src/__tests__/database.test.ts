import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayDatabase } from '../db/database.js';
import { buildSeedDataset, SEED_INCIDENT_COUNT } from '../db/seedData.js';
import { appendJsonlRecords, readJsonlRecords } from '../db/jsonl.js';
import {
  generateTieredAssets,
  getAssetFilePath,
  type TextOnlyAssetPayload,
} from '../assets/generateAssets.js';
import type { BenchmarkScenarioResult, TelemetrySnapshot } from '@webpulse/shared';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Gateway SQLite Data Layer (WP 1B)', () => {
  it('seeds 72 incidents and 216 triage steps deterministically in SQLite', () => {
    const db = new GatewayDatabase(':memory:');
    try {
      const { incidents, steps } = buildSeedDataset();
      db.insertSeedData(incidents, steps);

      expect(db.countIncidents()).toBe(SEED_INCIDENT_COUNT);
      expect(db.getMaxIncidentVersion()).toBe(1);

      const full = db.listIncidentsFull();
      expect(full).toHaveLength(SEED_INCIDENT_COUNT);
      expect(full[0]?.steps).toHaveLength(3);

      const compact = db.listIncidentsCompact();
      expect(compact).toHaveLength(SEED_INCIDENT_COUNT);
      expect('notes' in compact[0]!).toBe(false);

      const deltaEmpty = db.listIncidentsCompact(1);
      expect(deltaEmpty).toHaveLength(0);

      const single = db.getIncidentById('inc-001');
      expect(single?.id).toBe('inc-001');
      expect(single?.steps).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  it('persists idempotent mutation results, telemetry batches, and benchmark runs', () => {
    const db = new GatewayDatabase(':memory:');
    try {
      const { incidents, steps } = buildSeedDataset();
      db.insertSeedData(incidents, steps);

      db.recordAppliedMutation(
        'idem-key-001',
        'client-pred-1',
        1,
        'inc-001',
        {
          idempotencyKey: 'idem-key-001',
          causalSeq: 1,
          status: 'applied',
          httpStatus: 200,
          newVersion: 2,
        },
        10_000,
      );

      const cached = db.getAppliedMutation('idem-key-001');
      expect(cached?.status).toBe('applied');
      expect(cached?.newVersion).toBe(2);

      const tel: TelemetrySnapshot = {
        runId: 'run-test-1',
        clientTier: 'predictive',
        tsMs: 1200,
        fsmState: 'DEGRADING_WARNING',
        pDegrade: 0.72,
        rttMs: 210,
        jitterMs: 42,
        throughputKbps: 380,
        computeLocus: 'local-edge',
        computeMs: 4.2,
        syncMode: 'throttled',
        syncIntervalMs: 10000,
        mediaTier: 'thumbnail',
        prefetchUsedBytes: 98304,
        walDepth: 3,
        dlqDepth: 0,
        bytesTx: 4096,
        bytesRx: 18432,
        rawBytesBeforeOpt: 65536,
      };
      db.insertTelemetryBatch([tel]);
      const loadedTel = db.listTelemetryEvents('run-test-1', 'predictive');
      expect(loadedTel).toHaveLength(1);
      expect(loadedTel[0]?.fsmState).toBe('DEGRADING_WARNING');
      expect(loadedTel[0]?.computeLocus).toBe('local-edge');

      const bench: BenchmarkScenarioResult = {
        scenarioId: 'tunnel_fade_15s',
        startedAt: 1000,
        completedAt: 50000,
        tiers: {
          naive: {
            clientTier: 'naive',
            workflowCompletionPct: 40,
            actionLatencyP50Ms: 900,
            actionLatencyP95Ms: 8500,
            computeLatencyP95Ms: 8200,
            totalWireBytes: 4_200_000,
            bytesSavedPct: 0,
            mutationsSubmitted: 10,
            mutationsApplied: 4,
            mutationLossPct: 60,
            duplicateMutationPct: 0,
            dlqIsolatedCount: 0,
            fsmTransitions: 0,
            warningLeadTimeMs: null,
            offlineReloadPassed: false,
          },
          reactive: {
            clientTier: 'reactive',
            workflowCompletionPct: 70,
            actionLatencyP50Ms: 320,
            actionLatencyP95Ms: 3400,
            computeLatencyP95Ms: 3100,
            totalWireBytes: 2_800_000,
            bytesSavedPct: 33.3,
            mutationsSubmitted: 10,
            mutationsApplied: 10,
            mutationLossPct: 0,
            duplicateMutationPct: 0,
            dlqIsolatedCount: 0,
            fsmTransitions: 0,
            warningLeadTimeMs: null,
            offlineReloadPassed: true,
          },
          predictive: {
            clientTier: 'predictive',
            workflowCompletionPct: 100,
            actionLatencyP50Ms: 12,
            actionLatencyP95Ms: 24,
            computeLatencyP95Ms: 8,
            totalWireBytes: 980_000,
            bytesSavedPct: 76.7,
            mutationsSubmitted: 10,
            mutationsApplied: 10,
            mutationLossPct: 0,
            duplicateMutationPct: 0,
            dlqIsolatedCount: 0,
            fsmTransitions: 4,
            warningLeadTimeMs: 7800,
            offlineReloadPassed: true,
          },
        },
      };

      db.saveBenchmarkRun('bench-run-1', bench);
      const runs = db.listBenchmarkRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.result.tiers.predictive.workflowCompletionPct).toBe(100);
    } finally {
      db.close();
    }
  });

  it('appends and reads back JSONL run artifacts cleanly', () => {
    const dir = makeTempDir('webpulse-jsonl-');
    appendJsonlRecords(
      'run/alpha:1',
      [
        { kind: 'telemetry', recordedAt: 100, payload: { pDegrade: 0.61 } },
        { kind: 'fsm_transition', recordedAt: 200, payload: { to: 'DEGRADING_WARNING' } },
      ],
      dir,
    );

    const rows = readJsonlRecords('run/alpha:1', dir);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.kind).toBe('telemetry');
    expect(rows[1]?.kind).toBe('fsm_transition');
  });

  it('generates valid PNG and JSON tiered assets with high > 30x thumbnail size ratio', () => {
    const assetsDir = makeTempDir('webpulse-assets-');
    const reports = generateTieredAssets(assetsDir, true);

    expect(reports).toHaveLength(12);
    for (const report of reports) {
      expect(report.highToThumbRatio).toBeGreaterThan(30);
      expect(report.sizes.high).toBeGreaterThan(500_000);
      expect(report.sizes.medium).toBeGreaterThan(80_000);
      expect(report.sizes.medium).toBeLessThan(report.sizes.high);
      expect(report.sizes.thumbnail).toBeLessThan(40_000);
      expect(report.sizes['text-only']).toBeLessThan(600);

      // Verify genuine PNG magic header on high, medium, thumbnail
      for (const tier of ['high', 'medium', 'thumbnail'] as const) {
        const buf = fs.readFileSync(getAssetFilePath(assetsDir, report.assetId, tier));
        expect(buf.subarray(0, 4).toString('hex')).toBe('89504e47');
      }

      // Verify text-only JSON structure
      const textMeta = JSON.parse(
        fs.readFileSync(getAssetFilePath(assetsDir, report.assetId, 'text-only'), 'utf8'),
      ) as TextOnlyAssetPayload;
      expect(textMeta.assetId).toBe(report.assetId);
      expect(textMeta.dominantColor.startsWith('#')).toBe(true);
    }
  });
});
