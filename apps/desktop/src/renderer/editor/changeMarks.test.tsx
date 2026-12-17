// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import type { EngineMomentRecord } from "../../ipc/bridgeContract";
import { classifyMomentActor } from "./changeMarksModel";

function makeMoment(overrides: Partial<EngineMomentRecord> = {}): EngineMomentRecord {
  return {
    id: "m-1",
    versionId: "main",
    path: "notes/plan.md",
    recordedAtMs: Date.now() - 60_000,
    operation: "write",
    origin: "api",
    momentOrder: 10,
    authors: [{ kind: "agent", agentId: "agent-1", agentName: "Claude" }],
    authorPresentations: [{ group: "agent:1", hue: null, self: true }],
    agentAuthorName: "Claude",
    ...overrides,
  };
}

const editors: Editor[] = [];

afterEach(() => {
  cleanup();
  for (const editor of editors.splice(0)) editor.destroy();
});

describe("changeMarksModel", () => {
  it("skips local self edits, restores, protected moments, and received-share human edits", () => {
    expect(
      classifyMomentActor(
        makeMoment({
          authors: [{ kind: "human", humanId: "u-1", humanName: "Ice", relayConfirmed: true }],
          authorPresentations: [{ group: "u-1", hue: "teal", self: true }],
          agentAuthorName: undefined,
        }),
      ),
    ).toBeNull();

    expect(
      classifyMomentActor(
        makeMoment({
          authors: [{ kind: "human", humanId: "u-1", humanName: "Ice", relayConfirmed: true }],
          authorPresentations: [{ group: "u-1", hue: "teal", self: false }],
          agentAuthorName: undefined,
        }),
        { receivedShare: true },
      ),
    ).toBeNull();

    expect(classifyMomentActor(makeMoment({ origin: "restore" }))).toBeNull();
    expect(classifyMomentActor(makeMoment({ protected: true }))).toBeNull();
  });
});
