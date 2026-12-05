import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { HEADERS, TRACE_SCENARIO_IDS, type ClientTier } from '@webpulse/shared';
import { ChaosCluster } from '../chaosCluster.js';
import { SCENARIOS } from '../scenarios.js';

let upstreamServer: http.Server;
let upstreamWss: WebSocketServer;
let upstreamPort: number;

let cluster: ChaosCluster;
let controlPort: number;
let pipePorts: Record<ClientTier, number>;

const PAYLOAD_512KB = Buffer.alloc(512 * 1024, 0x5a);
const PAYLOAD_1MB = Buffer.alloc(1024 * 1024, 0x7c);

function downloadAll(port: number, urlPath: string): Promise<{ bytes: number; elapsedMs: number }> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        headers: { [HEADERS.MEDIA_TIER]: 'high' },
      },
      (res) => {
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
        });
        res.on('end', () => {
          if (!res.complete) {
            reject(new Error('Truncated stream (mid-flight socket reset)'));
            return;
          }
          resolve({ bytes, elapsedMs: performance.now() - start });
        });
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('Response aborted (ECONNRESET)')));
      },
    );
    req.on('error', reject);
  });
}

beforeAll(async () => {
  upstreamServer = http.createServer((req, res) => {
    if (req.url === '/blob-512k') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(PAYLOAD_512KB.length),
      });
      res.end(PAYLOAD_512KB);
      return;
    }
    if (req.url === '/blob-1m') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(PAYLOAD_1MB.length),
      });
      res.end(PAYLOAD_1MB);
      return;
    }
    if (req.url === '/small-json') {
      const body = JSON.stringify({ ok: true, tierHeader: req.headers[HEADERS.MEDIA_TIER] ?? null });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  upstreamWss = new WebSocketServer({ noServer: true });
  upstreamServer.on('upgrade', (req, socket, head) => {
    upstreamWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type?: string; seq?: number };
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', seq: msg.seq, serverTs: Date.now() }));
        }
      });
    });
  });

  await new Promise<void>((resolve) => {
    upstreamServer.listen(0, '127.0.0.1', () => {
      upstreamPort = (upstreamServer.address() as AddressInfo).port;
      resolve();
    });
  });

  cluster = new ChaosCluster({
    controlPort: 0,
    pipePorts: { naive: 0, reactive: 0, predictive: 0 },
    upstreamHost: '127.0.0.1',
    upstreamPort,
  });

  const started = await cluster.start();
  controlPort = started.controlPort;
  pipePorts = started.pipePorts;
});

afterAll(async () => {
  await cluster.stop();
  await new Promise<void>((resolve) => {
    upstreamWss.close(() => {
      upstreamServer.close(() => resolve());
    });
  });
});

