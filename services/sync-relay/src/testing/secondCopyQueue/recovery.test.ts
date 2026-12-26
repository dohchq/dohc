import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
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

function crash(phase: string) {
  const { root, pair, remote } = setup();
  const child = spawnSync(
    process.execPath,
    ["--import", "tsx", fileURLToPath(new URL("./crash.fixture.ts", import.meta.url))],
    {
      input: JSON.stringify({ phase, pair }),
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    },
  );
  expect(child.status, child.stderr).toBe(91);
  const history = JSON.parse(readFileSync(join(root, "history.json"), "utf8")) as [
    string,
    string,
  ][];
  for (const [name, data] of history) remote.objects.set(name, Buffer.from(data, "base64"));
  return { root, pair, remote };
}

it.each(["close-main", "close-side"])(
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
    expect(copies.at(-1)!.stamp).toBe(["committed", "classified"].includes(phase) ? 3 : 2);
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
