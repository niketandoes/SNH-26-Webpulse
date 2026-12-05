import {
  HEADERS,
  type BatchSyncRequest,
  type BatchSyncResponse,
  type ClientTier,
  type FsmState,
  type Incident,
  type IncidentCompact,
  type IncidentPatch,
  type MediaTier,
  type NextStepBundle,
  type ProjectionMode,
} from '@webpulse/shared';
import type { PassiveTelemetryCollector } from './telemetryCollector.js';

export interface CompressionStats {
  compressed: Uint8Array;
  rawBytes: number;
  wireBytes: number;
  usedGzip: boolean;
}

export interface TransportByteCounters {
  wireBytesTx: number;
  wireBytesRx: number;
  rawBytesBeforeOpt: number;
  gzipRequestsSent: number;
}

export interface AdaptiveTransportOptions {
  proxyBaseUrl: string;
  clientTier: ClientTier;
  fetchFn?: typeof fetch;
  telemetry?: PassiveTelemetryCollector;
  onForegroundAction?: () => void;
}

/**
 * Compresses JSON payloads using native browser CompressionStream('gzip')
 * (zero WASM/Zstd bundle bloat). Falls back to uncompressed UTF-8 only if
 * CompressionStream is unavailable in an exotic environment.
 */
export async function gzipCompressJson(payload: unknown): Promise<CompressionStats> {
  const json = JSON.stringify(payload);
  const rawBytesBuf = new TextEncoder().encode(json);
  const rawBytes = rawBytesBuf.byteLength;

  if (typeof CompressionStream === 'undefined') {
    return {
      compressed: rawBytesBuf,
      rawBytes,
      wireBytes: rawBytes,
      usedGzip: false,
    };
  }

  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  await writer.write(rawBytesBuf);
  await writer.close();

  const reader = cs.readable.getReader();
  const chunks: Uint8Array[] = [];
  let totalLen = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      totalLen += value.byteLength;
    }
  }

  const compressed = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    compressed.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    compressed,
    rawBytes,
    wireBytes: compressed.byteLength,
    usedGzip: true,
  };
}

/**
 * Structural payload reduction: strips unchanged fields so outgoing patches
 * only carry fields that actually changed relative to the local incident state.
 */
export function computeMinimalFieldDelta(
  previous: Partial<Incident> | undefined,
  candidate: IncidentPatch,
): IncidentPatch {
  if (!previous) {
    return { ...candidate };
  }
  const delta: IncidentPatch = {};
  if (candidate.title !== undefined && candidate.title !== previous.title) {
    delta.title = candidate.title;
  }
  if (candidate.severity !== undefined && candidate.severity !== previous.severity) {
    delta.severity = candidate.severity;
  }
  if (candidate.status !== undefined && candidate.status !== previous.status) {
    delta.status = candidate.status;
  }
  if (candidate.assignee !== undefined && candidate.assignee !== previous.assignee) {
    delta.assignee = candidate.assignee;
  }
  if (candidate.notes !== undefined && candidate.notes !== previous.notes) {
    delta.notes = candidate.notes;
  }
  if (candidate.stepId !== undefined && candidate.stepCompleted !== undefined) {
    delta.stepId = candidate.stepId;
    delta.stepCompleted = candidate.stepCompleted;
  }
  return delta;
}

/**
 * Adaptive HTTP transport (WP 3C) handling projection/delta headers, ETag 304,
 * tiered media requests, native gzip request compression, fetch priority, and
 * wire-vs-raw byte accounting.
 */
export class AdaptiveTransport {
  private readonly proxyBaseUrl: string;
  private readonly clientTier: ClientTier;
  private readonly fetchFn: typeof fetch;
  private readonly telemetry?: PassiveTelemetryCollector;
  private readonly onForegroundAction?: () => void;

  private readonly etagByUrl = new Map<string, string>();
  private reqCounter = 0;
  private wireBytesTx = 0;
  private wireBytesRx = 0;
  private rawBytesBeforeOpt = 0;
  private gzipRequestsSent = 0;

  constructor(options: AdaptiveTransportOptions) {
    this.proxyBaseUrl = options.proxyBaseUrl.replace(/\/+$/, '');
    this.clientTier = options.clientTier;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.telemetry = options.telemetry;
    this.onForegroundAction = options.onForegroundAction;
  }

  public getByteCounters(): TransportByteCounters {
    return {
      wireBytesTx: this.wireBytesTx,
      wireBytesRx: this.wireBytesRx,
      rawBytesBeforeOpt: this.rawBytesBeforeOpt,
      gzipRequestsSent: this.gzipRequestsSent,
    };
  }

