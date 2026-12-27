// Who is using a canvas browser. A person's press or key takes it at once; an agent writes only while no one else does.
export type BrowserController = "none" | "human" | "agent";
export type BrowserControlReason = "humanControl" | "agentMismatch" | "closed" | "interrupted";

const MESSAGES: Record<BrowserControlReason, string> = {
  humanControl: "A person is using this page. Try again once they stop.",
  agentMismatch: "Another agent is using this page.",
  closed: "No matching canvas browser is open.",
  interrupted: "The page changed before this finished. Take a fresh snapshot and try again.",
};
export class BrowserControlError extends Error {
  constructor(
    readonly reason: BrowserControlReason,
    message = MESSAGES[reason],
  ) {
    super(message);
    this.name = "BrowserControlError";
  }
}

/** Settles with `work`, or rejects with the signal's reason once it aborts. */
export function abortable<A>(work: Promise<A>, signal: AbortSignal): Promise<A> {
  return new Promise<A>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    // The work may still fail after the caller has stopped waiting, even on entry.
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
  });
}

const settled = () => undefined;

export class SessionControl {
  controller: BrowserController = "none";
  /** The agent that last wrote to the page. It is never saved. */
  agentId: string | null = null;
  /** Moves on each person's input and each committed page, so an older snapshot's refs stop working. */
  generation = 0;
  /** Moves only on a committed page, so a read survives the person's typing but not a new document. */
  navigationGeneration = 0;
  #closed = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  #writes = new Set<AbortController>();
  #inputs = 0;

  constructor(private readonly options: { idleMs?: number; onChange?: () => void } = {}) {}

  #become(controller: BrowserController) {
    if (this.controller === controller) return;
    this.controller = controller;
    this.options.onChange?.();
  }

  // Control goes back to no one once the page has been left alone for a moment.
  #release() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#become("none"), this.options.idleMs ?? 4_000);
    this.#timer.unref?.();
  }

  #admit(agentId: string) {
    if (this.#closed) throw new BrowserControlError("closed");
    // Another agent may pick the page up once the last one has left it alone.
    if (this.controller === "agent" && this.agentId !== agentId)
      throw new BrowserControlError("agentMismatch");
    if (this.controller === "human") throw new BrowserControlError("humanControl");
  }

  noteHumanInput() {
    if (this.#closed) return;
    this.#inputs++;
    this.generation++;
    for (const write of this.#writes) write.abort(new BrowserControlError("humanControl"));
    this.#become("human");
    this.#release();
  }

  /** A new document, or the same one at another address, which moves only the refs. */
  bumpNavigation(sameDocument = false) {
    this.generation++;
    if (!sameDocument) this.navigationGeneration++;
  }

  /** Runs an agent's write after the writes before it, unless a person takes the page first. */
  agent<A>(
    agentId: string,
    run: (signal: AbortSignal) => Promise<A>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<A> {
    try {
      this.#admit(agentId);
    } catch (error) {
      return Promise.reject(error);
    }
    const inputs = this.#inputs;
    const write = new AbortController();
    const signal = AbortSignal.any([
      write.signal,
      ...(options.signal ? [options.signal] : []),
      ...(options.timeoutMs ? [AbortSignal.timeout(options.timeoutMs)] : []),
    ]);
    this.#writes.add(write);
    let running: Promise<unknown> = Promise.resolve();
    const turn = this.#tail.then(async () => {
      signal.throwIfAborted();
      this.#admit(agentId);
      if (inputs !== this.#inputs) throw new BrowserControlError("humanControl");
      // An earlier write's idle timer never hands the page back while this one runs.
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.agentId = agentId;
      this.#become("agent");
      try {
        const work = run(signal);
        running = work;
        return await abortable(work, signal);
      } finally {
        if (this.controller === "agent" && !this.#closed) this.#release();
      }
    });
    // The next write waits until this one's work has stopped, even after its caller gave up on it.
    this.#tail = turn.then(settled, settled).then(() => running.then(settled, settled));
    return abortable(turn, signal).finally(() => this.#writes.delete(write));
  }

  /** A read runs at once, during a person's control too, and never delays their input. */
  observe<A>(run: () => Promise<A>): Promise<A> {
    return this.#closed ? Promise.reject(new BrowserControlError("closed")) : run();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#timer);
    for (const write of this.#writes) write.abort(new BrowserControlError("closed"));
  }
}
