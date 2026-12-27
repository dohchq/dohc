import { fstatSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { fixture, MemoryHistory } from "./fixture";
import { TestSender } from "./sender";
import { InterruptedTransfer } from "./publication";
import { reserve } from "./record";
import { readAt } from "./wal";

const roots: string[] = [];
function setup() {
  const { root, pair } = fixture();
  roots.push(root);
  return { root, pair, remote: new MemoryHistory(pair) };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("rebuilds each actual saved boundary and reopens without an extra raise", async () => {
  const { root, pair, remote } = setup();
  const sender = await TestSender.open(pair, remote);
  const a = Buffer.from("first"),
    b = Buffer.from("second");
  try {
    sender.append(a);
    const first = sender.saved();
    sender.append(b);
    await first;
    expect(sender.source.store.state.head!.place.stamp).toBe(2);
    await sender.saved();
  } finally {
    await sender.close();
  }
  const again = await TestSender.open(pair, remote);
  await again.close();
  expect(await remote.rebuild(root)).toEqual([
    { kind: "full", stamp: 1, values: [] },
    { kind: "commits", stamp: 2, values: [a] },
    { kind: "commits", stamp: 3, values: [a, b] },
  ]);
});

const limits = { bytes: 32 * 1024, addition: 64 * 1024, safetyBytes: 32 * 1024 };
const large = Buffer.alloc(100 * 1024, 7);

it("protects the oversized point during a stalled prefix and keeps the safety tail separate", async () => {
  const { root, pair, remote } = setup();
  const reached = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>(),
    ready = Promise.withResolvers<void>();
  let observe = false;
  pair.cut = (phase) => {
    if (observe && phase === "stage-retired") ready.resolve();
  };
  const sender = await TestSender.open(pair, remote, limits);
  const first = Buffer.from("prefix"),
    last = Buffer.from("tail");
  observe = true;
  remote.before = async (name) => {
    if (name === "log/000001/000000000002") {
      reached.resolve();
      await resume.promise;
    }
  };
  try {
    sender.append(first);
    const prefix = sender.saved();
    await reached.promise;
    sender.append(large);
    expect(sender.source.guard.isTransaction).toBe(true);
    expect(() => sender.append(last, true)).toThrow(/capture/);
    const protectedPoint = sender.saved();
    await ready.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sender.source.guard.isTransaction).toBe(false);
    expect(() => sender.append(last)).toThrow(/catching up/);
    sender.append(last, true);
    const tail = sender.saved({ lane: "safety" });
    resume.resolve();
    await prefix;
    expect(sender.source.store.state.head!.place.stamp).toBe(2);
    await protectedPoint;
    expect(sender.source.store.state.head!.place.stamp).toBe(4);
    expect(sender.busy).toBe(true);
    await tail;
    expect(sender.busy).toBe(false);
  } finally {
    resume.resolve();
    await sender.close();
  }
  const copies = await remote.rebuild(root);
  expect(copies.map((c) => [c.stamp, c.kind])).toEqual([
    [1, "full"],
    [2, "commits"],
    [4, "full"],
    [5, "commits"],
  ]);
  expect(copies[2]!.values).toEqual([first, large]);
  expect(copies[3]!.values).toEqual([first, large, last]);
});

it("closes before a second overflow and confirms the first full before the later full", async () => {
  const { root, pair, remote } = setup();
  const reached = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const sender = await TestSender.open(pair, remote, limits);
  remote.before = async (name) => {
    if (name.startsWith("full/")) {
      reached.resolve();
      await resume.promise;
    }
  };
  try {
    sender.append(large);
    const first = sender.saved().catch((error) => error);
    await reached.promise;
    sender.append(large, true);
    sender.requestFull();
    expect(() => sender.append(large, true)).toThrow(/catching up/);
    sender.append(Buffer.of(1), true);
    expect(sender.pressure.usage).toMatchObject({
      safetyRecords: 2,
      safetyBytes: 8192,
      overflow: true,
    });
    const later = sender.saved();
    resume.resolve();
    expect(await first).toBeUndefined();
    expect(sender.source.store.state.head!.place.stamp).toBe(3);
    await later;
    expect(sender.source.store.state.head!.place.stamp).toBe(6);
    expect(sender.busy).toBe(false);
  } finally {
    resume.resolve();
    await sender.close();
  }
  const copies = await remote.rebuild(root);
  expect(copies.map((c) => c.stamp)).toEqual([1, 3, 6]);
  expect(copies[2]!.values).toEqual([large, large, Buffer.of(1)]);
});

it("refuses a rewound, changed or incomplete remote history without replacing it", async () => {
  const { pair, remote } = setup();
  const sender = await TestSender.open(pair, remote);
  sender.append(Buffer.from("saved"));
  await sender.saved();
  await sender.close();
  const known = new Map(remote.objects);
  for (const name of known.keys()) {
    remote.objects.delete(name);
    await expect(TestSender.open(pair, remote)).rejects.toThrow();
    expect(remote.objects.has(name)).toBe(false);
    remote.objects.set(name, Buffer.from("unexpected"));
    await expect(TestSender.open(pair, remote)).rejects.toThrow();
    remote.objects.set(name, known.get(name)!);
  }
  remote.trusted = false;
  await expect(TestSender.open(pair, remote)).rejects.toThrow(/freshness/);
  remote.trusted = true;
  await expect(TestSender.open({ ...pair, key: Buffer.alloc(32) }, remote)).rejects.toThrow(
    /record/,
  );
  const again = await TestSender.open(pair, remote);
  await again.close();
});

it("never acknowledges after an upload loses authority, even after its receipt is durable", async () => {
  const { pair, remote } = setup();
  let armed = false;
  pair.cut = (phase) => {
    if (armed && phase === "receipt-durable") remote.trusted = false;
  };
  const sender = await TestSender.open(pair, remote);
  armed = true;
  sender.append(Buffer.of(1));
  await expect(sender.saved()).rejects.toThrow(/freshness/);
  await expect(sender.close()).rejects.toThrow(/freshness/);
  remote.trusted = true;
  armed = false;
  const again = await TestSender.open(pair, remote);
  expect(again.source.store.state.head?.place.stamp).toBe(2);
  await again.close();
});

it("stops if the previous receipt disappears before the new one can replace it", async () => {
  const { pair, remote } = setup();
  const sender = await TestSender.open(pair, remote);
  remote.after = async () => {
    unlinkSync(join(pair.volume.directory, sender.source.store.state.receipt.id));
  };
  sender.append(Buffer.of(1));
  try {
    await expect(sender.saved()).rejects.toThrow();
  } finally {
    await expect(sender.close()).rejects.toThrow();
  }
  await expect(TestSender.open(pair, remote)).rejects.toThrow();
});

it("refuses a restored continuity volume despite an equally old remote end", async () => {
  const { pair, remote } = setup();
  const sender = await TestSender.open(pair, remote);
  await sender.close();
  const old = readFileSync(pair.side);
  const next = await TestSender.open(pair, remote);
  next.append(Buffer.of(3));
  await next.saved();
  await next.close();
  writeFileSync(pair.side, old);
  remote.objects.delete("log/000001/000000000002");
  await expect(TestSender.open(pair, remote)).rejects.toThrow();
  expect(readFileSync(pair.side)).toEqual(old);
});

it("rejects a marker-preserving edit during discovery before opening either store writable", async () => {
  const { pair, remote } = setup();
  const phases: string[] = [];
  pair.cut = (p) => {
    phases.push(p);
  };
  const tip = remote.tip.bind(remote);
  remote.tip = async (...args) => {
    remote.tip = tip;
    const other = new DatabaseSync(pair.main);
    try {
      other.exec("INSERT INTO payload(value) VALUES(x'01')");
    } finally {
      other.close();
    }
    return tip(...args);
  };
  await expect(TestSender.open(pair, remote)).rejects.toThrow();
  expect(phases).not.toContain("close-side");
  expect(phases).not.toContain("close-main");
  expect(remote.objects.size).toBe(0);
});

it("charges both stores on a shared device and stops on unsupported directory durability", async () => {
  const { pair, remote } = setup();
  pair.volume.available = () => ({ capacity: 1_000_000, free: 200_000, device: "shared" });
  expect(() => reserve(pair.volume, pair.side, 60_000, 50_000)).toThrow(/210000 bytes, 200000/);
  pair.volume.available = (path) => ({ capacity: 1_000_000, free: 200_000, device: path });
  reserve(pair.volume, pair.side, 60_000, 50_000);
  await expect(TestSender.open(pair, remote)).rejects.toThrow(/bytes available/);
  pair.volume.available = () => ({ capacity: 1e10, free: 1e10, device: "shared" });
  pair.volume.syncDirectory = () => {
    throw new Error("unsupported directory flush");
  };
  await expect(TestSender.open(pair, remote)).rejects.toThrow(/unsupported/);
  expect(remote.objects.size).toBe(0);
});

it("retries identical parts and resolves an already stored log after a lost reply", async () => {
  const { pair, remote } = setup();
  const sender = await TestSender.open(pair, remote, limits);
  const attempts = new Map<string, Buffer[]>();
  remote.before = async (name, bytes) => {
    const list = attempts.get(name) ?? [];
    list.push(Buffer.from(bytes));
    attempts.set(name, list);
  };
  remote.after = async () => {
    throw new InterruptedTransfer();
  };
  try {
    sender.append(large);
    const since = sender.pressure.usage.oldest;
    await sender.saved();
    expect(since).toBeDefined();
    const [parts, logs] = [...attempts.values()];
    expect(parts).toHaveLength(2);
    expect(parts![0]!.equals(parts![1]!)).toBe(true);
    expect(logs).toHaveLength(1);
    expect(sender.source.store.state.head!.place.stamp).toBe(3);
  } finally {
    await sender.close();
  }
}, 20000);

it("pins before yielding, then drains the backup on immediate shutdown", async () => {
  const { root, pair, remote } = setup();
  const sender = await TestSender.open(pair, remote, limits);
  sender.append(Buffer.alloc(2 * 1024 * 1024));
  expect(sender.source.guard.isTransaction).toBe(true);
  const waiting = sender.saved();
  const closing = sender.close();
  expect(sender.source.guard.isOpen).toBe(true);
  await expect(waiting).rejects.toThrow(/without confirmation/);
  await closing;
  expect(sender.source.guard.isOpen).toBe(false);
  expect(sender.source.writer.isOpen).toBe(false);
  const again = await TestSender.open(pair, remote);
  await again.close();
  expect(
    (await remote.rebuild(root)).at(-1)!.values[0]!.equals(Buffer.alloc(2 * 1024 * 1024)),
  ).toBe(true);
});

it("keeps the read guard until writer close if durable classification fails", async () => {
  const { pair, remote, root } = setup();
  const phases: string[] = [];
  let fail = false;
  pair.cut = (phase) => {
    phases.push(phase);
    if (fail && phase === "wal-durable") throw new Error("classification unavailable");
  };
  const sender = await TestSender.open(pair, remote);
  phases.length = 0;
  fail = true;
  const before = readAt(sender.source.file, Buffer.alloc(fstatSync(sender.source.file).size), 0);
  expect(() => sender.append(Buffer.of(9))).toThrow(/classification/);
  expect(sender.source.guard.isTransaction).toBe(true);
  await expect(sender.close()).rejects.toThrow(/classification/);
  expect(phases.indexOf("close-main")).toBeLessThan(phases.indexOf("close-guard"));
  expect(readFileSync(pair.main).equals(before)).toBe(true);
  expect(readFileSync(pair.main + "-wal").length).toBeGreaterThan(32);
  fail = false;
  const again = await TestSender.open(pair, remote);
  await again.close();
  expect((await remote.rebuild(root)).at(-1)!.values).toEqual([Buffer.of(9)]);
});

it("checks durable order before dispatch, cleanup and release", async () => {
  const { pair, remote } = setup();
  const phases: string[] = [];
  pair.cut = (phase) => {
    phases.push(phase);
  };
  const sender = await TestSender.open(pair, remote);
  phases.length = 0;
  remote.before = async () => {
    expect(sender.source.writer.isTransaction).toBe(false);
    expect(sender.source.store.side.isTransaction).toBe(false);
    phases.push("dispatch");
  };
  try {
    sender.append(Buffer.of(1));
    await sender.saved();
    phases.push("ack");
    const order = [
      "intent",
      "committed",
      "wal-durable",
      "classified",
      "checkpoint",
      "sent",
      "dispatch",
      "winner",
      "new-receipt",
      "receipt-durable",
      "confirmed",
      "unlinked",
      "retired",
      "before-ack",
      "ack",
    ];
    let at = -1;
    for (const phase of order) {
      const i = phases.indexOf(phase, at + 1);
      expect(i, phase).toBeGreaterThan(at);
      at = i;
    }
    expect(phases.lastIndexOf("retired")).toBeLessThan(phases.indexOf("ack"));
  } finally {
    await sender.close();
  }
});

it.each(["empty", "before-ack", "handoff"])(
  "rejects lost authority at %s even when trust returns",
  async (when) => {
    const { pair, remote } = setup();
    let armed = false;
    const revoke = () => {
      remote.trusted = false;
      remote.trusted = true;
    };
    pair.cut = (phase) => {
      if (armed && phase === "before-ack") {
        if (when === "handoff") queueMicrotask(revoke);
        else revoke();
      }
    };
    const sender = await TestSender.open(pair, remote);
    armed = true;
    if (when === "empty") revoke();
    else sender.append(Buffer.of(1));
    try {
      await expect(sender.saved()).rejects.toThrow(/freshness/);
    } finally {
      await sender.close().catch(() => {});
    }
  },
);

it.each(["chunk", "manifest", "body"])("cannot authorize an already missing %s", async (target) => {
  const { pair, remote } = setup();
  const sender = await TestSender.open(pair, remote, limits);
  const state = sender.source.store.state;
  remote.before = async (name) => {
    if (!name.startsWith("log/")) return;
    const ref =
      target === "body"
        ? state.pending!.body
        : target === "chunk"
          ? state.capture!.chunks[0]!
          : state.capture!.manifest!;
    unlinkSync(join(pair.volume.directory, ref.id));
  };
  try {
    sender.append(large);
    await expect(sender.saved()).rejects.toThrow();
    expect(state.head?.place.stamp).toBe(1);
  } finally {
    await sender.close().catch(() => {});
  }
});

it.each(["collision", "short", "oversize"])(
  "refuses a conflicting or incomplete remote object (%s)",
  async (issue) => {
    const { pair, remote } = setup();
    const sender = await TestSender.open(pair, remote);
    const read = remote.read.bind(remote);
    let attempts = 0;
    remote.before = async (name, data) => {
      attempts++;
      if (issue === "collision") {
        const other = Buffer.from(data);
        other[0] = other[0]! ^ 1;
        remote.objects.set(name, other);
      } else
        remote.read = async function* (requested, signal) {
          if (requested !== name) yield* read(requested, signal);
          else if (issue === "short") yield data.subarray(0, -1);
          else {
            yield data;
            yield Buffer.of(0);
          }
        };
    };
    try {
      sender.append(Buffer.of(7));
      await expect(sender.saved()).rejects.toThrow(/object/);
      expect(attempts).toBe(1);
      expect(sender.source.store.state.head!.place.stamp).toBe(1);
    } finally {
      await sender.close().catch(() => {});
    }
  },
);

it("confirms a returning prefix while the next full is making a SQLite backup", async () => {
  const { root, pair, remote } = setup();
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const sender = await TestSender.open(pair, remote, limits);
  const payload = Buffer.alloc(8 * 1024 * 1024, 7);
  remote.before = async (name) => {
    if (name.startsWith("log/")) {
      entered.resolve();
      await resume.promise;
    }
  };
  try {
    sender.append(Buffer.of(5));
    await entered.promise;
    const prefix = sender.saved();
    sender.append(payload);
    resume.resolve();
    await prefix;
    expect(sender.source.store.state.head!.place.stamp).toBe(2);
    await sender.saved();
  } finally {
    resume.resolve();
    await sender.close();
  }
  const copies = await remote.rebuild(root);
  expect(copies.map((c) => c.stamp)).toEqual([1, 2, 4]);
  expect(copies[1]!.values).toEqual([Buffer.of(5)]);
  expect(copies[2]!.values[1]!.equals(payload)).toBe(true);
}, 45000);