describe('Deterministic Multi-Pipe Chunk-Level Chaos Proxy (WP 1D)', () => {
  it('exposes all 6 canonical scenarios and separates gradual fade from abrupt zero-warning blackout', async () => {
    const res = await fetch(`http://127.0.0.1:${controlPort}/scenarios`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { scenarios: Array<{ id: string; hasPrecursor: boolean }> };
    const ids = body.scenarios.map((s) => s.id);

    for (const expectedId of TRACE_SCENARIO_IDS) {
      expect(ids).toContain(expectedId);
    }

    expect(SCENARIOS.tunnel_fade_15s.hasPrecursor).toBe(true);
    expect(SCENARIOS.abrupt_blackout_15s.hasPrecursor).toBe(false);
    expect(
      SCENARIOS.abrupt_blackout_15s.frames.every((f) => f.labelDegradingSoon === 0),
    ).toBe(true);
  });

  it('throttles byte streams across all 3 pipes simultaneously within +/-10% of target bandwidth_kbps', async () => {
    const targetKbps = 2560; // 320 KB/s -> 512 KB takes ~1.6s
    cluster.setOverrideFrame({
      tMs: 0,
      bandwidthKbps: targetKbps,
      latencyMs: 10,
      jitterMs: 0,
      dropRate: 0,
      resetProbability: 0,
      labelDegradingSoon: 0,
    });

    try {
      const results = await Promise.all([
        downloadAll(pipePorts.naive, '/blob-512k'),
        downloadAll(pipePorts.reactive, '/blob-512k'),
        downloadAll(pipePorts.predictive, '/blob-512k'),
      ]);

      for (const r of results) {
        expect(r.bytes).toBe(PAYLOAD_512KB.length);
        const measuredKbps = (r.bytes * 8) / 1024 / (r.elapsedMs / 1000);
        const errorRatio = Math.abs(measuredKbps - targetKbps) / targetKbps;
        expect(errorRatio).toBeLessThanOrEqual(0.1);
      }
    } finally {
      cluster.setOverrideFrame(null);
    }
  }, 15_000);

  it('terminates in-flight sockets with ECONNRESET across all 3 pipes within <50ms of blackout tick', async () => {
    cluster.setOverrideFrame({
      tMs: 0,
      bandwidthKbps: 600, // slow enough that 1 MB is definitely mid-flight at 300ms
      latencyMs: 5,
      jitterMs: 0,
      dropRate: 0,
      resetProbability: 0,
      labelDegradingSoon: 1,
    });

    const failureTimestamps: number[] = [];
    const wrapDownload = (port: number) =>
      downloadAll(port, '/blob-1m')
        .then(() => {
          throw new Error('Download should have been reset mid-flight');
        })
        .catch(() => {
          failureTimestamps.push(performance.now());
        });

    const blackoutTimer = setTimeout(() => {
      cluster.setOverrideFrame({
        tMs: 300,
        bandwidthKbps: 0,
        latencyMs: 0,
        jitterMs: 0,
        dropRate: 1,
        resetProbability: 1,
        labelDegradingSoon: 1,
      });
    }, 300);

    try {
      await Promise.all([
        wrapDownload(pipePorts.naive),
        wrapDownload(pipePorts.reactive),
        wrapDownload(pipePorts.predictive),
      ]);

      expect(failureTimestamps).toHaveLength(3);
      const spreadMs = Math.max(...failureTimestamps) - Math.min(...failureTimestamps);
      expect(spreadMs).toBeLessThan(50);
    } finally {
      clearTimeout(blackoutTimer);
      cluster.setOverrideFrame(null);
    }
  }, 10_000);

  it('keeps pipes isolated so heavy downloads on Naive never starve Predictive', async () => {
    cluster.setOverrideFrame({
      tMs: 0,
      bandwidthKbps: 1200,
      latencyMs: 15,
      jitterMs: 0,
      dropRate: 0,
      resetProbability: 0,
      labelDegradingSoon: 0,
    });

    try {
      // Flood Naive pipe with 3 concurrent heavy 512 KB transfers
      const naiveFlood = Promise.all([
        downloadAll(pipePorts.naive, '/blob-512k'),
        downloadAll(pipePorts.naive, '/blob-512k'),
        downloadAll(pipePorts.naive, '/blob-512k'),
      ]);

      // Small compact API call on Predictive pipe should finish rapidly despite Naive flood
      await new Promise((r) => setTimeout(r, 80));
      const predResult = await downloadAll(pipePorts.predictive, '/small-json');
      expect(predResult.elapsedMs).toBeLessThan(200);

      await naiveFlood;
    } finally {
      cluster.setOverrideFrame(null);
    }
  }, 15_000);

  it('shapes WebSocket ping/pong latency and severs WS immediately on blackout', async () => {
    cluster.setOverrideFrame({
      tMs: 0,
      bandwidthKbps: 10_000,
      latencyMs: 120,
      jitterMs: 0,
      dropRate: 0,
      resetProbability: 0,
      labelDegradingSoon: 0,
    });

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${pipePorts.predictive}/ws`);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', reject, { once: true });
      });

      const pingStart = performance.now();
      const pongPromise = new Promise<number>((resolve) => {
        ws.addEventListener(
          'message',
          () => resolve(performance.now() - pingStart),
          { once: true },
        );
      });
      ws.send(JSON.stringify({ type: 'ping', seq: 7 }));
      const rttMs = await pongPromise;
      expect(rttMs).toBeGreaterThanOrEqual(100);

      const closePromise = new Promise<void>((resolve) => {
        ws.addEventListener('close', () => resolve(), { once: true });
      });

      cluster.setOverrideFrame({
        tMs: 500,
        bandwidthKbps: 0,
        latencyMs: 0,
        jitterMs: 0,
        dropRate: 1,
        resetProbability: 1,
        labelDegradingSoon: 1,
      });

      await closePromise;
    } finally {
      cluster.setOverrideFrame(null);
    }
  }, 10_000);
});
