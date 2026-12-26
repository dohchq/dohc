import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  assertFollows,
  fullCopyPrefix,
  logName,
  objectHash,
  openLogObject,
  sealLogObject,
  sealObject,
  type LogObject,
  type LogPlace,
} from "../../secondCopyFormat";
import type { LogEnd } from "../../secondCopyLog";
import { chunk, verifyCapture } from "./capture";
import type { Work } from "./pressure";
import {
  maxObject,
  maxParts,
  MiB,
  partSize,
  readLocal,
  receiptBytes,
  type RecordStore,
  requireProof,
  type State,
  type PrivateVolume,
  writeReceipt,
  verifyReceipt,
  verifyFiles,
} from "./record";

/** Only the test store implements this contract. Streaming must throw on an
 * incomplete response. A backend without independently established freshness
 * may never return a position, including the empty position. */
export interface History {
  /** Reacquiring authority cannot validate an earlier observation. */
  standing(namespace: string, generation: number): () => void;
  tip(namespace: string, generation: number, signal: AbortSignal): Promise<number>;
  read(name: string, signal: AbortSignal): AsyncIterable<Buffer>;
  create(name: string, data: Buffer, signal: AbortSignal): Promise<"created" | "exists">;
}
export class InterruptedTransfer extends Error {}

async function checkBytes(
  remote: History,
  name: string,
  expected: string,
  signal: AbortSignal,
  limit: number,
  exact?: Buffer,
) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const data of remote.read(name, signal)) {
    signal.throwIfAborted();
    requireProof(data.length > 0 && data.length <= limit - size, "object length");
    if (exact)
      requireProof(data.equals(exact.subarray(size, size + data.length)), "occupied object");
    size += data.length;
    hash.update(data);
  }
  requireProof(
    (!exact || size === exact.length) && hash.digest("hex") === expected,
    "object bytes",
  );
}

async function readLog(
  remote: History,
  key: Buffer,
  generation: number,
  index: number,
  signal: AbortSignal,
) {
  const body: Buffer[] = [];
  let size = 0;
  for await (const data of remote.read(logName(generation, index), signal)) {
    signal.throwIfAborted();
    requireProof(
      data.length > 0 && data.length <= maxObject - size && body.length < 65536,
      "log length",
    );
    // Do not retain a view into a potentially much larger transport buffer.
    const copy = Buffer.allocUnsafeSlow(data.length);
    copy.set(data);
    body.push(copy);
    size += data.length;
  }
  const sealed = Buffer.concat(body, size);
  const object = await openLogObject(key, generation, index, sealed);
  return { object, hash: objectHash(sealed) };
}

function placeOf(o: LogPlace): LogPlace {
  const { namespace, generation, index, previous, stamp, nonce, fingerprint, fullCopy } = o;
  return { namespace, generation, index, previous, stamp, nonce, fingerprint, fullCopy };
}

/** The confirmed boundary is independent of retry notes. Never rebuild a
 * missing acknowledged object from current local state. */
export async function inspectHistory(
  remote: History,
  key: Buffer,
  volume: PrivateVolume,
  s: State,
  signal: AbortSignal,
) {
  const { namespace, generation, head, pending, winner } = s;
  const last = head?.place.index ?? 0;
  const end = await remote.tip(namespace, generation, signal);
  requireProof(end === last || (pending && end === last + 1), "remote history length");
  if (winner)
    requireProof(
      pending && end === last + 1 && winner.hash === pending.body.hash,
      "observed winner",
    );
  const binding = s.capture?.binding;
  if (binding) {
    requireProof(
      binding.index === last + 1 &&
        binding.previous === (head?.hash ?? "") &&
        binding.parts.length <= s.capture!.chunks.length &&
        binding.prefix.startsWith(fullCopyPrefix(generation, last + 1)),
      "protected position",
    );
    for (const [index, part] of binding.parts.entries()) {
      requireProof(
        part.name === binding.prefix + String(index + 1).padStart(6, "0"),
        "bound part name",
      );
      await checkBytes(remote, part.name, part.sha256, signal, partSize + MiB);
    }
  }
  if (pending) {
    const bytes = readLocal(volume, pending.body);
    const object = await openLogObject(key, generation, last + 1, bytes);
    assertFollows(namespace, head, object);
    requireProof(
      JSON.stringify(placeOf(object)) === JSON.stringify(pending.place) &&
        pending.full === (object.kind === "full"),
      "publication binding",
    );
    if (object.kind === "full") {
      requireProof(
        s.capture?.point?.nonce === object.nonce &&
          JSON.stringify(s.capture.binding?.parts) === JSON.stringify(object.parts),
        "protected binding",
      );
    }
  }
  let prior: LogEnd | null = null;
  for (let i = head?.place.fullCopy ?? 1; i <= end; i++) {
    const { object, hash } = await readLog(remote, key, generation, i, signal);
    if (prior || i === 1) assertFollows(namespace, prior, object);
    else
      requireProof(
        object.kind === "full" && object.fullCopy === i && object.namespace === namespace,
        "first recoverable full",
      );
    if (object.kind === "full") {
      requireProof(object.parts.length > 0 && object.parts.length <= maxParts, "part count");
      for (const [at, part] of object.parts.entries()) {
        requireProof(
          part.name.startsWith(fullCopyPrefix(generation, i)) &&
            part.name.endsWith("/" + String(at + 1).padStart(6, "0")),
          "part order",
        );
        await checkBytes(remote, part.name, part.sha256, signal, partSize + MiB);
      }
    }
    if (i === last)
      requireProof(
        hash === head!.hash && JSON.stringify(placeOf(object)) === JSON.stringify(head!.place),
        "confirmed history",
      );
    if (i > last) requireProof(hash === pending?.body.hash, "unknown successor");
    prior = { place: placeOf(object), hash };
  }
  requireProof((await remote.tip(namespace, generation, signal)) === end, "stable remote end");
  signal.throwIfAborted();
}

