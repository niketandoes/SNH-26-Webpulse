import {
  ADAPTATION_DEFAULTS,
  HEADERS,
  type FsmState,
  type NextStepBundle,
} from '@webpulse/shared';
import type { ServiceWorkerBridge } from './serviceWorkerBridge.js';

export interface PrefetchDiagnostics {
  usedBytes: number;
  budgetBytes: number;
  prefetchedBundleCount: number;
  prefetchedThumbnailCount: number;
  abortedCount: number;
  inFlight: boolean;
  lastAbortReason: string | null;
}

export interface BudgetedPrefetcherOptions {
  proxyBaseUrl: string;
  budgetBytes?: number;
  fetchFn?: typeof fetch;
  swBridge?: ServiceWorkerBridge;
  onCompactIncidentsLoaded?: (incidents: unknown[]) => Promise<void> | void;
}

/**
 * Budgeted Speculative Prefetcher (WP 3C - Lever 1: Resource Loading).
 *
 * - Runs ONLY during DEGRADING_WARNING (never in OPTIMAL, aborted in CRITICAL_PREEMPT).
 * - Hard byte cap (default 250 KB) per degradation episode.
 * - Fetches ONLY compact JSON + low-res thumbnails (never high/medium media).
 * - Immediately cancels all in-flight prefetches via AbortController on any
 *   foreground user action or CRITICAL_PREEMPT transition so zero bandwidth is
 *   cannibalized from active user requests.
 */
export class BudgetedPrefetcher {
  private readonly proxyBaseUrl: string;
  private readonly budgetBytes: number;
  private readonly fetchFn: typeof fetch;
  private readonly swBridge?: ServiceWorkerBridge;
  private readonly onCompactIncidentsLoaded?: (incidents: unknown[]) => Promise<void> | void;

  private readonly cachedBundles = new Map<string, NextStepBundle>();
  private readonly prefetchedThumbUrls = new Set<string>();

  private activeController: AbortController | null = null;
  private usedBytes = 0;
  private abortedCount = 0;
  private lastAbortReason: string | null = null;
  private inFlight = false;

  constructor(options: BudgetedPrefetcherOptions) {
    this.proxyBaseUrl = options.proxyBaseUrl.replace(/\/+$/, '');
    this.budgetBytes = options.budgetBytes ?? ADAPTATION_DEFAULTS.PREFETCH_BYTE_BUDGET;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.swBridge = options.swBridge;
    this.onCompactIncidentsLoaded = options.onCompactIncidentsLoaded;
  }

  public getCachedBundle(incidentId: string): NextStepBundle | undefined {
    return this.cachedBundles.get(incidentId);
  }

  public hasPrefetchedThumbnail(url: string): boolean {
    return this.prefetchedThumbUrls.has(url);
  }

  public getDiagnostics(): PrefetchDiagnostics {
    return {
      usedBytes: this.usedBytes,
      budgetBytes: this.budgetBytes,
      prefetchedBundleCount: this.cachedBundles.size,
      prefetchedThumbnailCount: this.prefetchedThumbUrls.size,
      abortedCount: this.abortedCount,
      inFlight: this.inFlight,
      lastAbortReason: this.lastAbortReason,
    };
  }

  public resetEpisodeBudget(): void {
    this.abortAll('episode_reset');
    this.usedBytes = 0;
    this.lastAbortReason = null;
  }

  /**
   * Immediately cancels any in-flight speculative prefetch requests (< 5 ms).
   * Called on foreground user actions or FSM transition to CRITICAL_PREEMPT / OFFLINE_FIRST.
   */
  public abortAll(reason: string): boolean {
    if (!this.activeController) {
      return false;
    }
    this.abortedCount += 1;
    this.lastAbortReason = reason;
    this.activeController.abort(reason);
    this.activeController = null;
    this.inFlight = false;
    return true;
  }

  public preemptForForeground(): boolean {
    return this.abortAll('foreground_preemption');
  }

