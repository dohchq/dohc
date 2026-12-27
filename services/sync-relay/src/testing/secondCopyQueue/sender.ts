import { protect, recoverStaging, verifyCapture } from "./capture";
import { Ownership } from "./ownership";
import { CopyBusy, type Limits, Pressure, type Wait } from "./pressure";
import { type History, inspectHistory, Publisher } from "./publication";
import { MiB, requireProof, verifyFiles, verifyReceipt } from "./record";
import { Inspection, type Pair, type Source } from "./source";

/** Disposable composition only. No service admission, command or setting.
 * A safety append stands for a single already-authorized synthetic mutation. */
export class TestSender {
  readonly #publisher: Publisher;
  #drain?: Promise<void>;
  #capture?: Promise<void>;
  #closing?: Promise<void>;
  #failure?: unknown;
  #writing = false;

  private constructor(
    readonly source: Source,
    readonly owner: Ownership,
    readonly pressure: Pressure,
    remote: History,
  ) {
    this.#publisher = new Publisher(source.store, remote, pressure.stopped, () => this.#capture);
  }

  static async open(
    pair: Pair,
    remote: History,
    limits: Partial<Limits> = {},
    signal?: AbortSignal,
  ) {
    const pressure = new Pressure(limits);
    signal?.throwIfAborted();
    const owner = new Ownership(pair.lock, pair.namespace, pair.cut);
    const abort = () => pressure.stop(signal!.reason);
    signal?.addEventListener("abort", abort, { once: true });
    let sender: TestSender | undefined;
    try {
      const proof = new Inspection(owner, pair);
      const authority = remote.standing(pair.namespace, pair.generation);
      const { state: s } = proof;
      const { key, volume } = pair;
      await inspectHistory(remote, key, volume, s, pressure.stopped);
      owner.check();
      if (s.capture?.manifest) await verifyCapture(volume, key, s, pressure.stopped);
      proof.prove();
      await inspectHistory(remote, key, volume, s, pressure.stopped);
      pressure.stopped.throwIfAborted();
      const source = proof.open(pressure, authority);
      sender = new TestSender(source, owner, pressure, remote);
      await sender.#recover();
      sender.#check();
      return sender;
    } catch (error) {
      pressure.stop(error);
      try {
        if (sender) await sender.close();
        else owner.close();
      } catch (cleanup) {
        if (cleanup !== error)
          throw new AggregateError([error, cleanup], "Opening failed and cleanup was incomplete.", {
            cause: error,
          });
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  async #recover() {
    const { store } = this.source;
    const { state: s, volume, key } = store;
    recoverStaging(store);
    // Protect the frozen point locally before a prefix retry can stall.
    // The prefix still owns the sole remote publication slot.
    const captureFirst = s.capture && !s.capture.manifest;
    if (captureFirst) {
      this.pressure.full("mandatory");
      this.#startCapture();
      await this.#capture;
      this.#check();
    }
    if (s.pending) await this.#publisher.resume();
    if (s.capture) {
      if (!captureFirst) this.pressure.full("mandatory");
      this.#kick();
      await this.saved({ lane: "opening" });
    }
    const latest = s.head?.place;
    if (!latest || latest.stamp < s.source.stamp) {
      this.pressure.full("mandatory");
      this.#kick();
      await this.saved({ lane: "opening" });
    }
    requireProof(
      s.head?.place.stamp === s.source.stamp &&
        s.head.place.nonce === s.source.nonce &&
        s.head.place.fingerprint === s.source.fingerprint,
      "opening boundary",
    );
    verifyFiles(volume, key, s);
  }

  #check() {
    this.pressure.stopped.throwIfAborted();
    this.source.check();
  }
  get busy() {
    return this.pressure.paused;
  }
  saved(wait?: Wait) {
    try {
      this.#check();
      const { volume, key, state } = this.source.store;
      verifyReceipt(volume, key, state);
      return this.pressure.saved(wait);
    } catch (error) {
      this.#fail(error);
      return Promise.reject(error);
    }
  }
  append(data: Buffer, safety = false) {
    if (this.#writing || this.#capture) throw new CopyBusy("A local capture is in progress.");
    this.pressure.stopped.throwIfAborted();
    const urgent = safety && this.busy;
    if (data.length > 256 * MiB || (this.busy && !urgent)) {
      throw new CopyBusy("The second copy is catching up.");
    }
    this.#writing = true;
    let admitted = false;
    try {
      if (urgent && !this.pressure.canAddSafety(this.source.safetyBound(data.length)))
        throw new CopyBusy("The second copy is catching up.");
      admitted = true;
      this.source.append(data, urgent);
      this.#kick();
      this.pressure.stopped.throwIfAborted();
    } catch (error) {
      if (!admitted && error instanceof CopyBusy) throw error;
      this.#fail(error);
      throw error;
    } finally {
      this.#writing = false;
    }
  }
  requestFull() {
    if (this.#writing) throw new CopyBusy("A write is in progress.");
    this.pressure.full("explicit");
    this.#kick();
    this.pressure.stopped.throwIfAborted();
  }

  #startCapture() {
    const { store } = this.source;
    if (!this.pressure.nextCapture() || store.state.capture?.manifest) return;
    this.source.pin();
    this.#capture = protect(
      store,
      this.source.guard,
      this.pressure.stopped,
      () => this.source.verifyPin(),
      this.owner,
    )
      .then(() => {
        this.source.unpin();
      })
      .catch((error) => this.#fail(error))
      .finally(() => {
        this.#capture = undefined;
      });
  }
  #kick() {
    try {
      this.#startCapture();
      if (this.#drain) return;
      this.#drain = this.#run()
        .catch((error) => this.#fail(error))
        .finally(() => {
          this.#drain = undefined;
          if (!this.pressure.stopped.aborted && this.pressure.usage.waiting) this.#kick();
        });
    } catch (error) {
      this.#fail(error);
    }
  }
  async #run() {
    for (;;) {
      this.#check();
      this.#startCapture();
      const work = this.pressure.take();
      if (!work) return;
      if (work.kind === "full") await this.#capture;
      this.#check();
      await this.#publisher.send(work);
      this.#check();
      const { volume, key, state } = this.source.store;
      verifyReceipt(volume, key, state);
      this.pressure.finish(work);
    }
  }

  #fail(error: unknown) {
    if (!this.pressure.stopped.aborted) {
      this.#failure = error;
      this.pressure.stop(error);
      // Defer until the synchronous owner and promise assignment have unwound.
      // A later explicit close observes the same result, including close errors.
      queueMicrotask(() => {
        void this.close().catch(() => {});
      });
    }
  }

  close() {
    if (this.#closing) return this.#closing;
    this.pressure.stop(new Error("Second copy closed without confirmation."));
    this.#closing = this.#finish();
    return this.#closing;
  }
  async #finish() {
    await Promise.all([this.#capture, this.#drain]);
    try {
      this.owner.close();
    } catch (error) {
      if (this.#failure)
        throw new AggregateError(
          [this.#failure, error],
          "Sender failed and cleanup was incomplete.",
          { cause: this.#failure },
        );
      throw error;
    }
    if (this.#failure) throw this.#failure;
  }
}
