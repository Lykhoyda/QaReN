export interface RingBufferOptions<T, K> {
  indexKey?: (item: T) => K | undefined;
}

export class RingBuffer<T, K = unknown> {
  private buffer: (T | undefined)[];
  private cursor = 0;
  private count = 0;
  private readonly capacity: number;
  private readonly indexKey?: (item: T) => K | undefined;
  private readonly index: Map<K, T> | null;

  constructor(capacity: number, options?: RingBufferOptions<T, K>) {
    this.capacity = capacity;
    this.buffer = Array.from({ length: capacity });
    this.indexKey = options?.indexKey;
    this.index = options?.indexKey ? new Map() : null;
  }

  push(item: T): void {
    if (this.index && this.buffer[this.cursor] !== undefined) {
      const evicted = this.buffer[this.cursor] as T;
      const evictedKey = this.indexKey!(evicted);
      if (evictedKey !== undefined && this.index.get(evictedKey) === evicted) {
        this.index.delete(evictedKey);
      }
    }
    this.buffer[this.cursor] = item;
    this.cursor = (this.cursor + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
    if (this.index) {
      const key = this.indexKey!(item);
      if (key !== undefined) this.index.set(key, item);
    }
  }

  getLast(n: number): T[] {
    const result: T[] = [];
    const total = Math.min(n, this.count);
    for (let i = 0; i < total; i++) {
      const idx = (this.cursor - total + i + this.capacity) % this.capacity;
      const item = this.buffer[idx];
      if (item !== undefined) result.push(item);
    }
    return result;
  }

  getByKey(key: K): T | undefined {
    return this.index?.get(key);
  }

  get size(): number {
    return this.count;
  }
}

/**
 * Build a stable device key from (metroPort, targetId) for `DeviceBufferManager`.
 * Falls back to a sentinel string when either is null, so events captured before
 * a target is selected still have a valid bucket.
 */
export function makeDeviceKey(
  port: number | null | undefined,
  targetId: string | null | undefined,
): string {
  return `${port ?? 'noport'}-${targetId ?? 'notarget'}`;
}

export interface DeviceBufferOptions<T, K> extends RingBufferOptions<T, K> {
  /** Per-device buffer capacity. Each device gets its own `RingBuffer` at this size. */
  capacityPerDevice: number;
  /** Maximum number of device buffers held in memory. When exceeded, the device with the oldest last-push timestamp is evicted. Default: 10. */
  maxDevices?: number;
}

/**
 * Per-device circular buffer manager (M4 / Phase 90 Tier 2).
 *
 * Wraps N `RingBuffer`s keyed by `${metroPort}-${targetId}` so console/network/log
 * events captured while connected to one device don't leak into queries made after
 * switching to another device. When the active device count exceeds `maxDevices`,
 * the buffer with the oldest last-push timestamp is evicted whole — bounds memory.
 */
export class DeviceBufferManager<T, K = unknown> {
  private readonly buffers = new Map<string, RingBuffer<T, K>>();
  private readonly lastPush = new Map<string, number>();
  private readonly opts: {
    capacityPerDevice: number;
    maxDevices: number;
    indexKey?: (item: T) => K | undefined;
  };

  constructor(options: DeviceBufferOptions<T, K>) {
    this.opts = {
      capacityPerDevice: options.capacityPerDevice,
      maxDevices: options.maxDevices ?? 10,
      indexKey: options.indexKey,
    };
  }

  /**
   * Append `item` to the buffer for `deviceKey`. Creates the buffer on first push;
   * evicts the least-recently-pushed device when `maxDevices` is reached.
   */
  push(deviceKey: string, item: T): void {
    let buf = this.buffers.get(deviceKey);
    if (!buf) {
      if (this.buffers.size >= this.opts.maxDevices) {
        this.evictOldest();
      }
      buf = new RingBuffer<T, K>(
        this.opts.capacityPerDevice,
        this.opts.indexKey ? { indexKey: this.opts.indexKey } : undefined,
      );
      this.buffers.set(deviceKey, buf);
    }
    buf.push(item);
    this.lastPush.set(deviceKey, Date.now());
  }

  /** Get the last `n` items for `deviceKey`. */
  getLast(deviceKey: string, n: number): T[] {
    return this.buffers.get(deviceKey)?.getLast(n) ?? [];
  }

  /** O(1) key lookup. */
  getByKey(deviceKey: string, key: K): T | undefined {
    return this.buffers.get(deviceKey)?.getByKey(key);
  }

  /** Per-device buffer size. Returns 0 for unknown keys. */
  size(deviceKey: string): number {
    return this.buffers.get(deviceKey)?.size ?? 0;
  }

  private evictOldest(): void {
    let oldestKey: string | null = null;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const [key, ts] of this.lastPush) {
      if (ts < oldestTs) {
        oldestKey = key;
        oldestTs = ts;
      }
    }
    if (oldestKey !== null) {
      this.buffers.delete(oldestKey);
      this.lastPush.delete(oldestKey);
    }
  }
}