export class Publisher {
  constructor(
    readonly store: RecordStore,
    readonly remote: History,
    readonly signal: AbortSignal,
    readonly capturing: () => Promise<void> | undefined,
  ) {}
  async #retry<T>(send: () => Promise<T>) {
    for (;;) {
      this.signal.throwIfAborted();
      try {
        const result = await send();
        this.signal.throwIfAborted();
        return result;
      } catch (error) {
        if (!(error instanceof InterruptedTransfer)) throw error;
        await delay(1000, undefined, { signal: this.signal });
      }
    }
  }
  async #putPart(name: string, data: Buffer, index: number) {
    const expected = objectHash(data);
    await this.#retry(async () => {
      const { namespace, generation } = this.store.state;
      requireProof(
        (await this.remote.tip(namespace, generation, this.signal)) === index - 1,
        "part position",
      );
      this.store.check();
      await this.remote.create(name, data, this.signal);
      this.signal.throwIfAborted();
      await checkBytes(this.remote, name, expected, this.signal, data.length, data);
    });
  }

  async #parts(index: number) {
    const { state: s, key, volume } = this.store;
    const c = s.capture!;
    await verifyCapture(volume, key, s, this.signal);
    this.signal.throwIfAborted();
    if (!c.binding) {
      c.binding = {
        index,
        previous: s.head?.hash ?? "",
        prefix: fullCopyPrefix(s.generation, index) + randomUUID() + "/",
        parts: [],
      };
      this.store.save("bound");
    }
    const b = c.binding;
    requireProof(
      b.index === index && b.previous === (s.head?.hash ?? "") && b.parts.length <= c.chunks.length,
      "part binding",
    );
    for (const part of b.parts) {
      await this.#retry(() =>
        checkBytes(this.remote, part.name, part.sha256, this.signal, partSize + MiB),
      );
    }
    // A single upload lane leaves capacity for local capture during a stalled PUT.
    while (b.parts.length < c.chunks.length) {
      const i = b.parts.length;
      const name = b.prefix + String(i + 1).padStart(6, "0");
      if (!b.sending) {
        const data = await chunk(volume, key, s, c, i);
        const sealed = await sealObject(key, name, data);
        this.signal.throwIfAborted();
        this.store.put(
          sealed,
          (ref) => {
            b.sending = ref;
          },
          "part-staged",
        );
      }
      const ref = b.sending!;
      await this.#putPart(name, readLocal(volume, ref, partSize + MiB), index);
      this.signal.throwIfAborted();
      this.store.check();
      readLocal(volume, ref, partSize + MiB);
      b.parts.push({ name, sha256: ref.hash });
      delete b.sending;
      s.retiring.push(ref);
      this.store.save("part-stored");
      this.store.retire();
    }
    return b.parts;
  }

  async #seal(work: Work) {
    const { state: s, key } = this.store;
    const { namespace, generation, head } = s;
    const index = (head?.place.index ?? 0) + 1;
    const base = { namespace, generation, index, previous: head?.hash ?? "" };
    let object: LogObject;
    if (work.kind === "commits") {
      const { stamp, nonce, fingerprint, commits } = work.change;
      object = {
        ...base,
        stamp,
        nonce,
        fingerprint,
        kind: "commits",
        from: stamp - commits.length,
        commits,
        fullCopy: head!.place.fullCopy,
      };
    } else {
      const parts = await this.#parts(index);
      const { stamp, nonce, fingerprint } = s.capture!.point!;
      object = { ...base, stamp, nonce, fingerprint, kind: "full", parts, fullCopy: index };
    }
    assertFollows(namespace, head, object);
    const sealed = await sealLogObject(key, object);
    this.signal.throwIfAborted();
    this.store.put(
      sealed,
      (body) => {
        s.pending = { place: placeOf(object), body, full: object.kind === "full" };
      },
      "sent",
    );
    if (work.kind === "commits") work.change.commits = [];
  }
  async send(work: Work) {
    requireProof(!this.store.state.pending, "serial publication");
    await this.#seal(work);
    await this.resume();
  }

  async resume() {
    const { state: s, volume, key } = this.store;
    const pending = s.pending;
    requireProof(pending, "pending publication");
    const { place, body } = pending;
    const { namespace, generation, index } = place;
    if (!s.winner) {
      await this.#retry(async () => {
        await inspectHistory(this.remote, key, volume, s, this.signal);
        const tip = await this.remote.tip(namespace, generation, this.signal);
        requireProof(tip === index - 1 || tip === index, "next log position");
        if (s.head)
          await checkBytes(
            this.remote,
            logName(generation, index - 1),
            s.head.hash,
            this.signal,
            maxObject,
          );
        const bytes = readLocal(volume, body);
        this.signal.throwIfAborted();
        this.store.check();
        if (tip === index - 1)
          await this.remote.create(logName(generation, index), bytes, this.signal);
        this.signal.throwIfAborted();
        await checkBytes(
          this.remote,
          logName(generation, index),
          body.hash,
          this.signal,
          bytes.length,
          bytes,
        );
        requireProof(
          (await this.remote.tip(namespace, generation, this.signal)) === index,
          "published end",
        );
      });
      this.signal.throwIfAborted();
      const bytes = receiptBytes(key, s, { place, hash: body.hash });
      s.winner = {
        place,
        hash: body.hash,
        reserved: { id: randomUUID(), size: bytes.length, hash: objectHash(bytes) },
      };
      this.store.save("winner");
    }
    const winner = s.winner;
    requireProof(winner.hash === body.hash, "winner");
    await this.#retry(async () => {
      await checkBytes(this.remote, logName(generation, index), body.hash, this.signal, maxObject);
      if (pending.full) {
        requireProof(
          s.capture?.binding && s.capture.point?.nonce === place.nonce,
          "protected winner",
        );
        for (const p of s.capture.binding.parts)
          await checkBytes(this.remote, p.name, p.sha256, this.signal, partSize + MiB);
      }
      requireProof(
        (await this.remote.tip(namespace, generation, this.signal)) === index,
        "confirmed end",
      );
    });
    this.signal.throwIfAborted();
    writeReceipt(this.store);
    // A newer full can start during a prefix PUT. Its live SQLite backup
    // can own a temporary journal. Let it close, then repeat remote proof
    // before requiring an exact directory. Never whitelist extra files.
    for (;;) {
      await this.#retry(() => inspectHistory(this.remote, key, volume, s, this.signal));
      const capture = this.capturing();
      if (!capture) break;
      await capture;
    }
    this.signal.throwIfAborted();
    // Neither an earlier read nor a reservation proves the files survived
    // the remote recheck. Absence is legal only after specific retirement.
    this.store.check();
    verifyFiles(volume, key, s);
    requireProof(
      readLocal(volume, winner.reserved, 4096).equals(
        receiptBytes(key, s, { place, hash: winner.hash }),
      ),
      "winner receipt",
    );
    {
      s.retiring.push(s.receipt, body);
      s.head = { place, hash: winner.hash };
      s.receipt = winner.reserved;
      delete s.pending;
      delete s.winner;
      if (pending.full) {
        s.retiring.push(...s.capture!.chunks, s.capture!.manifest!);
        delete s.capture;
        s.suffix = [];
      }
    }
    this.store.save("confirmed");
    this.store.retire();
    await this.#retry(() => inspectHistory(this.remote, key, volume, s, this.signal));
    this.signal.throwIfAborted();
    this.store.check();
    verifyReceipt(volume, key, s);
    this.store.cut("before-ack");
    this.store.check();
  }
}
