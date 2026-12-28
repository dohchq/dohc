import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  readFileSync,
  rmSync,
  unlinkSync,
  readdirSync,
  truncateSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { readRecord } from "./record";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { contender } from "./contender";
import { fixture, MemoryHistory } from "./fixture";
import { TestSender } from "./sender";
import { logName } from "../../secondCopyFormat";

const roots: string[] = [];
function setup() {
  const { root, pair } = fixture();
  roots.push(root);
  return { root, pair, remote: new MemoryHistory(pair) };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function crash(phase: string, scenario = "ordinary", context = setup()) {
  const { root, pair, remote } = context;
  const child = spawnSync(
    process.execPath,
    ["--import", "tsx", fileURLToPath(new URL("./crash.fixture.ts", import.meta.url))],
    {
      input: JSON.stringify({ phase, pair, scenario }),
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    },
  );
  expect(child.status, child.stderr).toBe(91);
  const history = JSON.parse(
    readFileSync(join(root, scenario === "recover" ? "recovered.json" : "history.json"), "utf8"),
  ) as [string, string][];
  for (const [name, data] of history) remote.objects.set(name, Buffer.from(data, "base64"));
  return { root, pair, remote };
}

it.each(["close-main", "close-side", "close-backup", "close-stage"])(
  "keeps a failed %s isolated until process death",
  async (phase) => {
    const { pair, remote } = crash(phase);
    expect(contender(pair.lock)).toBe("entered");
    const sender = await TestSender.open(pair, remote);
    await sender.close();
  },
  45000,
);

it.each([
  "committed",
  "classified",
  "reserved",
  "file-durable",
  "sent",
  "winner",
  "new-receipt",
  "receipt-durable",
  "confirmed",
  "unlinked",
  "before-ack",
])(
  "recovers after process exit at %s and checks the exact saved content",
  async (phase) => {
    const { pair, remote, root } = crash(phase);
    const seen: string[] = [];
    pair.cut = (at) => {
      seen.push(at);
    };
    const old = remote.objects.get(logName(1, 2));
    const sender = await TestSender.open(pair, remote);
    await sender.close();
    expect(seen.indexOf("main-durable")).toBeLessThan(seen.indexOf("recovered"));
    expect(seen.indexOf("recovered")).toBeLessThan(seen.indexOf("checkpoint"));
    if (old) expect(remote.objects.get(logName(1, 2))).toEqual(old);
    const copies = await remote.rebuild(root);
    expect(copies.at(-1)!.values).toEqual([Buffer.of(2)]);
    expect(copies.at(-1)!.stamp).toBe(
      ["committed", "classified", "reserved", "file-durable"].includes(phase) ? 3 : 2,
    );
  },
  45000,
);

it("recovers the protected point before the newer safety suffix", async () => {
  const { root, pair, remote } = crash("safety");
  const sender = await TestSender.open(pair, remote);
  await sender.close();
  const copies = await remote.rebuild(root);
  expect(copies.map((c) => c.stamp)).toEqual([1, 3, 5]);
  expect(copies[1]!.values).toEqual([Buffer.alloc(65536, 3)]);
  expect(copies[2]!.values).toEqual([Buffer.alloc(65536, 3), Buffer.of(4)]);
}, 45000);

it("rejects an unresolved intent after repeated read-only inspections with no provable successor", async () => {
  const { pair, remote } = crash("intent");
  const read = () =>
    [pair.main, pair.main + "-wal", pair.side].map((name) =>
      existsSync(name) ? readFileSync(name) : null,
    );
  const before = read();
  for (let i = 0; i < 2; i++) {
    await expect(TestSender.open(pair, remote)).rejects.toThrow(/intent/);
    expect(read()).toEqual(before);
  }
}, 45000);

it("holds exclusion over discovery, delayed shutdown and the last data close", async () => {
  const { pair, remote } = setup();
  const phases: string[] = [];
  pair.cut = (phase) => {
    if (phase === "inspected" || phase.startsWith("close-") || phase === "release") {
      phases.push(phase);
      expect(contender(pair.lock)).toBe("busy");
    }
  };
  const reached = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const sender = await TestSender.open(pair, remote);
  remote.after = async () => {
    reached.resolve();
    await resume.promise;
  };
  sender.append(Buffer.of(8));
  const waiting = sender.saved();
  await reached.promise;
  const closing = sender.close();
  try {
    await expect(waiting).rejects.toThrow(/without confirmation/);
    await expect(TestSender.open(pair, remote)).rejects.toThrow(/locked/);
    expect(contender(pair.lock)).toBe("busy");
    expect(sender.source.writer.isOpen).toBe(true);
  } finally {
    resume.resolve();
    await closing;
  }
  expect(sender.source.store.state.head!.place.stamp).toBe(1);
  expect(phases.indexOf("close-guard")).toBeGreaterThan(phases.indexOf("close-main"));
  expect(phases.at(-1)).toBe("release");
  expect(contender(pair.lock)).toBe("entered");
  pair.cut = () => {};
  const again = await TestSender.open(pair, remote);
  expect(again.source.store.state.head!.place.stamp).toBe(2);
  await again.close();
}, 30000);

function record(pair: ReturnType<typeof setup>["pair"]) {
  const db = new DatabaseSync(pair.side, { readOnly: true });
  try {
    return readRecord(db, pair.key);
  } finally {
    db.close();
  }
}

it.each(["missing", "changed"])(
  "never authorizes a %s backup before ready, even on restart",
  async (fault) => {
    const { pair, root, remote } = setup();
    const phases: string[] = [];
    let active: TestSender | undefined;
    pair.cut = (at) => {
      if (!active) return;
      phases.push(at);
      if (at !== "manifest") return;
      const stage = active.source.store.state.capture!.stage!;
      expect(stage.remove).toBe(false);
      const path = join(pair.volume.directory, stage.id);
      if (fault === "missing") unlinkSync(path);
      else {
        const data = readFileSync(path);
        data[0] = data[0]! ^ 1;
        fs.writeFileSync(path, data);
      }
    };
    const sender = await TestSender.open(pair, remote, { addition: 32768 });
    active = sender;
    try {
      sender.append(Buffer.alloc(65536, 3));
      await expect(sender.saved()).rejects.toThrow(/missing stage|stage contents/);
    } finally {
      await sender.close().catch(() => {});
    }
    expect(phases).toContain("manifest");
    expect(phases).not.toContain("ready");
    const before = record(pair);
    expect(before.capture?.stage?.remove).toBe(false);
    const files = () => readdirSync(pair.volume.directory).sort();
    const original = files();
    phases.length = 0;
    await expect(TestSender.open(pair, remote).then((s) => s.close())).rejects.toThrow(
      /missing private evidence|stage contents/,
    );
    expect(
      phases.filter((at) =>
        ["recovered", "ready", "stage-retired", "close-main", "close-side"].includes(at),
      ),
    ).toEqual([]);
    expect(record(pair)).toEqual(before);
    expect(files()).toEqual(original);
    expect((await remote.rebuild(root)).map((c) => c.stamp)).toEqual([1]);
  },
  45000,
);

it("finishes an authorized backup removal after exit before directory sync", async () => {
  const { pair, root, remote } = crash("stage-unlinked", "protected");
  const stage = record(pair).capture!.stage!;
  expect(stage.remove).toBe(true);
  expect(existsSync(join(pair.volume.directory, stage.id))).toBe(false);
  const events: string[] = [];
  pair.cut = (at) => {
    events.push(at);
  };
  pair.volume.syncDirectory = (path) => {
    if (path === pair.volume.directory) events.push("directory");
  };
  const sender = await TestSender.open(pair, remote);
  try {
    await sender.saved();
    expect(sender.source.store.state.head!.place.stamp).toBe(3);
  } finally {
    await sender.close();
  }
  expect(events).not.toContain("ready");
  expect(events).not.toContain("stage-unlinked");
  expect(events.slice(events.indexOf("checkpoint") + 1, events.indexOf("stage-retired"))).toContain(
    "directory",
  );
  expect(events.indexOf("stage-retired")).toBeGreaterThan(events.indexOf("checkpoint"));
  const copies = await remote.rebuild(root);
  expect(copies.map((c) => c.stamp)).toEqual([1, 3]);
  expect(copies[1]!.values[0]!.equals(Buffer.alloc(65536, 3))).toBe(true);
}, 45000);

const unfinished = [
  "pinned",
  "stage-reserved",
  "stage-created",
  "backup",
  "reserved",
  "file-durable",
  "chunk",
];
it.each([
  ...unfinished,
  "manifest",
  "ready",
  "stage-retired",
  "bound",
  "part-staged",
  "part-stored",
  "retired",
])(
  "recovers a protected capture after exit at %s",
  async (phase) => {
    const { root, pair, remote } = crash(phase, "protected");
    const sender = await TestSender.open(pair, remote);
    await sender.saved();
    await sender.close();
    const copies = await remote.rebuild(root);
    expect(copies.map((c) => c.stamp)).toEqual([1, unfinished.includes(phase) ? 4 : 3]);
    expect(copies[1]!.values).toHaveLength(1);
    expect(copies[1]!.values[0]!.equals(Buffer.alloc(65536, 3))).toBe(true);
  },
  45000,
);

it("raises a reserved full request after exit before the private write", async () => {
  const { root, pair, remote } = crash("origin", "explicit");
  const sender = await TestSender.open(pair, remote);
  await sender.close();
  expect((await remote.rebuild(root)).map((c) => [c.stamp, c.values])).toEqual([
    [1, []],
    [2, []],
  ]);
}, 45000);

it.each(["part-staged", "part-stored", "retired"])(
  "recovers after %s on the second part",
  async (phase) => {
    const { root, pair, remote } = crash(phase, "multi");
    const parts = record(pair).capture!.binding!.parts;
    expect(parts).toHaveLength(phase === "part-staged" ? 1 : 2);
    const existing = parts.map((p) => [p.name, Buffer.from(remote.objects.get(p.name)!)] as const);
    remote.before = async (name) => {
      expect(parts.some((p) => p.name === name)).toBe(false);
    };
    const sender = await TestSender.open(pair, remote);
    await sender.close();
    for (const [name, data] of existing) expect(remote.objects.get(name)?.equals(data)).toBe(true);
    const copies = await remote.rebuild(root);
    expect(copies.map((c) => c.stamp)).toEqual([1, 3]);
    expect(copies[1]!.values[0]!.equals(Buffer.alloc(8 * 1024 * 1024 + 65536, 3))).toBe(true);
  },
  45000,
);

it.each([
  "main-durable",
  "recovered",
  "discard-incomplete",
  "discard-unpublished",
  "receipt-flushed",
])(
  "survives a second interruption at %s during recovery",
  async (phase) => {
    const first =
      phase === "discard-incomplete"
        ? crash("chunk", "protected")
        : phase === "discard-unpublished"
          ? crash("file-durable")
          : phase === "receipt-flushed"
            ? crash("new-receipt")
            : crash("committed");
    const { root, pair, remote } = crash(phase, "recover", first);
    const sender = await TestSender.open(pair, remote);
    await sender.close();
    const copies = await remote.rebuild(root);
    const protectedPoint = phase === "discard-incomplete";
    expect(copies.map((c) => c.stamp)).toEqual([
      1,
      protectedPoint ? 4 : phase === "receipt-flushed" ? 2 : 3,
    ]);
    expect(
      copies[1]!.values[0]!.equals(protectedPoint ? Buffer.alloc(65536, 3) : Buffer.of(2)),
    ).toBe(true);
  },
  60000,
);

it("protects an interrupted oversized write before a stalled prefix retry", async () => {
  const { root, pair, remote } = crash("classified", "prefix");
  const phases: string[] = [];
  pair.cut = (phase) => {
    phases.push(phase);
  };
  const retry = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const puts: string[] = [];
  remote.before = async (name) => {
    puts.push(name);
    retry.resolve();
    await resume.promise;
  };
  const opening = TestSender.open(pair, remote);
  try {
    await Promise.race([retry.promise, opening]);
    expect(phases).toContain("ready");
    expect(puts).toEqual([logName(1, 2)]);
    expect(remote.objects.has(logName(1, 2))).toBe(false);
  } finally {
    resume.resolve();
    await (await opening).close();
  }
  const copies = await remote.rebuild(root);
  expect(copies.map((c) => c.stamp)).toEqual([1, 2, 4]);
  expect(copies[1]!.values).toEqual([Buffer.of(9)]);
  expect(copies[2]!.values[1]!.equals(Buffer.alloc(65536, 3))).toBe(true);
}, 45000);

it.each([
  "receipt-creating",
  "new-receipt",
  "receipt-durable",
  "confirmed",
  "part-staged",
  "part-stored",
  "manifest",
  "file-durable",
])(
  "keeps contradictory %s evidence offline before writable handoff",
  async (phase) => {
    const { pair, remote } = crash(
      phase,
      ["part-staged", "part-stored", "manifest"].includes(phase) ? "protected" : "ordinary",
    );
    const s = record(pair);
    const path = (ref: { id: string }) => join(pair.volume.directory, ref.id);
    if (phase === "part-stored") {
      expect(s.retiring).toHaveLength(1);
      remote.objects.delete(s.capture!.binding!.parts[0]!.name);
    } else if (phase === "receipt-durable") unlinkSync(path(s.winner!.reserved));
    else if (phase !== "receipt-creating") {
      const ref =
        phase === "confirmed"
          ? s.retiring[0]!
          : phase === "part-staged"
            ? s.capture!.binding!.sending!
            : phase === "manifest"
              ? s.capture!.stage!
              : phase === "file-durable"
                ? s.writing!
                : s.winner!.reserved;
      truncateSync(path(ref), 1);
    }
    const phases: string[] = [];
    pair.cut = (phase) => {
      phases.push(phase);
    };
    const files = () =>
      readdirSync(pair.volume.directory)
        .sort()
        .map((id) => [id, readFileSync(path({ id })).toString("base64")]);
    const before = files();
    await expect(TestSender.open(pair, remote)).rejects.toThrow(/verify|ENOENT/);
    expect(
      phases.filter((at) =>
        ["recovered", "close-main", "close-side", "unlinked", "checkpoint"].includes(at),
      ),
    ).toEqual([]);
    expect(files()).toEqual(before);
    expect(record(pair)).toEqual(s);
  },
  45000,
);

it("reflushes the exact recovered receipt before directory sync, readback and confirmation", async () => {
  const { pair, remote } = crash("new-receipt");
  const winner = record(pair).winner!;
  const path = join(pair.volume.directory, winner.reserved.id);
  const original = readFileSync(path);
  const id = fs.statSync(path, { bigint: true });
  const events: string[] = [];
  pair.cut = (at) => {
    events.push(at);
  };
  pair.volume.syncDirectory = (dir) => {
    if (dir === pair.volume.directory) events.push("directory");
  };
  const sync = fs.fsyncSync;
  let fail = true;
  const spy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    const held = fs.fstatSync(fd, { bigint: true });
    if (held.ino === id.ino && held.dev === id.dev) {
      events.push("file");
      if (fail) throw Error("interrupted receipt flush");
    }
    sync(fd);
  });
  try {
    await expect(TestSender.open(pair, remote).then((sender) => sender.close())).rejects.toThrow(
      "interrupted receipt flush",
    );
    expect(events).not.toContain("confirmed");
    expect(record(pair).winner).toEqual(winner);
    events.length = 0;
    fail = false;
    const sender = await TestSender.open(pair, remote);
    await sender.close();
  } finally {
    spy.mockRestore();
  }
  expect(events.slice(events.indexOf("file"), events.indexOf("receipt-durable") + 1)).toEqual([
    "file",
    "receipt-flushed",
    "directory",
    "receipt-durable",
  ]);
  expect(events.indexOf("confirmed")).toBeGreaterThan(events.indexOf("receipt-durable"));
  expect(record(pair).receipt).toEqual(winner.reserved);
  expect(readFileSync(path)).toEqual(original);
}, 45000);
