import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import {
  HEADERS,
  MEDIA_TIERS,
  PORTS,
  PROJECTION_MODES,
  runTriageCompute,
  type BatchSyncRequest,
  type BatchSyncResponse,
  type BenchmarkScenarioResult,
  type ClientTier,
  type ComputeQuery,
  type MediaTier,
  type MutationEnvelope,
  type NextStepBundle,
  type ProjectionMode,
  type TelemetrySnapshot,
} from '@webpulse/shared';
import { DEFAULT_DB_PATH, GatewayDatabase } from './db/database.js';
import { ASSET_FAMILIES, buildSeedDataset } from './db/seedData.js';
import { appendJsonlRecords, DEFAULT_RUNS_DIR } from './db/jsonl.js';
import {
  DEFAULT_ASSETS_DIR,
  assetsAlreadyGenerated,
  generateTieredAssets,
  getAssetFilePath,
} from './assets/generateAssets.js';
import { processMutationBatch } from './services/mutationProcessor.js';
import { SyncHub } from './ws/syncHub.js';

export interface GatewayAppOptions {
  dbPath?: string;
  assetsDir?: string;
  runsDir?: string;
  logger?: boolean;
  ensureSeeded?: boolean;
}

const VALID_MEDIA_TIERS = new Set<string>(MEDIA_TIERS);
const VALID_PROJECTIONS = new Set<string>(PROJECTION_MODES);

function computeEtag(input: string | Buffer): string {
  const hash = crypto.createHash('sha1').update(input).digest('hex').slice(0, 16);
  return `"${hash}"`;
}

