import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import type { ChaosPipeMetrics, ClientTier, TraceFrame } from '@webpulse/shared';
import { deterministicJitterMs, deterministicUnit } from './prng.js';
import { TokenBucketTransform } from './tokenBucket.js';

export interface PipeClockContext {
  getFrame: () => TraceFrame;
  getSeed: () => number;
  getTimeBucket: () => number;
}

export interface ChaosPipeOptions {
  tier: ClientTier;
  listenPort: number;
  listenHost?: string;
  upstreamHost: string;
  upstreamPort: number;
  clock: PipeClockContext;
}

interface ActiveTransfer {
  terminate: () => void;
}

/**
 * Isolated HTTP + WebSocket reverse proxy pipe for a single client tier.
 * Each pipe owns its own http.Server, WebSocketServer, and http.Agent so
 * Naive (:5001), Reactive (:5002), and Predictive (:5003) clients never share
 * TCP pools, queues, or sockets.
 */
export class ChaosPipeServer {
  public readonly tier: ClientTier;
  private readonly listenPort: number;
  private readonly listenHost: string;
  private readonly upstreamHost: string;
  private readonly upstreamPort: number;
  private readonly clock: PipeClockContext;

  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly agent: http.Agent;
  private readonly activeTransfers = new Set<ActiveTransfer>();

  private actualPort: number;
  private requestCounter = 0;
  private activeConnections = 0;
  private bytesTx = 0;
  private bytesRx = 0;
  private droppedRequests = 0;
  private forcedResets = 0;

