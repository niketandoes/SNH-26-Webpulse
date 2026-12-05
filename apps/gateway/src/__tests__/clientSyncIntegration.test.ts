import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ComputeQuery, Incident } from '@webpulse/shared';
import { buildGatewayApp } from '../app.js';
import { DEFAULT_ASSETS_DIR } from '../assets/generateAssets.js';
import { MemoryClientStore } from '../../../client/src/storage/idbStore.js';
import { AdaptiveTransport } from '../../../client/src/runtime/transport.js';
import { AdaptiveSyncEngine } from '../../../client/src/runtime/syncEngine.js';
import { ComputeRouter } from '../../../client/src/runtime/computeRouter.js';

let gatewayApp: FastifyInstance;
let gatewayUrl: string;
let tempRunsDir: string;

beforeAll(async () => {
  tempRunsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webpulse-m3-runs-'));
  const built = await buildGatewayApp({
    dbPath: ':memory:',
    assetsDir: DEFAULT_ASSETS_DIR,
    runsDir: tempRunsDir,
    logger: false,
  });
  gatewayApp = built.app;
  gatewayUrl = await gatewayApp.listen({ port: 0, host: '127.0.0.1' });
});

afterAll(async () => {
  await gatewayApp.close();
  fs.rmSync(tempRunsDir, { recursive: true, force: true });
});

