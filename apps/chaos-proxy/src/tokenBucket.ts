import { Transform, type TransformCallback } from 'node:stream';

export interface TokenBucketOptions {
  /** Returns current allowed bandwidth in kbps (<= 0 triggers blackout reset). */
  getBandwidthKbps: () => number;
  /** Optional check called per chunk; returning true triggers mid-flight reset. */
  shouldReset?: () => boolean;
  /** Invoked on mid-flight reset so the proxy can forcefully destroy sockets. */
  onMidFlightReset?: () => void;
  /** Optional byte counter callback. */
  onBytesForwarded?: (bytes: number) => void;
  /** Max chunk size pushed per slice (bytes). Default 2048. */
  maxChunkBytes?: number;
}

/**
 * Genuine chunk-level token-bucket Transform stream that caps bytes/second
 * dynamically as the Chaos Proxy trace clock advances, reproducing real
 * mid-stream stalls and TCP resets rather than fake setTimeout sleeps.
 */
export class TokenBucketTransform extends Transform {
  private readonly getBandwidthKbps: () => number;
  private readonly shouldReset?: () => boolean;
  private readonly onMidFlightReset?: () => void;
  private readonly onBytesForwarded?: (bytes: number) => void;
  private readonly maxChunkBytes: number;

  private tokens = 0;
  private lastRefillMs = performance.now();
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private isHalted = false;

  constructor(options: TokenBucketOptions) {
    super();
    this.getBandwidthKbps = options.getBandwidthKbps;
    this.shouldReset = options.shouldReset;
    this.onMidFlightReset = options.onMidFlightReset;
    this.onBytesForwarded = options.onBytesForwarded;
    this.maxChunkBytes = options.maxChunkBytes ?? 2048;

    // Seed small initial burst equal to 1 tick (25ms) so first headers/bytes start smoothly
    const initialKbps = this.getBandwidthKbps();
    if (initialKbps > 0) {
      const bytesPerSec = (initialKbps * 1024) / 8;
      this.tokens = Math.min(this.maxChunkBytes, Math.max(256, bytesPerSec * 0.025));
    }
  }

  private refill(): { bytesPerSec: number; blackout: boolean } {
    const now = performance.now();
    const dtSec = Math.max(0, (now - this.lastRefillMs) / 1000);
    this.lastRefillMs = now;

    const kbps = this.getBandwidthKbps();
    if (kbps <= 0) {
      return { bytesPerSec: 0, blackout: true };
    }

    const bytesPerSec = (kbps * 1024) / 8;
    // Allow at most 100ms burst credit so rate changes take effect immediately
    const maxBurst = Math.max(512, Math.min(this.maxChunkBytes * 4, bytesPerSec * 0.1));
    this.tokens = Math.min(maxBurst, this.tokens + bytesPerSec * dtSec);
    return { bytesPerSec, blackout: false };
  }

  private triggerReset(callback: TransformCallback): void {
    this.isHalted = true;
    this.clearTimer();
    this.onMidFlightReset?.();
    const err = Object.assign(new Error('ChaosProxy mid-flight ECONNRESET'), {
      code: 'ECONNRESET',
    });
    callback(err);
  }

  private clearTimer(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  }

  public override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    if (this.isHalted) {
      callback();
      return;
    }

    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;

    const drainNext = (): void => {
      if (this.isHalted || this.destroyed) {
        callback();
        return;
      }

      if (this.shouldReset?.()) {
        this.triggerReset(callback);
        return;
      }

      const { bytesPerSec, blackout } = this.refill();
      if (blackout) {
        this.triggerReset(callback);
        return;
      }

      // Fast-path passthrough when effectively uncapped (>= 100 Mbps)
      if (bytesPerSec >= (100_000 * 1024) / 8) {
        const remaining = buf.subarray(offset);
        offset = buf.length;
        this.onBytesForwarded?.(remaining.length);
        this.push(remaining);
        callback();
        return;
      }

      const remainingBytes = buf.length - offset;
      if (remainingBytes <= 0) {
        callback();
        return;
      }

      // Dynamically tighten slice size on constrained links for smooth streaming
      const adaptiveSliceCap = Math.max(
        256,
        Math.min(this.maxChunkBytes, Math.floor(bytesPerSec * 0.05)),
      );
      const targetSend = Math.min(remainingBytes, adaptiveSliceCap);

      if (this.tokens >= targetSend) {
        this.tokens -= targetSend;
        const slice = buf.subarray(offset, offset + targetSend);
        offset += targetSend;
        this.onBytesForwarded?.(slice.length);
        this.push(slice);

        if (offset >= buf.length) {
          callback();
        } else {
          // Yield to event loop so clock ticks & peer streams stay responsive
          setImmediate(drainNext);
        }
        return;
      }

      const deficit = targetSend - this.tokens;
      const waitMs = Math.max(10, Math.min(50, Math.ceil((deficit / bytesPerSec) * 1000)));
      this.pendingTimer = setTimeout(() => {
        this.pendingTimer = null;
        drainNext();
      }, waitMs);
    };

    drainNext();
  }

  public override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.isHalted = true;
    this.clearTimer();
    callback(error);
  }
}
