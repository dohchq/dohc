import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { type ShareProposalOp } from "@dohc/workspace-contracts/relay";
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

const LIST_ID = "00000000-0000-4000-8000-000000000001";
const UNREADABLE_ID = "00000000-0000-4000-8000-000000000098";

async function harness() {
  const workspace: RegistryEntry = {
    workspaceId: "workspace",
    rootPath: resolve("/share-proposals"),
    kind: "personal",
    mode: "local-first",
    remote: { serverUrl: credentials.serverUrl, ownerUserId: credentials.userId },
  };
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: (id: string) => (id === workspace.workspaceId ? workspace : null),
    canonicalizeRoot: (root: string) => root,
    createState: () => ({}),
  });
  const attachmentId = await authorities.withOperation(
    workspace.workspaceId,
    (operation) => operation.workspace.attachmentId,
  );
  const session = {
    workspaceId: workspace.workspaceId,
    attachmentId,
    generation: 1,
    isCurrent: () => true,
  };
  type Event = { sender: string };
  type Workspace = PhysicalWorkspace<RegistryEntry>;
  type Operation = ExactRendererWorkspaceOperation<Workspace, object, typeof session>;
  type Dependencies = Parameters<typeof createShareProposalsIpc<Operation>>[0];
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    string,
    Workspace,
    object,
    typeof session
  >({
    currentSession: () => session,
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
  const send = vi.fn<Dependencies["sendShareProposal"]>(async () => ({
    proposalId: "proposal",
    state: "open",
  }));
  const collectionName = vi.fn<Dependencies["collectionName"]>(async (_operation, datasetId) => {
    if (datasetId === UNREADABLE_ID) throw new Error("The Collection could not be read");
    return datasetId === LIST_ID ? "Trips" : null;
  });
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
    sendShareProposal: send,
    collectionName,
    withStaleSensitiveWorkspaceOperation,
    shareViewFiles: { reconcile },
    receivedShareEngine: { relayFor },
  });
  registerOperations<typeof shareProposalOperations, Event, Operation>(
    {
      handle: (channel, handler) => {
        expect(handlers.has(channel)).toBe(false);
        handlers.set(channel, handler);
      },
      assertTrustedSender: () => undefined,
      withActiveWorkspace: (event, id, message, work) =>
        withRendererWorkspaceOperation(event.sender, id, message, async (operation) =>
          work(operation),
        ),
    },
    shareProposalOperations,
    directWrites.handlers,
  );
  const invoke = (channel: string, payload: unknown = { workspaceId: "workspace" }) =>
    Promise.resolve().then(() => handlers.get(channel)!({ sender: "window" }, payload));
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
    warm,
    list,
    read,
    listMine,
    withdraw,
    send,
    proposeFiles: directWrites.proposeFiles,
    readText,
    reconcile,
    submit,
    pushDirect,
    relayFor,
    invoke,
    recipient,
    reported,
    directWrites,
    signInAs: (userId: string) => cache.set({ ...credentials, userId, token: `${userId}-token` }),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("registered share proposal handlers", () => {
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

  it("refuses to list, send or take back changes while another account is signed in, before relay work", async () => {
    const h = await harness();
    h.recipient();
    h.signInAs("someone-else");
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
    h.signInAs(credentials.userId);
    await expect(
      h.invoke(shareProposalOperations.withdrawShareChanges.channel, {
        workspaceId: "workspace",
        proposalId: "proposal",
      }),
    ).resolves.toEqual({ state: "withdrawn" });
  });

  it("keeps waiting changes back, without a notice, when the account changes while a push starts", async () => {
    const h = await harness();
    h.recipient();
    h.warm.mockImplementation(async () => h.signInAs("someone-else"));
    await h.directWrites.pushNow("workspace");
    expect(h.warm).toHaveBeenCalled();
    expect(h.relayFor).not.toHaveBeenCalled();
    expect(h.reported).not.toHaveBeenCalled();
    h.warm.mockImplementation(async () => h.signInAs(credentials.userId));
    await h.directWrites.pushNow("workspace");
    expect(h.pushDirect).toHaveBeenCalledOnce();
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

  it("names the lists an offered app asks for from the owner's own workspace, never from the offer", async () => {
    const h = await harness();
    const created = (opIndex: number, afterPath: string, sha: string): ShareProposalOp => ({
      ...op,
      opIndex,
      basedOnPath: null,
      currentPath: null,
      afterPath,
      afterBlobSha256: sha.repeat(64),
    });
    const manifest = (more: Record<string, unknown>) =>
      JSON.stringify({
        version: 1,
        entryPath: "main.ts",
        inputs: ["main.ts"],
        packageMap: {},
        ...more,
      });
    const list = (reference: Record<string, unknown>) => ({
      dataset: { kind: "dataset", operations: ["read"], ...reference },
    });
    const blobs: Record<string, string> = {
      a: manifest(list({ datasetId: LIST_ID })),
      b: manifest(list({ datasetId: "00000000-0000-4000-8000-000000000099" })),
      c: "{",
      d: manifest(list({ datasetId: UNREADABLE_ID })),
      // No file is at this path here, so it names nothing the owner has.
      e: manifest(list({ datasetPath: "Payroll, approved/dataset.json" })),
      f: manifest({
        agent: true,
        collection: {
          kind: "collection-create",
          collectionPath: "../Notes",
          allowedFields: ["name"],
          requiredFields: ["name"],
          readFields: [],
        },
      }),
    };
    const read = await h.readText({} as never, "");
    h.readText.mockImplementation(async (_workspace, path) => {
      if (path !== "canvas/Notes/collection.yaml") throw new Error("There is no such file.");
      return read;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const sha = String(url instanceof Request ? url.url : url)
          .split("/")
          .at(-1)!;
        return new Response(blobs[sha[0]!]);
      }),
    );
    h.read.mockResolvedValue({
      ...proposal,
      ops: [
        created(0, "canvas/known/app.publish.json", "a"),
        created(1, "canvas/known/main.ts", "d"),
        created(2, "canvas/unknown/app.publish.json", "b"),
        created(3, "canvas/unknown/main.ts", "d"),
        created(4, "canvas/broken/app.publish.json", "c"),
        created(6, "canvas/invented/app.publish.json", "e"),
        created(8, "canvas/notes-app/app.publish.json", "f"),
        created(9, "canvas/unreadable/app.publish.json", "d"),
        // A file moved into place makes a new app too.
        { ...created(7, "canvas/moved/App.publish.json", "b"), basedOnPath: "canvas/old.json" },
        // A change to an app the owner already has isn't a new app.
        {
          ...created(5, "canvas/mine/app.publish.json", "a"),
          basedOnPath: "canvas/mine/app.publish.json",
        },
      ],
    });
    await expect(
      h.invoke(shareProposalOperations.readShareProposalChanges.channel, {
        workspaceId: "workspace",
        proposalId: "proposal",
      }),
    ).resolves.toMatchObject({
      apps: [
        { folder: "canvas/known", lists: ["Trips"] },
        { folder: "canvas/unknown", lists: [null] },
        { folder: "canvas/broken", lists: null },
        { folder: "canvas/invented", lists: [null] },
        { folder: "canvas/notes-app", lists: ["canvas/Notes"], more: true },
        { folder: "canvas/unreadable", lists: null },
        { folder: "canvas/moved", lists: [null] },
      ],
    });
  });

  it("sends an offered app through this share's own grant, and only at Edit from the account that holds it", async () => {
    const h = await harness();
    const files = [
      {
        path: "docs/trip/main.ts",
        bytes: new Uint8Array([1]),
        sha256: "a".repeat(64),
        contentKind: "text" as const,
      },
    ];
    const propose = () =>
      h.authorities.withOperation("workspace", (operation) =>
        h.proposeFiles(operation, { submitId: "submit", files }),
      );
    await expect(propose()).rejects.toThrow("not a shared view");
    h.recipient("comment");
    await expect(propose()).rejects.toThrow();
    h.recipient("edit", true);
    await expect(propose()).rejects.toThrow();
    h.recipient();
    h.signInAs("someone-else");
    await expect(propose()).rejects.toThrow(JOINED_BY_ANOTHER_ACCOUNT);
    expect(h.send).not.toHaveBeenCalled();
    h.signInAs(credentials.userId);
    await expect(propose()).resolves.toEqual({ proposalId: "proposal", state: "open" });
    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ shareId: "pinned-share", submitId: "submit", files }),
    );
  });
});
