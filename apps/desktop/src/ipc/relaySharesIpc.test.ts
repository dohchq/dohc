import { relayShareOperations } from "./shareOperations";
import { liveNoteOperations } from "./writeOperations";
import { registerOperations } from "./operationTable";
import { describe, expect, it, vi } from "vitest";
import { createRelaySharesIpcHandlers } from "./relaySharesIpc";
import { createPresencePollRegistry } from "../collab/presencePollRegistry";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import { deferred } from "../testing/deferred";

type Sender = { id: number };
type Event = { sender: Sender };
type Workspace = {
  workspaceId: string;
  attachmentId: symbol;
  shareView?: unknown;
};
type Operation = {
  workspace: Workspace;
  assertCurrent(): void;
};
type Dependencies = Parameters<
  typeof createRelaySharesIpcHandlers<Sender, Event, Workspace, Operation>
>[0];

const workspaceId = "workspace";
const linkInput = { workspaceId, paths: ["notes.md"], access: "view" };
const linkResult = {
  ok: true,
  shareId: "share",
  grantId: "grant",
  url: "https://relay.example/link",
};
const pollInput = {
  workspaceId,
  shareId: "share",
  since: 0,
  hold: 30_000,
  limit: 10,
  pollId: "54df38bc-6863-46a7-964a-820d81e833aa",
};

const ownerOperations = { ...relayShareOperations, ...liveNoteOperations };

