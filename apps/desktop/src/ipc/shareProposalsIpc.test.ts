import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import {
  RelayConflictError,
  SharedFileReadOnlyError,
  type ShareProposalOp,
} from "@dohc/workspace-contracts/relay";
import { shareProposalOperations } from "./shareOperations";
import { registerOperations } from "./operationTable";
import { createShareProposalsIpc } from "./shareProposalsIpc";
import { JOINED_BY_ANOTHER_ACCOUNT } from "./joinedAccountWords";
import { CredentialSessionCache } from "../workspaces/credentialSessionCache";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { EngineRelayWorkspaceClient } from "../workspaces/engineRelayClient";
import {
  createWorkspaceAuthorityOwner,
  type PhysicalWorkspace,
} from "../workspaces/workspaceAuthorityOwner";
import {
  createRendererWorkspaceOperationRunner,
  type ExactRendererWorkspaceOperation,
} from "../window/rendererWorkspaceOperation";
import { withStaleSensitiveWorkspaceOperation } from "../workspaces/workspaceAssets";
import { deferred } from "../testing/deferred";

const credentials: CloudCredentials = {
  serverUrl: "https://account.example.test",
  relayUrl: "https://relay.example.test",
  token: "token",
  userId: "owner",
  email: "owner@example.test",
};
const op: ShareProposalOp = {
  opIndex: 0,
  basedOnPath: "before.md",
  operation: "write",
  afterPath: "after.md",
  afterBlobSha256: "a".repeat(64),
  afterContentKind: "text",
  afterByteLength: 8,
  currentPath: "current.md",
  drifted: false,
};
const proposal = {
  proposalId: "proposal",
  shareId: "share",
  proposedByEmail: "sender@example.test",
  createdAtMs: 1,
  ops: [op],
};

