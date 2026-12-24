import { VersionFilesError } from "@dohc/workspace-engine-client";
import { describe, expect, it } from "vitest";
import type { VersionChange } from "../versionRounds";
import {
  ApprovedFilesChangedError,
  MergeStoppedError,
  type ApprovedFiles,
  type CopyStep,
} from "../workspaces/privateCopyFiles";
import {
  createWorkspaceVersionActions,
  type WorkspaceVersionActionDependencies,
} from "./workspaceVersionActions";

const MERGED = {
  mergedFileCount: 1,
  unchangedFileCount: 0,
  conflictCount: 0,
  replacedProtectedPaths: [],
  skippedProtectedPaths: [],
};

// The version that is active in these tests.
const ON_MAIN = { activeVersionId: "main", changedFileCount: 0 };

function setup(options: { fails?: Error; current?: () => void } = {}) {
  const steps: string[] = [];
  const write =
    <Result>(name: string, result: Result) =>
    async () => {
      steps.push(name);
      if (options.fails) throw options.fails;
      return result;
    };
  const capture = {
    createVersion: write("create", { versions: [], activeVersionId: "draft" }),
    switchVersion: write("switch", { activeVersionId: "draft", changedFileCount: 2 }),
    finishVersionSwitch: async (versionId: string) =>
      versionId === "main" ? await write("finish", ON_MAIN)() : null,
    mergeVersionIntoMain: write("merge", MERGED),
    updateVersionFromMain: write("update", MERGED),
    setVersionArchived: write("archive", undefined),
    writeApprovedFiles: write("merge copy", {}),
    resolveConflict: write("resolve", {
      conflict: {} as never,
      remaining: { conflicts: [], nextAfterConflictId: null },
    }),
  };
  const deps: WorkspaceVersionActionDependencies = {
    requireEngineCapture: async () => ({ capture }),
    // The round as versionRounds runs it, recording what it tells the windows.
    versionRound: async (_workspaceId, change, announce, asker) => {
      steps.push(asker === undefined ? "round" : `round without ${asker}`);
      let told: VersionChange | undefined;
      try {
        const result = await change();
        told = announce.done(result);
        return result;
      } catch (error) {
        told = announce.failed;
        throw error;
      } finally {
        steps.push(`told ${JSON.stringify(told)}`);
      }
    },
    notifyRenderer: ({ workspaceId }) => steps.push(`repaint ${workspaceId}`),
    refreshPendingShare: (workspaceId) => steps.push(`pending ${workspaceId}`),
    queueCloudSync: (workspaceId) => steps.push(`sync ${workspaceId}`),
    noticesChanged: () => steps.push("notices"),
  };
  const operation = {
    workspace: { workspaceId: "ws-1" },
    assertCurrent: options.current ?? (() => undefined),
  };
  return { actions: createWorkspaceVersionActions(deps), steps, operation };
}

describe("workspace version actions", () => {
  it.each([{ window: 4 }, "agent"] as const)(
    "writes nothing once the %j door's workspace has moved on",
    async (door) => {
      const h = setup({
        current: () => {
          throw new Error("Versions stopped because this window changed workspaces.");
        },
      });
      await expect(h.actions.switch(h.operation, { versionId: "draft" }, door)).rejects.toThrow(
        "changed workspaces",
      );
      // Not even a round: it would ask the next workspace's windows to save.
      expect(h.steps).toEqual([]);
    },
  );

  it("finishes the active version without asking the windows to save and reopen", async () => {
    const h = setup();
    await expect(h.actions.switch(h.operation, { versionId: "main" }, "agent")).resolves.toEqual(
      ON_MAIN,
    );
    expect(h.steps).toEqual(["finish", "repaint ws-1", "pending ws-1"]);
    h.steps.length = 0;
    await h.actions.switch(h.operation, { versionId: "draft" }, "agent");
    expect(h.steps.filter((step) => step !== "pending ws-1")).toEqual([
      "round",
      "switch",
      "repaint ws-1",
      'told {"activeVersionId":"draft"}',
    ]);
  });

  it("has every other window save before one window changes the version", async () => {
    const h = setup();
    await h.actions.switch(h.operation, { versionId: "draft" }, { window: 4 });
    expect(h.steps.filter((step) => step !== "pending ws-1")).toEqual([
      "round without 4",
      "switch",
      "repaint ws-1",
      'told {"activeVersionId":"draft"}',
    ]);
  });

  it("repaints the window only when files stopped a change part way", async () => {
    const files = [{ path: "a.md" }];
    const left = new VersionFilesError({
      kind: "unwritten",
      files: [{ reason: "old-text", count: 1, files }],
    });
    const refused = new VersionFilesError({
      kind: "blocked",
      files: [{ reason: "open", count: 1, files }],
    });
    const made = new VersionFilesError(refused.outcome);
    made.versionMade = true;
    for (const [fails, repaints] of [
      [left, true],
      [made, true],
      [refused, false],
    ] as const) {
      const h = setup({ fails });
      await expect(h.actions.create(h.operation, { name: "Draft" }, "agent")).rejects.toBe(fails);
      expect(h.steps.includes("repaint ws-1")).toBe(repaints);
    }
  });

  it("asks the windows to save before a private copy's merge, and syncs what it wrote", async () => {
    const approved = {} as ApprovedFiles;
    const deleted: CopyStep = {
      ...{ change: "deleted", path: "a.md" },
      before: { kind: "text", sha256: "a" },
    };
    const h = setup();
    await h.actions.mergeCopy(h.operation, approved);
    expect(h.steps.slice(0, 3)).toEqual(["round", "merge copy", "repaint ws-1"]);
    expect(h.steps).toContain("sync ws-1");
    for (const [fails, repaints] of [
      [new MergeStoppedError([deleted], new Error("The disk is full.")), true],
      [new MergeStoppedError([], new Error("The disk is full.")), false],
      [new ApprovedFilesChangedError(["a.md"]), false],
    ] as const) {
      const stopped = setup({ fails });
      await expect(stopped.actions.mergeCopy(stopped.operation, approved)).rejects.toBe(fails);
      expect(stopped.steps.includes("repaint ws-1")).toBe(repaints);
    }
  });
});
