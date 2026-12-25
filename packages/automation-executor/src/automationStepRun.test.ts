import type { ReachRoster } from "./automationReach";
import { describe, expect, it } from "vitest";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import type { RunContext } from "./automationPlan";
import { newRun, type CollectionAutomationRunDependencies } from "./collectionAutomationRun";
import { type AutomationRunStore, type RunWrite, type StoredRun } from "./automationRunStore";
import { runSteps, type EffectMode, type StepBackend } from "./automationStepRun";

function fixture(count = 1) {
  const parsed = parseAutomationsFile(`version: 1
automations:
  - id: change
    name: Change
    when: record-added
    do: [${Array.from({ length: count > 50 ? 1 : count }, () => "{set: {A: 1}}").join(", ")}]
`);
  if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid")
    throw Error("invalid fixture");
  const automation = parsed.entries[0].automation;
  const claim = {
    claimId: "claim",
    automationId: "collection:Tasks#change",
    collectionPath: "Tasks",
    createdAtMs: 1,
    change: { kind: "added" as const, fields: [], fieldsOmitted: 0 },
  };
  const run = newRun(claim, automation, "key", 1);
  const writes: RunWrite[] = [
    { kind: "field", recordId: "record", path: "Tasks/one.md", field: "A", before: 0, after: 1 },
  ];
  run.steps = Array.from({ length: count }, (_, ordinal) => ({
    ordinal,
    effects: [
      {
        kind: "set",
        target: {
          recordId: "record",
          path: "Tasks/one.md",
          collectionPath: "Tasks",
        },
        fields: [{ field: "A", before: 0, after: 1 }],
      },
    ],
  }));
  // A step list holds at most 50 steps, so more effects share one step.
  if (count > 50) run.steps = [{ ordinal: 0, effects: run.steps.flatMap((step) => step.effects) }];
  const log: string[] = [],
    modes: EffectMode[] = [],
    saves: StoredRun[] = [];
  let value = 0,
    engineWrites = 0,
    barrierFails = false;
  const keys = new Set<number>();
  const store = {
    save: async (state: StoredRun) => {
      log.push(`save:${state.outcome?.state ?? "open"}:${state.durableEffects}`);
      saves.push(structuredClone(state));
    },
    appendEffect: async () => {
      log.push("appendEffect");
    },
  } as unknown as AutomationRunStore;
  const dependencies: Pick<
    CollectionAutomationRunDependencies,
    "makeDurable" | "store" | "nowMs" | "evaluator" | "chat" | "recipientVerdicts" | "readCode"
  > = {
    store,
    nowMs: () => 2,
    makeDurable: async () => {
      log.push("makeDurable");
      if (barrierFails) throw Error("unavailable");
    },
    evaluator: {
      evaluate: async () => {
        throw Error("saved steps must not evaluate");
      },
      runCode: async () => {
        throw Error("saved steps must not evaluate");
      },
    },
    chat: {
      hasMessage: async () => false,
      directory: async () => null,
      write: async () => {
        throw Error("unexpected chat");
      },
    },
    recipientVerdicts: async () => [],
    readCode: async () => null,
  };
  const backend: StepBackend = {
    step: async () => {
      throw Error("saved steps must not read");
    },
    collectionsOf: () => [],
    added: () => null,
    apply: async (_run, _effect, place) => {
      modes.push(place.mode);
      log.push(`apply:${place.index}:${place.mode}`);
      if (!keys.has(place.index) && value === 0) {
        value = 1;
        engineWrites++;
        log.push("write");
        keys.add(place.index);
      }
      return structuredClone(writes);
    },
  };
  const context: RunContext = {
    automation,
    claim,
    message: null,
    person: null,
    chat: null,
    nowMs: 1,
    key: { claimId: "claim", hash: "key" },
  };
  const stopped = new AbortController();
  const execute = (
    roster: Exclude<ReachRoster, { kind: "unknown" }> = {
      kind: "owner",
      ownerUserId: null,
      grants: [],
    },
  ) =>
    runSteps(
      dependencies,
      backend,
      {
        automation,
        collection: { path: "Tasks", name: "Tasks" },
        roster,
        signal: new AbortController().signal,
        stopped: stopped.signal,
        claimRun: 1,
        engineClaimId: "claim",
      },
      context,
      run,
      true,
      { prepareMs: 0, runMs: 0 },
    );
  return {
    run,
    log,
    modes,
    saves,
    backend,
    dependencies,
    stopped,
    execute,
    value: () => value,
    engineWrites: () => engineWrites,
    loseWrites: () => {
      value = 0;
      keys.clear();
    },
    failBarrier: (failed: boolean) => {
      barrierFails = failed;
    },
  };
}

