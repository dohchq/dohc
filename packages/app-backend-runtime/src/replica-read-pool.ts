interface ReadResource {
  close(): Promise<void>;
}
interface Entry<T extends ReadResource> {
  value: T;
  busy: boolean;
  used: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Host-wide replica reads get four workers, one request per worker, and finite idle lifetime. */
export function createReplicaReadPool<T extends ReadResource>(capacity = 4, idleMs = 60_000) {
  const entries = new Map<symbol, Entry<T>>();
  let pending: Promise<unknown> = Promise.resolve(),
    queued = 0;
  function enqueue<R>(run: () => Promise<R>): Promise<R> {
    const result = pending.then(run, run);
    pending = result.catch(() => {});
    return result;
  }
  async function remove(key: symbol): Promise<void> {
    const entry = entries.get(key);
    if (!entry) return;
    if (entry.busy) throw Error("This Collection copy is still reading.");
    clearTimeout(entry.timer);
    try {
      await entry.value.close();
    } finally {
      entries.delete(key);
    }
  }
  function scheduleIdle(key: symbol, entry: Entry<T>): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      void enqueue(async () => {
        if (entries.get(key) === entry && !entry.busy && Date.now() - entry.used >= idleMs)
          await remove(key);
      }).catch(() => {});
    }, idleMs);
    entry.timer.unref?.();
  }
  function oldestIdle(): [symbol, Entry<T>] | undefined {
    return [...entries].filter(([, value]) => !value.busy).sort((a, b) => a[1].used - b[1].used)[0];
  }
  return {
    acquire(key: symbol, open: () => Promise<T>) {
      if (queued >= 64) return Promise.reject(Error("Collection copies are busy. Try again."));
      queued++;
      return enqueue(async () => {
        let entry = entries.get(key);
        if (entry?.busy) throw Error("This Collection copy is busy. Try again.");
        if (!entry) {
          if (entries.size >= capacity) {
            const idle = oldestIdle();
            if (!idle) throw Error("Collection copies are busy. Try again.");
            await remove(idle[0]);
          }
          entry = { value: await open(), busy: true, used: Date.now() };
          entries.set(key, entry);
        }
        clearTimeout(entry.timer);
        entry.busy = true;
        const captured = entry;
        let released = false;
        return {
          value: entry.value,
          release() {
            if (released) return;
            released = true;
            captured.busy = false;
            captured.used = Date.now();
            scheduleIdle(key, captured);
          },
        };
      }).finally(() => {
        queued--;
      });
    },
    /** Exclusively remove and transfer ownership of an idle worker, or return undefined. */
    take(key: symbol): Promise<T | undefined> {
      return enqueue(async () => {
        const entry = entries.get(key);
        if (!entry) return undefined;
        if (entry.busy) throw Error("This Collection copy is still reading.");
        clearTimeout(entry.timer);
        entries.delete(key);
        return entry.value;
      });
    },
    /** Admit an idle worker into the pool, evicting the oldest idle worker or closing it if all slots are busy. */
    put(key: symbol, value: T): Promise<void> {
      return enqueue(async () => {
        const existing = entries.get(key);
        if (existing?.busy) {
          await value.close().catch(() => {});
          throw Error("This Collection copy is still reading.");
        }
        if (existing) {
          try {
            await remove(key);
          } catch (error) {
            await value.close().catch(() => {});
            throw error;
          }
        }
        if (entries.size >= capacity) {
          const idle = oldestIdle();
          if (!idle) {
            await value.close();
            return;
          }
          try {
            await remove(idle[0]);
          } catch (error) {
            await value.close().catch(() => {});
            throw error;
          }
        }
        const entry: Entry<T> = { value, busy: false, used: Date.now() };
        entries.set(key, entry);
        scheduleIdle(key, entry);
      });
    },
    invalidate(key: symbol) {
      return enqueue(() => remove(key));
    },
  };
}
