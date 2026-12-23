/** Refilling adds fractions, so a bucket a caller waited out can sit a rounding error below a whole token. */
const ROUNDING = 1e-9;

type Bucket = {
  tokens: number;
  updatedAtMs: number;
};

/**
 * A token bucket per key with a bounded key count. When the map is full the
 * least recently touched bucket is evicted, so a flood of new keys cannot grow
 * memory without bound; it can only shorten the memory of old keys.
 */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    private readonly maxKeys: number,
  ) {
    if (capacity <= 0 || refillPerSecond <= 0 || maxKeys <= 0) {
      throw new Error("rate limits must be positive");
    }
  }

  allow(key: string, nowMs: number, cost = 1): boolean {
    const bucket = this.bucketFor(key || "unknown", nowMs);
    if (bucket.tokens < cost - ROUNDING) return false;
    bucket.tokens = Math.max(0, bucket.tokens - cost);
    return true;
  }

  /** Says whether `key` holds `cost` tokens, without taking them or adding a bucket. */
  has(key: string, nowMs: number, cost = 1): boolean {
    if (!this.buckets.has(key || "unknown")) return this.capacity >= cost;
    return this.bucketFor(key || "unknown", nowMs).tokens >= cost - ROUNDING;
  }

  get size(): number {
    return this.buckets.size;
  }

  private bucketFor(key: string, nowMs: number): Bucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) this.evictOldest();
      bucket = { tokens: this.capacity, updatedAtMs: nowMs };
      this.buckets.set(key, bucket);
    } else {
      // Refresh Map insertion order so the head entry is always the least recently touched.
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    const elapsedSeconds = Math.max(0, nowMs - bucket.updatedAtMs) / 1_000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSeconds * this.refillPerSecond);
    bucket.updatedAtMs = nowMs;
    return bucket;
  }

  private evictOldest(): void {
    const oldestKey = this.buckets.keys().next().value;
    if (oldestKey !== undefined) this.buckets.delete(oldestKey);
  }
}
