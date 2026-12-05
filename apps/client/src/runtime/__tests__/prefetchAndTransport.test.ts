import { describe, expect, it } from 'vitest';
import type { Incident, NextStepBundle } from '@webpulse/shared';
import { BudgetedPrefetcher } from '../prefetcher.js';
import { computeMinimalFieldDelta, gzipCompressJson } from '../transport.js';

describe('Budgeted Prefetcher & Gzip/Delta Transport (WP 3C)', () => {
  it('aborts in-flight speculative prefetch within < 5 ms on foreground user action', async () => {
    let abortObservedAt: number | null = null;
    let preemptCalledAt = 0;
    const requestedUrls: string[] = [];

    const slowFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrls.push(String(input));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          abortObservedAt = performance.now();
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }) as typeof fetch;

    const prefetcher = new BudgetedPrefetcher({
      proxyBaseUrl: 'http://localhost:5003',
      budgetBytes: 250 * 1024,
      fetchFn: slowFetch,
    });

    const wavePromise = prefetcher.runWarningPrefetch({
      fsmState: 'DEGRADING_WARNING',
      candidateIncidentIds: ['inc-001', 'inc-002'],
    });

    // Wait briefly so fetch is in-flight, then preempt via foreground click
    await new Promise((r) => setTimeout(r, 15));
    preemptCalledAt = performance.now();
    const aborted = prefetcher.preemptForForeground();
    await wavePromise;

    expect(aborted).toBe(true);
    expect(requestedUrls.length).toBeGreaterThan(0);
    expect(abortObservedAt).not.toBeNull();
    expect(abortObservedAt! - preemptCalledAt).toBeLessThan(5);
    expect(prefetcher.getDiagnostics().lastAbortReason).toBe('foreground_preemption');
  });

  it('strictly enforces the byte budget and never fetches high or medium media', async () => {
    const requestedUrls: string[] = [];
    const thumbBytes = new Uint8Array(25_000);

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.includes('/next-bundle')) {
        const incId = url.split('/incidents/')[1]!.split('/')[0]!;
        const bundle: NextStepBundle = {
          incidentId: incId,
          version: 1,
          nextStep: null,
          remainingSteps: 1,
          thumbnailUrl: `/api/media/asset-${incId}?tier=thumbnail`,
          textSummary: 'Compact summary',
          dominantColor: '#1e293b',
          byteEstimate: 25_500,
        };
        return new Response(JSON.stringify(bundle), { status: 200 });
      }

      if (url.includes('tier=thumbnail')) {
        return new Response(thumbBytes, { status: 200 });
      }

      return new Response(JSON.stringify({ incidents: [] }), { status: 200 });
    }) as typeof fetch;

    const budgetBytes = 60_000; // Fits at most 2 thumbnails + JSON
    const prefetcher = new BudgetedPrefetcher({
      proxyBaseUrl: 'http://localhost:5003',
      budgetBytes,
      fetchFn: mockFetch,
    });

    const diag = await prefetcher.runWarningPrefetch({
      fsmState: 'DEGRADING_WARNING',
      candidateIncidentIds: ['inc-001', 'inc-002', 'inc-003', 'inc-004', 'inc-005'],
      includeCompactIndex: false,
    });

    expect(diag.usedBytes).toBeLessThanOrEqual(budgetBytes);
    expect(requestedUrls.every((u) => !u.includes('tier=high') && !u.includes('tier=medium'))).toBe(
      true,
    );
    expect(diag.prefetchedThumbnailCount).toBeLessThanOrEqual(2);
  });

  it('reduces outgoing mutation wire bytes by > 65% via native CompressionStream gzip + structural delta patches', async () => {
    const fullIncidents: Incident[] = Array.from({ length: 20 }, (_, i) => ({
      id: `inc-${String(i + 1).padStart(3, '0')}`,
      title: `North Corridor - Transformer Thermal Overload #${i + 1}`,
      sector: 'power_grid',
      severity: 'critical',
      status: 'open',
      assignee: 'A. Rao',
      notes:
        'Automated field telemetry flagged transformer thermal overload in North Corridor. ' +
        'Carry portable diagnostic kit and verify local telemetry continuity in degraded cellular zones.',
      latitude: 18.52,
      longitude: 73.85,
      slaAgeMinutes: 145,
      impactedPopulation: 18000,
      mediaAssetId: 'asset-001',
      version: 1,
      fieldTimestamps: { status: 1000, notes: 1000, assignee: 1000 },
      updatedAt: 1000,
    }));

    // Naive payload: resending full incident documents uncompressed
    const naivePayloadBytes = new TextEncoder().encode(JSON.stringify(fullIncidents)).byteLength;

    // WebPulse payload: structural field delta patches + native CompressionStream('gzip')
    const deltaBatch = fullIncidents.map((inc, idx) => ({
      idempotencyKey: `k-${idx}`,
      incidentId: inc.id,
      fieldPatches: computeMinimalFieldDelta(inc, {
        title: inc.title, // unchanged -> stripped!
        assignee: inc.assignee, // unchanged -> stripped!
        status: 'dispatched', // changed -> kept!
      }),
    }));

    expect(deltaBatch[0]?.fieldPatches).toEqual({ status: 'dispatched' });

    const stats = await gzipCompressJson({ mutations: deltaBatch });
    expect(stats.usedGzip).toBe(true);

    const savingsPct = ((naivePayloadBytes - stats.wireBytes) / naivePayloadBytes) * 100;
    expect(savingsPct).toBeGreaterThan(65);
  });
});