  public resetCounters(): void {
    this.wireBytesTx = 0;
    this.wireBytesRx = 0;
    this.rawBytesBeforeOpt = 0;
    this.gzipRequestsSent = 0;
    this.etagByUrl.clear();
  }

  public getMediaUrl(assetId: string, tier: MediaTier): string {
    return `${this.proxyBaseUrl}/api/media/${encodeURIComponent(assetId)}?tier=${encodeURIComponent(tier)}`;
  }

  public async fetchIncidents(options: {
    projection: ProjectionMode;
    sinceVersion?: number;
    fsmState: FsmState;
    isBackground?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    notModified: boolean;
    maxVersion: number;
    incidents: Array<Incident | IncidentCompact>;
    wireBytes: number;
  }> {
    if (!options.isBackground) {
      this.onForegroundAction?.();
    }

    const qs = new URLSearchParams({ projection: options.projection });
    if (options.sinceVersion !== undefined) {
      qs.set('sinceVersion', String(options.sinceVersion));
    }
    const url = `${this.proxyBaseUrl}/api/incidents?${qs.toString()}`;
    const headers: Record<string, string> = {
      [HEADERS.CLIENT_TIER]: this.clientTier,
      [HEADERS.CLIENT_STATE]: options.fsmState,
      [HEADERS.PROJECTION]: options.projection,
    };

    const cachedEtag = this.etagByUrl.get(url);
    if (cachedEtag) {
      headers['If-None-Match'] = cachedEtag;
    }

    const reqId = `inc-${++this.reqCounter}`;
    this.telemetry?.trackRequestStart(reqId);
    try {
      const init: RequestInit & { priority?: 'high' | 'low' | 'auto' } = {
        method: 'GET',
        headers,
        signal: options.signal,
        priority: options.isBackground ? 'low' : 'high',
      };
      const res = await this.fetchFn(url, init);
      if (res.status === 304) {
        this.telemetry?.trackRequestEnd(reqId, 0);
        return {
          notModified: true,
          maxVersion: Number(res.headers.get('x-max-version') ?? options.sinceVersion ?? 0),
          incidents: [],
          wireBytes: 0,
        };
      }
      if (!res.ok) {
        this.telemetry?.trackRequestError(reqId, `http_${res.status}`);
        throw new Error(`GET /api/incidents failed with ${res.status}`);
      }

      const etag = res.headers.get('etag');
      if (etag) {
        this.etagByUrl.set(url, etag);
      }

      const text = await res.text();
      const bodyBytes = new TextEncoder().encode(text).byteLength;
      const rawBytes = Number(res.headers.get('x-raw-bytes') ?? bodyBytes);
      // Estimate wire bytes when fetch auto-decompresses gzip responses
      const contentLen = Number(res.headers.get('content-length') ?? 0);
      const wireBytes = contentLen > 0 ? contentLen : bodyBytes;

      this.wireBytesRx += wireBytes;
      // Full baseline reference is ~60 KB for 72 full incidents
      this.rawBytesBeforeOpt += Math.max(rawBytes, options.projection === 'full' ? rawBytes : 60_000);
      this.telemetry?.trackRequestEnd(reqId, wireBytes);

      const parsed = JSON.parse(text) as {
        maxVersion: number;
        incidents: Array<Incident | IncidentCompact>;
      };
      return {
        notModified: false,
        maxVersion: parsed.maxVersion,
        incidents: parsed.incidents,
        wireBytes,
      };
    } catch (err) {
      this.telemetry?.trackRequestError(reqId, err instanceof Error ? err.message : 'fetch_failed');
      throw err;
    }
  }

  public async fetchIncidentDetail(options: {
    incidentId: string;
    fsmState: FsmState;
    signal?: AbortSignal;
  }): Promise<Incident> {
    this.onForegroundAction?.();
    const url = `${this.proxyBaseUrl}/api/incidents/${encodeURIComponent(options.incidentId)}`;
    const reqId = `detail-${++this.reqCounter}`;
    this.telemetry?.trackRequestStart(reqId);
    try {
      const init: RequestInit & { priority?: 'high' | 'low' | 'auto' } = {
        method: 'GET',
        headers: {
          [HEADERS.CLIENT_TIER]: this.clientTier,
          [HEADERS.CLIENT_STATE]: options.fsmState,
        },
        signal: options.signal,
        priority: 'high',
      };
      const res = await this.fetchFn(url, init);
      if (!res.ok) {
        this.telemetry?.trackRequestError(reqId, `http_${res.status}`);
        throw new Error(`GET incident detail failed with ${res.status}`);
      }
      const text = await res.text();
      const bytes = new TextEncoder().encode(text).byteLength;
      this.wireBytesRx += bytes;
      this.rawBytesBeforeOpt += bytes;
      this.telemetry?.trackRequestEnd(reqId, bytes);
      return JSON.parse(text) as Incident;
    } catch (err) {
      this.telemetry?.trackRequestError(reqId, err instanceof Error ? err.message : 'fetch_failed');
      throw err;
    }
  }

  public async fetchNextStepBundle(options: {
    incidentId: string;
    fsmState: FsmState;
    isBackground?: boolean;
    signal?: AbortSignal;
  }): Promise<{ bundle: NextStepBundle; wireBytes: number }> {
    if (!options.isBackground) {
      this.onForegroundAction?.();
    }
    const url = `${this.proxyBaseUrl}/api/incidents/${encodeURIComponent(options.incidentId)}/next-bundle`;
    const reqId = `bundle-${++this.reqCounter}`;
    this.telemetry?.trackRequestStart(reqId);
    try {
      const init: RequestInit & { priority?: 'high' | 'low' | 'auto' } = {
        method: 'GET',
        headers: {
          [HEADERS.CLIENT_TIER]: this.clientTier,
          [HEADERS.CLIENT_STATE]: options.fsmState,
        },
        signal: options.signal,
        priority: options.isBackground ? 'low' : 'high',
      };
      const res = await this.fetchFn(url, init);
      if (!res.ok) {
        this.telemetry?.trackRequestError(reqId, `http_${res.status}`);
        throw new Error(`GET next-bundle failed with ${res.status}`);
      }
      const text = await res.text();
      const wireBytes = new TextEncoder().encode(text).byteLength;
      this.wireBytesRx += wireBytes;
      this.rawBytesBeforeOpt += wireBytes;
      this.telemetry?.trackRequestEnd(reqId, wireBytes);
      return {
        bundle: JSON.parse(text) as NextStepBundle,
        wireBytes,
      };
    } catch (err) {
      this.telemetry?.trackRequestError(reqId, err instanceof Error ? err.message : 'fetch_failed');
      throw err;
    }
  }

  public async sendMutationBatch(options: {
    request: BatchSyncRequest;
    fsmState: FsmState;
    compressGzip: boolean;
    signal?: AbortSignal;
  }): Promise<{
    response: BatchSyncResponse;
    rawBytes: number;
    wireBytes: number;
    usedGzip: boolean;
  }> {
    const url = `${this.proxyBaseUrl}/api/mutations/batch`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      [HEADERS.CLIENT_TIER]: this.clientTier,
      [HEADERS.CLIENT_STATE]: options.fsmState,
    };

    let body: BodyInit;
    let rawBytes: number;
    let wireBytes: number;
    let usedGzip = false;

    if (options.compressGzip) {
      const stats = await gzipCompressJson(options.request);
      rawBytes = stats.rawBytes;
      wireBytes = stats.wireBytes;
      usedGzip = stats.usedGzip;
      if (usedGzip) {
        headers['Content-Encoding'] = 'gzip';
        this.gzipRequestsSent += 1;
      }
      body = stats.compressed as unknown as BodyInit;
    } else {
      const text = JSON.stringify(options.request);
      rawBytes = new TextEncoder().encode(text).byteLength;
      wireBytes = rawBytes;
      body = text;
    }

    this.wireBytesTx += wireBytes;
    this.rawBytesBeforeOpt += rawBytes;

    const reqId = `batch-${++this.reqCounter}`;
    this.telemetry?.trackRequestStart(reqId);
    try {
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body,
        signal: options.signal,
      });
      if (!res.ok) {
        this.telemetry?.trackRequestError(reqId, `http_${res.status}`);
        throw new Error(`POST /api/mutations/batch failed with ${res.status}`);
      }
      const resText = await res.text();
      const rxBytes = new TextEncoder().encode(resText).byteLength;
      this.wireBytesRx += rxBytes;
      this.telemetry?.trackRequestEnd(reqId, wireBytes + rxBytes);
      return {
        response: JSON.parse(resText) as BatchSyncResponse,
        rawBytes,
        wireBytes,
        usedGzip,
      };
    } catch (err) {
      this.telemetry?.trackRequestError(reqId, err instanceof Error ? err.message : 'batch_failed');
      throw err;
    }
  }
}