function harness() {
  const workspace: Workspace = { workspaceId, attachmentId: Symbol("attachment") };
  const credentials: CloudCredentials = {
    serverUrl: "https://account.example",
    relayUrl: "https://relay.example",
    userId: "owner",
    email: "owner@example.com",
    token: "owner-token",
  };
  let generation = 1;
  let rendererCurrent = true;
  let physicalCurrent = true;
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner({
    currentSession: (_sender: Sender) => ({
      workspaceId,
      attachmentId: workspace.attachmentId,
      generation: 1,
      isCurrent: () => rendererCurrent,
    }),
    withPhysicalOperation: async <Result>(
      requestedWorkspaceId: string,
      work: (operation: {
        workspace: Workspace;
        state: object;
        signal: AbortSignal;
        assertCurrent(): void;
      }) => Result | Promise<Result>,
    ) => {
      const attached =
        requestedWorkspaceId === workspaceId
          ? workspace
          : { ...workspace, workspaceId: requestedWorkspaceId, attachmentId: Symbol("other") };
      return work({
        workspace: attached,
        state: {},
        signal: new AbortController().signal,
        assertCurrent() {
          if (!physicalCurrent) throw new Error("physical workspace retired");
        },
      });
    },
  });
  const workspaceOperations = vi.fn();
  const remote = vi.fn(async (_workspace: Workspace, _options?: { allowPaused: boolean }) => ({
    credentials,
    credentialGeneration: generation,
  }));
  const request = vi.fn<
    (
      credentials: CloudCredentials,
      path: string,
      init?: RequestInit,
      options?: unknown,
    ) => Promise<unknown>
  >(async () => linkResult);
  const accountRequest = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(
    async () => ({ granted: [], received: [] }),
  );
  const polls = createPresencePollRegistry();
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const trusted = vi.fn((event: Event) => {
    if (event.sender.id < 0) throw new Error("untrusted sender");
  });
  const warm = vi.fn(async () => undefined);
  const sendRendererActivity = vi.fn();
  const sharesChanged = vi.fn<(workspaceId: string | null) => void>();
  const reconcileReceivedShares = vi.fn<(listing: unknown) => Promise<void>>(async () => undefined);
  let enrolled = true;
  const localStops = vi.fn<Dependencies["listOwnerLiveStops"]>(async () => []);
  const noteBytes = vi.fn<Dependencies["noteBytes"]>(async () => null);
  const ownerLiveQuarantines = vi.fn<Dependencies["ownerLiveQuarantines"]>(() => []);
  const unwrittenOwnerLiveReleases = vi.fn<Dependencies["unwrittenOwnerLiveReleases"]>(
    async () => [],
  );
  const retryOwnerLiveQuarantine = vi.fn<Dependencies["retryOwnerLiveQuarantine"]>(
    async () => undefined,
  );
  const saveOwnerLiveRecoveryCopy = vi.fn<Dependencies["saveOwnerLiveRecoveryCopy"]>(async () => ({
    copyPath: "notes/a (recovered).md",
    packagePath: ".dohc/local/live-recovery/notes/a (recovered).dohc-recovery.json",
    notInNote: 0,
    storedOn: "this-computer",
    keptEdits: "kept",
  }));
  const listOwnerLiveRecoveryPackages = vi.fn<Dependencies["listOwnerLiveRecoveryPackages"]>(
    async () => ({ packages: [] }),
  );
  const retryOwnerLiveRelease = vi.fn<Dependencies["retryOwnerLiveRelease"]>(async () => undefined);
  const resumeOwnerLivePause = vi.fn<NonNullable<Dependencies["resumeOwnerLivePause"]>>(
    async () => null,
  );
  const ownerLivePauses = vi.fn<NonNullable<Dependencies["ownerLivePauses"]>>(() => []);
  const ownerLiveStop = vi.fn<Dependencies["ownerLiveStop"]>(async (_workspace, action, path) =>
    action === "clear" || action === "retired"
      ? undefined
      : {
          state: action === "release" || !enrolled ? "released" : "requested",
          relayDatabaseNamespace: enrolled ? "relay" : "",
          retirementOwed: action !== "release",
          document: { mainVersionId: "main", objectId: "object", currentPath: path },
          binding: enrolled
            ? {
                workspaceId,
                mainVersionId: "main",
                objectId: "object",
                lineageClaimId: "a".repeat(64),
                currentPath: path,
                selectorPaths: [path],
                restoreFenceGeneration: 0,
              }
            : null,
          ...(action === "release" ? { materialized: true } : {}),
        },
  );
  const liveDocument = vi.fn<Dependencies["liveDocument"]>(async (_workspace, target) => ({
    mainVersionId: "main",
    objectId: "objectId" in target ? target.objectId : "object",
    currentPath: "path" in target ? target.path : "live.md",
  }));
  const pushRecorded = vi.fn<Dependencies["pushRecorded"]>(async () => undefined);
  const keepOutsideChange = vi.fn<Dependencies["keepOutsideChange"]>(async () => false);
  const editors = new Set<string>(),
    reserved: string[] = [];
  const withoutEditors: Dependencies["withoutEditors"] = async (_workspace, path, change) => {
    if (editors.has(path))
      throw new Error(`${path} is open in an editor. Close it in dohc, then try again.`);
    reserved.push(path);
    return change();
  };
  const ownerHandlersDependencies: Dependencies = {
    remoteForWorkspace: remote,
    currentCredentialGeneration: () => generation,
    currentCredentials: () => credentials,
    warmCredentialCache: warm,
    relayShareJson: accountRequest as Dependencies["relayShareJson"],
    relayShareJsonWithCredentials: request as Dependencies["relayShareJsonWithCredentials"],
    relayShareErrorCopy: (status) => `sharing failed (${status})`,
    relayShareDiscussionActivityPolls: polls,
    ownerLiveStop,
    pushRecorded,
    liveDocument,
    keepOutsideChange,
    withoutEditors,
    listOwnerLiveStops: localStops,
    noteBytes,
    ownerLiveQuarantines,
    unwrittenOwnerLiveReleases,
    retryOwnerLiveQuarantine,
    retryOwnerLiveRelease,
    resumeOwnerLivePause,
    ownerLivePauses,
    saveOwnerLiveRecoveryCopy,
    listOwnerLiveRecoveryPackages,
    sharesChanged,
    receivedSharesChanged: vi.fn(),
    sendRendererActivity,
    reconcileReceivedShares,
  };
  const ownerHandlers = createRelaySharesIpcHandlers<Sender, Event, Workspace, Operation>(
    ownerHandlersDependencies,
  );
  registerOperations<typeof ownerOperations, Event, Operation>(
    {
      handle: (channel, handler) => {
        expect(handlers.has(channel)).toBe(false);
        handlers.set(channel, handler);
      },
      assertTrustedSender: trusted,
      withActiveWorkspace: (event, requestedWorkspaceId, message, work) => {
        workspaceOperations(event.sender, requestedWorkspaceId, message);
        return withRendererWorkspaceOperation(event.sender, requestedWorkspaceId, message, work);
      },
    },
    ownerOperations,
    ownerHandlers,
  );
  const invoke = async (channel: string, payload?: unknown, senderId = 1) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`missing handler: ${channel}`);
    return handler({ sender: { id: senderId } }, payload);
  };
  return {
    workspace,
    workspaceOperations,
    credentials,
    remote,
    request,
    accountRequest,
    polls,
    handlers,
    warm,
    invoke,
    sharesChanged,
    receivedSharesChanged: vi.fn(),
    sendRendererActivity,
    reconcileReceivedShares,
    unenrolled: () => {
      enrolled = false;
    },
    localStops,
    noteBytes,
    ownerLiveStop,
    pushRecorded,
    liveDocument,
    keepOutsideChange,
    editors,
    reserved,
    ownerLiveQuarantines,
    unwrittenOwnerLiveReleases,
    retryOwnerLiveQuarantine,
    retryOwnerLiveRelease,
    resumeOwnerLivePause,
    ownerLivePauses,
    saveOwnerLiveRecoveryCopy,
    ownerHandlersDependencies,
    retireRenderer: () => {
      rendererCurrent = false;
    },
    retirePhysical: () => {
      physicalCurrent = false;
    },
    rotateCredentials: () => {
      generation += 1;
    },
  };
}

