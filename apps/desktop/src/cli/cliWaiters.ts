/** Requests held open until their answer says something, their time runs out or their caller leaves. */
export class CliWaiters {
  private readonly cancellations = new Set<() => void>();
  private closed = false;

  constructor(
    private readonly subject: "Chat" | "Collection",
    private readonly limit = 32,
  ) {}

  get size(): number {
    return this.cancellations.size;
  }

  wait<Result>(input: {
    subscribe(listener: () => void): () => void;
    /** `stopped` aborts once the wait is over, so a long look can end early. */
    query(stopped: AbortSignal): Promise<Result>;
    /** Whether an answer ends the wait. */
    ready(result: Result): boolean;
    empty: Result;
    timeoutMs: number;
    /** How long one more look may take when time runs out, for changes that nothing signals. */
    lastLookMs?: number;
    signal?: AbortSignal;
    refresh?(): void;
  }): Promise<Result> {
    const waits = this.subject === "Chat" ? "chat waits" : "Collection waits";
    if (this.closed) return Promise.reject(new Error(`${this.subject} waits are closed.`));
    if (this.size >= this.limit)
      return Promise.reject(new Error(`Too many ${waits}. Finish an existing wait and try again.`));
    if (input.signal?.aborted) return Promise.reject(new Error(`${this.subject} wait cancelled.`));
    return new Promise<Result>((resolve, reject) => {
      let finished = false;
      let querying = false;
      let dirty = false;
      // The look that is running, or the next one, ends the wait whatever it finds.
      let ending = input.timeoutMs === 0;
      let empty = input.empty;
      let unsubscribe = () => {};
      const stopped = new AbortController();
      const finish = (result?: Result, error?: unknown) => {
        if (finished) return;
        finished = true;
        stopped.abort();
        clearTimeout(timer);
        unsubscribe();
        input.signal?.removeEventListener("abort", cancel);
        this.cancellations.delete(cancel);
        if (error !== undefined) reject(error);
        else resolve(result!);
      };
      const cancel = () => finish(undefined, new Error(`${this.subject} wait cancelled.`));
      let timer = ending
        ? undefined
        : setTimeout(() => {
            if (input.lastLookMs === undefined) return finish(empty);
            ending = true;
            timer = setTimeout(() => finish(empty), input.lastLookMs);
            void query();
          }, input.timeoutMs);
      const query = async () => {
        dirty = true;
        if (querying || finished) return;
        querying = true;
        try {
          while (dirty && !finished) {
            dirty = false;
            const result = await input.query(stopped.signal);
            if (ending || input.ready(result)) finish(result);
            else empty = result;
          }
        } catch (error) {
          finish(undefined, error);
        } finally {
          querying = false;
        }
      };
      this.cancellations.add(cancel);
      input.signal?.addEventListener("abort", cancel, { once: true });
      unsubscribe = input.subscribe(() => {
        void query();
      });
      void query();
      input.refresh?.();
    });
  }

  close(): void {
    this.closed = true;
    for (const cancel of this.cancellations) cancel();
  }
}
