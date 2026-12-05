import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  HEADERS,
  runTriageCompute,
  type BatchSyncResponse,
  type ComputeQuery,
  type ComputeResult,
  type Incident,
  type MutationEnvelope,
  type NextStepBundle,
} from '@webpulse/shared';
import { buildGatewayApp } from '../app.js';
import { DEFAULT_ASSETS_DIR } from '../assets/generateAssets.js';
import { readJsonlRecords } from '../db/jsonl.js';

let app: FastifyInstance;
let baseUrl: string;
let tempRunsDir: string;

beforeAll(async () => {
  tempRunsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webpulse-gw-runs-'));
  const built = await buildGatewayApp({
    dbPath: ':memory:',
    assetsDir: DEFAULT_ASSETS_DIR,
    runsDir: tempRunsDir,
    logger: false,
  });
  app = built.app;
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  baseUrl = address;
});

afterAll(async () => {
  await app.close();
  fs.rmSync(tempRunsDir, { recursive: true, force: true });
});

describe('Adaptive HTTP & WebSocket Sync Gateway (WP 1C)', () => {
  it('serves tiered media (high/medium/thumbnail/text-only) with ETag 304 and real size savings', async () => {
    const highRes = await app.inject({
      method: 'GET',
      url: '/api/media/asset-001',
      headers: { [HEADERS.MEDIA_TIER]: 'high' },
    });
    expect(highRes.statusCode).toBe(200);
    expect(highRes.headers['content-type']).toBe('image/png');
    const highBytes = Number(highRes.headers[HEADERS.ASSET_BYTES]);

    const thumbRes = await app.inject({
      method: 'GET',
      url: '/api/media/asset-001',
      headers: { [HEADERS.MEDIA_TIER]: 'thumbnail' },
    });
    expect(thumbRes.statusCode).toBe(200);
    const thumbBytes = Number(thumbRes.headers[HEADERS.ASSET_BYTES]);
    expect(highBytes / thumbBytes).toBeGreaterThan(30);

    const notModRes = await app.inject({
      method: 'GET',
      url: '/api/media/asset-001',
      headers: {
        [HEADERS.MEDIA_TIER]: 'thumbnail',
        'if-none-match': String(thumbRes.headers.etag),
      },
    });
    expect(notModRes.statusCode).toBe(304);

    const textRes = await app.inject({
      method: 'GET',
      url: '/api/media/asset-001?tier=text-only',
    });
    expect(textRes.statusCode).toBe(200);
    expect(textRes.headers['content-type']).toContain('application/json');
    expect(JSON.parse(textRes.body).assetId).toBe('asset-001');
  });

  it('reduces payload size >60% via compact/delta projections + gzip compression and supports 304', async () => {
    const fullRes = await app.inject({
      method: 'GET',
      url: '/api/incidents',
      headers: { [HEADERS.PROJECTION]: 'full' },
    });
    expect(fullRes.statusCode).toBe(200);
    const fullRawLen = Buffer.byteLength(fullRes.body, 'utf8');

    const compactRes = await app.inject({
      method: 'GET',
      url: '/api/incidents',
      headers: {
        [HEADERS.PROJECTION]: 'compact',
        'accept-encoding': 'gzip',
      },
    });
    expect(compactRes.statusCode).toBe(200);
    expect(compactRes.headers['content-encoding']).toBe('gzip');
    const compactWireLen = compactRes.rawPayload.length;
    const savingsPct = ((fullRawLen - compactWireLen) / fullRawLen) * 100;
    expect(savingsPct).toBeGreaterThan(80);

    const decompressed = JSON.parse(zlib.gunzipSync(compactRes.rawPayload).toString('utf8'));
    expect(decompressed.count).toBe(72);

    // Delta with sinceVersion=1 when nothing modified yet -> 0 items (>95% smaller than full)
    const deltaRes = await app.inject({
      method: 'GET',
      url: '/api/incidents?sinceVersion=1',
      headers: { [HEADERS.PROJECTION]: 'delta' },
    });
    expect(deltaRes.statusCode).toBe(200);
    const deltaRawLen = Buffer.byteLength(deltaRes.body, 'utf8');
    expect((fullRawLen - deltaRawLen) / fullRawLen).toBeGreaterThan(0.95);
    expect(JSON.parse(deltaRes.body).count).toBe(0);

    // ETag 304 check
    const cachedRes = await app.inject({
      method: 'GET',
      url: '/api/incidents?sinceVersion=1',
      headers: {
        [HEADERS.PROJECTION]: 'delta',
        'if-none-match': String(deltaRes.headers.etag),
      },
    });
    expect(cachedRes.statusCode).toBe(304);
  });

  it('returns compact byte-bounded next-step prefetch bundle', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/incidents/inc-001/next-bundle',
    });
    expect(res.statusCode).toBe(200);
    const bundle = JSON.parse(res.body) as NextStepBundle;
    expect(bundle.incidentId).toBe('inc-001');
    expect(bundle.thumbnailUrl).toContain('tier=thumbnail');
    expect(bundle.byteEstimate).toBeLessThan(60_000);
  });

  it('decompresses incoming gzip mutation batch and isolates 400/409/duplicate items without halting valid mutations', async () => {
    // First advance inc-003 to version 2 so strict baseVersion=1 triggers a real 409 conflict
    const prePatch = await app.inject({
      method: 'PATCH',
      url: '/api/incidents/inc-003',
      headers: { [HEADERS.IDEMPOTENCY_KEY]: 'pre-bump-inc-003' },
      payload: {
        clientId: 'other-operator',
        causalSeq: 1,
        baseVersion: 1,
        conflictMode: 'lww',
        clientTimestamp: 2_000_000_000_000,
        fieldPatches: { status: 'dispatched' },
      },
    });
    expect(prePatch.statusCode).toBe(200);
    expect(JSON.parse(prePatch.body).newVersion).toBe(2);

    const mutations: unknown[] = [];

    // 5 valid mutations before the poison pills
    for (let i = 1; i <= 5; i += 1) {
      const id = `inc-${String(10 + i).padStart(3, '0')}`;
      mutations.push({
        idempotencyKey: `batch-valid-${i}`,
        clientId: 'client-pred',
        causalSeq: i,
        incidentId: id,
        baseVersion: 1,
        fieldPatches: { notes: `Updated note #${i}` },
        clientTimestamp: 2_000_000_000_000 + i,
        conflictMode: 'lww',
        priority: 'normal',
      } satisfies MutationEnvelope);
    }

    // 1 malformed mutation (400 rejected -> DLQ)
    mutations.push({
      idempotencyKey: 'batch-poison-400',
      clientId: 'client-pred',
      causalSeq: 6,
      incidentId: 'inc-020',
      baseVersion: 1,
      fieldPatches: { severity: 'INVALID_ENUM' },
      clientTimestamp: 2_000_000_000_006,
      conflictMode: 'lww',
      priority: 'normal',
    });

    // 1 strict version conflict (409 conflict -> DLQ)
    mutations.push({
      idempotencyKey: 'batch-poison-409',
      clientId: 'client-pred',
      causalSeq: 7,
      incidentId: 'inc-003',
      baseVersion: 1,
      fieldPatches: { status: 'resolved' },
      clientTimestamp: 2_000_000_000_007,
      conflictMode: 'strict',
      priority: 'high',
    } satisfies MutationEnvelope);

    // 1 duplicate idempotencyKey (replaying batch-valid-1 -> duplicate_ignored)
    mutations.push({
      idempotencyKey: 'batch-valid-1',
      clientId: 'client-pred',
      causalSeq: 1,
      incidentId: 'inc-011',
      baseVersion: 1,
      fieldPatches: { notes: 'Duplicate retry of #1' },
      clientTimestamp: 2_000_000_000_001,
      conflictMode: 'lww',
      priority: 'normal',
    } satisfies MutationEnvelope);

    // 5 more valid mutations AFTER the poison pills to prove queue never halts
    for (let i = 6; i <= 10; i += 1) {
      const id = `inc-${String(10 + i).padStart(3, '0')}`;
      mutations.push({
        idempotencyKey: `batch-valid-${i}`,
        clientId: 'client-pred',
        causalSeq: i + 2,
        incidentId: id,
        baseVersion: 1,
        fieldPatches: { assignee: `Tech-${i}` },
        clientTimestamp: 2_000_000_000_010 + i,
        conflictMode: 'lww',
        priority: 'normal',
      } satisfies MutationEnvelope);
    }

    // Send the batch compressed with gzip (mirroring browser CompressionStream('gzip'))
    const rawJson = JSON.stringify({
      clientId: 'client-pred',
      clientTier: 'predictive',
      mutations,
    });
    const gzippedBody = zlib.gzipSync(Buffer.from(rawJson, 'utf8'));

    const res = await app.inject({
      method: 'POST',
      url: '/api/mutations/batch',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      payload: gzippedBody,
    });

    expect(res.statusCode).toBe(200);
    const parsed = JSON.parse(res.body) as BatchSyncResponse;
    expect(parsed.results).toHaveLength(13);

    const applied = parsed.results.filter((r) => r.status === 'applied');
    const rejected = parsed.results.filter((r) => r.status === 'rejected');
    const conflicts = parsed.results.filter((r) => r.status === 'conflict');
    const duplicates = parsed.results.filter((r) => r.status === 'duplicate_ignored');

    expect(applied).toHaveLength(10);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.httpStatus).toBe(400);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.httpStatus).toBe(409);
    expect(conflicts[0]?.serverState?.version).toBe(2);
    expect(duplicates).toHaveLength(1);

    // Confirm item after poison pills actually persisted
    const checkInc = await app.inject({ method: 'GET', url: '/api/incidents/inc-020' });
    expect(JSON.parse(checkInc.body).assignee).toBe('Tech-10');
  });

  it('executes server-side triage compute with exact parity against shared local-edge compute', async () => {
    const allRes = await app.inject({
      method: 'GET',
      url: '/api/incidents',
      headers: { [HEADERS.PROJECTION]: 'full' },
    });
    const allIncidents = (JSON.parse(allRes.body) as { incidents: Incident[] }).incidents;

    const query: ComputeQuery = {
      search: 'corridor',
      sector: 'all',
      severity: 'all',
      status: 'all',
      weights: {
        severityWeight: 0.45,
        slaAgeWeight: 0.25,
        populationWeight: 0.2,
        incompleteStepsWeight: 0.1,
      },
    };

    const serverRes = await app.inject({
      method: 'POST',
      url: '/api/compute/triage-analytics',
      payload: query,
    });
    expect(serverRes.statusCode).toBe(200);
    const serverCompute = JSON.parse(serverRes.body) as ComputeResult;
    const localCompute = runTriageCompute(allIncidents, query, 'local-edge');

    expect(serverCompute.computeLocus).toBe('server');
    expect(serverCompute.totalMatched).toBeGreaterThan(0);
    expect(serverCompute.results).toEqual(localCompute.results);
    expect(serverCompute.sectorBuckets).toEqual(localCompute.sectorBuckets);
    expect(serverCompute.severityBuckets).toEqual(localCompute.severityBuckets);
  });

  it('handles WebSocket ping/pong heartbeat and realtime incident change notifications', async () => {
    const wsUrl = baseUrl.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(wsUrl);

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (err) => reject(err), { once: true });
    });

    const received: Array<{ type: string; seq?: number; incidentIds?: string[] }> = [];
    ws.addEventListener('message', (event) => {
      received.push(JSON.parse(String(event.data)));
    });

    ws.send(JSON.stringify({ type: 'ping', seq: 42, clientTs: Date.now() }));
    await new Promise((r) => setTimeout(r, 80));
    expect(received.some((m) => m.type === 'pong' && m.seq === 42)).toBe(true);

    // Trigger a mutation and verify realtime push arrives
    await app.inject({
      method: 'PATCH',
      url: '/api/incidents/inc-002',
      headers: { [HEADERS.IDEMPOTENCY_KEY]: 'ws-push-test-1' },
      payload: {
        clientId: 'ws-tester',
        causalSeq: 1,
        baseVersion: 1,
        conflictMode: 'lww',
        clientTimestamp: 2_500_000_000_000,
        fieldPatches: { notes: 'WS realtime push check' },
      },
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(
      received.some(
        (m) => m.type === 'incidents_updated' && m.incidentIds?.includes('inc-002'),
      ),
    ).toBe(true);

    ws.close();
  });

  it('ingests telemetry batches to SQLite + JSONL and resets cleanly via /api/admin/reset', async () => {
    const telRes = await app.inject({
      method: 'POST',
      url: '/api/telemetry/batch',
      payload: {
        events: [
          {
            runId: 'run-gw-test',
            clientTier: 'predictive',
            tsMs: 5000,
            fsmState: 'CRITICAL_PREEMPT',
            pDegrade: 0.89,
            rttMs: 410,
            jitterMs: 75,
            throughputKbps: 95,
            computeLocus: 'local-edge',
            computeMs: 3.1,
            syncMode: 'paused',
            syncIntervalMs: 0,
            mediaTier: 'thumbnail',
            prefetchUsedBytes: 120_000,
            walDepth: 5,
            dlqDepth: 1,
            bytesTx: 2048,
            bytesRx: 9000,
            rawBytesBeforeOpt: 42000,
          },
        ],
      },
    });
    expect(telRes.statusCode).toBe(200);
    expect(JSON.parse(telRes.body).accepted).toBe(1);

    const queryRes = await app.inject({
      method: 'GET',
      url: '/api/telemetry/events?runId=run-gw-test&clientTier=predictive',
    });
    expect(JSON.parse(queryRes.body).events).toHaveLength(1);
    expect(readJsonlRecords('run-gw-test', tempRunsDir)).toHaveLength(1);

    const resetRes = await app.inject({ method: 'POST', url: '/api/admin/reset' });
    expect(resetRes.statusCode).toBe(200);
    expect(JSON.parse(resetRes.body).incidentsSeeded).toBe(72);
  });
});