  constructor(options: ChaosPipeOptions) {
    this.tier = options.tier;
    this.listenPort = options.listenPort;
    this.listenHost = options.listenHost ?? '127.0.0.1';
    this.actualPort = options.listenPort;
    this.upstreamHost = options.upstreamHost;
    this.upstreamPort = options.upstreamPort;
    this.clock = options.clock;

    this.agent = new http.Agent({
      keepAlive: false,
      maxSockets: 64,
    });

    this.server = http.createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });

    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      this.handleWsUpgrade(req, socket, head);
    });
  }

  public async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.listenPort, this.listenHost, () => {
        this.server.off('error', reject);
        const addr = this.server.address() as AddressInfo | null;
        if (addr) {
          this.actualPort = addr.port;
        }
        resolve();
      });
    });
    return this.actualPort;
  }

  public async stop(): Promise<void> {
    this.terminateAllInFlight(false);
    this.agent.destroy();
    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        this.server.close(() => resolve());
      });
    });
  }

  public getPort(): number {
    return this.actualPort;
  }

  public resetMetrics(): void {
    this.requestCounter = 0;
    this.bytesTx = 0;
    this.bytesRx = 0;
    this.droppedRequests = 0;
    this.forcedResets = 0;
  }

  public getMetrics(): ChaosPipeMetrics {
    return {
      tier: this.tier,
      port: this.actualPort,
      activeConnections: this.activeConnections,
      bytesTx: this.bytesTx,
      bytesRx: this.bytesRx,
      droppedRequests: this.droppedRequests,
      forcedResets: this.forcedResets,
    };
  }

  /**
   * Immediately severs all in-flight HTTP and WebSocket sockets on this pipe
   * when the Master Trace Clock enters a 0 kbps blackout.
   */
  public terminateAllInFlight(countAsReset = true): void {
    for (const transfer of [...this.activeTransfers]) {
      if (countAsReset) {
        this.forcedResets += 1;
      }
      transfer.terminate();
    }
    this.activeTransfers.clear();
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const reqIndex = ++this.requestCounter;
    const frame = this.clock.getFrame();
    const seed = this.clock.getSeed();
    const bucket = this.clock.getTimeBucket();

    // Immediate blackout or deterministic pre-flight drop -> genuine socket reset
    if (frame.bandwidthKbps <= 0) {
      this.droppedRequests += 1;
      this.forcedResets += 1;
      req.socket.destroy();
      return;
    }

    const isPreflight = req.method === 'OPTIONS';
    if (!isPreflight && frame.dropRate > 0) {
      const roll = deterministicUnit(seed, bucket, reqIndex);
      if (roll < frame.dropRate) {
        this.droppedRequests += 1;
        this.forcedResets += 1;
        req.socket.destroy();
        return;
      }
    }

    this.activeConnections += 1;
    let finished = false;
    let upstreamReq: http.ClientRequest | null = null;
    let upstreamBucket: TokenBucketTransform | null = null;
    let downstreamBucket: TokenBucketTransform | null = null;
    let latencyTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (finished) {
        return;
      }
      finished = true;
      this.activeConnections = Math.max(0, this.activeConnections - 1);
      if (latencyTimer) {
        clearTimeout(latencyTimer);
        latencyTimer = null;
      }
      this.activeTransfers.delete(transfer);
    };

    const forceReset = (): void => {
      cleanup();
      upstreamBucket?.destroy();
      downstreamBucket?.destroy();
      upstreamReq?.destroy();
      if (!req.socket.destroyed) {
        req.socket.destroy();
      }
    };

    const transfer: ActiveTransfer = { terminate: forceReset };
    this.activeTransfers.add(transfer);

    res.on('finish', cleanup);
    res.on('close', cleanup);
    req.on('aborted', () => {
      cleanup();
      upstreamBucket?.destroy();
      downstreamBucket?.destroy();
      upstreamReq?.destroy();
    });

    const jitter = deterministicJitterMs(seed, bucket, frame.jitterMs, reqIndex);
    const totalLatencyMs = Math.max(0, Math.round(frame.latencyMs + jitter));

    // Buffer small request stream cleanly during initial latency window so body isn't lost
    const reqChunks: Buffer[] = [];
    let reqEnded = false;
    req.on('data', (chunk: Buffer) => {
      reqChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      reqEnded = true;
    });

    const forwardUpstream = (): void => {
      if (finished) {
        return;
      }

      const currentFrame = this.clock.getFrame();
      if (currentFrame.bandwidthKbps <= 0) {
        this.forcedResets += 1;
        forceReset();
        return;
      }

      const forwardHeaders: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: `${this.upstreamHost}:${this.upstreamPort}`,
        connection: 'close',
      };

      upstreamReq = http.request(
        {
          hostname: this.upstreamHost,
          port: this.upstreamPort,
          path: req.url ?? '/',
          method: req.method ?? 'GET',
          headers: forwardHeaders,
          agent: this.agent,
        },
        (upstreamRes) => {
          if (finished) {
            upstreamRes.destroy();
            return;
          }

          let chunkCounter = 0;
          downstreamBucket = new TokenBucketTransform({
            getBandwidthKbps: () => this.clock.getFrame().bandwidthKbps,
            shouldReset: () => {
              const f = this.clock.getFrame();
              if (f.bandwidthKbps <= 0) {
                return true;
              }
              if (f.resetProbability <= 0) {
                return false;
              }
              chunkCounter += 1;
              // Evaluate per-chunk reset probability scaled conservatively so mid-flight resets happen
              const perChunkProb = Math.min(0.25, f.resetProbability * 0.08);
              return (
                deterministicUnit(
                  this.clock.getSeed(),
                  this.clock.getTimeBucket(),
                  reqIndex * 997 + chunkCounter,
                ) < perChunkProb
              );
            },
            onMidFlightReset: () => {
              this.forcedResets += 1;
              upstreamRes.destroy();
              forceReset();
            },
            onBytesForwarded: (bytes) => {
              this.bytesRx += bytes;
            },
          });

          const responseHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
          delete responseHeaders['connection'];
          res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);

          downstreamBucket.on('error', () => {
            forceReset();
          });
          upstreamRes.on('error', () => {
            forceReset();
          });

          upstreamRes.pipe(downstreamBucket).pipe(res);
        },
      );

      upstreamReq.on('error', () => {
        if (!finished) {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Chaos proxy upstream unreachable' }));
          } else {
            forceReset();
          }
          cleanup();
        }
      });

      upstreamBucket = new TokenBucketTransform({
        getBandwidthKbps: () => this.clock.getFrame().bandwidthKbps,
        onMidFlightReset: () => {
          this.forcedResets += 1;
          forceReset();
        },
        onBytesForwarded: (bytes) => {
          this.bytesTx += bytes;
        },
      });

      upstreamBucket.on('error', () => {
        forceReset();
      });

      upstreamBucket.pipe(upstreamReq);

      // Flush buffered request chunks and any remaining streaming body
      for (const c of reqChunks) {
        upstreamBucket.write(c);
      }
      reqChunks.length = 0;

      if (reqEnded) {
        upstreamBucket.end();
      } else {
        req.on('data', (chunk: Buffer) => {
          if (!finished && upstreamBucket && !upstreamBucket.destroyed) {
            upstreamBucket.write(chunk);
          }
        });
        req.on('end', () => {
          if (!finished && upstreamBucket && !upstreamBucket.destroyed) {
            upstreamBucket.end();
          }
        });
      }
    };

    if (totalLatencyMs === 0) {
      if (reqEnded) {
        forwardUpstream();
      } else {
        // Give synchronous/small bodies 1 tick, or stream directly
        forwardUpstream();
      }
    } else {
      latencyTimer = setTimeout(() => {
        latencyTimer = null;
        forwardUpstream();
      }, totalLatencyMs);
    }
  }

  private handleWsUpgrade(
    req: http.IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
  ): void {
    const frame = this.clock.getFrame();
    if (frame.bandwidthKbps <= 0) {
      this.droppedRequests += 1;
      this.forcedResets += 1;
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (clientWs) => {
      const upstreamUrl = `ws://${this.upstreamHost}:${this.upstreamPort}${req.url ?? '/ws'}`;
      const upstreamWs = new WebSocket(upstreamUrl);
      this.activeConnections += 1;

      const pendingClientFrames: Array<{ data: Buffer; isBinary: boolean }> = [];
      let closed = false;
      let frameSeq = 0;

      const cleanup = (): void => {
        if (closed) {
          return;
        }
        closed = true;
        this.activeConnections = Math.max(0, this.activeConnections - 1);
        this.activeTransfers.delete(transfer);
      };

      const terminate = (): void => {
        cleanup();
        try {
          clientWs.terminate();
        } catch {
          // ignore
        }
        try {
          upstreamWs.terminate();
        } catch {
          // ignore
        }
      };

      const transfer: ActiveTransfer = { terminate };
      this.activeTransfers.add(transfer);

      const forwardWithShaping = (
        target: WebSocket,
        data: Buffer,
        isBinary: boolean,
        direction: 'tx' | 'rx',
      ): void => {
        const f = this.clock.getFrame();
        if (f.bandwidthKbps <= 0) {
          this.forcedResets += 1;
          terminate();
          return;
        }

        frameSeq += 1;
        // Half-RTT one-way delay on each leg -> full RTT matches frame.latencyMs + jitter
        const oneWayLatency = Math.max(
          0,
          Math.round(
            f.latencyMs / 2 +
              deterministicJitterMs(
                this.clock.getSeed(),
                this.clock.getTimeBucket(),
                f.jitterMs / 2,
                frameSeq,
              ),
          ),
        );

        const deliver = (): void => {
          if (closed || target.readyState !== WebSocket.OPEN) {
            return;
          }
          if (this.clock.getFrame().bandwidthKbps <= 0) {
            this.forcedResets += 1;
            terminate();
            return;
          }
          if (direction === 'tx') {
            this.bytesTx += data.length;
          } else {
            this.bytesRx += data.length;
          }
          target.send(data, { binary: isBinary });
        };

        if (oneWayLatency === 0) {
          deliver();
        } else {
          setTimeout(deliver, oneWayLatency);
        }
      };

      upstreamWs.on('open', () => {
        for (const msg of pendingClientFrames) {
          forwardWithShaping(upstreamWs, msg.data, msg.isBinary, 'tx');
        }
        pendingClientFrames.length = 0;
      });

      clientWs.on('message', (data, isBinary) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (upstreamWs.readyState === WebSocket.OPEN) {
          forwardWithShaping(upstreamWs, buf, isBinary, 'tx');
        } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
          pendingClientFrames.push({ data: buf, isBinary });
        }
      });

      upstreamWs.on('message', (data, isBinary) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        forwardWithShaping(clientWs, buf, isBinary, 'rx');
      });

      clientWs.on('close', () => {
        cleanup();
        if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
          upstreamWs.close();
        }
      });

      upstreamWs.on('close', () => {
        cleanup();
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close();
        }
      });

      clientWs.on('error', terminate);
      upstreamWs.on('error', terminate);
    });
  }
}
