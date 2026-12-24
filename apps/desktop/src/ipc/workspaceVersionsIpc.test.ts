import { describe, expect, it, vi } from "vitest";
import type { VersionedTextConflictRecord } from "@dohc/workspace-contracts/engine";
import { workspaceVersionOperations as ops } from "./bridgeContract";
import { registerOperations } from "./operationTable";
import { createWorkspaceVersionActions, type VersionOperation } from "./workspaceVersionActions";
import { workspaceVersionHandlers } from "./workspaceVersionsIpc";
import type { WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";

type Event = { openWorkspaceId: string };
type Dependencies = Parameters<typeof workspaceVersionHandlers>[0];
type Operations = Awaited<ReturnType<Dependencies["requireEngineCapture"]>>["capture"];
type ActionOperations = Operations &
  Pick<
    WorkspaceEngineCapture,
    | "finishVersionSwitch"
    | "mergeVersionIntoMain"
    | "updateVersionFromMain"
    | "setVersionArchived"
    | "writeApprovedFiles"
  >;

const workspaceId = "workspace";
const versionId = "draft";
const snapshot: Awaited<ReturnType<Operations["listVersions"]>> = {
  activeVersionId: versionId,
  versions: [
    { id: "main", workspaceId, name: "Main", kind: "main", createdAtMs: 1 },
    {
      id: versionId,
      workspaceId,
      name: "Draft",
      kind: "named",
      createdAtMs: 2,
      forkPoint: { versionId: "main" },
    },
    {
      id: "nested",
      workspaceId,
      name: "Nested",
      kind: "named",
      createdAtMs: 3,
      forkPoint: { versionId },
    },
    { id: "unbased", workspaceId, name: "Unbased", kind: "named", createdAtMs: 4 },
  ],
};
const conflict: VersionedTextConflictRecord = {
  id: "conflict",
  workspaceId,
  path: "notes.md",
  targetVersionId: "main",
  sourceVersionId: versionId,
  createdAtMs: 1,
  updatedAtMs: 2,
  status: "open",
  chosenFrom: "current",
  metadata: { origin: "sync" },
  waitingVersion: null,
  base: { exists: false, path: "notes.md" },
  current: { exists: true, path: "notes.md", text: "current" },
  incoming: {
    exists: true,
    path: "notes.md",
    contentKind: "binary",
    sha256: "b".repeat(64),
    byteLength: 4,
  },
};
const conflictPage = { conflicts: [conflict], nextAfterConflictId: "next-conflict" };
const keptCopy = { id: 7, path: "notes.md", keptAtMs: 5 };

const requests = [
  [ops.heldNoteChange.channel, { workspaceId, path: "notes.md", action: "review" }],
  [ops.listWorkspaceVersions.channel, { workspaceId }],
  [ops.createWorkspaceVersion.channel, { workspaceId, name: "Draft" }],
  [ops.switchWorkspaceVersion.channel, { workspaceId, versionId }],
  [ops.listWorkspaceVersionConflicts.channel, { workspaceId }],
  [
    ops.resolveWorkspaceVersionConflict.channel,
    { workspaceId, conflictId: "conflict", resolution: { kind: "keep-current" } },
  ],
  [ops.listKeptCopies.channel, { workspaceId }],
  [ops.saveKeptCopy.channel, { workspaceId, id: 7 }],
  [ops.listRetainedCopies.channel, { workspaceId }],
  [
    ops.deleteRetainedCopies.channel,
    { workspaceId, copies: [{ id: 3, revision: 10 }], acceptLateWriteRisk: true },
  ],
] as const;
function harness(onRefusalsChanged?: Dependencies["onRefusalsChanged"]) {
  const handlers = new Map<string, (event: Event, payload: unknown) => Promise<unknown>>();
  const steps: string[] = [];
  const operations = {
    heldNoteChange: vi.fn<Operations["heldNoteChange"]>(),
    listVersions: vi.fn<Operations["listVersions"]>().mockResolvedValue(snapshot),
    createVersion: vi.fn<Operations["createVersion"]>(async () => {
      steps.push("create");
      return snapshot;
    }),
    switchVersion: vi.fn<Operations["switchVersion"]>(async () => {
      steps.push("switch");
      return { activeVersionId: versionId, changedFileCount: 2 };
    }),
    finishVersionSwitch: vi.fn<ActionOperations["finishVersionSwitch"]>(async () => null),
    mergeVersionIntoMain: vi.fn<ActionOperations["mergeVersionIntoMain"]>(async () => {
      steps.push("merge");
      return {
        mergedFileCount: 2,
        unchangedFileCount: 1,
        conflictCount: 1,
        replacedProtectedPaths: [".env"],
        skippedProtectedPaths: [],
      };
    }),
    updateVersionFromMain: vi.fn<ActionOperations["updateVersionFromMain"]>(async () => {
      steps.push("update");
      return {
        mergedFileCount: 1,
        unchangedFileCount: 0,
        conflictCount: 0,
        replacedProtectedPaths: [],
        skippedProtectedPaths: [".env"],
      };
    }),
    setVersionArchived: vi
      .fn<ActionOperations["setVersionArchived"]>()
      .mockResolvedValue(undefined),
    writeApprovedFiles: vi.fn<ActionOperations["writeApprovedFiles"]>().mockResolvedValue({}),
    listOpenConflictsPage: vi.fn<Operations["listOpenConflictsPage"]>(async () => {
      steps.push("conflicts");
      return conflictPage;
    }),
    resolveConflict: vi.fn<Operations["resolveConflict"]>(async () => {
      steps.push("resolve");
      return { conflict, remaining: conflictPage };
    }),
    listKeptCopies: vi.fn<Operations["listKeptCopies"]>(async () => {
      steps.push("kept");
      return { keptCopies: [keptCopy], more: false };
    }),
    saveKeptCopy: vi.fn<Operations["saveKeptCopy"]>(async () => {
      steps.push("save kept");
      return { status: "saved", path: "notes (kept copy).md" };
    }),
    listRetainedCopies: vi.fn<Operations["listRetainedCopies"]>(async () => {
      steps.push("retained");
      return { copies: [{ id: 3, revision: 10 }], more: false, total: { count: 1, bytes: 9 } };
    }),
    deleteRetainedCopies: vi.fn<Operations["deleteRetainedCopies"]>(async () => {
      steps.push("delete retained");
      return { deleted: 1, skipped: 0, failed: 0, remaining: { count: 0, bytes: 0 } };
    }),
    restoreProtectedCopy: vi.fn<Operations["restoreProtectedCopy"]>(async () => {
      steps.push("restore protected");
      return { path: ".env", status: "restored" };
    }),
    discardProtectedCopy: vi.fn<Operations["discardProtectedCopy"]>(async () => {
      steps.push("discard protected");
      return { path: ".env", status: "discarded" };
    }),
  };
  const neverShared = vi.fn<Dependencies["neverShared"]>(async () => true);
  const requireEngineCapture = vi.fn<
    (workspaceId: string, feature: "Versions") => Promise<{ capture: ActionOperations }>
  >(async () => {
    steps.push("capture");
    return { capture: operations };
  });
  const notifyRenderer = vi.fn<Dependencies["notifyRenderer"]>(() => {
    steps.push("notify");
  });
  const queueCloudSync = vi.fn(() => {
    steps.push("sync");
  });
  const versions = createWorkspaceVersionActions({
    requireEngineCapture,
    // The other windows, which these tests don't open, would save here.
    versionRound: (_workspaceId, change) => change(),
    notifyRenderer,
    refreshPendingShare: () => {
      steps.push("refresh");
    },
    queueCloudSync,
    noticesChanged: () => onRefusalsChanged?.(),
  });
  registerOperations<typeof ops, Event, VersionOperation>(
    {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
      },
      assertTrustedSender: () => undefined,
      withActiveWorkspace: async (event, workspaceId, inactiveMessage, work) => {
        if (event.openWorkspaceId !== workspaceId) throw new Error(inactiveMessage);
        return await work({ workspace: { workspaceId }, assertCurrent: () => undefined });
      },
    },
    ops,
    workspaceVersionHandlers({
      requireEngineCapture,
      notifyRenderer,
      localPerson: async () => ({ kind: "human", humanId: "local-person" }),
      neverShared,
      authorNames: () => ({
        person: (author) => (author.humanId === "local-person" ? "Ice" : undefined),
        agent: () => "Codex",
        automation: () => ({ name: "Stamp" }),
        accountPerson: () => null,
        named: () => "Pat",
        presentations: () => [],
      }),
      onRefusalsChanged,
      activity: { queueCloudSync },
      windowOf: () => 1,
      versions,
    }),
  );
  const invoke = async (channel: string, payload: unknown, openWorkspaceId = workspaceId) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`missing ${channel}`);
    return handler({ openWorkspaceId }, payload);
  };
  return {
    steps,
    operations,
    requireEngineCapture,
    notifyRenderer,
    queueCloudSync,
    neverShared,
    invoke,
  };
}

describe("registered workspace version handlers", () => {
  it("resolves realistic live provenance in main, including the local person", async () => {
    const h = harness();
    h.operations.heldNoteChange.mockResolvedValue({
      path: "notes.md",
      token: "a".repeat(64),
      held: true,
      historyMomentId: null,
      authors: [
        { kind: "human", humanId: "local-person" },
        { kind: "agent", agentId: "writer", onBehalfOf: "local-person" },
        { kind: "automation", automationId: "collection:Tasks#stamp", depth: 0 },
        { kind: "unattributed" },
      ],
    });
    expect(
      await h.invoke(ops.heldNoteChange.channel, {
        workspaceId,
        path: "notes.md",
        action: "review",
      }),
    ).toMatchObject({
      authors: [{ name: "Ice" }, { name: "Codex" }, { name: "Stamp" }, { name: null }],
    });
  });

  it.each(requests)(
    "refuses %s from a window showing another workspace",
    async (channel, payload) => {
      const h = harness();
      await expect(h.invoke(channel, payload, "other-workspace")).rejects.toThrow(
        Object.values(ops).find((op) => op.channel === channel)!.inactiveMessage,
      );
      expect(h.steps).toEqual([]);
    },
  );
});
