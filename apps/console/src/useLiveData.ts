import { useCallback, useEffect, useRef, useState } from 'react';
import {
  PORTS,
  type ChaosStatusSnapshot,
  type ClientTier,
  type FsmState,
  type TelemetrySnapshot,
} from '@webpulse/shared';

export const CHAOS_URL = `http://localhost:${PORTS.CHAOS_CONTROL}`;
export const GATEWAY_URL = `http://localhost:${PORTS.GATEWAY}`;

export interface ChaosPoint {
  tMs: number;
  bw: number;
  rtt: number;
}

export interface ClientStatusMsg {
  tier: ClientTier;
  fsmState: FsmState;
  workflow: {
    running: boolean;
    cyclesDone: number;
    cyclesTotal: number;
    stepsCompleted: number;
    stepsFailed: number;
  };
  walDepth: number;
  dlqDepth: number;
  lostMutations: number;
}

export type TelemetryByTier = Record<ClientTier, TelemetrySnapshot[]>;

const emptyTelemetry = (): TelemetryByTier => ({ naive: [], reactive: [], predictive: [] });

function connectWs(
  url: string,
  onOpen: () => void,
  onClose: () => void,
  onMessage: (data: string) => void,
): () => void {
  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const connect = () => {
    ws = new WebSocket(url);
    ws.onopen = onOpen;
    ws.onmessage = (e) => onMessage(String(e.data));
    ws.onclose = () => {
      onClose();
      if (!closed) timer = setTimeout(connect, 2000);
    };
    ws.onerror = () => ws?.close();
  };
  connect();

  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    ws?.close();
  };
}

export function useLiveData() {
  const [chaos, setChaos] = useState<ChaosStatusSnapshot | null>(null);
  const [history, setHistory] = useState<ChaosPoint[]>([]);
  const [telemetry, setTelemetry] = useState<TelemetryByTier>(emptyTelemetry);
  const [chaosUp, setChaosUp] = useState(false);
  const [gatewayUp, setGatewayUp] = useState(false);
  const [clientStatus, setClientStatus] = useState<Partial<Record<ClientTier, ClientStatusMsg>>>({});
  const runIdRef = useRef<string | null>(null);

  useEffect(() => {
    return connectWs(
      `ws://localhost:${PORTS.CHAOS_CONTROL}/events`,
      () => setChaosUp(true),
      () => setChaosUp(false),
      (raw) => {
        try {
          const msg = JSON.parse(raw) as { type: string; snapshot: ChaosStatusSnapshot };
          if (msg.type !== 'status') return;
          const snap = msg.snapshot;
          setChaos(snap);

          if (snap.runId !== runIdRef.current) {
            runIdRef.current = snap.runId;
            setHistory([]);
            setTelemetry(emptyTelemetry());
          }
          const frame = snap.activeFrame;
          if (snap.running && frame) {
            setHistory((h) => {
              const last = h[h.length - 1];
              if (last && last.tMs >= snap.elapsedMs) return h;
              const next = [...h, { tMs: snap.elapsedMs, bw: frame.bandwidthKbps, rtt: frame.latencyMs }];
              return next.length > 900 ? next.slice(-900) : next;
            });
          }
        } catch {
          // ignore malformed frames
        }
      },
    );
  }, []);

  useEffect(() => {
    return connectWs(
      `ws://localhost:${PORTS.GATEWAY}/ws/telemetry`,
      () => setGatewayUp(true),
      () => setGatewayUp(false),
      (raw) => {
        try {
          const msg = JSON.parse(raw) as { type: string; events: TelemetrySnapshot[] };
          if (msg.type !== 'telemetry_batch') return;
          const current = runIdRef.current;
          if (!current) return;
          const relevant = msg.events.filter((e) => e.runId === current);
          if (relevant.length === 0) return;
          setTelemetry((prev) => {
            const next: TelemetryByTier = { ...prev };
            for (const ev of relevant) {
              const arr = next[ev.clientTier] === prev[ev.clientTier] ? [...prev[ev.clientTier]] : next[ev.clientTier];
              arr.push(ev);
              next[ev.clientTier] = arr.length > 700 ? arr.slice(-700) : arr;
            }
            return next;
          });
        } catch {
          // ignore malformed frames
        }
      },
    );
  }, []);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const d = e.data as (Partial<ClientStatusMsg> & { type?: string }) | null;
      if (!d || d.type !== 'webpulse:status' || !d.tier) return;
      setClientStatus((prev) => ({ ...prev, [d.tier as ClientTier]: d as ClientStatusMsg }));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const clearLive = useCallback(() => {
    setHistory([]);
    setTelemetry(emptyTelemetry());
    setClientStatus({});
  }, []);

  return { chaos, history, telemetry, chaosUp, gatewayUp, clientStatus, clearLive };
}
