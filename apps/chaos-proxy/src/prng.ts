/**
 * Deterministic stateless hash-based PRNG so all three Chaos Proxy pipes
 * (naive, reactive, predictive) experience identical jitter, drop, and reset
 * outcomes at every synchronized trace clock tick.
 */
export function deterministicUnit(seed: number, bucket: number, salt = 0): number {
  let h = (seed ^ Math.imul(bucket, 0x9e3779b1) ^ Math.imul(salt, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

export function deterministicJitterMs(
  seed: number,
  bucket: number,
  jitterMs: number,
  salt = 0,
): number {
  if (jitterMs <= 0) {
    return 0;
  }
  const u = deterministicUnit(seed, bucket, salt);
  // Uniform in [0, jitterMs] added on top of base latency
  return Math.round(u * jitterMs);
}
