import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import {
  PORTS,
  type ChaosStatusSnapshot,
  type ClientTier,
  type TraceFrame,
  type TraceScenarioId,
} from '@webpulse/shared';
import { ChaosPipeServer } from './pipeServer.js';
import { getFrameAtTime, PASSTHROUGH_FRAME, SCENARIOS, TICK_MS } from './scenarios.js';

export interface ChaosClusterOptions {
  controlPort?: number;
  listenHost?: string;
  pipePorts?: Record<ClientTier, number>;
  upstreamHost?: string;
  upstreamPort?: number;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(body));
}

export class ChaosCluster {
  private readonly controlPort: number;
  private readonly listenHost: string;
  private actualControlPort: number;
  private readonly controlServer: http.Server;
  private readonly eventsWss: WebSocketServer;
  private readonly eventClients = new Set<WebSocket>();
  public readonly pipes: Record<ClientTier, ChaosPipeServer>;

  private running = false;
  private runId: string | null = null;
  private scenarioId: TraceScenarioId | null = null;
  private startedAtPerfMs = 0;
  private elapsedMs = 0;
  private timeScale = 1;
  private runSeed = 1337;
  private activeFrame: TraceFrame = PASSTHROUGH_FRAME;
  private overrideFrame: TraceFrame | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ChaosClusterOptions = {}) {
    this.controlPort = options.controlPort ?? PORTS.CHAOS_CONTROL;
    this.listenHost = options.listenHost ?? process.env.HOST ?? '127.0.0.1';
    this.actualControlPort = this.controlPort;
    const upstreamHost = options.upstreamHost ?? process.env.GATEWAY_HOST ?? '127.0.0.1';
    const upstreamPort = options.upstreamPort ?? PORTS.GATEWAY;

    const pipePorts = options.pipePorts ?? {
      naive: PORTS.CHAOS_PIPE_NAIVE,
      reactive: PORTS.CHAOS_PIPE_REACTIVE,
      predictive: PORTS.CHAOS_PIPE_PREDICTIVE,
    };

    const clockCtx = {
      getFrame: () => this.overrideFrame ?? this.activeFrame,
      getSeed: () => this.runSeed,
      getTimeBucket: () => Math.floor(this.elapsedMs / TICK_MS),
    };

    this.pipes = {
      naive: new ChaosPipeServer({
        tier: 'naive',
        listenPort: pipePorts.naive,
        listenHost: this.listenHost,
        upstreamHost,
        upstreamPort,
        clock: clockCtx,
      }),
      reactive: new ChaosPipeServer({
        tier: 'reactive',
        listenPort: pipePorts.reactive,
        listenHost: this.listenHost,
        upstreamHost,
        upstreamPort,
        clock: clockCtx,
      }),
      predictive: new ChaosPipeServer({
        tier: 'predictive',
        listenPort: pipePorts.predictive,
        listenHost: this.listenHost,
        upstreamHost,
        upstreamPort,
        clock: clockCtx,
      }),
    };

    this.controlServer = http.createServer((req, res) => {
      void this.handleControlRequest(req, res);
    });

    this.eventsWss = new WebSocketServer({ noServer: true });
    this.controlServer.on('upgrade', (req, socket, head) => {
      if (req.url === '/events') {
        this.eventsWss.handleUpgrade(req, socket, head, (ws) => {
          this.eventClients.add(ws);
          ws.send(JSON.stringify({ type: 'status', snapshot: this.getStatus() }));
          ws.on('close', () => {
            this.eventClients.delete(ws);
          });
        });
      } else {
        socket.destroy();
      }
    });
  }

  public async start(): Promise<{
    controlPort: number;
    pipePorts: Record<ClientTier, number>;
  }> {
    const [naivePort, reactivePort, predictivePort] = await Promise.all([
      this.pipes.naive.start(),
      this.pipes.reactive.start(),
      this.pipes.predictive.start(),
    ]);

    await new Promise<void>((resolve, reject) => {
      this.controlServer.once('error', reject);
      this.controlServer.listen(this.controlPort, this.listenHost, () => {
        this.controlServer.off('error', reject);
        const addr = this.controlServer.address() as AddressInfo | null;
        if (addr) {
          this.actualControlPort = addr.port;
        }
        resolve();
      });
    });

    return {
      controlPort: this.actualControlPort,
      pipePorts: {
        naive: naivePort,
        reactive: reactivePort,
        predictive: predictivePort,
      },
    };
  }

  public async stop(): Promise<void> {
    this.stopRun();
    for (const ws of this.eventClients) {
      ws.close();
    }
    this.eventClients.clear();

    await Promise.all([
      this.pipes.naive.stop(),
      this.pipes.reactive.stop(),
      this.pipes.predictive.stop(),
      new Promise<void>((resolve) => {
        this.eventsWss.close(() => {
          this.controlServer.close(() => resolve());
        });
      }),
    ]);
  }

  public startRun(
    scenarioId: TraceScenarioId,
    options?: { runId?: string; timeScale?: number; seed?: number },
  ): ChaosStatusSnapshot {
    const scenario = SCENARIOS[scenarioId];
    if (!scenario) {
      throw new Error(`Unknown scenario: ${scenarioId}`);
    }

    this.stopRun();
    this.overrideFrame = null;
    this.resetPipeMetrics();

    this.running = true;
    this.scenarioId = scenarioId;
    this.runId = options?.runId ?? `run-${scenarioId}-${Date.now()}`;
    this.timeScale = options?.timeScale && options.timeScale > 0 ? options.timeScale : 1;
    this.runSeed = options?.seed ?? 1337;
    this.startedAtPerfMs = performance.now();
    this.elapsedMs = 0;
    this.activeFrame = getFrameAtTime(scenario, 0);

    const tickInterval = Math.max(20, Math.round(TICK_MS / this.timeScale));
    this.clockTimer = setInterval(() => {
      this.onClockTick();
    }, tickInterval);
    this.clockTimer.unref();

    this.broadcastStatus();
    return this.getStatus();
  }

  public stopRun(): ChaosStatusSnapshot {
    if (this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
    this.running = false;
    this.activeFrame = PASSTHROUGH_FRAME;
    this.overrideFrame = null;
    this.broadcastStatus();
    return this.getStatus();
  }

  public resetAll(): ChaosStatusSnapshot {
    this.stopRun();
    this.runId = null;
    this.scenarioId = null;
    this.elapsedMs = 0;
    this.resetPipeMetrics();
    this.broadcastStatus();
    return this.getStatus();
  }

  public setOverrideFrame(frame: TraceFrame | null): ChaosStatusSnapshot {
    const prevBw = (this.overrideFrame ?? this.activeFrame).bandwidthKbps;
    this.overrideFrame = frame;
    const nextBw = (this.overrideFrame ?? this.activeFrame).bandwidthKbps;

    // Synchronized instant cut across all 3 pipes on transition into 0 kbps blackout
    if (prevBw > 0 && nextBw <= 0) {
      this.terminateAllPipesInFlight();
    }

    this.broadcastStatus();
    return this.getStatus();
  }

  public getStatus(): ChaosStatusSnapshot {
    return {
      running: this.running,
      runId: this.runId,
      scenarioId: this.scenarioId,
      elapsedMs: Math.round(this.elapsedMs),
      activeFrame: this.overrideFrame ?? this.activeFrame,
      pipes: {
        naive: this.pipes.naive.getMetrics(),
        reactive: this.pipes.reactive.getMetrics(),
        predictive: this.pipes.predictive.getMetrics(),
      },
    };
  }

  private resetPipeMetrics(): void {
    this.pipes.naive.resetMetrics();
    this.pipes.reactive.resetMetrics();
    this.pipes.predictive.resetMetrics();
  }

  private terminateAllPipesInFlight(): void {
    // Synchronous fan-out guarantees all 3 pipes drop sockets within <50ms of the same tick
    this.pipes.naive.terminateAllInFlight(true);
    this.pipes.reactive.terminateAllInFlight(true);
    this.pipes.predictive.terminateAllInFlight(true);
  }

  private onClockTick(): void {
    if (!this.running || !this.scenarioId) {
      return;
    }
    const scenario = SCENARIOS[this.scenarioId];
    const prevBw = this.activeFrame.bandwidthKbps;

    this.elapsedMs = (performance.now() - this.startedAtPerfMs) * this.timeScale;
    if (this.elapsedMs >= scenario.durationMs) {
      this.elapsedMs = scenario.durationMs;
      this.running = false;
      this.activeFrame = PASSTHROUGH_FRAME;
      if (this.clockTimer) {
        clearInterval(this.clockTimer);
        this.clockTimer = null;
      }
      this.broadcastStatus();
      return;
    }

    const nextFrame = getFrameAtTime(scenario, this.elapsedMs);
    this.activeFrame = nextFrame;

    // Entering blackout -> immediately terminate in-flight sockets across all 3 pipes
    if (prevBw > 0 && nextFrame.bandwidthKbps <= 0) {
      this.terminateAllPipesInFlight();
    }

    this.broadcastStatus();
  }

  private broadcastStatus(): void {
    if (this.eventClients.size === 0) {
      return;
    }
    const payload = JSON.stringify({ type: 'status', snapshot: this.getStatus() });
    for (const ws of this.eventClients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  private async handleControlRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    const url = req.url ?? '/';

    if (req.method === 'GET' && url === '/health') {
      writeJson(res, 200, {
        status: 'ok',
        service: 'webpulse-chaos-proxy',
        controlPort: this.actualControlPort,
        pipePorts: {
          naive: this.pipes.naive.getPort(),
          reactive: this.pipes.reactive.getPort(),
          predictive: this.pipes.predictive.getPort(),
        },
      });
      return;
    }

    if (req.method === 'GET' && url === '/scenarios') {
      const list = Object.values(SCENARIOS).map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        durationMs: s.durationMs,
        hasPrecursor: s.hasPrecursor,
        frameCount: s.frames.length,
      }));
      writeJson(res, 200, { scenarios: list });
      return;
    }

    if (req.method === 'GET' && url === '/status') {
      writeJson(res, 200, this.getStatus());
      return;
    }

    if (req.method === 'POST' && url === '/run/start') {
      try {
        const body = await readJsonBody(req);
        const scenarioId = body.scenarioId as TraceScenarioId | undefined;
        if (!scenarioId || !(scenarioId in SCENARIOS)) {
          writeJson(res, 400, { error: `Invalid scenarioId: ${String(scenarioId)}` });
          return;
        }
        const snapshot = this.startRun(scenarioId, {
          runId: typeof body.runId === 'string' ? body.runId : undefined,
          timeScale: typeof body.timeScale === 'number' ? body.timeScale : undefined,
          seed: typeof body.seed === 'number' ? body.seed : undefined,
        });
        writeJson(res, 200, snapshot);
      } catch (err) {
        writeJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid JSON body' });
      }
      return;
    }

    if (req.method === 'POST' && url === '/run/stop') {
      writeJson(res, 200, this.stopRun());
      return;
    }

    if (req.method === 'POST' && url === '/run/reset') {
      writeJson(res, 200, this.resetAll());
      return;
    }

    if (req.method === 'POST' && url === '/override') {
      try {
        const body = await readJsonBody(req);
        if (body.clear === true) {
          writeJson(res, 200, this.setOverrideFrame(null));
          return;
        }
        const frame: TraceFrame = {
          tMs: typeof body.tMs === 'number' ? body.tMs : 0,
          bandwidthKbps: typeof body.bandwidthKbps === 'number' ? body.bandwidthKbps : 20_000,
          latencyMs: typeof body.latencyMs === 'number' ? body.latencyMs : 20,
          jitterMs: typeof body.jitterMs === 'number' ? body.jitterMs : 0,
          dropRate: typeof body.dropRate === 'number' ? body.dropRate : 0,
          resetProbability: typeof body.resetProbability === 'number' ? body.resetProbability : 0,
          labelDegradingSoon: body.labelDegradingSoon === 1 ? 1 : 0,
        };
        writeJson(res, 200, this.setOverrideFrame(frame));
      } catch (err) {
        writeJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid override body' });
      }
      return;
    }

    writeJson(res, 404, { error: `Unknown chaos control route: ${req.method} ${url}` });
  }
}