describe("owner live document enrollment", () => {
  it("lists active and retired rows without exposing bindings", async () => {
    const h = harness();
    h.request.mockImplementation(async (_credentials, path) =>
      path.includes("retired=1")
        ? {
            ok: true,
            documents: [
              { path: "old.md", objectId: "object", status: "retired", acceptedCursor: 0 },
            ],
            nextCursor: "old.md",
          }
        : {
            ok: true,
            documents: [
              {
                path: "live.md",
                objectId: "live",
                status: "ready",
                document: { shareId: "secret" },
              },
              {
                path: "big.md",
                objectId: "big",
                status: "ready",
                historyHeld: {
                  since: "2026-11-13T01:00:00.000Z",
                  limitBytes: 10,
                },
              },
              { path: "paused.md", objectId: "paused", status: "paused" },
              {
                path: "moved.md",
                objectId: "moved",
                status: "paused",
                reason: "document-unavailable",
              },
              {
                path: "changed.md",
                objectId: "changed",
                status: "unavailable",
                reason: "workspace-changed",
              },
              {
                path: "refused.md",
                objectId: "refused",
                status: "unavailable",
                reason: "session-host-refused",
              },
              {
                path: "unopened.md",
                objectId: "unopened",
                status: "unavailable",
                reason: "live-document-without-lineage",
              },
              {
                path: "diverged.md",
                objectId: "diverged",
                status: "unavailable",
                reason: "session-host-diverged",
              },
              {
                path: "edited.md",
                objectId: "edited",
                status: "unavailable",
                reason: "live-edit-unadmitted",
              },
              {
                path: "long.md",
                objectId: "long",
                status: "unavailable",
                reason: "live-history-over-budget",
              },
              {
                path: "failing.md",
                objectId: "failing",
                status: "unavailable",
                reason: "live-start-failing",
                failure: { word: "engine-refused", since: "2026-11-13T01:00:00.000Z" },
              },
              {
                path: "newer.md",
                objectId: "newer",
                status: "unavailable",
                reason: "a-reason-from-a-newer-server",
                failure: { word: "x" },
              },
            ],
          },
    );
    await expect(
      h.invoke(relayShareOperations.listOwnerLiveDocuments.channel, {
        workspaceId,
        retiredAfter: "older.md",
      }),
    ).resolves.toEqual({
      documents: [
        { path: "old.md", objectId: "object", status: "retired", canResume: true },
        { path: "live.md", objectId: "live", status: "ready", canResume: false },
        // A held History save stays live, and its row says so.
        {
          path: "big.md",
          objectId: "big",
          status: "ready",
          historyHeld: { since: "2026-11-13T01:00:00.000Z", limitBytes: 10 },
          canResume: false,
        },
        { path: "paused.md", objectId: "paused", status: "paused", canResume: true },
        {
          path: "moved.md",
          objectId: "moved",
          status: "paused",
          reason: "document-unavailable",
          canResume: false,
        },
        {
          path: "changed.md",
          objectId: "changed",
          status: "unavailable",
          reason: "workspace-changed",
          canResume: false,
        },
        {
          path: "refused.md",
          objectId: "refused",
          status: "unavailable",
          reason: "session-host-refused",
          canResume: true,
        },
        {
          path: "unopened.md",
          objectId: "unopened",
          status: "unavailable",
          reason: "live-document-without-lineage",
          canResume: true,
        },
        // Only the server's operator can continue a diverged server copy.
        {
          path: "diverged.md",
          objectId: "diverged",
          status: "unavailable",
          reason: "session-host-diverged",
          canResume: false,
        },
        // A Resume adds an edit made while live editing was off to the server's copy.
        {
          path: "edited.md",
          objectId: "edited",
          status: "unavailable",
          reason: "live-edit-unadmitted",
          canResume: true,
        },
        // A Resume tries again now.
        {
          path: "long.md",
          objectId: "long",
          status: "unavailable",
          reason: "live-history-over-budget",
          canResume: true,
        },
        // The server keeps trying; a Resume tries now.
        {
          path: "failing.md",
          objectId: "failing",
          status: "unavailable",
          reason: "live-start-failing",
          failure: { word: "engine-refused", since: "2026-11-13T01:00:00.000Z" },
          canResume: true,
        },
        // A newer server's reason this build doesn't know keeps the row, by its status alone.
        { path: "newer.md", objectId: "newer", status: "unavailable", canResume: false },
      ],
      nextCursor: "old.md",
    });
    expect(h.request.mock.calls.map((call) => call[1])).toEqual([
      "/sync/workspace/live-host",
      "/sync/workspace/live-host?retired=1&after=older.md",
    ]);
  });

  describe("edits the server refused", () => {
    it("saves a recovery copy for the workspace's own path, and only there", async () => {
      const h = harness();
      await expect(
        h.invoke(relayShareOperations.saveOwnerLiveRecoveryCopy.channel, {
          workspaceId,
          path: "notes/a.md",
        }),
      ).resolves.toEqual({
        copyPath: "notes/a (recovered).md",
        packagePath: ".dohc/local/live-recovery/notes/a (recovered).dohc-recovery.json",
        notInNote: 0,
        storedOn: "this-computer",
        keptEdits: "kept",
      });
      expect(h.saveOwnerLiveRecoveryCopy).toHaveBeenCalledExactlyOnceWith(
        h.workspace,
        "notes/a.md",
        undefined,
      );
      await expect(
        h.invoke(relayShareOperations.saveOwnerLiveRecoveryCopy.channel, {
          workspaceId: "other",
          path: "notes/a.md",
        }),
      ).rejects.toThrow();
      await expect(
        h.invoke(relayShareOperations.saveOwnerLiveRecoveryCopy.channel, {
          workspaceId,
          path: "../outside.md",
        }),
      ).rejects.toThrow();
      expect(h.saveOwnerLiveRecoveryCopy).toHaveBeenCalledOnce();
      await h.invoke(relayShareOperations.saveOwnerLiveRecoveryCopy.channel, {
        workspaceId,
        path: "notes/a.md",
        incident: "release:a:0",
      });
      expect(h.saveOwnerLiveRecoveryCopy).toHaveBeenLastCalledWith(
        h.workspace,
        "notes/a.md",
        "release:a:0",
      );
    });
  });

  it("rejects renderer identity, unsafe paths, and unavailable resumes", async () => {
    const h = harness();
    await expect(
      h.invoke(relayShareOperations.listOwnerLiveDocuments.channel, {
        workspaceId,
        credentials: h.credentials,
      }),
    ).rejects.toThrow();
    await expect(
      h.invoke(relayShareOperations.stopOwnerLiveDocument.channel, {
        workspaceId,
        path: "../secret",
      }),
    ).rejects.toThrow();
    h.request.mockResolvedValue({
      ok: true,
      path: "live.md",
      objectId: "object",
      status: "unavailable",
    });
    await expect(
      h.invoke(liveNoteOperations.resumeOwnerLiveDocument.channel, {
        workspaceId,
        path: "live.md",
      }),
    ).rejects.toThrow("could not resume");
    expect(h.request.mock.calls.at(-1)?.[0]).toBe(h.credentials);
  });
});

