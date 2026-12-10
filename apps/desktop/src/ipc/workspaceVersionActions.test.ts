import { describe, expect, it } from "vitest";
import type { VersionChange } from "../versionRounds";
import {
  createWorkspaceVersionActions,
  type VersionDoor,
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
  it.each([
    ["create", '{"activeVersionId":"draft"}'],
    ["switch", '{"activeVersionId":"draft"}'],
    ["merge", "{}"],
    ["update", "{}"],
  ] as const)(
    "runs an agent's %s after the windows save, and a window's at once",
    async (name, told) => {
      const run = (door: VersionDoor) => {
        const h = setup();
        const input = { name: "Draft", versionId: "draft" };
        return h.actions[name](h.operation, input, door).then(() => h.steps);
      };
      expect(await run("agent")).toEqual([
        "round",
        name,
        "repaint ws-1",
        `told ${told}`,
        "pending ws-1",
      ]);
      expect(await run("window")).toEqual([name, "repaint ws-1", "pending ws-1"]);
    },
  );

  it.each(["window", "agent"] as const)(
    "archives at the %s door with no version round and refreshes the pending share",
    async (door) => {
      const h = setup();
      await h.actions.archive(h.operation, { versionId: "draft", archived: true }, door);
      expect(h.steps).toEqual(["archive", "repaint ws-1", "pending ws-1"]);
    },
  );

  it.each(["window", "agent"] as const)(
    "resolves at the %s door, syncing before the repaint and telling Notices last",
    async (door) => {
      const h = setup();
      await h.actions.resolve(
        h.operation,
        { conflictId: "c1", resolution: { kind: "keep-current" } },
        door,
      );
      expect(h.steps).toEqual([
        ...(door === "agent" ? ["round"] : []),
        "resolve",
        "sync ws-1",
        "repaint ws-1",
        ...(door === "agent" ? ["told {}"] : []),
        "pending ws-1",
        "notices",
      ]);
    },
  );

  it.each(["window", "agent"] as const)(
    "refreshes the pending share but repaints nothing when the %s door's change fails",
    async (door) => {
      const h = setup({ fails: new Error("The engine stopped.") });
      await expect(
        h.actions.resolve(
          h.operation,
          { conflictId: "c1", resolution: { kind: "keep-current" } },
          door,
        ),
      ).rejects.toThrow("The engine stopped.");
      expect(h.steps).toEqual([
        ...(door === "agent" ? ["round"] : []),
        "resolve",
        ...(door === "agent" ? ["told {}"] : []),
        "pending ws-1",
      ]);
    },
  );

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
});
