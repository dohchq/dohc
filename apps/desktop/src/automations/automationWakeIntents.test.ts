import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import { deferred } from "../testing/deferred";
import { createAutomationWakeConsumer, createAutomationWakeIntents } from "./automationWakeIntents";
import type { PendingAutomationWake } from "../notices/noticeStore";

const pending: PendingAutomationWake = {
  ownerStarted: true,
  account: "relay#owner",
  workspaceId: "workspace",
  noticeId: "automation-wake:" + "a".repeat(64),
  wake: { automationId: "collection:Tasks#ask", name: "Ask", depth: 3, body: "Check the task." },
};

async function world() {
  const file = join(await createTestScratch("wake-intents-"), "intents.json");
  const intents = createAutomationWakeIntents(file);
  const deps = {
    intents,
    skipped: vi.fn(async () => undefined),
    pending: async () => [pending],
    ready: vi.fn(async () => true),
    enabled: vi.fn(async () => true),
    enabledIfOpen: vi.fn(async (): Promise<boolean | undefined> => true),
    dismiss: vi.fn(async (): Promise<"first" | "not-first" | "unanswered"> => "first"),
    wake: vi.fn(async () => undefined),
    onError: vi.fn(),
  };
  return { file, intents, deps };
}

describe("durable agent wakes", () => {
  it("claims a refreshed wake instead of using an old unclaimed intent with the same id", async () => {
    const w = await world();
    await w.intents.save({
      ...pending,
      ownerStarted: undefined,
      claimed: false,
      wake: { ...pending.wake, body: "Stale text" },
    });
    await createAutomationWakeConsumer(w.deps).resume();
    expect(w.deps.dismiss).toHaveBeenCalledTimes(1);
    expect(w.deps.wake).toHaveBeenCalledWith(
      expect.objectContaining({ wake: pending.wake }),
      expect.objectContaining({ body: pending.wake.body }),
    );
    expect(w.deps.skipped).not.toHaveBeenCalled();
    expect(await w.intents.list()).toEqual([]);
  });

  it.each([false, true])(
    "skips a legacy intent (claimed %s) without dropping verified work",
    async (claimed) => {
      const w = await world();
      await w.intents.save({ ...pending, claimed, ownerStarted: undefined });
      const skipped = vi.fn(async () => {});
      const consumer = createAutomationWakeConsumer({
        ...w.deps,
        skipped,
        pending: async () => [{ ...second, ownerStarted: true }],
      });
      await consumer.resume();
      await createAutomationWakeConsumer({ ...w.deps, skipped, pending: async () => [] }).resume();
      expect(skipped).toHaveBeenCalledTimes(1);
      expect(await w.intents.list()).toEqual([]);
      expect(w.deps.wake).toHaveBeenCalledTimes(1);
      expect(w.deps.wake).toHaveBeenCalledWith(
        expect.objectContaining({ noticeId: second.noticeId }),
        expect.anything(),
      );
    },
  );

  it("never runs a losing computer and keeps unavailable computers from claiming", async () => {
    const w = await world();
    w.deps.ready.mockResolvedValueOnce(false);
    const consumer = createAutomationWakeConsumer(w.deps);
    await consumer.resume();
    expect(w.deps.dismiss).not.toHaveBeenCalled();
    w.deps.dismiss.mockResolvedValue("not-first");
    await consumer.resume();
    expect(w.deps.wake).not.toHaveBeenCalled();
    expect(await w.intents.list()).toEqual([]);
  });

  it("fails closed on corrupt intents instead of replacing them with an empty list", async () => {
    const w = await world();
    await writeFile(w.file, "{broken");
    await createAutomationWakeConsumer(w.deps).resume();
    expect(w.deps.onError).toHaveBeenCalledTimes(1);
    expect(w.deps.dismiss).not.toHaveBeenCalled();
  });
});

const second: PendingAutomationWake = { ...pending, noticeId: "automation-wake:" + "b".repeat(64) };

function gate() {
  const started = deferred();
  const released = deferred();
  let used = false;
  return {
    started: started.promise,
    release: () => released.resolve(),
    hold: async () => {
      if (used) return;
      used = true;
      started.resolve();
      await released.promise;
    },
  };
}

describe("agent wakes stopped at quit", () => {
  it.each(["pending"] as const)(
    "admits no intent when stopped during the %s read, and a restart replays both saved rows",
    async (stage: "list" | "pending") => {
      const w = await world();
      await w.intents.save({ ...pending, claimed: false });
      await w.intents.save({ ...second, claimed: true });
      const g = gate();
      const read = vi.fn(async (): Promise<PendingAutomationWake[]> => []);
      const consumer = createAutomationWakeConsumer({
        ...w.deps,
        intents: {
          ...w.intents,
          list: async () => {
            if (stage === "list") await g.hold();
            return await w.intents.list();
          },
        },
        pending: async () => {
          if (stage === "pending") await g.hold();
          return await read();
        },
      });
      const running = consumer.resume();
      await g.started;
      expect(consumer.stop()).toBe(running);
      g.release();
      await running;
      expect(read).toHaveBeenCalledTimes(stage === "list" ? 0 : 1);
      for (const dependency of [
        w.deps.ready,
        w.deps.enabled,
        w.deps.enabledIfOpen,
        w.deps.dismiss,
        w.deps.wake,
        w.deps.onError,
      ]) {
        expect(dependency).not.toHaveBeenCalled();
      }
      expect(await createAutomationWakeIntents(w.file).list()).toEqual([
        { ...pending, claimed: false },
        { ...second, claimed: true },
      ]);

      await createAutomationWakeConsumer({
        ...w.deps,
        intents: createAutomationWakeIntents(w.file),
        pending: async () => [],
      }).resume();
      // Only the unclaimed row asks the relay; the saved winner wakes without asking.
      expect(w.deps.dismiss).toHaveBeenCalledOnce();
      expect(w.deps.wake).toHaveBeenCalledTimes(2);
      expect(await w.intents.list()).toEqual([]);
    },
  );
});
