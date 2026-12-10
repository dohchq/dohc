import { describe, expect, it, vi } from "vitest";
import type { VersionedTextConflictRecord } from "@dohc/workspace-contracts/engine";
import { deferred } from "../testing/deferred";
import { workspaceVersionOperations as ops } from "./bridgeContract";
import { registerOperations } from "./operationTable";
import { createWorkspaceVersionActions, type VersionOperation } from "./workspaceVersionActions";
import { workspaceVersionHandlers } from "./workspaceVersionsIpc";

type Event = { openWorkspaceId: string };
type Dependencies = Parameters<typeof workspaceVersionHandlers>[0];
type Operations = Awaited<ReturnType<Dependencies["requireEngineCapture"]>>["capture"];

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
  [ops.compareWorkspaceVersions.channel, { workspaceId, versionId }],
  [ops.countWorkspaceVersionChanges.channel, { workspaceId, versionId }],
  [ops.mergeWorkspaceVersion.channel, { workspaceId, versionId }],
  [ops.listWorkspaceVersionConflicts.channel, { workspaceId }],
  [ops.countWorkspaceVersionConflicts.channel, { workspaceId }],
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
  [ops.listNotVersionedFiles.channel, { workspaceId }],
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
    compareVersions: vi
      .fn<Operations["compareVersions"]>()
      .mockResolvedValue({ files: [], nextAfterPath: null }),
    compareVersionsChangedCount: vi
      .fn<Operations["compareVersionsChangedCount"]>()
      .mockResolvedValue(3),
    mergeVersionIntoMain: vi.fn<Operations["mergeVersionIntoMain"]>(async () => {
      steps.push("merge");
      return {
        mergedFileCount: 2,
        unchangedFileCount: 1,
        conflictCount: 1,
        replacedProtectedPaths: [".env"],
        skippedProtectedPaths: [],
      };
    }),
    updateVersionFromMain: vi.fn<Operations["updateVersionFromMain"]>(async () => {
      steps.push("update");
      return {
        mergedFileCount: 1,
        unchangedFileCount: 0,
        conflictCount: 0,
        replacedProtectedPaths: [],
        skippedProtectedPaths: [".env"],
      };
    }),
    setVersionArchived: vi.fn<Operations["setVersionArchived"]>().mockResolvedValue(undefined),
    listOpenConflictsPage: vi.fn<Operations["listOpenConflictsPage"]>(async () => {
      steps.push("conflicts");
      return conflictPage;
    }),
    countOpenMergeConflicts: vi
      .fn<Operations["countOpenMergeConflicts"]>()
      .mockResolvedValue({ versions: [{ versionId, count: 2 }], more: true }),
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
    notVersioned: vi.fn<Operations["notVersioned"]>(async (listFiles) => {
      steps.push("not versioned");
      return (await listFiles()).filter((path) => path.endsWith(".mp4"));
    }),
  };
  const listDiskFiles = vi.fn<Dependencies["listDiskFiles"]>(async () => ["notes.md", "clip.mp4"]);
  const neverShared = vi.fn<Dependencies["neverShared"]>(async () => true);
  const requireEngineCapture = vi.fn<Dependencies["requireEngineCapture"]>(async () => {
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
    versionRound: () => Promise.reject(new Error("A window's change runs no version round.")),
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
      listDiskFiles,
      localPerson: async () => ({ kind: "human", humanId: "local-person" }),
      neverShared,
      authorNames: () => ({
        person: (author) => (author.humanId === "local-person" ? "Ice" : undefined),
        agent: () => "Codex",
        automation: () => ({ name: "Stamp" }),
        named: () => "Pat",
        presentations: () => [],
      }),
      onRefusalsChanged,
      activity: { queueCloudSync },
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
    listDiskFiles,
    neverShared,
    invoke,
  };
}

