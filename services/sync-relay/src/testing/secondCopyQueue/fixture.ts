import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { applyRelayCommit } from "../../secondCopyCommits";
import { logName, objectHash, openLogObject, openObject } from "../../secondCopyFormat";
import type { History } from "./publication";
import { receiptBytes, RecordStore, requireProof, type State } from "./record";
import type { Pair } from "./source";
import { coldImage, marker } from "./wal";
import { mainSchema, sideSchema } from "./schema";

export function available(path: string) {
  const { bavail, bsize, blocks } = statfsSync(path);
  return { free: bavail * bsize, capacity: blocks * bsize, device: String(statSync(path).dev) };
}

// Only creates brand new, isolated test roots. The additional reader fields
// exist from birth. There is no way to migrate an existing installation.
export function fixture(pageSize = 4096) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-test-")));
  const directory = join(root, "proof");
  mkdirSync(directory, { mode: 0o700 });
  const namespace = randomUUID(),
    upgrade = randomUUID(),
    generation = 1,
    nonce = randomUUID(),
    key = randomBytes(32);
  const pair: Pair = {
    namespace,
    generation,
    upgrade,
    key,
    main: join(root, "relay.sqlite"),
    side: join(root, "continuity.sqlite"),
    lock: join(root, "lock.sqlite"),
    // Simulate durable directory entries explicitly. No OS support implied.
    volume: { directory, available, syncDirectory: () => {} },
    cut: () => {},
  };
  const lock = new DatabaseSync(pair.lock);
  lock.exec("PRAGMA journal_mode=DELETE; CREATE TABLE deployment(namespace TEXT NOT NULL)");
  lock.prepare("INSERT INTO deployment VALUES(?)").run(namespace);
  lock.close();
  const main = new DatabaseSync(pair.main);
  main.exec("PRAGMA page_size=" + pageSize + "; PRAGMA journal_mode=WAL; " + mainSchema.join("; "));
  main
    .prepare("INSERT INTO sync_relay_continuity VALUES(1,?,1,0,?,NULL,1,?)")
    .run(namespace, nonce, upgrade);
  const initial = marker(main, namespace, generation, upgrade);
  main.close();
  const fd = openSync(pair.main, "r");
  const source = { ...initial, fingerprint: coldImage(fd, key, pageSize).value };
  closeSync(fd);
  const side = new DatabaseSync(pair.side);
  side.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; " + sideSchema.join("; "));
  side.prepare("INSERT INTO continuity VALUES(1,?,1,0,?,1,?)").run(namespace, nonce, upgrade);
  const bytes = receiptBytes(key, pair, null);
  const receipt = { id: randomUUID(), hash: objectHash(bytes), size: bytes.length };
  writeFileSync(join(directory, receipt.id), bytes, { mode: 0o600, flag: "wx", flush: true });
  const state: State = {
    namespace,
    generation,
    upgrade,
    source,
    receipt,
    head: null,
    suffix: [],
    retiring: [],
  };
  new RecordStore(side, state, key, pair.volume, pair.cut, () => {}).save("seed");
  side.close();
  return { pair, root };
}

export class MemoryHistory implements History {
  readonly objects = new Map<string, Buffer>();
  #authority: object | undefined = {};
  get trusted() {
    return this.#authority !== undefined;
  }
  set trusted(value: boolean) {
    if (!value) this.#authority = undefined;
    else this.#authority ??= {};
  }
  standing(namespace: string, generation: number) {
    const authority = this.#authority;
    return () => {
      requireProof(
        authority &&
          authority === this.#authority &&
          namespace === this.pair.namespace &&
          generation === this.pair.generation,
        "freshness and generation",
      );
    };
  }
  before = async (_name: string, _bytes: Buffer, _signal: AbortSignal) => {};
  after = async (_name: string, _bytes: Buffer, _signal: AbortSignal) => {};
  constructor(readonly pair: Pair) {}
  async tip(namespace: string, generation: number, signal: AbortSignal) {
    signal.throwIfAborted();
    requireProof(
      this.trusted && namespace === this.pair.namespace && generation === this.pair.generation,
      "freshness and generation",
    );
    let tip = 0;
    for (const name of this.objects.keys())
      if (name.startsWith("log/")) tip = Math.max(tip, Number(name.split("/").at(-1)));
    return tip;
  }
  async *read(name: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const data = this.objects.get(name);
    requireProof(data, "remote object");
    for (let i = 0; i < data.length; i += 65536) yield data.subarray(i, i + 65536);
  }
  async create(name: string, data: Buffer, signal: AbortSignal) {
    signal.throwIfAborted();
    await this.before(name, data, signal);
    if (this.objects.has(name)) return "exists" as const;
    this.objects.set(name, Buffer.from(data));
    await this.after(name, data, signal);
    return "created" as const;
  }

  async rebuild(root: string) {
    const { key, generation, upgrade, namespace } = this.pair;
    const path = join(root, randomUUID() + ".sqlite");
    const snapshots = [];
    for (let i = 1; this.objects.has(logName(generation, i)); i++) {
      const object = await openLogObject(
        key,
        generation,
        i,
        this.objects.get(logName(generation, i))!,
      );
      if (object.kind === "full") {
        for (const [at, part] of object.parts.entries()) {
          const bytes = await openObject(key, part.name, this.objects.get(part.name)!);
          writeFileSync(path, bytes, { flag: at === 0 ? "w" : "a" });
        }
      } else {
        const fd = openSync(path, "r+");
        try {
          for (const entry of object.commits) applyRelayCommit(fd, entry);
        } finally {
          closeSync(fd);
        }
      }
      const db = new DatabaseSync(path, { readOnly: true });
      let pageSize: number;
      try {
        requireProof(
          db.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok",
          "rebuilt integrity",
        );
        const m = marker(db, namespace, generation, upgrade);
        pageSize = m.pageSize;
        requireProof(m.stamp === object.stamp && m.nonce === object.nonce, "rebuilt marker");
        const values = db
          .prepare("SELECT value FROM payload ORDER BY id")
          .all()
          .map((r) => Buffer.from(r.value as Uint8Array));
        snapshots.push({ stamp: m.stamp, kind: object.kind, values });
      } finally {
        db.close();
      }
      const fd = openSync(path, "r");
      try {
        requireProof(
          coldImage(fd, key, pageSize).value === object.fingerprint,
          "rebuilt fingerprint",
        );
      } finally {
        closeSync(fd);
      }
    }
    return snapshots;
  }
}
