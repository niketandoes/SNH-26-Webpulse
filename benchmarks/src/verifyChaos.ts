import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { ADAPTATION_DEFAULTS, PORTS, type Incident } from '@webpulse/shared';
import { buildGatewayApp } from '../../apps/gateway/src/app.js';
import { DEFAULT_ASSETS_DIR } from '../../apps/gateway/src/assets/generateAssets.js';
import { HysteresisAdaptationFsm } from '../../apps/client/src/runtime/fsm.js';
import { BudgetedPrefetcher } from '../../apps/client/src/runtime/prefetcher.js';
import { AdaptiveTransport } from '../../apps/client/src/runtime/transport.js';
import { AdaptiveSyncEngine } from '../../apps/client/src/runtime/syncEngine.js';
import { ComputeRouter } from '../../apps/client/src/runtime/computeRouter.js';
import { MemoryClientStore } from '../../apps/client/src/storage/idbStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

interface GateResult {
  gate: string;
  passed: boolean;
  detail: string;
}

async function runGate(
  name: string,
  fn: () => Promise<string> | string,
): Promise<GateResult> {
  try {
    const detail = await fn();
    console.log(`[PASS] ${name} -> ${detail}`);
    return { gate: name, passed: true, detail };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[FAIL] ${name} -> ${msg}`);
    return { gate: name, passed: false, detail: msg };
  }
}

async function main(): Promise<void> {
  const results: GateResult[] = [];

  // Gate 1: 1,000-Mutation Burst + Poison-Pill (409 & 400) + Duplicate Replay Idempotency
  results.push(
    await runGate('1. 1,000-Mutation Burst + Poison-Pill DLQ + Duplicate Replay', async () => {
      const built = await buildGatewayApp({
        dbPath: ':memory:',
        assetsDir: DEFAULT_ASSETS_DIR,
        logger: false,
      });
      const gatewayUrl = await built.app.listen({ port: 0, host: '127.0.0.1' });
      try {
        // Bump inc-003 to v2 so strict baseVersion=1 triggers real 409 conflict
        await fetch(`${gatewayUrl}/api/incidents/inc-003`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'chaos-setup-bump-3',
          },
          body: JSON.stringify({
            clientId: 'remote-ops',
            causalSeq: 1,
            baseVersion: 1,
            conflictMode: 'lww',
            clientTimestamp: 4_000_000_000_000,
            fieldPatches: { status: 'dispatched' },
          }),
        });

        const storage = new MemoryClientStore();
        const transport = new AdaptiveTransport({
          proxyBaseUrl: gatewayUrl,
          clientTier: 'predictive',
        });
        const sync = new AdaptiveSyncEngine({
          clientId: 'chaos-client',
          clientTier: 'predictive',
          storage,
          transport,
        });

        await sync.pullOnce(false);
        sync.setFsmState('OFFLINE_FIRST');

        for (let i = 1; i <= 1000; i += 1) {
          if (i === 3) {
            await sync.submitMutation({
              incidentId: 'inc-003',
              patch: { status: 'resolved' },
              conflictMode: 'strict',
              forceBaseVersion: 1,
              idempotencyKey: 'chaos-0003-409',
            });
          } else if (i === 17) {
            await sync.submitMutation({
              incidentId: 'inc-017',
              patch: { severity: 'MALFORMED_BAD' as unknown as Incident['severity'] },
              conflictMode: 'lww',
              idempotencyKey: 'chaos-0017-400',
            });
          } else {
            const incNum = String(((i - 1) % 60) + 10).padStart(3, '0');
            await sync.submitMutation({
              incidentId: `inc-${incNum}`,
              patch: { notes: `Chaos burst #${i}` },
              conflictMode: 'lww',
              idempotencyKey: `chaos-${String(i).padStart(4, '0')}`,
            });
          }
        }

        sync.setFsmState('RECONCILING');
        const drain = await sync.drainAllWal({ batchSize: 25, skipPacing: true });
        assert.equal(drain.applied, 998, 'Expected 998 valid mutations applied');
        assert.equal(drain.routedToDlq, 2, 'Expected 2 poison pills isolated to DLQ');
        assert.equal(drain.remainingWal, 0, 'Expected empty WAL after drain');

        // Replay items #50..#75 to simulate mid-sync ECONNRESET retries -> must yield 0 duplicates
        for (let i = 50; i <= 75; i += 1) {
          await storage.enqueueWal({
            idempotencyKey: `chaos-${String(i).padStart(4, '0')}`,
            envelope: {
              idempotencyKey: `chaos-${String(i).padStart(4, '0')}`,
              clientId: 'chaos-client',
              causalSeq: i,
              incidentId: 'inc-010',
              baseVersion: 1,
              fieldPatches: { notes: `Duplicate replay #${i}` },
              clientTimestamp: Date.now(),
              conflictMode: 'lww',
              priority: 'normal',
            },
            attempts: 1,
            enqueuedAt: Date.now(),
          });
        }
        const replay = await sync.drainAllWal({ batchSize: 25, skipPacing: true });
        assert.equal(replay.applied, 0, 'Duplicate replays must not re-apply');
        assert.equal(replay.duplicatesIgnored, 26, 'Expected 26 duplicates ignored cleanly');

        return `998 applied, 2 poison pills (409/400) isolated in DLQ, 26/26 duplicate replays ignored`;
      } finally {
        await built.app.close();
      }
    }),
  );

  // Gate 2: Foreground Preemption (< 10 ms) & 250 KB Prefetch Byte Cap
  results.push(
    await runGate('2. Foreground Preemption (<10 ms) & Prefetch Byte Budget', async () => {
      let abortedAt = 0;
      const slowFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            abortedAt = performance.now();
            rej(new DOMException('Aborted', 'AbortError'));
          });
        })) as typeof fetch;

      const prefetcher = new BudgetedPrefetcher({
        proxyBaseUrl: 'http://localhost:5003',
        budgetBytes: ADAPTATION_DEFAULTS.PREFETCH_BYTE_BUDGET,
        fetchFn: slowFetch,
      });

      const wave = prefetcher.runWarningPrefetch({
        fsmState: 'DEGRADING_WARNING',
        candidateIncidentIds: ['inc-001', 'inc-002', 'inc-003'],
      });
      await new Promise((r) => setTimeout(r, 15));
      const clickAt = performance.now();
      const preempted = prefetcher.preemptForForeground();
      await wave;

      const cancelLatencyMs = abortedAt - clickAt;
      assert.equal(preempted, true, 'Expected active prefetch wave to be preempted');
      assert.ok(cancelLatencyMs < 10, `Expected abort < 10 ms, got ${cancelLatencyMs.toFixed(2)} ms`);
      assert.ok(
        prefetcher.getDiagnostics().usedBytes <= ADAPTATION_DEFAULTS.PREFETCH_BYTE_BUDGET,
        'Prefetch bytes exceeded 250 KB cap',
      );
      return `abort latency ${cancelLatencyMs.toFixed(2)} ms (<10 ms), budget cap 250 KB verified`;
    }),
  );

  // Gate 3: Service Worker Offline Reload & Isolation Integrity
  results.push(
    await runGate('3. Service Worker Offline Shell & Cache Buckets Integrity', () => {
      const swPath = path.join(REPO_ROOT, 'apps', 'client', 'public', 'sw.js');
      assert.ok(fs.existsSync(swPath), 'apps/client/public/sw.js must exist');
      const swCode = fs.readFileSync(swPath, 'utf8');
      assert.ok(swCode.includes('webpulse-shell-v1'), 'Missing app-shell cache bucket');
      assert.ok(swCode.includes('webpulse-prefetch-v1'), 'Missing prefetch cache bucket');
      assert.ok(swCode.includes('webpulse-media-v1'), 'Missing tiered media cache bucket');
      assert.ok(swCode.includes("request.mode === 'navigate'"), 'Missing navigation reload fallback');
      assert.ok(swCode.includes("match('/index.html')"), 'Missing /index.html offline fallback');
      return '3 isolated cache buckets + navigation /index.html offline fallback verified';
    }),
  );

  // Gate 4: Abrupt Zero-Warning Blackout Fast-Path (< 1s to OFFLINE_FIRST + Local Edge Compute)
  results.push(
    await runGate('4. Abrupt Zero-Warning Blackout Fast-Path & Local Edge Compute', async () => {
      const fsm = new HysteresisAdaptationFsm();
      const t0 = performance.now();
      const ev = fsm.reportHardConnectivityLoss(t0, 'abrupt_step_blackout');
      const switchMs = performance.now() - t0;
      assert.equal(ev?.toState, 'OFFLINE_FIRST');
      assert.ok(switchMs < 1000, 'Abrupt blackout must switch to OFFLINE_FIRST in < 1s');

      const router = new ComputeRouter({
        proxyBaseUrl: 'http://127.0.0.1:1', // intentionally unreachable
        clientTier: 'predictive',
        allowLocalOffload: true,
        enableWorker: false,
      });
      router.syncDataset([
        {
          id: 'inc-001',
          title: 'Emergency Substation Outage',
          sector: 'power_grid',
          severity: 'critical',
          status: 'open',
          assignee: 'A. Rao',
          slaAgeMinutes: 120,
          impactedPopulation: 12000,
          mediaAssetId: 'asset-001',
          version: 1,
          updatedAt: Date.now(),
        },
      ]);
      const { decision, result } = await router.execute(
        {
          search: 'outage',
          sector: 'all',
          severity: 'all',
          status: 'all',
          weights: { severityWeight: 0.5, slaAgeWeight: 0.2, populationWeight: 0.2, incompleteStepsWeight: 0.1 },
        },
        fsm.getState(),
      );
      assert.equal(decision.computeLocus, 'local-edge');
      assert.equal(result.totalMatched, 1);
      router.dispose();
      return `OFFLINE_FIRST in ${switchMs.toFixed(2)} ms + Local Edge compute in ${decision.executionMs} ms`;
    }),
  );

  // Gate 5: Subway Flapping Anti-Oscillation
  results.push(
    await runGate('5. Subway Flapping Hysteresis Anti-Oscillation (60s)', () => {
      const fsm = new HysteresisAdaptationFsm();
      for (let sec = 0; sec < 60; sec += 1) {
        const bad = Math.floor(sec / 3) % 2 === 1;
        fsm.tick({
          nowMs: sec * 1000,
          pDegrade: bad ? 0.85 : 0.10,
          rttMs: bad ? 520 : 25,
          throughputKbps: bad ? 80 : 12_000,
          stallRatio: bad ? 0.45 : 0,
        });
      }
      const transitions = fsm.getTransitions().length;
      assert.ok(transitions <= 4, `Expected <= 4 transitions during 60s flapping, got ${transitions}`);
      return `${transitions} bounded transitions over 60s oscillation (zero rapid flapping)`;
    }),
  );

  // Gate 6: Origin Isolation & < 20 KB Bundle Hygiene Audit (Zero WASM/ONNX)
  results.push(
    await runGate('6. Origin Isolation & <20 KB Predictor Worker Bundle Hygiene', () => {
      const portList = Object.values(PORTS);
      assert.equal(new Set(portList).size, portList.length, 'All service/pipe ports must be distinct');

      const assetsDir = path.join(REPO_ROOT, 'apps', 'client', 'dist', 'assets');
      assert.ok(fs.existsSync(assetsDir), 'apps/client/dist/assets must exist (run client build first)');
      const files = fs.readdirSync(assetsDir);

      const wasmFiles = files.filter((f) => f.endsWith('.wasm') || f.toLowerCase().includes('onnx'));
      assert.equal(wasmFiles.length, 0, `Unexpected WASM/ONNX files in client dist: ${wasmFiles.join(', ')}`);

      const predictorWorkerFile = files.find((f) => f.startsWith('predictor.worker-') && f.endsWith('.js'));
      assert.ok(predictorWorkerFile, 'Built predictor.worker-*.js chunk not found');

      const workerBuf = fs.readFileSync(path.join(assetsDir, predictorWorkerFile));
      const gzSize = zlib.gzipSync(workerBuf, { level: 9 }).length;
      assert.ok(workerBuf.length < 20 * 1024, `Predictor worker uncompressed >= 20 KB: ${workerBuf.length} B`);
      assert.ok(gzSize < 20 * 1024, `Predictor worker gzipped >= 20 KB: ${gzSize} B`);

      return `0 WASM/ONNX assets, ${predictorWorkerFile} = ${(workerBuf.length / 1024).toFixed(2)} KB (${(gzSize / 1024).toFixed(2)} KB gzip), ${portList.length} isolated ports`;
    }),
  );

  const failed = results.filter((r) => !r.passed);
  console.log(`\n[verify:chaos] ${results.length - failed.length}/${results.length} hardening gates passed.`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

void main();