describe("registered relay share handlers", () => {
  it("refuses a Resume path that leaves the workspace before any work", async () => {
    const h = harness();
    await expect(
      h.invoke(liveNoteOperations.resumeOwnerLiveDocument.channel, {
        workspaceId,
        path: "../secret.md",
      }),
    ).rejects.toThrow("path must be a safe workspace-relative path");
    expect(h.resumeOwnerLivePause).not.toHaveBeenCalled();
    expect(h.request).not.toHaveBeenCalled();
  });

  it("registers only this family and authenticates every channel before parsing or work", async () => {
    const h = harness();
    expect([...h.handlers.keys()]).toEqual([
      relayShareOperations.listOwnerLiveDocuments.channel,
      relayShareOperations.listOwnerLiveRefusals.channel,
      relayShareOperations.retryOwnerLiveShare.channel,
      relayShareOperations.stopOwnerLiveDocument.channel,
      relayShareOperations.retryOwnerLiveQuarantine.channel,
      relayShareOperations.saveOwnerLiveRecoveryCopy.channel,
      relayShareOperations.listOwnerLiveRecoveryPackages.channel,
      relayShareOperations.createRelayShare.channel,
      relayShareOperations.listRelayShares.channel,
      relayShareOperations.getRelayReceivedShare.channel,
      relayShareOperations.revokeRelayShare.channel,
      relayShareOperations.leaveRelayShare.channel,
      relayShareOperations.undoRelayShare.channel,
      relayShareOperations.createRelayShareLink.channel,
      relayShareOperations.addRelayShareLink.channel,
      relayShareOperations.listRelayShareLinks.channel,
      relayShareOperations.retuneRelayShareLink.channel,
      relayShareOperations.rotateRelayShareLink.channel,
      relayShareOperations.revokeRelayShareLink.channel,
      relayShareOperations.listRelayShareLinkAgents.channel,
      relayShareOperations.disconnectRelayShareLinkAgent.channel,
      relayShareOperations.listRelayShareDiscussion.channel,
      relayShareOperations.pollRelayShareDiscussionActivity.channel,
      relayShareOperations.cancelRelayShareDiscussionActivity.channel,
      relayShareOperations.appendRelayShareDiscussion.channel,
      relayShareOperations.deleteRelayShareDiscussionMessage.channel,
      relayShareOperations.blockRelayShareDiscussionPrincipal.channel,
      relayShareOperations.unblockRelayShareDiscussionPrincipal.channel,
      relayShareOperations.pauseRelayShareDiscussion.channel,
      relayShareOperations.resumeRelayShareDiscussion.channel,
      relayShareOperations.promoteRelayShareGrant.channel,
      relayShareOperations.retuneRelayShareGrant.channel,
      relayShareOperations.resendRelayShareInvitation.channel,
      relayShareOperations.revokeRelayShareGrant.channel,
      liveNoteOperations.resumeOwnerLiveDocument.channel,
    ]);
    expect(h.handlers.size).toBe(35);
    for (const channel of h.handlers.keys()) {
      await expect(h.invoke(channel, null, -1)).rejects.toThrow("untrusted sender");
    }
    expect(h.remote).not.toHaveBeenCalled();
    expect(h.request).not.toHaveBeenCalled();
    expect(h.accountRequest).not.toHaveBeenCalled();
    expect(h.polls.activeCount()).toBe(0);
  });

  it("rejects a shared view and unauthorized remote before relay mutation", async () => {
    const h = harness();
    h.workspace.shareView = {};
    await expect(
      h.invoke(relayShareOperations.createRelayShareLink.channel, linkInput),
    ).rejects.toThrow("original workspace");
    expect(h.remote).not.toHaveBeenCalled();
    h.workspace.shareView = undefined;
    h.remote.mockRejectedValue(new Error("wrong account"));
    await expect(
      h.invoke(relayShareOperations.createRelayShareLink.channel, linkInput),
    ).rejects.toThrow("wrong account");
    expect(h.request).not.toHaveBeenCalled();
  });
});

