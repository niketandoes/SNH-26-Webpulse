import type { WebSocket } from 'ws';
import type { TelemetrySnapshot } from '@webpulse/shared';

export type WsPushMode = 'realtime' | 'throttled' | 'paused';

interface SyncClientState {
  socket: WebSocket;
  mode: WsPushMode;
  pendingIncidentIds: Set<string>;
}

type TelemetryListener = (events: TelemetrySnapshot[]) => void;

export class SyncHub {
  private readonly syncClients = new Set<SyncClientState>();
  private readonly telemetrySockets = new Set<WebSocket>();
  private readonly telemetryListeners = new Set<TelemetryListener>();
  private throttleTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly throttledFlushMs = 10_000) {
    this.throttleTimer = setInterval(() => {
      this.flushThrottled();
    }, this.throttledFlushMs);
    this.throttleTimer.unref();
  }

  public registerSyncSocket(socket: WebSocket): void {
    const state: SyncClientState = {
      socket,
      mode: 'realtime',
      pendingIncidentIds: new Set(),
    };
    this.syncClients.add(state);

    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as {
          type?: string;
          seq?: number;
          clientTs?: number;
          mode?: WsPushMode;
        };

        if (msg.type === 'ping') {
          if (socket.readyState === socket.OPEN) {
            socket.send(
              JSON.stringify({
                type: 'pong',
                seq: msg.seq ?? 0,
                clientTs: msg.clientTs ?? Date.now(),
                serverTs: Date.now(),
              }),
            );
          }
          return;
        }

        if (
          msg.type === 'set_sync_mode' &&
          (msg.mode === 'realtime' || msg.mode === 'throttled' || msg.mode === 'paused')
        ) {
          state.mode = msg.mode;
          if (socket.readyState === socket.OPEN) {
            socket.send(JSON.stringify({ type: 'sync_mode_ack', mode: state.mode }));
          }
        }
      } catch {
        // Ignore malformed client frames gracefully
      }
    });

    socket.on('close', () => {
      this.syncClients.delete(state);
    });
  }

  public notifyIncidentChanges(incidentIds: readonly string[], maxVersion: number): void {
    if (incidentIds.length === 0) {
      return;
    }

    const payload = JSON.stringify({
      type: 'incidents_updated',
      incidentIds,
      maxVersion,
      serverTs: Date.now(),
    });

    for (const client of this.syncClients) {
      if (client.socket.readyState !== client.socket.OPEN) {
        continue;
      }
      if (client.mode === 'realtime') {
        client.socket.send(payload);
      } else if (client.mode === 'throttled') {
        for (const id of incidentIds) {
          client.pendingIncidentIds.add(id);
        }
      }
      // paused mode suppresses push notifications entirely
    }
  }

  private flushThrottled(): void {
    for (const client of this.syncClients) {
      if (
        client.mode !== 'throttled' ||
        client.pendingIncidentIds.size === 0 ||
        client.socket.readyState !== client.socket.OPEN
      ) {
        continue;
      }
      const ids = [...client.pendingIncidentIds];
      client.pendingIncidentIds.clear();
      client.socket.send(
        JSON.stringify({
          type: 'incidents_updated',
          incidentIds: ids,
          throttledBatch: true,
          serverTs: Date.now(),
        }),
      );
    }
  }

  public registerTelemetrySocket(socket: WebSocket): void {
    this.telemetrySockets.add(socket);
    socket.on('close', () => {
      this.telemetrySockets.delete(socket);
    });
  }

  public addTelemetryListener(listener: TelemetryListener): () => void {
    this.telemetryListeners.add(listener);
    return () => {
      this.telemetryListeners.delete(listener);
    };
  }

  public broadcastTelemetry(events: TelemetrySnapshot[]): void {
    if (events.length === 0) {
      return;
    }
    const serialized = JSON.stringify({ type: 'telemetry_batch', events });
    for (const socket of this.telemetrySockets) {
      if (socket.readyState === socket.OPEN) {
        socket.send(serialized);
      }
    }
    for (const listener of this.telemetryListeners) {
      listener(events);
    }
  }

  public close(): void {
    if (this.throttleTimer) {
      clearInterval(this.throttleTimer);
      this.throttleTimer = null;
    }
    for (const client of this.syncClients) {
      client.socket.close();
    }
    for (const socket of this.telemetrySockets) {
      socket.close();
    }
    this.syncClients.clear();
    this.telemetrySockets.clear();
    this.telemetryListeners.clear();
  }
}
