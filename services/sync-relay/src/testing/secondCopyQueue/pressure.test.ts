import { describe, expect, it } from "vitest";
import { Pressure } from "./pressure";
const value = (stamp: number, bytes = 8) => ({
  stamp,
  nonce: String(stamp),
  fingerprint: "test",
  commits: [{ databasePages: 1, pages: new Map([[1, Buffer.alloc(bytes)]]) }],
});
const limits = {
  bytes: 16,
  records: 4,
  waiters: 4,
  addition: 32,
  safetyBytes: 8,
  safetyRecords: 2,
};

describe("second copy pressure", () => {
  it("charges the active send, one overshoot and each duplicate until its own release", async () => {
    const q = new Pressure(limits);
    q.add(value(1));
    const first = q.take()!;
    const controller = new AbortController();
    const abandoned = q.saved({ signal: controller.signal });
    const confirmations = Array.from({ length: 3 }, () => q.saved());
    expect(q.paused).toBe(true);
    await expect(q.saved()).rejects.toThrow(/confirmation/i);
    controller.abort(new Error("cancelled"));
    await expect(abandoned).rejects.toThrow("cancelled");
    expect(q.paused).toBe(true);
    q.finish(first);
    await Promise.all(confirmations);
    expect(q.paused).toBe(false);
    q.add(value(2, 15));
    q.add(value(3, 32));
    expect(q.usage.bytes).toBe(47);
    expect(() => q.add(value(4))).toThrow();
    q.finish(q.take()!);
    expect(q.paused).toBe(true);
    q.finish(q.take()!);
    expect(q.paused).toBe(false);
  });
  it("counts empty commits and keeps the first stopped reason", async () => {
    const q = new Pressure(limits);
    const empty = { databasePages: 1, pages: new Map<number, Buffer>() };
    q.add({ stamp: 4, nonce: "4", fingerprint: "test", commits: [empty, empty, empty, empty] });
    expect(q.paused).toBe(true);
    const waiting = q.saved();
    q.stop(new Error("first"));
    q.stop(new Error("later"));
    await expect(waiting).rejects.toThrow("first");
    await expect(q.saved()).rejects.toThrow("first");
    expect(q.usage.waiters).toBe(0);
  });
  it("keeps a later same-stamp barrier even if its changes are covered physically", async () => {
    const q = new Pressure(limits);
    q.full("mandatory");
    const first = q.take()!;
    const confirmed = q.saved();
    q.full("explicit");
    q.full("explicit");
    q.add(value(2), true);
    const later = q.saved();
    let released = false;
    void later.then(() => {
      released = true;
    });
    q.finish(first);
    await confirmed;
    expect(released).toBe(false);
    const last = q.take()!;
    expect(last.kind).toBe("full");
    q.finish(last);
    await later;
    expect(q.take()).toBeUndefined();
  });
  it("bounds the safety tail independently and does not replenish it during drainage", () => {
    const q = new Pressure(limits);
    q.add(value(1, 16));
    const active = q.take()!;
    q.add(value(2, 8), true);
    q.add(value(3, 9), true);
    q.finish(active);
    for (let i = 0; i < 10_000; i++) expect(q.canAddSafety(1)).toBe(false);
    expect(q.usage.safetyRecords).toBe(2);
    q.finish(q.take()!);
    expect(q.paused).toBe(true);
    q.finish(q.take()!);
    expect(q.paused).toBe(false);
  });
});

it("holds independent safety and internal registrations through ordinary saturation", async () => {
  const q = new Pressure();
  q.full("mandatory");
  const waiting = Array.from({ length: 512 }, () => q.saved());
  await expect(q.saved()).rejects.toThrow(/unavailable/);
  const safety = Array.from({ length: 8 }, () => q.saved({ lane: "safety" }));
  await expect(q.saved({ lane: "safety" })).rejects.toThrow(/unavailable/);
  for (const lane of ["opening", "notification", "shutdown", "maintenance"] as const) {
    waiting.push(q.saved({ lane }));
    await expect(q.saved({ lane })).rejects.toThrow(/unavailable/);
  }
  q.finish(q.take()!);
  await Promise.all([...waiting, ...safety]);
  expect(q.usage.waiters).toBe(0);
});

it("times out only the caller and bounds repeated explicit requests", async () => {
  const q = new Pressure(limits);
  q.full("mandatory");
  const first = q.take()!;
  for (let i = 0; i < 4; i++) q.full("explicit");
  expect(() => q.full("explicit")).toThrow();
  for (let i = 0; i < 10000; i++) q.full("mandatory");
  expect(q.usage.waiting).toBe(2);
  await expect(q.saved({ timeoutMs: 1 })).rejects.toThrow(/timed out/);
  expect(q.usage.waiters).toBe(0);
  expect(q.usage.records).toBe(4);
  q.finish(first);
  expect(q.paused).toBe(true);
  q.finish(q.take()!);
  expect(q.paused).toBe(false);
});

it("permits only one overflow when the per-addition limit is smaller than the safety allowance", () => {
  const q = new Pressure({ ...limits, addition: 4 });
  q.full("mandatory");
  q.take();
  q.add(value(1, 5), true);
  expect(q.usage.overflow).toBe(true);
  expect(q.canAddSafety(5)).toBe(false);
  expect(() => q.add(value(2, 5), true)).toThrow(/capacity/);
  q.add(value(2, 4), true);
  expect(q.usage).toMatchObject({ safetyBytes: 4, safetyRecords: 2, waiting: 2 });
});
