import { describe, expect, it } from "vitest";
import { createShareSkipRecorder } from "./shareSkipRecorder";
import type { ShareSkippedOps } from "./registryStore";

interface Record {
  shareId: string;
  skippedOps?: ShareSkippedOps;
}

function refusal(originSeq: number) {
  return {
    originId: "origin-granter",
    originSeq,
    opKind: "moment.append",
    code: "share-boundary-violation",
    detail: `refused ${originSeq}`,
  };
}

function target(initial: Record) {
  let stored: Record | undefined = initial;
  const effects: string[] = [];
  return {
    effects,
    stored: () => stored,
    recorder: createShareSkipRecorder<Record>({
      update: async (change) => {
        if (!stored) return;
        stored = change(stored);
        effects.push("persist");
      },
      now: () => 1000,
    }),
    drop: () => {
      stored = undefined;
    },
  };
}

describe("share skip recorder", () => {
  // A pull hands each page's refusals over BEFORE committing that page's
  // cursor, so every page has to land on its own — an accumulate-then-write
  // recorder would lose the early pages when a later one fails.
  it("persists every page and merges them cumulatively", async () => {
    const share = target({ shareId: "share-1" });

    await share.recorder([refusal(1)]);
    await share.recorder([refusal(2), refusal(3)]);

    expect(
      share.effects,
      "batching the pages loses the ones a failed pull already committed past",
    ).toEqual(["persist", "persist"]);
    expect(share.stored()?.skippedOps?.ops.map((op) => op.originSeq)).toEqual([1, 2, 3]);
    expect(share.stored()?.skippedOps?.generation).toBe(2);
  });

  it("writes nothing once the record is gone", async () => {
    const share = target({ shareId: "share-1" });
    await share.recorder([refusal(1)]);
    share.drop();
    await share.recorder([refusal(2)]);
    expect(share.effects).toEqual(["persist"]);
  });
});