  /**
   * Executes a single budgeted prefetch wave for the top candidate incidents
   * (e.g., currently open incident + next 3-4 high-severity incidents).
   */
  public async runWarningPrefetch(params: {
    fsmState: FsmState;
    candidateIncidentIds: readonly string[];
    includeCompactIndex?: boolean;
  }): Promise<PrefetchDiagnostics> {
    if (params.fsmState !== 'DEGRADING_WARNING') {
      return this.getDiagnostics();
    }

    // Cancel any previous wave and open a fresh AbortController for this wave
    this.abortAll('superseded_wave');
    const controller = new AbortController();
    this.activeController = controller;
    this.inFlight = true;

    try {
      // 1. Warm compact incident index for Local Edge Compute Worker (small JSON ~14 KB)
      if (params.includeCompactIndex !== false && this.usedBytes + 20_000 <= this.budgetBytes) {
        const indexUrl = `${this.proxyBaseUrl}/api/incidents?projection=compact`;
        const res = await this.fetchLowPriority(indexUrl, controller.signal, {
          [HEADERS.PROJECTION]: 'compact',
        });
        if (res && res.ok) {
          const text = await res.text();
          const bytes = new TextEncoder().encode(text).byteLength;
          this.usedBytes += bytes;
          const parsed = JSON.parse(text) as { incidents?: unknown[] };
          if (Array.isArray(parsed.incidents)) {
            await this.onCompactIncidentsLoaded?.(parsed.incidents);
          }
        }
      }

      // 2. Prefetch next-step workflow bundles + thumbnails strictly inside byte budget
      const targets = params.candidateIncidentIds.slice(0, 5);
      for (const incidentId of targets) {
        if (controller.signal.aborted) break;
        if (this.usedBytes >= this.budgetBytes) break;

        if (!this.cachedBundles.has(incidentId)) {
          const bundleUrl = `${this.proxyBaseUrl}/api/incidents/${encodeURIComponent(incidentId)}/next-bundle`;
          const res = await this.fetchLowPriority(bundleUrl, controller.signal);
          if (!res || !res.ok) continue;

          await this.swBridge?.putPrefetchResponse(bundleUrl, res);
          const text = await res.text();
          const bytes = new TextEncoder().encode(text).byteLength;
          if (this.usedBytes + bytes > this.budgetBytes) {
            break;
          }
          this.usedBytes += bytes;
          const bundle = JSON.parse(text) as NextStepBundle;
          this.cachedBundles.set(incidentId, bundle);

          // Prefetch ONLY low-res thumbnail (never high/medium media) if it fits inside byte budget
          if (
            bundle.thumbnailUrl.includes('tier=thumbnail') &&
            this.usedBytes + 32_000 <= this.budgetBytes &&
            !controller.signal.aborted
          ) {
            const fullThumbUrl = bundle.thumbnailUrl.startsWith('http')
              ? bundle.thumbnailUrl
              : `${this.proxyBaseUrl}${bundle.thumbnailUrl}`;
            if (!this.prefetchedThumbUrls.has(fullThumbUrl)) {
              const thumbRes = await this.fetchLowPriority(fullThumbUrl, controller.signal, {
                [HEADERS.MEDIA_TIER]: 'thumbnail',
              });
              if (thumbRes && thumbRes.ok) {
                await this.swBridge?.putPrefetchResponse(fullThumbUrl, thumbRes);
                const buf = await thumbRes.arrayBuffer();
                this.usedBytes += buf.byteLength;
                this.prefetchedThumbUrls.add(fullThumbUrl);
              }
            }
          }
        }
      }
    } catch {
      // AbortError or network drop during warning is expected and cleanly swallowed
    } finally {
      if (this.activeController === controller) {
        this.activeController = null;
        this.inFlight = false;
      }
    }

    return this.getDiagnostics();
  }

  private async fetchLowPriority(
    url: string,
    signal: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<Response | null> {
    if (signal.aborted) return null;
    const init: RequestInit & { priority?: 'high' | 'low' | 'auto' } = {
      method: 'GET',
      signal,
      priority: 'low',
      headers: {
        [HEADERS.CLIENT_TIER]: 'predictive',
        [HEADERS.CLIENT_STATE]: 'DEGRADING_WARNING',
        ...extraHeaders,
      },
    };
    return await this.fetchFn(url, init);
  }
}
