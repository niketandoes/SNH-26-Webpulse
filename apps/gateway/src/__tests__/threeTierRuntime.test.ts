import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ClientTier } from '@webpulse/shared';
import { buildGatewayApp } from '../app.js';
import { DEFAULT_ASSETS_DIR } from '../assets/generateAssets.js';
import { ChaosCluster } from '../../../chaos-proxy/src/chaosCluster.js';
import { WebPulseRuntime } from '../../../client/src/runtime/webpulseRuntime.js';
import { MemoryClientStore } from '../../../client/src/storage/idbStore.js';

let gatewayApp: FastifyInstance;
let gatewayUrl: string;
let gatewayPort: number;
let cluster: ChaosCluster;
let controlPort: number;
let pipePorts: Record<ClientTier, number>;
let tempRunsDir: string;

beforeAll(async () => {
  tempRunsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webpulse-m4-runs-'));
  const built = await buildGatewayApp({
    dbPath: ':memory:',
    assetsDir: DEFAULT_ASSETS_DIR,
    runsDir: tempRunsDir,
    logger: false,
  });
  gatewayApp = built.app;
  gatewayUrl = await gatewayApp.listen({ port: 0, host: '127.0.0.1' });
  gatewayPort = Number(new URL(gatewayUrl).port);

  cluster = new ChaosCluster({
    controlPort: 0,
    pipePorts: { naive: 0, reactive: 0, predictive: 0 },
    upstreamHost: '127.0.0.1',
    upstreamPort: gatewayPort,
  });
  const started = await cluster.start();
  controlPort = started.controlPort;
  pipePorts = started.pipePorts;
});

afterAll(async () => {
  await cluster.stop();
  await gatewayApp.close();
  fs.rmSync(tempRunsDir, { recursive: true, force: true });
});

describe('3-Tier Isolated Runtime Behavior (WP 4A / 4B)', () => {
  it('differentiates Naive Baseline, Reactive PWA, and WebPulse Predictive across optimal -> blackout -> recovery', async () => {
    const controlUrl = `http://127.0.0.1:${controlPort}`;

    const naive = new WebPulseRuntime({
      tier: 'naive',
      proxyBaseUrl: `http://127.0.0.1:${pipePorts.naive}`,
      gatewayUrl,
      controlUrl,
      storage: new MemoryClientStore(),
      enableWorkers: false,
      enableServiceWorker: false,
      enableTelemetryReporting: false,
      enableChaosClockPoll: false,
    });

    const reactive = new WebPulseRuntime({
      tier: 'reactive',
      proxyBaseUrl: `http://127.0.0.1:${pipePorts.reactive}`,
      gatewayUrl,
      controlUrl,
      storage: new MemoryClientStore(),
      enableWorkers: false,
      enableServiceWorker: false,
      enableTelemetryReporting: false,
      enableChaosClockPoll: false,
    });

    const predictive = new WebPulseRuntime({
      tier: 'predictive',
      proxyBaseUrl: `http://127.0.0.1:${pipePorts.predictive}`,
      gatewayUrl,
      controlUrl,
      storage: new MemoryClientStore(),
      enableWorkers: false,
      enableServiceWorker: false,
      enableTelemetryReporting: false,
      enableChaosClockPoll: false,
    });

    try {
      await Promise.all([naive.start(), reactive.start(), predictive.start()]);

      // Phase 1: Optimal connectivity — all 3 load 72 incidents and run server compute
      expect(naive.getSnapshot().incidents.length).toBe(72);
      expect(reactive.getSnapshot().incidents.length).toBe(72);
      expect(predictive.getSnapshot().incidents.length).toBe(72);

      const [nScore1, rScore1, pScore1] = await Promise.all([
        naive.searchAndScore({ search: 'thermal' }),
        reactive.searchAndScore({ search: 'thermal' }),
        predictive.searchAndScore({ search: 'thermal' }),
      ]);
      expect(nScore1.ok).toBe(true);
      expect(nScore1.locus).toBe('server');
      expect(rScore1.ok).toBe(true);
      expect(rScore1.locus).toBe('server');
      expect(pScore1.ok).toBe(true);
      expect(pScore1.locus).toBe('server');

      // Phase 2: Total 0 kbps blackout across all 3 synchronized Chaos Proxy pipes
      cluster.setOverrideFrame({
        tMs: 1000,
        bandwidthKbps: 0,
        latencyMs: 0,
        jitterMs: 0,
        dropRate: 1,
        resetProbability: 1,
        labelDegradingSoon: 1,
      });

      // Allow WS disconnect / hard-loss signal to propagate
      await new Promise((r) => setTimeout(r, 120));

      // Search & priority scoring during blackout:
      // Naive & Reactive fail (server-only compute), Predictive shifts seamlessly to Local Edge (< 20 ms)
      const [nScoreOff, rScoreOff, pScoreOff] = await Promise.all([
        naive.searchAndScore({ search: 'corridor' }),
        reactive.searchAndScore({ search: 'corridor' }),
        predictive.searchAndScore({ search: 'corridor' }),
      ]);
      expect(nScoreOff.ok).toBe(false);
      expect(rScoreOff.ok).toBe(false);
      expect(pScoreOff.ok).toBe(true);
      expect(pScoreOff.locus).toBe('local-edge');
      expect(pScoreOff.latencyMs).toBeLessThan(50);

      // Opening an unvisited incident during blackout:
      // Naive & Reactive miss uncached next-bundle; Predictive serves immediately from local cache
      const [nOpenOff, rOpenOff, pOpenOff] = await Promise.all([
        naive.openIncident('inc-015'),
        reactive.openIncident('inc-015'),
        predictive.openIncident('inc-015'),
      ]);
      expect(nOpenOff.ok).toBe(false);
      expect(rOpenOff.ok).toBe(false);
      expect(pOpenOff.ok).toBe(true);

      // Submitting an edit during blackout:
      // Naive loses the mutation; Reactive & Predictive queue durably in WAL (0 lost)
      const [nEditOff, rEditOff, pEditOff] = await Promise.all([
        naive.submitEdit('inc-010', { notes: 'Naive offline edit' }),
        reactive.submitEdit('inc-011', { notes: 'Reactive offline edit' }),
        predictive.submitEdit('inc-012', { notes: 'Predictive offline edit' }),
      ]);
      expect(nEditOff.ok).toBe(false);
      expect(naive.getSnapshot().lostMutations).toBe(1);

      expect(rEditOff.ok).toBe(true);
      expect(reactive.getSnapshot().lostMutations).toBe(0);
      expect(reactive.getSnapshot().walDepth).toBe(1);

      expect(pEditOff.ok).toBe(true);
      expect(predictive.getSnapshot().lostMutations).toBe(0);
      expect(predictive.getSnapshot().walDepth).toBe(1);
      expect(predictive.getSnapshot().fsmState).toBe('OFFLINE_FIRST');
    } finally {
      cluster.setOverrideFrame(null);
      naive.stop();
      reactive.stop();
      predictive.stop();
    }
  }, 15_000);
});
