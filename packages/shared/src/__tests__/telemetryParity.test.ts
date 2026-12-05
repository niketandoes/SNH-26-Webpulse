import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_FEATURE_NAMES,
  TelemetryRingBuffer,
  computeFeatureVector,
  featureVectorToFloat32Array,
  type TelemetryFeatureVector,
  type TelemetrySample,
} from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PARITY_PATH = path.resolve(__dirname, '../../../../ml/artifacts/feature_parity_vectors.json');

interface ParityFile {
  count: number;
  vectors: Array<{
    sessionId: string;
    window: TelemetrySample[];
    expectedFeatures: TelemetryFeatureVector;
  }>;
}

describe('Python vs TypeScript Telemetry Feature Parity (WP 2A / 2B)', () => {
  it('matches Python ml/src/features.py outputs within < 1e-5 across 100 real test windows', () => {
    expect(fs.existsSync(PARITY_PATH)).toBe(true);
    const data = JSON.parse(fs.readFileSync(PARITY_PATH, 'utf8')) as ParityFile;
    expect(data.count).toBeGreaterThanOrEqual(100);

    let maxAbsDiff = 0;
    for (const item of data.vectors) {
      const tsOut = computeFeatureVector(item.window);
      for (const name of TELEMETRY_FEATURE_NAMES) {
        const diff = Math.abs(tsOut[name] - item.expectedFeatures[name]);
        if (diff > maxAbsDiff) {
          maxAbsDiff = diff;
        }
      }
    }

    expect(maxAbsDiff).toBeLessThan(1e-5);
  });

  it('handles cold-start neutral defaults and ring buffer warmup cleanly', () => {
    const rb = new TelemetryRingBuffer();
    expect(rb.isWarmedUp).toBe(false);
    const neutral = rb.getFeatureVector();
    expect(neutral.rtt_ms_last).toBe(25);
    expect(neutral.throughput_kbps_last).toBe(15000);

    for (let i = 0; i < 3; i += 1) {
      rb.push({
        rttMs: 30 + i * 20,
        throughputKbps: 10000 - i * 1000,
        inflightMaxAgeMs: 40,
        stallRatio: 0,
        wsHeartbeatSkewMs: 5,
        errorRate: 0,
      });
    }

    expect(rb.isWarmedUp).toBe(true);
    const arr = featureVectorToFloat32Array(rb.getFeatureVector());
    expect(arr).toBeInstanceOf(Float32Array);
    expect(arr.length).toBe(11);
    expect(arr[0]).toBeCloseTo(70, 5); // rtt_ms_last
    expect(arr[3]).toBeCloseTo(20, 5); // rtt_slope (+20 ms/sec)
    expect(arr[6]).toBeCloseTo(-1000, 5); // throughput_slope (-1000 kbps/sec)
  });
});
