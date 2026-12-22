import { VersionFilesError } from "@dohc/workspace-engine-client";
import { describe, expect, it } from "vitest";
import type { VersionChange } from "../versionRounds";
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
    mergeVersionIntoMain: write("merge", MERGED),
    updateVersionFromMain: write("update", MERGED),
    setVersionArchived: write("archive", undefined),
    resolveConflict: write("resolve", {
      conflict: {} as never,
      remaining: { conflicts: [], nextAfterConflictId: null },
    }),
  };
  const deps: WorkspaceVersionActionDependencies = {
    requireEngineCapture: async () => ({ capture }),
    // The round as versionRounds runs it, recording what it tells the windows.
    versionRound: async (_workspaceId, change, announce) => {
      steps.push("round");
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
  it.each(["window", "agent"] as const)(
    "writes nothing once the %s door's workspace has moved on",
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

  it("repaints the window after a switch that left files unwritten", async () => {
    const files = [{ reason: "old-text" as const, count: 1, files: [{ path: "a.md" }] }];
    const h = setup({ fails: new VersionFilesError({ kind: "unwritten", files }) });
    await expect(
      h.actions.switch(h.operation, { versionId: "draft" }, "agent"),
    ).rejects.toBeInstanceOf(VersionFilesError);
    expect(h.steps).toEqual(["round", "switch", "repaint ws-1", "told {}", "pending ws-1"]);
  });
});
