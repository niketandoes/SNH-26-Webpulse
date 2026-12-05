import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { computeFeatureVector, type TelemetrySample } from '@webpulse/shared';
import {
  PREDICTOR_MODEL_META,
  predictDegradation,
  predictProbabilityRaw,
} from '../predictorModel.generated.js';
import { EdgePredictorClient } from '../../runtime/predictorClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PARITY_PATH = path.resolve(__dirname, '../../../../../ml/artifacts/parity_vectors.json');
const GENERATED_MODEL_PATH = path.resolve(__dirname, '../predictorModel.generated.ts');

interface ModelParityFile {
  modelType: string;
  count: number;
  vectors: Array<{
    features: number[];
    expectedProb: number;
  }>;
}

describe('Zero-Bloat <20 KB Edge Predictor (WP 2D)', () => {
  it('stays strictly under the <20 KB gzipped and <40 KB uncompressed size budget with zero WASM/ONNX imports', () => {
    const source = fs.readFileSync(GENERATED_MODEL_PATH, 'utf8');
    const rawBytes = Buffer.byteLength(source, 'utf8');
    const gzipBytes = zlib.gzipSync(Buffer.from(source, 'utf8'), { level: 9 }).length;

    expect(source).not.toContain('onnxruntime');
    expect(source).not.toContain('.wasm');
    expect(rawBytes).toBeLessThan(40 * 1024);
    expect(gzipBytes).toBeLessThan(20 * 1024);
  });

  it('matches Python reference probabilities within < 1e-5 across all 500 held-out test vectors and executes < 1 ms p99', () => {
    expect(fs.existsSync(PARITY_PATH)).toBe(true);
    const data = JSON.parse(fs.readFileSync(PARITY_PATH, 'utf8')) as ModelParityFile;
    expect(data.count).toBe(500);
    expect(data.modelType).toBe(PREDICTOR_MODEL_META.modelType);

    let maxAbsDiff = 0;
    const latenciesMs: number[] = [];

    for (const item of data.vectors) {
      const t0 = performance.now();
      const prob = predictProbabilityRaw(item.features);
      latenciesMs.push(performance.now() - t0);

      const diff = Math.abs(prob - item.expectedProb);
      if (diff > maxAbsDiff) {
        maxAbsDiff = diff;
      }
    }

    latenciesMs.sort((a, b) => a - b);
    const p99Ms = latenciesMs[Math.floor(latenciesMs.length * 0.99)]!;

    expect(maxAbsDiff).toBeLessThan(1e-5);
    expect(p99Ms).toBeLessThan(1.0);
  });

  it('distinguishes calm 4G links from degrading physical fades with explainable topDrivers', async () => {
    const client = new EdgePredictorClient(false);

    const calmWindow: TelemetrySample[] = Array.from({ length: 10 }, () => ({
      rttMs: 22,
      throughputKbps: 18000,
      inflightMaxAgeMs: 25,
      stallRatio: 0,
      wsHeartbeatSkewMs: 3,
      errorRate: 0,
    }));

    const fadingWindow: TelemetrySample[] = Array.from({ length: 10 }, (_, i) => ({
      rttMs: 45 + i * 28,
      throughputKbps: Math.max(260, 12000 * Math.pow(0.68, i)),
      inflightMaxAgeMs: 80 + i * 75,
      stallRatio: Math.min(0.4, i * 0.04),
      wsHeartbeatSkewMs: 8 + i * 10,
      errorRate: i >= 7 ? 0.08 : 0.01,
    }));

    const calmPred = await client.predict(computeFeatureVector(calmWindow));
    const fadePred = await client.predict(computeFeatureVector(fadingWindow));

    expect(calmPred.pDegrade).toBeLessThan(0.15);
    expect(fadePred.pDegrade).toBeGreaterThan(calmPred.pDegrade * 3);
    expect(fadePred.pDegrade).toBeGreaterThan(PREDICTOR_MODEL_META.recommendedThreshold);
    expect(fadePred.topDrivers.length).toBeGreaterThan(0);

    const direct = predictDegradation(Object.values(computeFeatureVector(fadingWindow)));
    expect(direct.pDegrade).toBeCloseTo(fadePred.pDegrade, 6);
    client.dispose();
  });
});