async function harness(memberRole?: "admin" | "member") {
  const workspace: RegistryEntry = {
    workspaceId: "workspace",
    rootPath: resolve("/share-proposals"),
    kind: "personal",
    mode: "local-first",
    remote: { serverUrl: credentials.serverUrl, ownerUserId: credentials.userId },
  };
  const other: RegistryEntry = { ...workspace, workspaceId: "other", rootPath: resolve("/other") };
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: (id: string) =>
      id === workspace.workspaceId ? workspace : id === other.workspaceId ? other : null,
    canonicalizeRoot: (root: string) => root,
    createState: () => ({}),
  });
  const attachmentId = await authorities.withOperation(
    workspace.workspaceId,
    (operation) => operation.workspace.attachmentId,
  );
  const otherAttachmentId = await authorities.withOperation(
    "other",
    (operation) => operation.workspace.attachmentId,
  );
  let rendererCurrent = true;
  let afterHandler = () => {};
  const session = {
    workspaceId: workspace.workspaceId,
    attachmentId,
    generation: 1,
    isCurrent: () => rendererCurrent,
  };
  const otherSession = {
    workspaceId: "other",
    attachmentId: otherAttachmentId,
    generation: 1,
    isCurrent: () => true,
  };
  type Event = { sender: string; trusted: boolean };
  type Workspace = PhysicalWorkspace<RegistryEntry>;
  type Operation = ExactRendererWorkspaceOperation<Workspace, object, typeof session>;
  type Dependencies = Parameters<typeof createShareProposalsIpc<Operation>>[0];
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    string,
    Workspace,
    object,
    typeof session
  >({
    currentSession: (sender) => (sender === "other-window" ? otherSession : session),
    withPhysicalOperation: (id, work) => authorities.withOperation(id, work),
  });
  const cache = new CredentialSessionCache<CloudCredentials>();
  cache.set(credentials);
  const warm = vi.fn<() => Promise<void>>(async () => undefined);
  const list = vi.fn<Dependencies["listShareProposals"]>(async () => [{ ...proposal, ops: 1 }]);
  const read = vi.fn<Dependencies["readShareProposal"]>(async () => proposal);
  const readOp = vi.fn<Dependencies["readShareProposalOp"]>(async () => op);
  const settle = vi.fn<Dependencies["settleShareProposal"]>(async () => ({
    proposalId: "proposal",
    state: "accepted",
  }));
  const listMine = vi.fn<Dependencies["listMyShareProposals"]>(async () => [
    { proposalId: "proposal", state: "open", createdAtMs: 1, settledAtMs: null, ops: 2 },
  ]);
  const withdraw = vi.fn<Dependencies["withdrawShareProposal"]>(async () => ({
    proposalId: "proposal",
    state: "withdrawn",
  }));
  const readText = vi.fn<Dependencies["readOwnedWorkspaceTextFor"]>(async () => ({
    text: "current",
    truncated: false,
    contentHash: "hash",
  }));
  const queue = vi.fn();
  const reconcile = vi.fn<Dependencies["shareViewFiles"]["reconcile"]>(async () => ({
    kind: "settle",
    capturedPaths: 2,
    repairedPaths: 1,
    unjournalablePaths: [],
  }));
  const submit = vi.fn<EngineRelayWorkspaceClient["submitShareProposal"]>(async () => ({
    submitted: 1,
    proposalId: "proposal",
    skippedOutsideShare: 0,
    morePending: false,
  }));
  const pushDirect = vi.fn<EngineRelayWorkspaceClient["pushDirectWrites"]>(async () => ({
    writes: [],
    morePending: false,
  }));
  const waiting = vi.fn<EngineRelayWorkspaceClient["directWritesWaiting"]>(async () => ({
    pages: 0,
    collectionWrites: 0,
    morePending: false,
  }));
  const relayFor = vi.fn<Dependencies["receivedShareEngine"]["relayFor"]>(
    () =>
      ({
        submitShareProposal: submit,
        pushDirectWrites: pushDirect,
        directWritesWaiting: waiting,
      }) as unknown as EngineRelayWorkspaceClient,
  );
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const reported = vi.fn<Dependencies["reportDirectWrites"]>(() => true);
  const account = { other: false };
  const directWrites = createShareProposalsIpc<Operation>({
    warmCredentialCache: warm,
    withWorkspaceAuthority: (id, work) => authorities.withOperation(id, work),
    reportDirectWrites: reported,
    currentCredentials: () => cache.snapshot().credentials,
    currentCredentialGeneration: () => cache.snapshot().generation,
    normalizeServerUrl: (url) => url.replace(/\/+$/u, ""),
    isRecordValue: (value): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value),
    readOwnedWorkspaceTextFor: readText,
    activity: { queueCloudSync: queue },
    listShareProposals: list,
    readShareProposal: read,
    readShareProposalOp: readOp,
    settleShareProposal: settle,
    listMyShareProposals: listMine,
    withdrawShareProposal: withdraw,
    withStaleSensitiveWorkspaceOperation,
    shareViewFiles: { reconcile },
    receivedShareEngine: { relayFor },
    joinedByAnotherAccount: () => account.other,
    memberRoleOf: () => memberRole,
  });
  registerOperations<typeof shareProposalOperations, Event, Operation>(
    {
      handle: (channel, handler) => {
        expect(handlers.has(channel)).toBe(false);
        handlers.set(channel, handler);
      },
      assertTrustedSender: (event: Event) => {
        if (!event.trusted) throw new Error("untrusted");
      },
      withActiveWorkspace: (event, id, message, work) =>
        withRendererWorkspaceOperation(event.sender, id, message, async (operation) => {
          const result = await work(operation);
          afterHandler();
          return result;
        }),
    },
    shareProposalOperations,
    directWrites.handlers,
  );
  const invoke = (
    channel: string,
    payload: unknown = { workspaceId: "workspace" },
    trusted = true,
    sender = "window",
  ) => Promise.resolve().then(() => handlers.get(channel)!({ sender, trusted }, payload));
  const recipient = (access: "view" | "comment" | "edit" = "edit", ended = false) => {
    delete workspace.remote;
    workspace.shareView = {
      shareId: "pinned-share",
      granterEmail: "granter@example.test",
      genericChatWritable: false,
      grantedSelector: { paths: ["docs"], versionId: null, access },
      relayUrl: credentials.relayUrl,
      recipientUserId: credentials.userId,
      ended,
    };
  };
  return {
    workspace,
    authorities,
    attachmentId,
    cache,
    warm,
    list,
    read,
    readOp,
    settle,
    listMine,
    withdraw,
    readText,
    queue,
    reconcile,
    submit,
    pushDirect,
    waiting,
    relayFor,
    handlers,
    invoke,
    recipient,
    reported,
    directWrites,
    account,
    work: [
      warm,
      list,
      read,
      readOp,
      settle,
      listMine,
      withdraw,
      readText,
      queue,
      reconcile,
      submit,
      pushDirect,
      relayFor,
    ],
    retireRenderer: () => {
      rendererCurrent = false;
    },
    afterHandler: (work: () => void) => {
      afterHandler = work;
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("registered share proposal handlers", () => {
  it.each(Object.values(shareProposalOperations))(
    "rejects an untrusted sender on $channel before parsing or work",
    async (row) => {
      const h = await harness();
      await expect(h.invoke(row.channel, null, false)).rejects.toThrow("untrusted");
      for (const fn of h.work) expect(fn).not.toHaveBeenCalled();
    },
  );

  it.each(Object.values(shareProposalOperations))(
    "rejects another open workspace on $channel before work",
    async (row) => {
      const h = await harness();
      const payload = row.payload.parse({
        workspaceId: "workspace",
        proposalId: "proposal",
        opIndex: 0,
        decision: "accept",
        channelId: "chan",
        recipientEmail: "peer@example.test",
        channelWireIds: [],
        shareId: "share",
        generation: 1,
      });
      await expect(h.invoke(row.channel, payload, true, "other-window")).rejects.toThrow(
        row.inactiveMessage,
      );
      for (const fn of h.work) expect(fn).not.toHaveBeenCalled();
    },
  );

  it("refuses a received view or a foreign owner before using owner proposal routes", async () => {
    const h = await harness();
    h.workspace.remote!.ownerUserId = "someone-else";
    await expect(h.invoke(shareProposalOperations.listShareProposals.channel)).rejects.toThrow(
      "account that synced",
    );
    h.recipient();
    await expect(h.invoke(shareProposalOperations.listShareProposals.channel)).rejects.toThrow(
      "workspace you shared from",
    );
    expect(h.list).not.toHaveBeenCalled();
  });

  it.each([
    ["signed out", "Sign in to your server first."],
    ["other account", "Sign in to the account that synced this workspace."],
    ["other server", "Sign in to the server this workspace uses."],
    ["missing relay", "Reconnect your server to refresh its connection settings, then try again."],
  ] as const)("refuses listing and settlement when %s", async (state, message) => {
    const h = await harness();
    if (state === "signed out") h.cache.clear();
    if (state === "other account") h.cache.set({ ...credentials, userId: "someone-else" });
    if (state === "other server")
      h.cache.set({ ...credentials, serverUrl: "https://other.example.test" });
    if (state === "missing relay") h.cache.set({ ...credentials, relayUrl: undefined });
    await expect(h.invoke(shareProposalOperations.listShareProposals.channel)).rejects.toThrow(
      message,
    );
    for (const decision of ["accept", "decline"]) {
      await expect(
        h.invoke(shareProposalOperations.settleShareProposal.channel, {
          workspaceId: "workspace",
          proposalId: "proposal",
          decision,
        }),
      ).rejects.toThrow(message);
    }
    expect(h.list).not.toHaveBeenCalled();
    expect(h.settle).not.toHaveBeenCalled();
  });

  it.each(["credentials", "renderer", "authority", "remote"] as const)(
    "rejects an owner relay response after %s changes",
    async (change) => {
      const h = await harness();
      const started = deferred();
      const held = deferred<Awaited<ReturnType<typeof h.list>>>();
      h.list.mockImplementation(() => {
        started.resolve();
        return held.promise;
      });
      const result = h.invoke(shareProposalOperations.listShareProposals.channel);
      await started.promise;
      let drained: Promise<void> | undefined;
      if (change === "credentials") h.cache.set({ ...credentials });
      if (change === "renderer") h.retireRenderer();
      if (change === "authority") drained = h.authorities.invalidate("workspace");
      if (change === "remote") h.workspace.remote!.ownerUserId = "new-owner";
      held.resolve([{ ...proposal, ops: 1 }]);
      await expect(result).rejects.toThrow();
      await drained;
    },
  );

  it("lists public counts and builds file rows only for paths the proposal names", async () => {
    const h = await harness();
    await expect(h.invoke(shareProposalOperations.listShareProposals.channel)).resolves.toEqual({
      proposals: [{ ...proposal, ops: 1 }],
    });
    h.read.mockResolvedValue({
      ...proposal,
      ops: [op, { ...op, opIndex: 1, afterPath: null, basedOnPath: null, currentPath: null }],
    });
    await expect(
      h.invoke(shareProposalOperations.readShareProposalChanges.channel, {
        workspaceId: "workspace",
        proposalId: "proposal",
      }),
    ).resolves.toEqual({
      proposedByEmail: proposal.proposedByEmail,
      files: [
        { opIndex: 0, path: "after.md", operation: "write", drifted: false, afterByteLength: 8 },
      ],
    });
  });

  it("supports partial file acceptance, queues cloud sync, and rejects invalid opIndices", async () => {
    const h = await harness();
    h.settle.mockResolvedValue({ proposalId: "proposal", state: "open", remainingOps: 1 });
    await expect(
      h.invoke(shareProposalOperations.settleShareProposal.channel, {
        workspaceId: "workspace",
        proposalId: "proposal",
        decision: "accept",
        opIndices: [0],
      }),
    ).resolves.toEqual({ state: "open", remainingOps: 1 });
    expect(h.settle).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "accept", opIndices: [0] }),
    );
    expect(h.queue).toHaveBeenCalledTimes(1);

    await expect(
      h.invoke(shareProposalOperations.settleShareProposal.channel, {
        workspaceId: "workspace",
        proposalId: "proposal",
        decision: "decline",
        opIndices: [0],
      }),
    ).rejects.toThrow("Individual file selection is only available when accepting changes.");
    await expect(
      h.invoke(shareProposalOperations.settleShareProposal.channel, {
        workspaceId: "workspace",
        proposalId: "proposal",
        decision: "accept",
        opIndices: [0, 0],
      }),
    ).rejects.toThrow("Selected files must be distinct.");
  });

  it("settles local changes before submitting the pinned grant and uses a new submit id each time", async () => {
    const h = await harness();
    h.recipient();
    const payload = {
      workspaceId: "workspace",
      shareId: "forged",
      grantedSelector: { paths: ["/"] },
    };
    await expect(
      h.invoke(shareProposalOperations.submitShareChanges.channel, payload),
    ).resolves.toEqual({
      ok: true,
      submitted: 1,
      skippedOutsideShare: 0,
      morePending: false,
      capturedLocalChanges: 3,
    });
    expect(h.reconcile).toHaveBeenCalledWith(
      expect.anything(),
      { kind: "standalone", workspaceId: "workspace" },
      "settle",
    );
    expect(h.relayFor).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentId: h.attachmentId, engineWorkspaceId: "workspace" }),
    );
    expect(h.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        shareId: "pinned-share",
        grantedSelector: { paths: ["docs"], versionId: null, access: "edit" },
      }),
    );
    await h.invoke(shareProposalOperations.submitShareChanges.channel, payload);
    expect(h.submit.mock.calls[0]![0].submitId).not.toBe(h.submit.mock.calls[1]![0].submitId);
    h.submit.mockRejectedValue(new Error("offline"));
    await expect(h.invoke(shareProposalOperations.submitShareChanges.channel)).resolves.toEqual({
      ok: false,
      capturedLocalChanges: 3,
      errorMessage: "offline",
    });
  });

  it("reports a failed push with the writes answered before it, and whether trying again can help", async () => {
    const h = await harness();
    h.recipient();
    h.pushDirect
      .mockResolvedValueOnce({
        writes: [
          { paths: ["docs/packing/automations.yaml"], result: "refused", reason: "not valid" },
        ],
        morePending: true,
      })
      .mockRejectedValueOnce(new Error("offline"));
    await expect(
      h.invoke(shareProposalOperations.pushShareDirectWrites.channel),
    ).resolves.toBeUndefined();
    expect(h.reported).toHaveBeenLastCalledWith("workspace", {
      status: "failed",
      writes: [
        { paths: ["docs/packing/automations.yaml"], result: "refused", reason: "not valid" },
      ],
      errorMessage: "offline",
      lasting: false,
      pagesWaiting: null,
    });
    h.pushDirect.mockRejectedValueOnce(new SharedFileReadOnlyError());
    await expect(
      h.invoke(shareProposalOperations.pushShareDirectWrites.channel),
    ).resolves.toBeUndefined();
    expect(h.reported.mock.calls.at(-1)?.[1]).toMatchObject({ status: "failed", lasting: true });
    h.pushDirect.mockRejectedValueOnce(
      Object.assign(new Error("too large"), { wireCode: "PAYLOAD_TOO_LARGE" }),
    );
    await expect(
      h.invoke(shareProposalOperations.pushShareDirectWrites.channel),
    ).resolves.toBeUndefined();
    expect(h.reported.mock.calls.at(-1)?.[1]).toMatchObject({ status: "failed", lasting: true });
    h.pushDirect.mockRejectedValueOnce(new RelayConflictError());
    await expect(
      h.invoke(shareProposalOperations.pushShareDirectWrites.channel),
    ).resolves.toBeUndefined();
    expect(h.reported.mock.calls.at(-1)?.[1]).toMatchObject({ status: "failed", lasting: true });
    h.pushDirect.mockRejectedValueOnce(
      Object.assign(new Error("busy"), { wireCode: "OVERLOADED" }),
    );
    await expect(
      h.invoke(shareProposalOperations.pushShareDirectWrites.channel),
    ).resolves.toBeUndefined();
    expect(h.reported.mock.calls.at(-1)?.[1]).toMatchObject({ status: "failed", lasting: false });
  });

  it("refuses to list, send or take back changes while another account is signed in, before relay work", async () => {
    const h = await harness();
    h.recipient();
    h.account.other = true;
    await expect(h.invoke(shareProposalOperations.listMyShareChanges.channel)).rejects.toThrow(
      JOINED_BY_ANOTHER_ACCOUNT,
    );
    await expect(h.invoke(shareProposalOperations.submitShareChanges.channel)).rejects.toThrow(
      JOINED_BY_ANOTHER_ACCOUNT,
    );
    await expect(
      h.invoke(shareProposalOperations.withdrawShareChanges.channel, {
        workspaceId: "workspace",
        proposalId: "proposal",
      }),
    ).rejects.toThrow(JOINED_BY_ANOTHER_ACCOUNT);
    expect(h.listMine).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.submit).not.toHaveBeenCalled();
    expect(h.withdraw).not.toHaveBeenCalled();
    h.account.other = false;
    await expect(
      h.invoke(shareProposalOperations.withdrawShareChanges.channel, {
        workspaceId: "workspace",
        proposalId: "proposal",
      }),
    ).resolves.toEqual({ state: "withdrawn" });
  });

  it("refuses a changed grant after local reconciliation without submitting", async () => {
    const h = await harness();
    h.recipient();
    const started = deferred();
    const held = deferred<Awaited<ReturnType<typeof h.reconcile>>>();
    h.reconcile.mockImplementation(() => {
      started.resolve();
      return held.promise;
    });
    const result = h.invoke(shareProposalOperations.submitShareChanges.channel);
    await started.promise;
    h.recipient("view");
    held.resolve({ kind: "settle", capturedPaths: 0, repairedPaths: 0, unjournalablePaths: [] });
    await expect(result).rejects.toThrow();
    expect(h.submit).not.toHaveBeenCalled();
  });

  it("refuses a recipient on another relay and rejects grant changes during its listing", async () => {
    const h = await harness();
    h.recipient();
    h.cache.set({ ...credentials, relayUrl: "https://other.example.test" });
    await expect(h.invoke(shareProposalOperations.listMyShareChanges.channel)).rejects.toThrow(
      "server this share came from",
    );
    expect(h.listMine).not.toHaveBeenCalled();
    h.cache.set(credentials);
    const started = deferred();
    const held = deferred<Awaited<ReturnType<typeof h.listMine>>>();
    h.listMine.mockImplementation(() => {
      started.resolve();
      return held.promise;
    });
    const result = h.invoke(shareProposalOperations.listMyShareChanges.channel);
    await started.promise;
    h.recipient("comment");
    held.resolve([]);
    await expect(result).rejects.toThrow("shared view changed");
  });
});