export async function buildGatewayApp(options: GatewayAppOptions = {}): Promise<{
  app: FastifyInstance;
  db: GatewayDatabase;
  syncHub: SyncHub;
}> {
  const dbPath = options.dbPath ?? DEFAULT_DB_PATH;
  const assetsDir = options.assetsDir ?? DEFAULT_ASSETS_DIR;
  const runsDir = options.runsDir ?? DEFAULT_RUNS_DIR;
  const ensureSeeded = options.ensureSeeded ?? true;

  if (!assetsAlreadyGenerated(assetsDir)) {
    generateTieredAssets(assetsDir, false);
  }

  const db = new GatewayDatabase(dbPath);
  if (ensureSeeded && db.countIncidents() === 0) {
    const { incidents, steps } = buildSeedDataset();
    db.insertSeedData(incidents, steps);
  }

  const syncHub = new SyncHub();
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 8 * 1024 * 1024,
  });

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Content-Encoding',
      'Accept-Encoding',
      'If-None-Match',
      HEADERS.CLIENT_TIER,
      HEADERS.MEDIA_TIER,
      HEADERS.PROJECTION,
      HEADERS.CLIENT_STATE,
      HEADERS.IDEMPOTENCY_KEY,
      HEADERS.CAUSAL_SEQ,
    ],
    exposedHeaders: [
      'ETag',
      'Content-Encoding',
      HEADERS.ASSET_BYTES,
      HEADERS.MEDIA_TIER,
      'x-max-version',
      'x-raw-bytes',
    ],
  });

  await app.register(websocket);

  // Incoming Content-Encoding: gzip decompression (supports browser CompressionStream('gzip'))
  app.addHook('preParsing', async (request, _reply, payload) => {
    const encoding = request.headers['content-encoding'];
    if (typeof encoding === 'string' && encoding.toLowerCase().includes('gzip')) {
      delete request.headers['content-length'];
      const gunzip = zlib.createGunzip();
      payload.on('error', (err) => gunzip.destroy(err));
      payload.pipe(gunzip);
      return gunzip;
    }
    return payload;
  });

  // Outgoing Accept-Encoding: gzip response compression for JSON/text payloads
  app.addHook('onSend', async (request, reply, payload) => {
    const accept = request.headers['accept-encoding'];
    if (
      typeof accept !== 'string' ||
      !accept.toLowerCase().includes('gzip') ||
      reply.getHeader('content-encoding')
    ) {
      return payload;
    }

    const contentType = String(reply.getHeader('content-type') ?? '');
    if (!contentType.includes('application/json') && !contentType.includes('text/')) {
      return payload;
    }

    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) {
      return payload;
    }

    const rawBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
    if (rawBuf.length < 256) {
      return payload;
    }

    const compressed = zlib.gzipSync(rawBuf, { level: 6 });
    reply.header('x-raw-bytes', String(rawBuf.length));
    reply.header('content-encoding', 'gzip');
    reply.header('vary', 'Accept-Encoding');
    reply.removeHeader('content-length');
    return compressed;
  });

  app.addHook('onClose', async () => {
    syncHub.close();
    db.close();
  });

  // Health endpoint
  app.get('/health', async () => ({
    status: 'ok',
    service: 'webpulse-gateway',
    port: PORTS.GATEWAY,
    sqliteDriver: 'node:sqlite',
    incidentsCount: db.countIncidents(),
    maxVersion: db.getMaxIncidentVersion(),
  }));

  // Admin deterministic reset (used by Console & Automated Benchmark Runner)
  app.post('/api/admin/reset', async () => {
    const start = performance.now();
    db.clearAllTables();
    const { incidents, steps } = buildSeedDataset();
    db.insertSeedData(incidents, steps);
    const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
    return {
      status: 'reset',
      incidentsSeeded: incidents.length,
      stepsSeeded: steps.length,
      elapsedMs,
    };
  });

  // Tiered Media Delivery (Lever 4: Media Quality)
  app.get<{
    Params: { assetId: string };
    Querystring: { tier?: string };
  }>('/api/media/:assetId', async (request, reply) => {
    const { assetId } = request.params;
    const headerTier = request.headers[HEADERS.MEDIA_TIER];
    const requestedTier =
      (typeof headerTier === 'string' && headerTier.trim()) ||
      request.query.tier ||
      'high';

    if (!VALID_MEDIA_TIERS.has(requestedTier)) {
      return reply.code(400).send({ error: `Invalid media tier: ${requestedTier}` });
    }

    const tier = requestedTier as MediaTier;
    const filePath = getAssetFilePath(assetsDir, assetId, tier);
    if (!fs.existsSync(filePath)) {
      return reply.code(404).send({ error: `Media asset not found: ${assetId}` });
    }

    const buf = fs.readFileSync(filePath);
    const etag = computeEtag(`${assetId}:${tier}:${buf.length}`);

    reply.header('ETag', etag);
    reply.header('Cache-Control', 'public, max-age=3600');
    reply.header(HEADERS.MEDIA_TIER, tier);
    reply.header(HEADERS.ASSET_BYTES, String(buf.length));

    if (request.headers['if-none-match'] === etag) {
      return reply.code(304).send();
    }

    if (tier === 'text-only') {
      return reply.type('application/json').send(buf.toString('utf8'));
    }

    return reply.type('image/png').send(buf);
  });

  // Adaptive Incident Listing (Lever 2 & 5: Projection + Delta + ETag)
  app.get<{
    Querystring: { projection?: string; sinceVersion?: string };
  }>('/api/incidents', async (request, reply) => {
    const headerProj = request.headers[HEADERS.PROJECTION];
    const rawProjection =
      (typeof headerProj === 'string' && headerProj.trim()) ||
      request.query.projection ||
      'full';

    if (!VALID_PROJECTIONS.has(rawProjection)) {
      return reply.code(400).send({ error: `Invalid projection: ${rawProjection}` });
    }

    const projection = rawProjection as ProjectionMode;
    const sinceVersion =
      request.query.sinceVersion !== undefined ? Number(request.query.sinceVersion) : undefined;

    if (sinceVersion !== undefined && (!Number.isFinite(sinceVersion) || sinceVersion < 0)) {
      return reply.code(400).send({ error: 'Invalid sinceVersion parameter' });
    }

    const maxVersion = db.getMaxIncidentVersion();
    const items =
      projection === 'full'
        ? db.listIncidentsFull(sinceVersion, true)
        : db.listIncidentsCompact(sinceVersion);

    const etag = computeEtag(`${projection}:${sinceVersion ?? 'all'}:${maxVersion}:${items.length}`);
    reply.header('ETag', etag);
    reply.header('x-max-version', String(maxVersion));

    if (request.headers['if-none-match'] === etag) {
      return reply.code(304).send();
    }

    return {
      projection,
      sinceVersion: sinceVersion ?? null,
      maxVersion,
      count: items.length,
      incidents: items,
    };
  });

  // Single Incident Detail
  app.get<{ Params: { id: string } }>('/api/incidents/:id', async (request, reply) => {
    const inc = db.getIncidentById(request.params.id);
    if (!inc) {
      return reply.code(404).send({ error: `Incident not found: ${request.params.id}` });
    }
    const etag = computeEtag(`${inc.id}:${inc.version}:${inc.updatedAt}`);
    reply.header('ETag', etag);
    if (request.headers['if-none-match'] === etag) {
      return reply.code(304).send();
    }
    return inc;
  });

  // Compact Next-Step Prefetch Bundle (Lever 1: Budgeted Resource Loading)
  app.get<{ Params: { id: string } }>('/api/incidents/:id/next-bundle', async (request, reply) => {
    const inc = db.getIncidentById(request.params.id);
    if (!inc) {
      return reply.code(404).send({ error: `Incident not found: ${request.params.id}` });
    }
    const steps = inc.steps ?? [];
    const remaining = steps.filter((s) => !s.completed);
    const nextStep = remaining[0] ?? null;
    const assetMeta = ASSET_FAMILIES.find((a) => a.assetId === inc.mediaAssetId);
    const thumbPath = getAssetFilePath(assetsDir, inc.mediaAssetId, 'thumbnail');
    const thumbBytes = fs.existsSync(thumbPath) ? fs.statSync(thumbPath).size : 25_000;

    const bundle: NextStepBundle = {
      incidentId: inc.id,
      version: inc.version,
      nextStep,
      remainingSteps: remaining.length,
      thumbnailUrl: `/api/media/${inc.mediaAssetId}?tier=thumbnail`,
      textSummary: `${inc.title} [${inc.severity.toUpperCase()} / ${inc.status}] - ${assetMeta?.caption ?? inc.mediaAssetId}`,
      dominantColor: assetMeta?.dominantColor ?? '#1e293b',
      byteEstimate: thumbBytes + 600,
    };

    const etag = computeEtag(`bundle:${inc.id}:${inc.version}:${remaining.length}`);
    reply.header('ETag', etag);
    if (request.headers['if-none-match'] === etag) {
      return reply.code(304).send();
    }
    return bundle;
  });

  // Server-Side Triage Compute (Lever 7: Computation Location - Server side)
  app.post<{ Body: ComputeQuery }>('/api/compute/triage-analytics', async (request, reply) => {
    const body = request.body;
    if (!body || typeof body !== 'object' || !body.weights) {
      return reply.code(400).send({ error: 'ComputeQuery with weights is required' });
    }
    const query: ComputeQuery = {
      search: typeof body.search === 'string' ? body.search : '',
      sector: body.sector ?? 'all',
      severity: body.severity ?? 'all',
      status: body.status ?? 'all',
      weights: body.weights,
    };
    const incidents = db.listIncidentsFull(undefined, true);
    return runTriageCompute(incidents, query, 'server');
  });

  // Idempotent Batch Mutation Replay with LWW + Per-Item 400/409 Isolation
  app.post<{ Body: BatchSyncRequest }>('/api/mutations/batch', async (request, reply) => {
    const body = request.body;
    if (!body || !Array.isArray(body.mutations)) {
      return reply.code(400).send({ error: 'Request body must include mutations array' });
    }

    const nowMs = Date.now();
    const { results, changedIncidentIds } = processMutationBatch(db, body.mutations, nowMs);

    if (changedIncidentIds.length > 0) {
      syncHub.notifyIncidentChanges(changedIncidentIds, db.getMaxIncidentVersion());
    }

    const response: BatchSyncResponse = {
      processedAt: nowMs,
      results,
    };
    return response;
  });

  // Single-Incident Direct Patch (convenience endpoint for Naive / direct edits)
  app.patch<{
    Params: { id: string };
    Body: {
      clientId?: string;
      causalSeq?: number;
      baseVersion?: number;
      conflictMode?: 'lww' | 'strict';
      clientTimestamp?: number;
      fieldPatches?: MutationEnvelope['fieldPatches'];
    };
  }>('/api/incidents/:id', async (request, reply) => {
    const headerKey = request.headers[HEADERS.IDEMPOTENCY_KEY];
    const headerSeq = request.headers[HEADERS.CAUSAL_SEQ];
    const idempotencyKey =
      typeof headerKey === 'string' && headerKey.trim().length > 0
        ? headerKey
        : `direct-${request.params.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const body = request.body ?? {};
    const envelope: MutationEnvelope = {
      idempotencyKey,
      clientId: body.clientId ?? 'direct-client',
      causalSeq:
        body.causalSeq ??
        (typeof headerSeq === 'string' && Number.isFinite(Number(headerSeq)) ? Number(headerSeq) : 0),
      incidentId: request.params.id,
      baseVersion: body.baseVersion ?? 0,
      fieldPatches: body.fieldPatches ?? {},
      clientTimestamp: body.clientTimestamp ?? Date.now(),
      conflictMode: body.conflictMode ?? 'lww',
      priority: 'high',
    };

    const { results, changedIncidentIds } = processMutationBatch(db, [envelope]);
    const item = results[0]!;

    if (changedIncidentIds.length > 0) {
      syncHub.notifyIncidentChanges(changedIncidentIds, db.getMaxIncidentVersion());
    }

    return reply.code(item.httpStatus).send(item);
  });

  // Out-of-Band Telemetry Ingest & Live Stream (Observability Console)
  app.post<{ Body: { events: TelemetrySnapshot[] } }>(
    '/api/telemetry/batch',
    async (request, reply) => {
      const events = request.body?.events;
      if (!Array.isArray(events)) {
        return reply.code(400).send({ error: 'Expected { events: TelemetrySnapshot[] }' });
      }
      if (events.length === 0) {
        return { accepted: 0 };
      }

      db.insertTelemetryBatch(events);

      // Persist to per-run JSONL artifact
      const byRun = new Map<string, TelemetrySnapshot[]>();
      for (const e of events) {
        const list = byRun.get(e.runId) ?? [];
        list.push(e);
        byRun.set(e.runId, list);
      }
      const recordedAt = Date.now();
      for (const [runId, runEvents] of byRun.entries()) {
        appendJsonlRecords(
          runId,
          runEvents.map((ev) => ({ kind: 'telemetry', recordedAt, payload: ev })),
          runsDir,
        );
      }

      syncHub.broadcastTelemetry(events);
      return { accepted: events.length };
    },
  );

  app.get<{ Querystring: { runId?: string; clientTier?: ClientTier } }>(
    '/api/telemetry/events',
    async (request, reply) => {
      const { runId, clientTier } = request.query;
      if (!runId) {
        return reply.code(400).send({ error: 'runId query parameter is required' });
      }
      return {
        runId,
        events: db.listTelemetryEvents(runId, clientTier),
      };
    },
  );

  app.get('/api/telemetry/stream', (request, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);

    const unsubscribe = syncHub.addTelemetryListener((events) => {
      reply.raw.write(`event: telemetry\ndata: ${JSON.stringify({ events })}\n\n`);
    });

    request.raw.on('close', () => {
      unsubscribe();
    });
  });

  // Benchmark Runs Persistence
  app.post<{ Body: { runId: string; result: BenchmarkScenarioResult } }>(
    '/api/benchmarks',
    async (request, reply) => {
      const { runId, result } = request.body ?? {};
      if (!runId || !result) {
        return reply.code(400).send({ error: 'runId and result are required' });
      }
      db.saveBenchmarkRun(runId, result);
      appendJsonlRecords(
        runId,
        [{ kind: 'benchmark', recordedAt: Date.now(), payload: result }],
        runsDir,
      );
      return { saved: true, runId };
    },
  );

  app.get<{ Querystring: { limit?: string } }>('/api/benchmarks', async (request) => {
    const limit = request.query.limit ? Math.max(1, Math.min(100, Number(request.query.limit))) : 25;
    return {
      runs: db.listBenchmarkRuns(limit),
    };
  });

  // Lightweight WebSocket Sync & Heartbeat Channel
  app.get('/ws', { websocket: true }, (socket) => {
    syncHub.registerSyncSocket(socket);
  });

  // Live Telemetry WebSocket for Observability Console
  app.get('/ws/telemetry', { websocket: true }, (socket) => {
    syncHub.registerTelemetrySocket(socket);
  });

  return { app, db, syncHub };
}