describe("durable replay boundaries", () => {
  it("checks a newly planned resumed message step before sending Alice's message when Bob lost reach", async () => {
    const f = fixture();
    f.run.steps = [];
    const effects = ["Alice", "Bob"].map((name) => ({
      kind: "message" as const,
      effectId: name,
      messageId: name,
      threadId: name,
      body: "Hello",
      name,
      channelWireId: name,
      to: { kind: "group" as const, channelId: name, lane: "posts" as const },
    }));
    f.backend.step = (async () => ({ step: { ordinal: 0, effects } })) as StepBackend["step"];
    f.dependencies.store.appendStep = async () => {
      f.log.push("appendStep");
    };
    const roster = {
      kind: "owner" as const,
      ownerUserId: "owner",
      grants: [
        {
          grantId: "Alice",
          recipientUserId: "Alice",
          recipientEmail: "alice@example.com",
          files: { paths: ["Tasks"], versionId: null, access: "edit" as const },
          chat: { kind: "channel" as const, wireId: "Alice", canPost: true },
        },
      ],
    };
    await expect(f.execute(roster)).resolves.toMatchObject({
      kind: "failed",
      error: "alice@example.com cannot post in Bob.",
    });
    expect(f.modes).toEqual([]);
    expect(f.run.applied).toEqual([]);
  });

  it("does not replay recorded receipts that wrote nothing to the engine", async () => {
    for (const kind of [
      "kept",
      "skipped",
      "notice",
      "dataset-edit",
      "dataset-created",
      "dataset-action",
    ]) {
      const f = fixture();
      f.run.applied = [{ ordinal: 0, writes: [{ kind } as RunWrite] }];
      await expect(f.execute()).resolves.toEqual({ kind: "done" });
      expect(f.modes).toEqual([]);
      expect(f.engineWrites()).toBe(0);
      expect(f.log).not.toContain("makeDurable");
    }
  });

  it("replays only written fields of a mixed written/kept effect", async () => {
    const f = fixture(),
      effect = f.run.steps[0]!.effects[0]!;
    if (effect.kind !== "set") throw Error("expected set");
    effect.fields.push({ field: "B", before: 0, after: 1 });
    f.run.applied = [
      {
        ordinal: 0,
        writes: [
          {
            kind: "field",
            recordId: "record",
            path: "Tasks/one.md",
            field: "A",
            before: 0,
            after: 1,
          },
          {
            kind: "kept",
            recordId: "record",
            path: "Tasks/one.md",
            field: "B",
            planned: 1,
            current: 2,
          },
        ],
      },
    ];
    const apply = f.backend.apply;
    f.backend.apply = async (...args) => {
      expect(args[1].kind === "set" && args[1].fields.map((field) => field.field)).toEqual(["A"]);
      return apply(...args);
    };
    await f.execute();
    expect(f.run.applied[0]?.writes.filter((write) => write.kind === "kept")).toHaveLength(1);
  });

  it("waits after a failed periodic barrier without retrying or publishing progress", async () => {
    const f = fixture(51),
      apply = f.backend.apply;
    let now = 0;
    f.dependencies.nowMs = () => now;
    f.backend.apply = async (...args) => {
      now += 50;
      return apply(...args);
    };
    f.failBarrier(true);
    await expect(f.execute()).resolves.toEqual({ kind: "wait", reason: "engine" });
    expect(f.run.durableEffects).toBe(0);
    expect(f.saves).toEqual([]);
    expect(f.log.filter((call) => call === "makeDurable")).toHaveLength(1);
    expect(f.modes).toHaveLength(50);
  });
});

describe("engine durability before run outcomes", () => {
  it("syncs once after effects and before the save holding done", async () => {
    const f = fixture(2);
    await expect(f.execute()).resolves.toEqual({ kind: "done" });
    expect(f.log.slice(-2)).toEqual(["makeDurable", "save:done:2"]);
    expect(f.log.filter((call) => call === "makeDurable")).toHaveLength(1);
    expect(f.saves[0]?.durableEffects).toBe(2);
  });

  it("leaves the header and outcome untouched when the barrier fails", async () => {
    const f = fixture();
    f.failBarrier(true);
    await expect(f.execute()).resolves.toEqual({ kind: "wait", reason: "engine" });
    expect(f.run.outcome).toBeNull();
    expect(f.run.durableEffects).toBe(0);
    expect(f.saves).toEqual([]);
  });

  it.each([false, true])(
    "replays recorded effects past the watermark when retained=%s",
    async (retained) => {
      const f = fixture();
      f.failBarrier(true);
      await f.execute();
      expect(f.run.applied).toHaveLength(1);
      const firstWrites = f.engineWrites();
      if (!retained) f.loseWrites();
      f.failBarrier(false);
      f.log.length = 0;
      await expect(f.execute()).resolves.toEqual({ kind: "done" });
      expect(f.modes).toEqual(["may-have-landed", "may-have-landed"]);
      expect(f.engineWrites()).toBe(firstWrites + (retained ? 0 : 1));
      expect(f.value()).toBe(1);
      expect(f.run.applied).toHaveLength(1);
      expect(f.log).not.toContain("appendEffect");
      expect(f.log.slice(-2)).toEqual(["makeDurable", "save:done:1"]);
    },
  );

  it("does not mark unvisited recorded effects durable when a resume stops", async () => {
    const f = fixture(2);
    f.failBarrier(true);
    await f.execute();
    f.loseWrites();
    f.failBarrier(false);
    const apply = f.backend.apply;
    f.backend.apply = async (...args) => {
      const result = await apply(...args);
      f.stopped.abort();
      return result;
    };
    await expect(f.execute()).resolves.toEqual({ kind: "wait", reason: "stopped" });
    expect(f.run.applied).toHaveLength(2);
    expect(f.run.durableEffects).toBe(1);
    expect(f.saves[0]?.durableEffects).toBe(1);
  });
});