describe("registered account share handlers", () => {
  it("rejects a credential switch during exact-share reconciliation", async () => {
    const h = harness(),
      started = deferred(),
      reconciled = deferred();
    h.reconcileReceivedShares.mockImplementation(() => {
      started.resolve();
      return reconciled.promise;
    });
    const pending = h.invoke(relayShareOperations.listRelayShares.channel);
    await started.promise;
    h.rotateCredentials();
    reconciled.resolve();
    await expect(pending).rejects.toThrow("session changed");
  });
});

const ownerInputs = {
  listOwnerLiveDocuments: { workspaceId },
  listOwnerLiveRefusals: { workspaceId },
  retryOwnerLiveShare: { workspaceId, shareId: "share" },
  stopOwnerLiveDocument: { workspaceId, path: "live.md" },
  resumeOwnerLiveDocument: { workspaceId, path: "live.md" },
  retryOwnerLiveQuarantine: { workspaceId, objectId: "object", incident: "outbox:delivery:0" },
  listRelayShares: undefined,
  getRelayReceivedShare: { shareId: "share" },
  revokeRelayShare: { shareId: "share" },
  leaveRelayShare: { shareId: "share", ended: false },
  undoRelayShare: { workspaceId, shareId: "share", undoId: "undo-1" },
  pollRelayShareDiscussionActivity: pollInput,
  cancelRelayShareDiscussionActivity: { pollId: pollInput.pollId },
  createRelayShare: {
    workspaceId,
    paths: ["docs"],
    recipientEmail: "friend@dohc.test",
    access: "edit",
  },
  createRelayShareLink: linkInput,
  addRelayShareLink: { workspaceId, shareId: "share", access: "view" },
  listRelayShareLinks: { workspaceId },
  retuneRelayShareLink: {
    workspaceId,
    shareId: "share",
    grantId: "grant",
    expectedDependentGrantIds: [],
    access: "view",
  },
  rotateRelayShareLink: {
    workspaceId,
    shareId: "share",
    grantId: "grant",
    expectedDependentGrantIds: [],
  },
  revokeRelayShareLink: {
    workspaceId,
    shareId: "share",
    grantId: "grant",
    expectedDependentGrantIds: [],
  },
  listRelayShareLinkAgents: { workspaceId, shareId: "share", grantId: "grant" },
  disconnectRelayShareLinkAgent: {
    workspaceId,
    shareId: "share",
    grantId: "grant",
    connectionId: "connection",
  },
  listRelayShareDiscussion: { workspaceId, shareId: "share", direction: "newest-first" },
  appendRelayShareDiscussion: {
    workspaceId,
    shareId: "share",
    body: "Hello",
    idempotencyKey: "54df38bc-6863-46a7-964a-820d81e833aa",
  },
  deleteRelayShareDiscussionMessage: { workspaceId, shareId: "share", messageId: "message" },
  blockRelayShareDiscussionPrincipal: { workspaceId, shareId: "share", principalId: "principal" },
  unblockRelayShareDiscussionPrincipal: { workspaceId, shareId: "share", principalId: "principal" },
  pauseRelayShareDiscussion: { workspaceId, shareId: "share" },
  resumeRelayShareDiscussion: { workspaceId, shareId: "share" },
  promoteRelayShareGrant: {
    workspaceId,
    shareId: "share",
    grantId: "grant",
    expectedParentGrantId: "parent",
    expectedParentGeneration: 2,
  },
  retuneRelayShareGrant: { workspaceId, shareId: "share", grantId: "grant", access: "edit" },
  resendRelayShareInvitation: { workspaceId, shareId: "share", grantId: "grant" },
  revokeRelayShareGrant: { workspaceId, shareId: "share", grantId: "grant" },
  saveOwnerLiveRecoveryCopy: { workspaceId, path: "notes/a.md" },
  listOwnerLiveRecoveryPackages: { workspaceId },
} satisfies Record<keyof typeof ownerOperations, unknown>;
const ownerRows = Object.entries(ownerOperations).map(([name, row]) => ({
  name,
  row,
  input: ownerInputs[name as keyof typeof ownerInputs],
}));
const workspaceRows = ownerRows.filter(
  (
    entry,
  ): entry is typeof entry & { row: Extract<typeof entry.row, { guard: "active-workspace" }> } =>
    entry.row.guard === "active-workspace",
);

