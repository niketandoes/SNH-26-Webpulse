import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PassiveTelemetryCollector,
  type WebSocketLike,
} from '../telemetryCollector.js';

class MockWebSocket implements WebSocketLike {
  public readyState = 1;
  public sent: string[] = [];
  private listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();

  public send(data: string): void {
    this.sent.push(data);
    try {
      const msg = JSON.parse(data) as { type?: string; seq?: number };
      if (msg.type === 'ping') {
        // Echo pong asynchronously on next tick
        queueMicrotask(() => {
          this.emit('message', {
            data: JSON.stringify({ type: 'pong', seq: msg.seq, serverTs: Date.now() }),
          });
        });
      }
    } catch {
      // ignore
    }
  }

  public close(): void {
    this.readyState = 3;
  }

  public addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  public emit(type: string, event: { data?: unknown }): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('PassiveTelemetryCollector (WP 2B)', () => {
  it('keeps idle OPTIMAL probe overhead strictly under 1 KB/min', () => {
    vi.useFakeTimers();
    let now = 0;
    const mockWs = new MockWebSocket();

    const collector = new PassiveTelemetryCollector({
      proxyBaseUrl: 'http://localhost:5003',
      createWebSocket: () => mockWs,
      nowMs: () => now,
    });

    collector.start();
    // Advance exactly 60 seconds of idle OPTIMAL runtime
    for (let s = 0; s < 60; s += 1) {
      now += 1000;
      vi.advanceTimersByTime(1000);
    }

    const diag = collector.getProbeDiagnostics();
    collector.stop();

    expect(diag.probeBytesSent).toBeGreaterThan(0);
    expect(diag.probeBytesSent).toBeLessThan(1024); // < 1 KB/min gate
  });

  it('emits ZERO active probes during CRITICAL_PREEMPT traffic bursts', () => {
    vi.useFakeTimers();
    let now = 0;
    const mockWs = new MockWebSocket();

    const collector = new PassiveTelemetryCollector({
      proxyBaseUrl: 'http://localhost:5003',
      createWebSocket: () => mockWs,
      nowMs: () => now,
    });

    collector.start();
    collector.setFsmState('CRITICAL_PREEMPT');

    // Simulate active foreground traffic every 2s during 20s CRITICAL_PREEMPT window
    for (let s = 0; s < 20; s += 1) {
      if (s % 2 === 0) {
        collector.trackRequestStart(`req-${s}`);
        now += 250;
        vi.advanceTimersByTime(250);
        collector.trackRequestEnd(`req-${s}`, 8192);
        now += 750;
        vi.advanceTimersByTime(750);
      } else {
        now += 1000;
        vi.advanceTimersByTime(1000);
      }
    }

    const diag = collector.getProbeDiagnostics();
    collector.stop();

    expect(diag.activeProbesInCritical).toBe(0);
  });

  it('detects hard connectivity loss fast-path and recovers via OFFLINE_FIRST HEAD probe', async () => {
    vi.useFakeTimers();
    let now = 0;
    const mockWs = new MockWebSocket();
    const hardLosses: string[] = [];
    const restored: number[] = [];

    let healthCalls = 0;
    const mockFetch = (async () => {
      healthCalls += 1;
      if (healthCalls === 1) {
        throw new Error('ECONNRESET');
      }
      return { ok: true } as Response;
    }) as typeof fetch;

    const collector = new PassiveTelemetryCollector({
      proxyBaseUrl: 'http://localhost:5003',
      createWebSocket: () => mockWs,
      fetchFn: mockFetch,
      nowMs: () => now,
      onHardConnectivityLoss: (reason) => hardLosses.push(reason),
      onReachabilityRestored: (rtt) => restored.push(rtt),
    });

    collector.start();
    collector.trackRequestStart('r1');
    collector.trackRequestError('r1', 'reset_1');
    collector.trackRequestStart('r2');
    collector.trackRequestError('r2', 'reset_2');
    expect(hardLosses).toContain('reset_2');

    collector.setFsmState('OFFLINE_FIRST');
    // First backoff check at 3s fails -> schedules second check at +6s (total 9s)
    now += 3000;
    await vi.advanceTimersByTimeAsync(3000);
    expect(healthCalls).toBe(1);
    expect(restored).toHaveLength(0);

    now += 6000;
    await vi.advanceTimersByTimeAsync(6000);
    expect(healthCalls).toBe(2);
    expect(restored).toHaveLength(1);

    collector.stop();
  });
});