describe('Adaptive Sync WAL+DLQ (WP 3D) & Local Edge Compute Router (WP 3E)', () => {
  it('drains 1,000 queued offline mutations cleanly past #3 (409 conflict) and #17 (400 malformed) poison pills via DLQ', async () => {
    await fetch(`${gatewayUrl}/api/admin/reset`, { method: 'POST' });
    await fetch(`${gatewayUrl}/api/incidents/inc-003`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'setup-conflict-bump-3',
      },
      body: JSON.stringify({
        clientId: 'remote-dispatch',
        causalSeq: 1,
        baseVersion: 1,
        conflictMode: 'lww',
        clientTimestamp: 3_000_000_000_000,
        fieldPatches: { status: 'dispatched' },
      }),
    });

    const storage = new MemoryClientStore();
    const transport = new AdaptiveTransport({
      proxyBaseUrl: gatewayUrl,
      clientTier: 'predictive',
    });
    const sync = new AdaptiveSyncEngine({
      clientId: 'field-tablet-pred',
      clientTier: 'predictive',
      storage,
      transport,
    });

    await sync.pullOnce(false);
    expect((await storage.listIncidents()).length).toBe(72);

    sync.setFsmState('OFFLINE_FIRST');
    for (let i = 1; i <= 1000; i += 1) {
      if (i === 3) {
        await sync.submitMutation({
          incidentId: 'inc-003',
          patch: { status: 'resolved' },
          conflictMode: 'strict',
          forceBaseVersion: 1,
          idempotencyKey: 'burst-item-0003-conflict',
        });
      } else if (i === 17) {
        await sync.submitMutation({
          incidentId: 'inc-017',
          patch: { severity: 'INVALID_SEVERITY' as unknown as Incident['severity'] },
          conflictMode: 'lww',
          idempotencyKey: 'burst-item-0017-malformed',
        });
      } else {
        const incNum = String(((i - 1) % 60) + 10).padStart(3, '0');
        await sync.submitMutation({
          incidentId: `inc-${incNum}`,
          patch: { notes: `Offline burst update #${i}` },
          conflictMode: 'lww',
          idempotencyKey: `burst-item-${String(i).padStart(4, '0')}`,
        });
      }
    }

    expect(await storage.countWal()).toBe(1000);

    sync.setFsmState('RECONCILING');
    const summary = await sync.drainAllWal({ batchSize: 25, skipPacing: true });

    expect(summary.networkInterrupted).toBe(false);
    expect(summary.remainingWal).toBe(0);
    expect(summary.applied).toBe(998);
    expect(summary.routedToDlq).toBe(2);
    expect(transport.getByteCounters().gzipRequestsSent).toBeGreaterThanOrEqual(40);

    const dlq = await storage.listDeadLetters();
    expect(dlq).toHaveLength(2);
    const conflictItem = dlq.find((d) => d.envelope.idempotencyKey === 'burst-item-0003-conflict');
    const malformedItem = dlq.find((d) => d.envelope.idempotencyKey === 'burst-item-0017-malformed');
    expect(conflictItem?.httpStatus).toBe(409);
    expect(conflictItem?.serverState?.version).toBe(2);
    expect(malformedItem?.httpStatus).toBe(400);

    const rebased = await sync.rebaseAndRetryConflict('burst-item-0003-conflict');
    expect(rebased?.baseVersion).toBe(2);
    const rebaseDrain = await sync.drainAllWal({ skipPacing: true });
    expect(rebaseDrain.applied).toBe(1);
    expect(rebaseDrain.remainingWal).toBe(0);

    await sync.discardConflict('burst-item-0017-malformed');
    expect(await storage.countDeadLetters()).toBe(0);

    await storage.enqueueWal({
      idempotencyKey: 'burst-item-0001',
      envelope: {
        idempotencyKey: 'burst-item-0001',
        clientId: 'field-tablet-pred',
        causalSeq: 1,
        incidentId: 'inc-010',
        baseVersion: 1,
        fieldPatches: { notes: 'Duplicate replay check' },
        clientTimestamp: Date.now(),
        conflictMode: 'lww',
        priority: 'normal',
      },
      attempts: 0,
      enqueuedAt: Date.now(),
    });
    const dupDrain = await sync.drainAllWal({ skipPacing: true });
    expect(dupDrain.duplicatesIgnored).toBe(1);
    expect(dupDrain.applied).toBe(0);
  }, 15_000);

  it('switches Compute: Server -> Local Edge with bit-identical results and < 20 ms local latency', async () => {
    await fetch(`${gatewayUrl}/api/admin/reset`, { method: 'POST' });

    const fullRes = await fetch(`${gatewayUrl}/api/incidents?projection=full`);
    const { incidents } = (await fullRes.json()) as { incidents: Incident[] };

    const router = new ComputeRouter({
      proxyBaseUrl: gatewayUrl,
      clientTier: 'predictive',
      allowLocalOffload: true,
      enableWorker: false,
    });
    router.syncDataset(incidents);

    const query: ComputeQuery = {
      search: 'thermal',
      sector: 'all',
      severity: 'all',
      status: 'all',
      weights: {
        severityWeight: 0.5,
        slaAgeWeight: 0.2,
        populationWeight: 0.2,
        incompleteStepsWeight: 0.1,
      },
    };

    const serverRun = await router.execute(query, 'OPTIMAL');
    expect(serverRun.decision.computeLocus).toBe('server');
    expect(serverRun.result.computeLocus).toBe('server');

    const localRun = await router.execute(query, 'CRITICAL_PREEMPT');
    expect(localRun.decision.computeLocus).toBe('local-edge');
    expect(localRun.decision.switchedReason).toBe('fsm_preempt_local');
    expect(localRun.decision.executionMs).toBeLessThan(20);
    expect(localRun.result.results).toEqual(serverRun.result.results);
    expect(localRun.result.sectorBuckets).toEqual(serverRun.result.sectorBuckets);
    expect(localRun.result.severityBuckets).toEqual(serverRun.result.severityBuckets);

    const stallingRouter = new ComputeRouter({
      proxyBaseUrl: gatewayUrl,
      clientTier: 'predictive',
      allowLocalOffload: true,
      serverFailoverMs: 30,
      enableWorker: false,
      fetchFn: ((_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })) as typeof fetch,
    });
    stallingRouter.syncDataset(incidents);
    const failoverRun = await stallingRouter.execute(query, 'OPTIMAL');
    expect(failoverRun.decision.computeLocus).toBe('local-edge');
    expect(failoverRun.decision.switchedReason).toBe('server_timeout_failover');
    expect(failoverRun.result.results).toEqual(serverRun.result.results);

    router.dispose();
    stallingRouter.dispose();
  });
});
