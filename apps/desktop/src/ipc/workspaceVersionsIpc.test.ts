import { describe, expect, it, vi } from "vitest";
import { workspaceVersionOperations as ops } from "./bridgeContract";
import { registerOperations } from "./operationTable";
import { createWorkspaceVersionActions, type VersionOperation } from "./workspaceVersionActions";
import { workspaceVersionHandlers, type PrivateDrafts } from "./workspaceVersionsIpc";

type Event = { openWorkspaceId: string };
type Dependencies = Parameters<typeof workspaceVersionHandlers>[0];
type Operations = Awaited<ReturnType<Dependencies["requireEngineCapture"]>>["capture"];
const workspaceId = "workspace";
const versionId = "draft";
function unexpected(): never {
  throw new Error("Refused operation reached a downstream service");
}
const requests = [
  [ops.heldNoteChange.channel, { workspaceId, path: "notes.md", action: "review" }],
  [ops.listWorkspaceVersions.channel, { workspaceId }],
  [ops.switchWorkspaceVersion.channel, { workspaceId, versionId }],
  [ops.listWorkspaceVersionConflicts.channel, { workspaceId }],
  [
    ops.resolveWorkspaceVersionConflict.channel,
    { workspaceId, conflictId: "conflict", resolution: { kind: "keep-current" } },
  ],
  [ops.listKeptCopies.channel, { workspaceId }],
  [ops.saveKeptCopy.channel, { workspaceId, id: 7 }],
  [ops.listPrivateDrafts.channel, { workspaceId }],
  [ops.actOnPrivateDraft.channel, { workspaceId, id: "draft-1", action: "discard" }],
  [ops.listRetainedCopies.channel, { workspaceId }],
  [
    ops.deleteRetainedCopies.channel,
    { workspaceId, copies: [{ id: 3, revision: 10 }], acceptLateWriteRisk: true },
  ],
] as const;
type Window = { name: string };
type PrivateDraftsForTest = PrivateDrafts<Window>;
function harness(drafts: { window?: Window | null; privateDrafts?: PrivateDraftsForTest } = {}) {
  const handlers = new Map<string, (event: Event, payload: unknown) => Promise<unknown>>();
  const heldNoteChange = vi.fn<Operations["heldNoteChange"]>();
  const capture = {
    heldNoteChange,
    listVersions: unexpected,
    listOpenConflictsPage: unexpected,
    listKeptCopies: unexpected,
    saveKeptCopy: unexpected,
    restoreProtectedCopy: unexpected,
    discardProtectedCopy: unexpected,
    listRetainedCopies: unexpected,
    deleteRetainedCopies: unexpected,
    switchVersion: unexpected,
    finishVersionSwitch: unexpected,
    mergeVersionIntoMain: unexpected,
    updateVersionFromMain: unexpected,
    setVersionArchived: unexpected,
    writeApprovedFiles: unexpected,
    resolveConflict: unexpected,
  };
  const requireEngineCapture = vi.fn(async () => ({ capture }));
  const versions = createWorkspaceVersionActions({
    requireEngineCapture,
    versionRound: (_id, change) => change(),
    notifyRenderer: unexpected,
    refreshPendingShare: unexpected,
    queueCloudSync: unexpected,
    noticesChanged: unexpected,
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
    workspaceVersionHandlers<Event, Window>({
      requireEngineCapture,
      notifyRenderer: unexpected,
      localPerson: async () => ({ kind: "human", humanId: "local-person" }),
      neverShared: async () => true,
      authorNames: () => ({
        person: (author) => (author.humanId === "local-person" ? "Ice" : undefined),
        agent: () => "Codex",
        automation: () => ({ name: "Stamp" }),
        accountPerson: () => null,
        named: () => "Pat",
        presentations: () => [],
      }),
      activity: { queueCloudSync: unexpected },
      windowOf: () => 1,
      versions,
      draftWindowOf: () => drafts.window ?? null,
      privateDrafts: drafts.privateDrafts,
    }),
  );
  const invoke = async (channel: string, payload: unknown, openWorkspaceId = workspaceId) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`missing ${channel}`);
    return handler({ openWorkspaceId }, payload);
  };
  return { heldNoteChange, requireEngineCapture, invoke };
}

describe("registered workspace version handlers", () => {
  it("resolves realistic live provenance in main, including the local person", async () => {
    const h = harness();
    h.heldNoteChange.mockResolvedValue({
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

  it("hands private drafts to main's own methods with the asking window", async () => {
    const window = { name: "asking" };
    const list = vi.fn<PrivateDraftsForTest["list"]>(async () => ({
      drafts: [
        // Anything main adds by mistake stops here.
        {
          id: "draft-1",
          version: "opaque",
          path: "a.md",
          keptAtMs: 1,
          bytes: 2,
          stagedName: "private",
        } as never,
      ],
    }));
    const act = vi.fn<PrivateDraftsForTest["act"]>(async () => ({ status: "saved" }));
    const h = harness({ window, privateDrafts: { list, act } });
    expect(await h.invoke(ops.listPrivateDrafts.channel, { workspaceId })).toEqual({
      drafts: [{ id: "draft-1", version: "opaque", path: "a.md", keptAtMs: 1, bytes: 2 }],
    });
    expect(list).toHaveBeenCalledExactlyOnceWith(window, workspaceId);
    const request = { workspaceId, id: "draft-1", action: "saveAs" };
    expect(await h.invoke(ops.actOnPrivateDraft.channel, request)).toEqual({ status: "saved" });
    expect(act).toHaveBeenCalledExactlyOnceWith(window, workspaceId, "draft-1", "saveAs");
    for (const refused of [
      { ...request, action: "reveal" },
      { ...request, path: "C:/elsewhere.md" },
    ])
      await expect(h.invoke(ops.actOnPrivateDraft.channel, refused)).rejects.toThrow();
    expect(act).toHaveBeenCalledOnce();
    expect(h.requireEngineCapture).not.toHaveBeenCalled();
  });

  it.each([
    ["no private drafts are wired", { window: { name: "asking" } }],
    ["the window is gone", { privateDrafts: { list: unexpected, act: unexpected } }],
  ])("lists nothing and does nothing when %s", async (_name, drafts) => {
    const h = harness(drafts);
    expect(await h.invoke(ops.listPrivateDrafts.channel, { workspaceId })).toEqual({ drafts: [] });
    expect(
      await h.invoke(ops.actOnPrivateDraft.channel, {
        workspaceId,
        id: "draft-1",
        action: "discard",
      }),
    ).toEqual({ status: "unavailable" });
  });

  it.each(requests)(
    "refuses %s from a window showing another workspace",
    async (channel, payload) => {
      const h = harness();
      await expect(h.invoke(channel, payload, "other-workspace")).rejects.toThrow(
        Object.values(ops).find((op) => op.channel === channel)!.inactiveMessage,
      );
      expect(h.requireEngineCapture).not.toHaveBeenCalled();
    },
  );
});
