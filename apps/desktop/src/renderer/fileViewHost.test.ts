import { describe, expect, it } from "vitest";
import type { OwnerLiveQuarantine } from "../ipc/bridgeContract";
import { liveEditingPausedEntries } from "./fileViewHost";

const row = (
  recovery: OwnerLiveQuarantine["recovery"],
  extra: Partial<OwnerLiveQuarantine> = {},
) => ({
  objectId: "object-1",
  path: "notes.md",
  reason: "refused",
  storedOn: "this-computer" as const,
  incident: "incident-1",
  recovery,
  ...extra,
});

describe("which notes a paused live queue keeps read-only", () => {
  it.each([
    ["paused", true],
    ["copied", true],
    ["retrying", true],
    ["stopping", true],
    ["unreadable", true],
    ["not-written", false],
    ["cannot-write", false],
  ] as const)("a refused queue that is %s holds the note: %s", (recovery, holds) => {
    expect(liveEditingPausedEntries(undefined, [row(recovery)])).toEqual(
      holds ? [["notes.md", "refused"]] : [],
    );
    // Kept after a restore, or in an earlier copy of the workspace, it holds none of the note's edits.
    expect(liveEditingPausedEntries(undefined, [row(recovery, { saveOnly: true })])).toEqual([]);
    expect(liveEditingPausedEntries(undefined, [row(recovery, { earlier: true })])).toEqual([]);
  });

  it("marks a full queue, and a refused one over it", () => {
    expect(new Map(liveEditingPausedEntries(["a.md", "notes.md"], [row("paused")]))).toEqual(
      new Map([
        ["a.md", "full"],
        ["notes.md", "refused"],
      ]),
    );
  });
});
