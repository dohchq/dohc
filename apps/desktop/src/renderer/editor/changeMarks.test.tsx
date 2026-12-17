// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge, EngineMomentRecord } from "../../ipc/bridgeContract";
import type { AboutNotices } from "../workbench/AccessStatus";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { classifyMomentActor } from "./changeMarksModel";
import {
  resetMarkdownChangeMarksCacheForTests,
  useMarkdownChangeMarks,
} from "./useMarkdownChangeMarks";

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

describe("useMarkdownChangeMarks error routing", () => {
  it("reports history read failures to Notices with retry and clears on recovery", async () => {
    resetMarkdownChangeMarksCacheForTests();
    const listEngineMoments = vi
      .fn<DohcDesktopBridge["listEngineMoments"]>()
      .mockRejectedValueOnce(new Error("engine offline"))
      .mockResolvedValueOnce({
        moments: [],
        startCursor: {
          format: 1,
          engineUuid: "e-1",
          workspaceId: "ws-1",
          versionId: "main",
          operationId: null,
          objectId: "obj-1",
          pathPrefix: null,
          textFence: 0,
          protectedFence: 0,
          markerFence: 0,
          text: null,
          protected: null,
          marker: null,
        },
        nextCursor: null,
        versionMarkers: [],
        latestMomentOrder: -1,
        activeVersionId: "main",
      });
    const prevBridge = window.dohcDesktop;
    window.dohcDesktop = { listEngineMoments } as unknown as DohcDesktopBridge;
    const report = vi.fn<AboutNotices["report"]>();
    const clear = vi.fn<AboutNotices["clear"]>();
    const notices: AboutNotices = { report, clear };

    function Harness() {
      useMarkdownChangeMarks({
        workspaceId: "ws-1",
        path: "notes/plan.md",
        engineObjectId: "obj-1",
        enabled: true,
        notices,
      });
      return null;
    }

    try {
      render(
        <WorkspaceSessionProvider workspaceId="ws-1">
          <Harness />
        </WorkspaceSessionProvider>,
      );
      await waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      const reported = report.mock.calls[0]![0];
      expect(reported.identity).toBe("markdown-change-marks:notes/plan.md");
      expect(reported.retry).toBeTypeOf("function");

      reported.retry?.();
      await waitFor(() =>
        expect(clear).toHaveBeenCalledWith("markdown-change-marks:notes/plan.md"),
      );
      expect(listEngineMoments).toHaveBeenCalledTimes(2);
    } finally {
      window.dohcDesktop = prevBridge;
    }
  });
});
