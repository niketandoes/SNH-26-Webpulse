import { describe, expect, it } from 'vitest';
import {
  ADAPTATION_DEFAULTS,
  PORTS,
  TELEMETRY_FEATURE_NAMES,
  runTriageCompute,
  type ComputeQuery,
  type Incident,
} from '../index.js';

describe('@webpulse/shared contracts', () => {
  it('freezes the exact 11 telemetry features in canonical order', () => {
    expect(TELEMETRY_FEATURE_NAMES).toEqual([
      'rtt_ms_last',
      'rtt_ms_mean',
      'rtt_ms_p95',
      'rtt_slope',
      'jitter_ms',
      'throughput_kbps_last',
      'throughput_slope',
      'inflight_max_age_ms',
      'stall_ratio',
      'ws_heartbeat_skew_ms',
      'recent_error_rate',
    ]);
  });

  it('assigns isolated ports for console, 3 clients, chaos pipes, and gateway', () => {
    const portValues = Object.values(PORTS);
    expect(new Set(portValues).size).toBe(portValues.length);
    expect(ADAPTATION_DEFAULTS.PREFETCH_BYTE_BUDGET).toBe(256000);
  });

  it('produces identical deterministic results for server and local-edge compute loci', () => {
    const sampleIncidents: Incident[] = [
      {
        id: 'inc-001',
        title: 'Substation 4 Transformer Overheat',
        sector: 'power_grid',
        severity: 'critical',
        status: 'open',
        assignee: 'A. Rao',
        notes: 'Thermal sensor spike detected',
        latitude: 18.52,
        longitude: 73.85,
        slaAgeMinutes: 180,
        impactedPopulation: 15000,
        mediaAssetId: 'asset-001',
        version: 1,
        fieldTimestamps: {},
        updatedAt: 1000,
      },
      {
        id: 'inc-002',
        title: 'Bridge Deck Hairline Crack',
        sector: 'bridge_inspection',
        severity: 'low',
        status: 'resolved',
        assignee: 'M. Patel',
        notes: 'Routine inspection closed',
        latitude: 18.55,
        longitude: 73.88,
        slaAgeMinutes: 20,
        impactedPopulation: 500,
        mediaAssetId: 'asset-002',
        version: 2,
        fieldTimestamps: {},
        updatedAt: 2000,
      },
    ];

    const query: ComputeQuery = {
      search: '',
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

    const serverOut = runTriageCompute(sampleIncidents, query, 'server');
    const localOut = runTriageCompute(sampleIncidents, query, 'local-edge');

    expect(serverOut.results).toEqual(localOut.results);
    expect(serverOut.sectorBuckets).toEqual(localOut.sectorBuckets);
    expect(serverOut.severityBuckets).toEqual(localOut.severityBuckets);
    expect(serverOut.results[0]?.id).toBe('inc-001');
    expect(serverOut.computeLocus).toBe('server');
    expect(localOut.computeLocus).toBe('local-edge');
  });
});