describe("owner operation admission", () => {
  it.each(workspaceRows)(
    "binds $name to the sender's workspace before remote access",
    async ({ row, input }) => {
      const h = harness();
      await expect(
        h.invoke(row.channel, { ...input, workspaceId: "another-workspace" }),
      ).rejects.toThrow(row.inactiveMessage);
      expect(h.remote).not.toHaveBeenCalled();
      expect(h.request).not.toHaveBeenCalled();
      expect(h.accountRequest).not.toHaveBeenCalled();
    },
  );

  it.each(workspaceRows)(
    "refuses $name in a shared view before remote access",
    async ({ row, input }) => {
      const h = harness();
      h.workspace.shareView = {};
      h.remote.mockRejectedValue(new Error("remote reached"));
      await expect(h.invoke(row.channel, input)).rejects.toThrow("original workspace");
      expect(h.remote).not.toHaveBeenCalled();
      expect(h.request).not.toHaveBeenCalled();
    },
  );
});

describe("retuneRelayShareLink", () => {
  it("sends preserveUrl only when requested and stays compatible with older relays on narrow and legacy widen", async () => {
    const h = harness();
    h.request
      .mockResolvedValueOnce({
        kind: "ok",
        status: 200,
        body: { ok: true, access: "view" },
      })
      .mockResolvedValueOnce({
        kind: "ok",
        status: 200,
        body: { ok: true, access: "comment", direction: "widened" },
      })
      .mockResolvedValueOnce({
        kind: "ok",
        status: 200,
        body: {
          ok: true,
          access: "edit",
          url: "https://share.dohc.test/s/#" + "A".repeat(43),
        },
      });
    const narrow = await h.invoke(relayShareOperations.retuneRelayShareLink.channel, {
      workspaceId,
      shareId: "share",
      grantId: "grant",
      expectedDependentGrantIds: [],
      access: "view",
    });
    expect(narrow).toEqual({ outcome: "narrowed" });
    const narrowBody = JSON.parse(
      (h.request.mock.calls[0]?.[2] as { body?: string } | undefined)?.body ?? "{}",
    );
    expect(narrowBody).toEqual({
      workspaceId,
      access: "view",
      expectedDependentGrantIds: [],
    });
    expect(narrowBody).not.toHaveProperty("preserveUrl");

    const inPlace = await h.invoke(relayShareOperations.retuneRelayShareLink.channel, {
      workspaceId,
      shareId: "share",
      grantId: "grant",
      expectedDependentGrantIds: [],
      access: "comment",
      preserveUrl: true,
    });
    expect(inPlace).toEqual({ outcome: "widened" });
    const widenBody = JSON.parse(
      (h.request.mock.calls[1]?.[2] as { body?: string } | undefined)?.body ?? "{}",
    );
    expect(widenBody).toEqual({
      workspaceId,
      access: "comment",
      expectedDependentGrantIds: [],
      preserveUrl: true,
    });

    const legacyRotated = await h.invoke(relayShareOperations.retuneRelayShareLink.channel, {
      workspaceId,
      shareId: "share",
      grantId: "grant",
      expectedDependentGrantIds: [],
      access: "edit",
    });
    expect(legacyRotated).toEqual({
      outcome: "widened",
      url: "https://share.dohc.test/s/#" + "A".repeat(43),
    });
    const legacyBody = JSON.parse(
      (h.request.mock.calls[2]?.[2] as { body?: string } | undefined)?.body ?? "{}",
    );
    expect(legacyBody).not.toHaveProperty("preserveUrl");
  });
});