const own = [
  { kind: "human", humanId: "local-person" },
  { kind: "agent", agentId: "writer", agentName: "Codex", onBehalfOf: "local-person" },
  {
    kind: "automation",
    automationId: "collection:Tasks#stamp",
    onBehalfOf: "local-person",
    depth: 0,
  },
];

describe("registered workspace version handlers", () => {
  it.each(["drop", "undo"] as const)(
    "forwards only engine params and the local author for %s",
    async (action) => {
      const h = harness();
      const token = "a".repeat(64);
      h.operations.heldNoteChange.mockResolvedValue({
        path: "notes.md",
        token,
        held: action === "undo",
        authors: [],
        historyMomentId: "history",
      });
      await h.invoke(ops.heldNoteChange.channel, { workspaceId, path: "notes.md", action, token });
      expect(h.operations.heldNoteChange.mock.calls[0]).toEqual([
        {
          path: "notes.md",
          action,
          token,
          author: { kind: "human", humanId: "local-person" },
        },
      ]);
    },
  );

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

  it.each([
    ["no author", [], true],
    [
      "another person, as in a folder copied from their computer",
      [{ kind: "human", humanId: "pat" }],
      true,
    ],
    ["a guest from a share", [{ kind: "human", humanId: "guest", humanName: "Pat" }], true],
    ["a relayed author", [{ kind: "human", humanId: "local-person", relayConfirmed: true }], true],
    [
      "this id on someone's behalf",
      [{ kind: "human", humanId: "local-person", onBehalfOf: "pat" }],
      true,
    ],
    ["an agent for someone else", [{ kind: "agent", agentId: "writer", onBehalfOf: "pat" }], true],
    ["an automation for nobody", [{ kind: "automation", automationId: "a", depth: 0 }], true],
    ["an unknown author", [{ kind: "unattributed" }], true],
    ["an unreadable author", [{ kind: "human" }], true],
    ["a workspace that was shared", [], false],
    ["a workspace whose proof fails", [], null],
  ])("keeps the confirmation for %s", async (_, others, neverShared) => {
    const h = harness();
    if (neverShared === null) h.neverShared.mockRejectedValue(new Error("unreadable history"));
    else h.neverShared.mockResolvedValue(neverShared);
    h.operations.heldNoteChange.mockResolvedValue({
      path: "notes.md",
      token: "a".repeat(64),
      held: true,
      historyMomentId: null,
      authors: neverShared === true && others.length === 0 ? [] : [...own, ...others],
    });
    const review = { workspaceId, path: "notes.md", action: "review" };
    expect(await h.invoke(ops.heldNoteChange.channel, review)).toMatchObject({ local: false });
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

  it.each(requests)(
    "propagates the capture refusal without downstream work for %s",
    async (channel, payload) => {
      const h = harness();
      const refusal = new Error("Versions are unavailable for this workspace");
      h.requireEngineCapture.mockRejectedValue(refusal);
      await expect(h.invoke(channel, payload)).rejects.toBe(refusal);
      expect(h.requireEngineCapture).toHaveBeenCalledExactlyOnceWith(workspaceId, "Versions");
      expect(h.steps).toEqual([]);
      for (const operation of Object.values(h.operations)) expect(operation).not.toHaveBeenCalled();
    },
  );

  it("waits for the capture gate and version creation before notifying", async () => {
    const h = harness();
    const gate = deferred<Awaited<ReturnType<Dependencies["requireEngineCapture"]>>>();
    const created = deferred<Awaited<ReturnType<Operations["createVersion"]>>>();
    const started = deferred();
    h.requireEngineCapture.mockReturnValue(gate.promise);
    h.operations.createVersion.mockImplementation(() => {
      started.resolve();
      return created.promise;
    });
    const result = h.invoke(ops.createWorkspaceVersion.channel, { workspaceId, name: "New draft" });
    expect(h.operations.createVersion).not.toHaveBeenCalled();
    gate.resolve({ capture: h.operations });
    await started.promise;
    expect(h.operations.createVersion).toHaveBeenCalledExactlyOnceWith("New draft");
    expect(h.notifyRenderer).not.toHaveBeenCalled();
    created.resolve(snapshot);
    await expect(result).resolves.toMatchObject({ activeVersionId: versionId });
    expect(h.notifyRenderer).toHaveBeenCalledExactlyOnceWith({ workspaceId });
  });

  it("lists old file copies and deletes only listed ones with the late-write risk accepted", async () => {
    const h = harness();
    await expect(h.invoke(ops.listRetainedCopies.channel, { workspaceId })).resolves.toEqual({
      copies: [{ id: 3, revision: 10 }],
      more: false,
      total: { count: 1, bytes: 9 },
    });
    for (const payload of [
      { workspaceId, copies: [{ id: 3, revision: 10 }] },
      { workspaceId, copies: [{ id: 3, revision: 10 }], acceptLateWriteRisk: false },
      {
        workspaceId,
        copies: Array.from({ length: 101 }, (_, id) => ({ id, revision: 0 })),
        acceptLateWriteRisk: true,
      },
    ]) {
      await expect(h.invoke(ops.deleteRetainedCopies.channel, payload)).rejects.toThrow();
    }
    expect(h.operations.deleteRetainedCopies).not.toHaveBeenCalled();
    await expect(
      h.invoke(ops.deleteRetainedCopies.channel, {
        workspaceId,
        copies: [{ id: 3, revision: 10 }],
        acceptLateWriteRisk: true,
      }),
    ).resolves.toEqual({ deleted: 1, skipped: 0, failed: 0, remaining: { count: 0, bytes: 0 } });
    expect(h.operations.deleteRetainedCopies).toHaveBeenCalledExactlyOnceWith([
      { id: 3, revision: 10 },
    ]);
  });

  it("reads one conflict page after a conflicted merge and preserves mixed sides", async () => {
    const h = harness();
    await expect(
      h.invoke(ops.mergeWorkspaceVersion.channel, { workspaceId, versionId }),
    ).resolves.toMatchObject({
      mergedFileCount: 2,
      unchangedFileCount: 1,
      conflictCount: 1,
      replacedProtectedPaths: [".env"],
      skippedProtectedPaths: [],
      nextAfterConflictId: "next-conflict",
      conflicts: [
        {
          conflictId: "conflict",
          origin: "sync",
          contentKind: "binary",
          currentText: "current",
          incomingText: null,
          baseText: null,
          incomingBinary: { byteLength: 4, sha256: "b".repeat(64) },
        },
      ],
    });
    expect(h.operations.mergeVersionIntoMain).toHaveBeenCalledExactlyOnceWith(versionId);
    expect(h.operations.listOpenConflictsPage).toHaveBeenCalledExactlyOnceWith(undefined, {
      sourceVersionId: versionId,
      targetVersionId: "main",
    });
    expect(h.steps).toEqual(["capture", "merge", "notify", "refresh", "capture", "conflicts"]);
  });

  it.each([
    [{ kind: "keep-current" }, { kind: "keep-current" }],
    [{ kind: "keep-incoming" }, { kind: "apply-incoming" }],
    [
      { kind: "keep-combined", text: "combined" },
      { kind: "apply-merged", text: "combined" },
    ],
  ] as const)(
    "resolves %j and queues cloud sync before notifying",
    async (resolution, expected) => {
      const h = harness();
      await expect(
        h.invoke(ops.resolveWorkspaceVersionConflict.channel, {
          workspaceId,
          conflictId: "conflict",
          resolution,
        }),
      ).resolves.toMatchObject({ nextAfterConflictId: "next-conflict" });
      expect(h.operations.resolveConflict).toHaveBeenCalledExactlyOnceWith(
        "conflict",
        expected,
        undefined,
      );
      expect(h.queueCloudSync).toHaveBeenCalledExactlyOnceWith(workspaceId);
      expect(h.steps).toEqual(["capture", "resolve", "sync", "notify", "refresh"]);
    },
  );
});
