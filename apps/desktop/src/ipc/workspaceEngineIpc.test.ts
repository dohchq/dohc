import { createTestScratch } from "../workspaces/testTemp";
import type { TimelineReads } from "../workspaces/historyTimeline";
import { historyCursor, historyPageFields } from "../testing/historyPageFixture";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readWorkspaceEnginePolicy,
  type WorkspaceEnginePolicySnapshot,
} from "../workspaces/workspaceEnginePolicyFile";
import { type VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { createWorkspaceEngineIpc } from "./workspaceEngineIpc";
import { CHANNELS } from "./channels";
import type {
  EngineMomentRecord,
  RebuildEngineStoreResult,
  SyncStatusResult,
} from "./bridgeContract";
import type { EngineMomentAuthorNames } from "./engineHistoryIpc";
import {
  historyOperations,
  captureRecoveryOperations,
  fileObservationOperations,
  engineYDocAdmissionOperations,
  engineYDocSaveOperations,
} from "./bridgeContract";
import { operationBridge } from "./operationTable";
import { engineMomentSourceLabel } from "../renderer/workbench/EngineHistory";
import {
  createWorkspaceAuthorityOwner,
  type WorkspaceAuthorityLease,
} from "../workspaces/workspaceAuthorityOwner";
import { runInWorkspaceAuthorityLane } from "../workspaces/workspaceAuthorityLane";
import { RendererWorkspaceSessionOwner } from "../window/rendererWorkspaceSessionOwner";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";
import { createReceivedShareEngineAccess } from "../workspaces/receivedShareEngineAccess";
import {
  createEngineYDocSessionIpc,
  type EngineYDocIpcSender,
} from "../workspaces/engineYDocSessionIpc";
import type {
  WorkspaceEngineCapture,
  WorkspaceEngineYDocOpenedSession,
  probeEngineStoreRefusal,
} from "../workspaces/workspaceEngineCapture";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import type { SyncHistory } from "../workspaces/syncHistory";
import { deferred } from "../testing/deferred";
import { createServerRuns, type ServerAnswer, type ServerRequest } from "../automations/serverRuns";

type ServerReply = Omit<NonNullable<ServerAnswer>, "asker"> | null;

class Sender implements EngineYDocIpcSender {
  constructor(readonly id: number) {}
  isDestroyed() {
    return false;
  }
  send = vi.fn<(channel: string, payload: unknown) => void>();
  once(_event: "destroyed", _listener: () => void): this {
    return this;
  }
}

type State = {
  operationLanes: Map<string, Promise<void>>;
  lastEngineStoreRebuildResult: RebuildEngineStoreResult | null;
};
const healthy: SyncStatusResult = {
  state: "synced",
  pendingChangeCount: 0,
  lastSyncedAtMs: null,
  historyRecordingUnavailable: false,
  historyShareView: false,
  liveSessionsGeneration: 0,
};
const refused: SyncStatusResult = {
  ...healthy,
  historyCaptureFailed: true,
  engineStoreRefused: "foreign-database",
};
const openPayload = { workspaceId: "workspace", sessionId: "renderer-session", path: "notes/a.md" };
const descriptor = {
  id: "image",
  mimeType: "image/png",
  created: 1,
  ref: "assets/image.png",
  sha256: "a".repeat(64),
};

describe("workspace engine sender binding", () => {
  it.each([
    CHANNELS.getSyncStatus,
    CHANNELS.rebuildEngineStore,
    CHANNELS.listEngineMoments,
    CHANNELS.readEngineMoment,
    CHANNELS.restoreEngineMomentFile,
  ])("binds %s before reading or changing another open workspace", async (channel) => {
    const h = await harness();
    const input = {
      workspaceId: "workspace",
      ...(channel === CHANNELS.readEngineMoment || channel === CHANNELS.restoreEngineMomentFile
        ? { momentId: "moment" }
        : {}),
    };
    await expect(h.invoke(channel, input)).resolves.toBeDefined();
    const services = [
      h.requireEngineCapture,
      h.requireWorkspace,
      h.getStatus,
      h.syncProjection,
      h.writable,
      h.canonicalWorkspaceFor,
      h.requireSessions,
      h.closeActivity,
      h.probe,
      h.move,
      h.reopen,
      h.notify,
      h.capture.listMoments,
      h.capture.readMoment,
      h.capture.restoreFileToBeforeMoment,
    ];
    services.forEach((service) => service.mockClear());
    await expect(h.invoke(channel, { ...input, workspaceId: "other" })).rejects.toThrow(
      "no longer active",
    );
    services.forEach((service) => expect(service).not.toHaveBeenCalled());
  });
});

type SharedHistoryStore = Pick<
  ReturnType<ReturnType<typeof createReceivedShareEngineAccess>["storeFor"]>,
  "listHistoryPage" | "getMoment"
>;

async function harness(
  sharedStore?: SharedHistoryStore,
  policyRoot?: string,
  retry?: {
    afterOperation(): Promise<void>;
    read(): Promise<void>;
  },
) {
  const workspace: RegistryEntry = {
    workspaceId: "workspace",
    rootPath: policyRoot ?? "C:/alias",
    kind: "personal",
    mode: "local-first",
    ...(sharedStore ? { shareView: {} as NonNullable<RegistryEntry["shareView"]> } : {}),
  };
  const other: RegistryEntry = {
    workspaceId: "other",
    rootPath: "C:/other",
    kind: "personal",
    mode: "local-first",
  };
  const sender = new Sender(7);
  const events: string[] = [];
  const registry: { entry: RegistryEntry | null } = { entry: workspace };
  const authority = createWorkspaceAuthorityOwner({
    findWorkspace: (id) =>
      id === workspace.workspaceId ? registry.entry : id === other.workspaceId ? other : null,
    canonicalizeRoot: (root) =>
      root === other.rootPath ? "C:/other-canonical" : (policyRoot ?? "C:/canonical"),
    createState: (): State => ({ operationLanes: new Map(), lastEngineStoreRebuildResult: null }),
  });
  const canonicalWorkspaceFor = vi.fn((lease: WorkspaceAuthorityLease<RegistryEntry, State>) => {
    lease.assertCurrent();
    return {
      ...workspace,
      rootPath: lease.binding.canonicalRootPath,
      attachmentId: lease.binding.attachmentId,
    };
  });
  const held = authority.acquire(workspace.workspaceId);
  const physical = canonicalWorkspaceFor(held);
  held.release();
  canonicalWorkspaceFor.mockClear();
  const renderers = new RendererWorkspaceSessionOwner<Sender>({
    retirement: {
      retireSender: () => ({
        requiredForAdmission: Promise.resolve(),
        detachedFromAdmission: Promise.resolve(),
      }),
      retireWorkspace: async () => undefined,
    },
  });
  await renderers.open(sender, physical, "document-1");
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    Sender,
    RegistryEntry & { attachmentId: symbol },
    State,
    NonNullable<ReturnType<typeof renderers.current>>
  >({
    currentSession: (value: Sender) => renderers.current(value),
    withPhysicalOperation: authority.withOperation.bind(authority),
  });
  const gatedWorkspaceOperation: typeof withRendererWorkspaceOperation = async (
    sender,
    workspaceId,
    message,
    work,
  ) => {
    const result = await withRendererWorkspaceOperation(sender, workspaceId, message, work);
    if (retry) await retry.afterOperation();
    return result;
  };
  const sessions = new EngineWorkspaceSessions({
    currentClient: () => {
      throw new Error("daemon boundary");
    },
  });
  const storeWorkspaces: unknown[] = [];
  const receivedShareEngine = createReceivedShareEngineAccess({
    sessions: () => sessions,
    relayClient: () => {
      throw new Error("unused relay");
    },
    createStores: (engineWorkspace) => {
      if (!sharedStore) throw new Error("unused stores");
      storeWorkspaces.push(engineWorkspace);
      return { store: sharedStore } as never;
    },
  });
  const provider = {
    doc: new Y.Doc(),
    initialUpdate: new Uint8Array(),
    path: "notes/a.md",
    contentKind: "richdoc",
    lineageAtOpen: "existing",
    artifactAssets: [descriptor],
    settleNow: vi.fn(async () => {
      throw new Error("unused settlement");
    }),
    applyLocalUpdate: vi.fn((_update, onArmed) => onArmed?.()),
    applyDecidedLocalUpdate: vi.fn(async () => false),
    readArtifactAsset: vi.fn(async (value) => ({
      descriptor: value,
      bytes: new Uint8Array([1, 2, 3]),
    })),
    close: vi.fn(async () => undefined),
  } satisfies WorkspaceEngineYDocOpenedSession;
  const openYDocSession = vi.fn<WorkspaceEngineCapture["openYDocSession"]>(async () => provider);
  const ydoc = createEngineYDocSessionIpc({
    localPersonId: () => "person-local",
    sessionFor: (value) => (value === sender ? renderers.current(sender) : undefined),
    authorities: authority,
    acquireWorkspace: (id) => {
      const lease = authority.acquire(id);
      return {
        workspace: canonicalWorkspaceFor(lease),
        assertCurrent: lease.assertCurrent,
        release: lease.release,
      };
    },
    captureFor: () => ({ openYDocSession }),
    ensureCaptureFor: async () => undefined,
    isSharedView: () => false,
    resolveDocumentPath: async (_workspace, path) => path,
    onError: vi.fn(),
  });
  const adapter = {
    reconcileCapture: vi.fn<VersionedLiveAdapter["reconcileCapture"]>(async () => ({
      deferredWrites: [],
      settled: true,
      running: true,
      degraded: false,
      heldFiles: [],
    })),
    retryHeldCapture: vi.fn<VersionedLiveAdapter["retryHeldCapture"]>(async () => ({
      deferredWrites: [],
      settled: true,
      running: true,
      degraded: false,
      retried: true,
      heldFiles: [],
    })),
    watcherStatus: vi.fn<VersionedLiveAdapter["watcherStatus"]>(async () => ({
      running: true,
      degraded: false,
      terminal: false,
      phase: "ready",
      noAtomicPlacement: false,
      recoveryUnavailable: false,
      secretKeyChecked: true,
      deferredWrites: [],
      keptFiles: [],
      captureRecoveries: [],
      mergeRemovals: [],
      heldFiles: [],
      outsideChanges: [],
      retainedCopies: { count: 0, bytes: 0 },
    })),
    clearCaptureRecovery: vi.fn<VersionedLiveAdapter["clearCaptureRecovery"]>(
      async () => undefined,
    ),
    listCollections: vi.fn<VersionedLiveAdapter["listCollections"]>(async () => ({
      collections: [],
    })),
    getCollection: vi.fn<VersionedLiveAdapter["getCollection"]>(async () => {
      throw new Error("get boundary");
    }),
    queryCollectionRecords: vi.fn<VersionedLiveAdapter["queryCollectionRecords"]>(async () => ({
      collection: { path: "data", objectId: "object-data", status: "valid", reasons: [] },
      records: [],
      groups: null,
      nextCursor: null,
    })),
    getCollectionRecord: vi.fn<VersionedLiveAdapter["getCollectionRecord"]>(async () => {
      throw new Error("record boundary");
    }),
  };
  const capture = {
    filePathForObjectId: vi.fn<WorkspaceEngineCapture["filePathForObjectId"]>(async () => null),
    keepOutsideChange: vi.fn<WorkspaceEngineCapture["keepOutsideChange"]>(async () => true),
    listMoments: vi.fn<WorkspaceEngineCapture["listMoments"]>(async () => ({
      moments: [],
      nextCursor: null,
      latestMomentOrder: 0,
      activeVersionId: "main",
      ...historyPageFields,
    })),
    readMoment: vi.fn<WorkspaceEngineCapture["readMoment"]>(async () => null),
    retryHistoryCapture: vi.fn<WorkspaceEngineCapture["retryHistoryCapture"]>(
      async () => undefined,
    ),
    listVersions: vi.fn<WorkspaceEngineCapture["listVersions"]>(async () => ({
      versions: [],
      activeVersionId: "main",
    })),
    restoreFileToBeforeMoment: vi.fn<WorkspaceEngineCapture["restoreFileToBeforeMoment"]>(
      async () => {
        events.push("restore");
        return { restored: "text", restoredMomentId: "restored", path: "notes/a.md" };
      },
    ),
  };
  const requireEngineCapture = vi.fn(async (_id: string, _feature: "History") => ({
    capture,
  }));
  const getStatus = vi.fn<(_id: string) => SyncStatusResult>(() => refused);
  const hasAgentRun = vi.fn((_id: string, _root: string) => false);
  const closeActivity = vi.fn<() => Promise<void>>(async () => {
    events.push("close");
  });
  const probe = vi.fn<typeof probeEngineStoreRefusal>(async () => {
    events.push("probe");
    return "foreign-database" as const;
  });
  const move = vi.fn(async (_root: string) => {
    events.push("move");
    return "moved" as const;
  });
  const reopen = vi.fn(
    async (_workspace: RegistryEntry, options: { afterReopenRecoverySettled: () => void }) => {
      events.push("reopen");
      options.afterReopenRecoverySettled();
      events.push("recovery-settled");
      getStatus.mockReturnValue(healthy);
      return healthy;
    },
  );
  const notify = vi.fn((_target: { workspaceId: string }) => {
    events.push("notify");
  });
  const writable = vi.fn((_workspace: RegistryEntry) => undefined);
  const requireWorkspace = vi.fn((id: string) => {
    if (id === other.workspaceId) return other;
    if (id !== workspace.workspaceId) throw new Error("unknown workspace");
    return workspace;
  });
  const displayName = vi.fn((agentId: string): string | undefined =>
    agentId === "agent" ? "You" : undefined,
  );
  const syncProjection = vi.fn(
    async (_workspace: RegistryEntry, status: SyncStatusResult) => status,
  );
  const handlers = new Map<string, (event: { sender: Sender }, payload: unknown) => unknown>();
  let missingAdapter = false;
  const routed: unknown[] = [];
  const requireSessions = vi.fn(() => sessions);
  const retryOwnerLiveDelivery = vi.fn();
  const retryFileObservation = vi.fn(async (_workspaceId: string) => undefined);
  const retryCloudSync = vi.fn(
    async (_workspaceId: string, _reason: "person" | "reconnect") => undefined,
  );
  const automationRunOnThisComputer = vi.fn(
    async (_workspaceId: string, _automationId: string, claimId: string) =>
      claimId === "claim-here",
  );
  // The relay's owner-only routes. It answers 404 to anyone but the owner.
  const relay = vi.fn(
    async (_workspaceId: string, _request: ServerRequest): Promise<ServerReply> => ({
      status: 404,
      body: { ok: false },
    }),
  );
  const session: { account: string | null; generation: number; loaded: Promise<void> } = {
    account: "person-local",
    generation: 1,
    loaded: Promise.resolve(),
  };
  const sent = vi.fn();
  const serverRuns = createServerRuns(async (workspaceId, request): Promise<ServerAnswer> => {
    sent();
    await session.loaded;
    const { account, generation } = session;
    if (account === null) return null;
    const reply = await relay(workspaceId, request);
    return (
      reply && { ...reply, asker: { account, current: () => session.generation === generation } }
    );
  });
  const readPolicy = vi.fn<(rootPath: string) => Promise<WorkspaceEnginePolicySnapshot>>(
    async () => ({ filesPolicy: null, visibilityPolicy: null, errors: [], unreadable: [] }),
  );
  if (policyRoot) readPolicy.mockImplementation(readWorkspaceEnginePolicy);
  const recordHistoryPersonName = vi.fn(
    (_workspaceId: string, userId: string, _sender: Sender): string | null =>
      userId === "person-local" ? null : userId,
  );
  const recordHeldFiles = vi.fn();
  const prepareRecordHistoryPeople =
    vi.fn<(_workspaceId: string, userIds: readonly string[], _sender: Sender) => void>();
  const prepareNamed = vi.fn<NonNullable<EngineMomentAuthorNames["prepare"]>>();
  const identity: { credentials: CloudCredentials | null } = { credentials: null };
  const warmCredentialCache = vi.fn(async () => undefined);
  const readSyncHistory = vi.fn(async (_rootPath: string): Promise<SyncHistory> => "never-synced");
  const historyCollections = vi.fn<
    () => Promise<Pick<TimelineReads, "scope" | "local" | "remote">>
  >(async () => ({
    scope: "test",
    local: () => ({ pages: [], transferred: [], sourceIds: [], sourceCount: 0 }),
    remote: async () => {
      throw new Error("unexpected remote history");
    },
  }));
  const stateDirectory = await createTestScratch("engine-ipc-settings-");
  const registrations = createWorkspaceEngineIpc({
    historyCollections,
    unclaimedDatasetFolders: async () => ["old"],
    readWorkspaceEnginePolicy: readPolicy,
    readSyncHistory,
    localPersonId: () => "person-local",
    localPersonName: () => "Ice",
    localInstallationId: () => "install-local",
    stateDir: () => stateDirectory,
    warmCredentialCache,
    currentCredentials: () => identity.credentials,
    localPerson: async () => ({ kind: "human", humanId: session.account ?? "install-local" }),
    registerHandler: (channel, handler) => {
      handlers.set(channel, handler);
    },
    assertTrustedSender: (event: { sender: Sender }) => {
      if (event.sender.id === -1) throw new Error("untrusted");
    },
    withRendererWorkspaceOperation: gatedWorkspaceOperation,
    receivedShareEngine,
    withEngineAdapter: async (_workspace, work) => {
      routed.push(_workspace);
      return missingAdapter ? null : work(adapter);
    },
    requireEngineCapture,
    agentName: displayName,
    automationAuthor: (_workspaceId, automationId) => ({ name: automationId, collection: "Tasks" }),
    automationRunOnThisComputer,
    serverRuns,
    signedInAccount: () => session.account,
    notifyRenderer: notify,
    recordHeldFiles,
    namedAuthorLabels: () => ({ prepare: prepareNamed, named: () => "Someone you shared with" }),
    recordHistoryPersonName,
    prepareRecordHistoryPeople,
    retryOwnerLiveDelivery,
    retryCloudSync,
    retryFileObservation: retry
      ? (id) => {
          void retryFileObservation(id);
          return retry.read();
        }
      : retryFileObservation,
    assertWritableWorkspace: writable,
    syncStatusWithOwnedProjection: syncProjection,
    activity: { getStatus, hasAgentRun },
    workspaceAuthorities: authority,
    canonicalWorkspaceFor,
    requireEngineSessions: requireSessions,
    closeDispatchRunActivity: closeActivity,
    probeEngineStoreRefusal: probe,
    moveEngineStoreAside: move,
    openWorkspaceActivityUnderEngineStoreLock: reopen,
    engineYDocSessionIpc: ydoc,
  });
  registrations.registerCollections();
  registrations.registerHistory();
  registrations.registerStatusAndRepair();
  registrations.registerYDoc();
  const invoke = (
    channel: string,
    payload: unknown = { workspaceId: "workspace" },
    value = sender,
  ) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`unregistered: ${channel}`);
    return handler({ sender: value }, payload);
  };
  return {
    workspace,
    sender,
    physical,
    authority,
    renderers,
    sessions,
    ydoc,
    provider,
    openYDocSession,
    prepareNamed,
    adapter,
    capture,
    requireEngineCapture,
    getStatus,
    hasAgentRun,
    closeActivity,
    probe,
    move,
    reopen,
    notify,
    writable,
    requireWorkspace,
    displayName,
    syncProjection,
    canonicalWorkspaceFor,
    requireSessions,
    events,
    handlers,
    invoke,
    routed,
    retryOwnerLiveDelivery,
    retryCloudSync,
    retryFileObservation,
    automationRunOnThisComputer,
    relay,
    setMissingAdapter: () => {
      missingAdapter = true;
    },
    storeWorkspaces,
    readPolicy,
    identity,
    warmCredentialCache,
    readSyncHistory,
    historyCollections,
    /** The registry writes a new entry for this workspace, as every registry change does; null forgets it. */
    replaceEntry: (next: RegistryEntry | null) => {
      registry.entry = next;
    },
    sent,
    recordHistoryPersonName,
    prepareRecordHistoryPeople,
    recordHeldFiles,
    signIn: (account: string | null) => {
      session.account = account;
      session.generation += 1;
    },
    /** A credential load begins: no account is known until it reads the store. Resolves the load with its account. */
    loading: () => {
      const load = deferred<void>();
      session.account = null;
      session.generation += 1;
      session.loaded = load.promise;
      return (account: string) => {
        session.account = account;
        load.resolve();
      };
    },
  };
}

const channels = [
  CHANNELS.listCollections,
  CHANNELS.getCollection,
  CHANNELS.queryCollectionRecords,
  CHANNELS.getCollectionRecordHistory,
  CHANNELS.locateRecordHistoryRun,
  historyOperations.listHistory.channel,
  historyOperations.listVersionLastChanges.channel,
  CHANNELS.listEngineMoments,
  CHANNELS.readEngineMoment,
  CHANNELS.restoreEngineMomentFile,
  CHANNELS.getSyncStatus,
  captureRecoveryOperations.retryHeldCapture.channel,
  captureRecoveryOperations.getCaptureRecoveryStatus.channel,
  captureRecoveryOperations.clearCaptureRecovery.channel,
  captureRecoveryOperations.keepOutsideChange.channel,
  captureRecoveryOperations.retryHistoryCapture.channel,
  captureRecoveryOperations.retrySecretKey.channel,
  fileObservationOperations.retryFileObservation.channel,
  CHANNELS.retryFileRecovery,
  CHANNELS.retryOwnerLiveDelivery,
  CHANNELS.retryCloudSync,
  CHANNELS.rebuildEngineStore,
  engineYDocAdmissionOperations.waitForEngineYDocAdmission.channel,
  engineYDocSaveOperations.retryEngineYDocSave.channel,
  CHANNELS.engineYDocOpen,
  CHANNELS.engineYDocReadArtifactAsset,
  CHANNELS.engineYDocApplyUpdate,
  CHANNELS.engineYDocAcknowledgeLineageReplacement,
  CHANNELS.engineYDocClose,
  CHANNELS.engineYDocPrepareOwnerHandoff,
];

describe("workspace engine IPC registrations", () => {
  it("reads and persistently dismisses capture recovery only for this renderer's workspace", async () => {
    const h = await harness();
    const bridge = operationBridge(captureRecoveryOperations, async (channel, payload) =>
      h.invoke(channel, payload),
    );
    const recovery = {
      momentId: "recovery",
      versionId: "main",
      objectId: "object",
      path: "notes/a.md",
      captureMomentId: "capture",
      deleted: false,
    };
    h.adapter.watcherStatus.mockResolvedValue({
      running: true,
      degraded: false,
      terminal: false,
      phase: "ready",
      noAtomicPlacement: false,
      recoveryUnavailable: false,
      secretKeyChecked: true,
      deferredWrites: [],
      keptFiles: [],
      captureRecoveries: [recovery],
      mergeRemovals: [],
      heldFiles: [],
      outsideChanges: [],
      retainedCopies: { count: 0, bytes: 0 },
    });
    expect(await bridge.getCaptureRecoveryStatus({ workspaceId: "workspace" })).toEqual({
      captureRecoveries: [recovery],
      mergeRemovals: [],
    });
    expect(
      await bridge.clearCaptureRecovery({ workspaceId: "workspace", momentId: "recovery" }),
    ).toBeUndefined();
    expect(h.adapter.clearCaptureRecovery).toHaveBeenCalledWith("recovery");
    await expect(
      h.invoke(captureRecoveryOperations.clearCaptureRecovery.channel, {
        workspaceId: "other",
        momentId: "recovery",
      }),
    ).rejects.toThrow();
    expect(h.adapter.clearCaptureRecovery).toHaveBeenCalledTimes(1);
    h.setMissingAdapter();
    await expect(
      h.invoke(captureRecoveryOperations.getCaptureRecoveryStatus.channel),
    ).rejects.toThrow("not running");
  });
  it("refuses a sync retry for an open workspace this renderer does not show", async () => {
    const h = await harness();
    const foreign = { workspaceId: "other", reason: "person" };
    await expect(h.invoke(CHANNELS.retryCloudSync, foreign)).rejects.toThrow(
      "This workspace is no longer active.",
    );
    expect(h.retryCloudSync).not.toHaveBeenCalled();
  });
  it("registers the four groups in order and rejects untrusted callers before parsing", async () => {
    const h = await harness();
    expect([...h.handlers.keys()]).toEqual(channels);
    for (const channel of channels) {
      await expect(
        Promise.resolve().then(() => h.invoke(channel, null, new Sender(-1))),
      ).rejects.toThrow("untrusted");
    }
    expect(h.routed).toEqual([]);
    expect(h.requireEngineCapture).not.toHaveBeenCalled();
    expect(h.requireWorkspace).not.toHaveBeenCalled();
    expect(h.openYDocSession).not.toHaveBeenCalled();
  });

  it("rejects malformed payloads before engine work", async () => {
    const h = await harness();
    for (const channel of channels) {
      await expect(Promise.resolve().then(() => h.invoke(channel, null))).rejects.toThrow();
    }
    expect(h.routed).toEqual([]);
    expect(h.requireEngineCapture).not.toHaveBeenCalled();
    expect(h.requireWorkspace).not.toHaveBeenCalled();
    expect(h.openYDocSession).not.toHaveBeenCalled();
  });

  it("lists and reads an ended Edit share's retained schema and records within its saved selector", async () => {
    const h = await harness();
    h.workspace.shareView = {
      shareId: "share",
      granterEmail: null,
      genericChatWritable: false,
      ended: true,
      grantedSelector: { paths: ["data"], versionId: null, access: "edit" },
    };
    const collection = { path: "data", objectId: "schema", status: "valid" as const, reasons: [] };
    h.adapter.listCollections.mockResolvedValue({
      collections: [collection, { ...collection, path: "private" }],
    });
    h.adapter.getCollection.mockResolvedValue({
      ...collection,
      schema: { name: "Retained", description: null, fields: [], views: [] },
      recordCount: 1,
    });
    const record = { id: "retained", path: "data/a.md", conflicted: false, values: [] };
    h.adapter.queryCollectionRecords.mockResolvedValue({
      collection,
      records: [record, { ...record, id: "outside", path: "private/a.md" }],
      groups: null,
      nextCursor: null,
    });
    await expect(h.invoke(CHANNELS.listCollections)).resolves.toEqual({
      collections: [collection],
      unclaimedDatasetFolders: [],
    });
    await expect(
      h.invoke(CHANNELS.getCollection, { workspaceId: "workspace", collectionPath: "data" }),
    ).resolves.toMatchObject({ schema: { name: "Retained" }, recordCount: 1 });
    await expect(
      h.invoke(CHANNELS.queryCollectionRecords, {
        workspaceId: "workspace",
        collectionPath: "data",
      }),
    ).resolves.toMatchObject({ records: [record] });
    for (const channel of [CHANNELS.getCollection, CHANNELS.queryCollectionRecords]) {
      await expect(
        h.invoke(channel, { workspaceId: "workspace", collectionPath: "private" }),
      ).rejects.toThrow("outside");
    }
    expect(h.routed).toEqual(
      Array.from({ length: 3 }, () => expect.objectContaining({ shareMount: true })),
    );
    expect(h.requireEngineCapture).not.toHaveBeenCalled();
  });

  it("places no run for a workspace this renderer does not show", async () => {
    const h = await harness();
    await expect(
      h.invoke(CHANNELS.locateRecordHistoryRun, {
        workspaceId: "other",
        automationId: "collection:tasks-id#stamp",
        claimId: "claim-server",
      }),
    ).rejects.toThrow("window changed workspaces");
    expect(h.automationRunOnThisComputer).not.toHaveBeenCalled();
    expect(h.relay).not.toHaveBeenCalled();
  });

  it("rejects a collection result after the renderer changes attachment", async () => {
    const h = await harness();
    const reached = deferred<void>();
    const release = deferred<{ collections: [] }>();
    h.adapter.listCollections.mockImplementation(async () => {
      reached.resolve();
      return release.promise;
    });
    const result = h.invoke(CHANNELS.listCollections);
    try {
      await reached.promise;
      await h.renderers.open(
        h.sender,
        { workspaceId: "other", attachmentId: Symbol("other") },
        "document-1",
      );
    } finally {
      release.resolve({ collections: [] });
    }
    await expect(result).rejects.toThrow("window changed workspaces");
  });

  it("reads a shared view's imported history from its registered share mount without a capture", async () => {
    const summary = {
      id: "shared",
      versionId: "main",
      path: "notes/a.md",
      recordedAtMs: 1,
      operation: "write" as const,
      metadata: { origin: "local-file" },
      momentOrder: 1,
      authors: [
        { kind: "agent" as const, agentId: "trip-agent-hosted", onBehalfOf: "owner-person" },
      ],
    };
    const listHistoryPage = vi.fn(async () => ({
      activeVersion: { id: "main" },
      ...historyPageFields,
      moments: [summary],
      nextCursor: null,
      latestMomentOrder: 1,
      protectedMoments: [],
    }));
    const getMoment = vi.fn(async ({ momentId }: { workspaceId: string; momentId: string }) =>
      momentId !== "shared"
        ? null
        : {
            ...summary,
            workspaceId: "workspace",
            objectId: "object",
            payload: {
              before: null,
              after: {
                path: "notes/a.md",
                contentKind: "text",
                sha256: "a".repeat(64),
                byteLength: 4,
                text: "body",
              },
            },
          },
    );
    const h = await harness({ listHistoryPage, getMoment } as unknown as SharedHistoryStore);
    h.readPolicy.mockRejectedValue(new Error("Receiver policy must not gate imported history."));
    h.requireEngineCapture.mockRejectedValue(
      new Error("dohc could not start History for this workspace."),
    );
    await expect(
      h.invoke(CHANNELS.listEngineMoments, {
        workspaceId: "workspace",
        objectId: "object",
        limit: 5,
      }),
    ).resolves.toMatchObject({
      moments: [{ id: "shared", agentAuthorName: "trip-agent-hosted" }],
    });
    expect(listHistoryPage).toHaveBeenCalledWith({
      workspaceId: "workspace",
      objectId: "object",
      limit: 5,
    });
    // The store opens the renderer's own attachment as a share mount; the payload names only the workspace.
    expect(h.storeWorkspaces).toEqual([
      expect.objectContaining({
        workspaceId: "workspace",
        shareMount: true,
        attachmentId: h.physical.attachmentId,
      }),
    ]);
    await expect(
      h.invoke(CHANNELS.readEngineMoment, { workspaceId: "workspace", momentId: "shared" }),
    ).resolves.toMatchObject({
      moment: { id: "shared", agentAuthorName: "trip-agent-hosted", afterText: "body" },
    });
    await expect(
      h.invoke(CHANNELS.readEngineMoment, { workspaceId: "workspace", momentId: "hidden-moment" }),
    ).resolves.toEqual({ moment: null });
    expect(h.readPolicy).not.toHaveBeenCalled();
    // Restore still needs a capture, which a shared view never has.
    await expect(
      h.invoke(CHANNELS.restoreEngineMomentFile, { workspaceId: "workspace", momentId: "shared" }),
    ).rejects.toThrow("History");
    expect(h.requireEngineCapture).toHaveBeenCalledOnce();
    expect(h.capture.restoreFileToBeforeMoment).not.toHaveBeenCalled();
    await h.renderers.open(
      h.sender,
      { workspaceId: "other", attachmentId: Symbol("other") },
      "document-1",
    );
    await expect(h.invoke(CHANNELS.listEngineMoments)).rejects.toThrow();
    expect(listHistoryPage).toHaveBeenCalledOnce();
  });

  it("propagates missing capture admission before all history work", async () => {
    const h = await harness();
    h.requireEngineCapture.mockRejectedValue(new Error("capture unavailable"));
    for (const channel of [
      CHANNELS.listEngineMoments,
      CHANNELS.readEngineMoment,
      CHANNELS.restoreEngineMomentFile,
    ]) {
      await expect(
        h.invoke(channel, {
          workspaceId: "workspace",
          ...(channel === CHANNELS.listEngineMoments ? {} : { momentId: "moment" }),
        }),
      ).rejects.toThrow("capture unavailable");
    }
    expect(h.capture.listMoments).not.toHaveBeenCalled();
    expect(h.capture.readMoment).not.toHaveBeenCalled();
    expect(h.capture.restoreFileToBeforeMoment).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("restores as the person signed in here, never one the renderer names, and History names them", async () => {
    const h = await harness();
    h.capture.readMoment.mockResolvedValue(historyDetail());
    await h.invoke(CHANNELS.restoreEngineMomentFile, {
      workspaceId: "workspace",
      momentId: "moment",
      author: { kind: "human", humanId: "mallory" },
    });
    expect(h.capture.restoreFileToBeforeMoment).toHaveBeenCalledWith("moment", {
      kind: "human",
      humanId: "person-local",
    });

    const restore = (id: string, humanId: string) => ({
      id,
      versionId: "main",
      path: "notes/a.md",
      recordedAtMs: 1,
      operation: "write" as const,
      metadata: { origin: "restore" as const },
      protected: false as const,
      momentOrder: 0,
      authors: [{ kind: "human" as const, humanId }],
    });
    h.capture.listMoments.mockResolvedValue({
      moments: [restore("mine", "person-local"), restore("earlier-account", "person-before")],
      nextCursor: null,
      latestMomentOrder: 1,
      activeVersionId: "main",
      ...historyPageFields,
    });
    const listed = (await h.invoke(CHANNELS.listEngineMoments)) as {
      moments: EngineMomentRecord[];
    };
    expect(listed.moments.map((moment) => moment.personAuthorName)).toEqual(["Ice", undefined]);
    expect(listed.moments.map(engineMomentSourceLabel)).toEqual(["Ice", "Restore"]);
  });
});

describe("registered engine-store repair", () => {
  it("resolves the canonical workspace and sessions only after the engine-store lane opens", async () => {
    const h = await harness();
    const entered = deferred();
    const release = deferred();
    const occupied = h.authority.withAuthority("workspace", (lease) =>
      runInWorkspaceAuthorityLane(lease, "engine-store", async () => {
        entered.resolve();
        await release.promise;
      }),
    );
    await entered.promise;
    const repair = h.invoke(CHANNELS.rebuildEngineStore);
    expect(h.writable).toHaveBeenCalledWith(h.physical);
    expect(h.canonicalWorkspaceFor).not.toHaveBeenCalled();
    expect(h.requireSessions).not.toHaveBeenCalled();
    release.resolve();
    await occupied;
    await expect(repair).resolves.toEqual({ outcome: "moved" });
    expect(h.closeActivity).toHaveBeenCalledWith(h.physical, { notifyRenderer: false });
    expect(h.probe).toHaveBeenCalledWith(h.physical, h.sessions);
    expect(h.move).toHaveBeenCalledWith("C:/canonical");
    expect(h.hasAgentRun).toHaveBeenCalledWith("workspace", "C:/canonical");
    expect(h.events).toEqual(["close", "probe", "move", "reopen", "recovery-settled", "notify"]);
  });

  it("rejects read-only, healthy, and active-agent requests before closing activity", async () => {
    const h = await harness();
    h.writable.mockImplementationOnce(() => {
      throw new Error("read-only");
    });
    await expect(h.invoke(CHANNELS.rebuildEngineStore)).rejects.toThrow("read-only");
    expect(h.canonicalWorkspaceFor).not.toHaveBeenCalled();
    h.getStatus.mockReturnValueOnce(healthy);
    await expect(h.invoke(CHANNELS.rebuildEngineStore)).rejects.toMatchObject({
      reason: "not-refused",
    });
    h.getStatus.mockReturnValueOnce({ ...refused, engineStoreRefused: "migration-failed" });
    await expect(h.invoke(CHANNELS.rebuildEngineStore)).rejects.toMatchObject({
      reason: "not-refused",
    });
    h.hasAgentRun.mockReturnValue(true);
    await expect(h.invoke(CHANNELS.rebuildEngineStore)).rejects.toMatchObject({
      reason: "agent-run-active",
    });
    expect(h.closeActivity).not.toHaveBeenCalled();
    expect(h.move).not.toHaveBeenCalled();
  });
});

describe("registered engine Y.Doc ownership", () => {
  it("uses the same document owner for IPC, file mutation, artifact reads, lineage and close", async () => {
    const h = await harness();
    await expect(h.invoke(CHANNELS.engineYDocOpen, openPayload)).resolves.toMatchObject({
      available: true,
      lineageGeneration: 1,
    });
    await expect(
      h.ydoc
        .fileMutationPort()
        .withDocumentUnowned(h.physical.attachmentId, openPayload.path, async () => true),
    ).rejects.toThrow("engine owns this live document");
    const update = new Uint8Array([1]);
    expect(
      h.invoke(CHANNELS.engineYDocApplyUpdate, {
        sessionId: openPayload.sessionId,
        update,
        lineageGeneration: 1,
        requestId: "11111111-1111-4111-8111-111111111111",
        seq: 1,
      }),
    ).toEqual({ accepted: true });
    expect(h.provider.applyLocalUpdate).toHaveBeenCalledWith(update, expect.any(Function), {
      idempotencyKey: "11111111-1111-4111-8111-111111111111",
      actorOriginId: "person-local",
      attribution: { actorKind: "human", onBehalfOf: "person-local", depth: 0 },
    });
    await expect(
      h.invoke(CHANNELS.engineYDocReadArtifactAsset, {
        sessionId: openPayload.sessionId,
        descriptor,
      }),
    ).resolves.toEqual({ descriptor, bytes: new Uint8Array([1, 2, 3]) });
    h.openYDocSession.mock.calls[0]![0].onLineageReplaced?.(new Uint8Array([9]), []);
    expect(
      h.invoke(CHANNELS.engineYDocAcknowledgeLineageReplacement, {
        sessionId: openPayload.sessionId,
        lineageGeneration: 2,
      }),
    ).toEqual({ accepted: true, updates: [] });
    await expect(
      h.invoke(CHANNELS.engineYDocClose, { sessionId: openPayload.sessionId }),
    ).resolves.toBeUndefined();
    expect(h.provider.close).toHaveBeenCalledOnce();
    await expect(
      h.ydoc
        .fileMutationPort()
        .withDocumentUnowned(h.physical.attachmentId, openPayload.path, async () => true),
    ).resolves.toBe(true);
    h.provider.doc.destroy();
  });

  it("rejects artifact access from another sender object with the same numeric id", async () => {
    const h = await harness();
    await h.invoke(CHANNELS.engineYDocOpen, openPayload);
    await expect(
      h.invoke(
        CHANNELS.engineYDocReadArtifactAsset,
        { sessionId: openPayload.sessionId, descriptor },
        new Sender(h.sender.id),
      ),
    ).rejects.toThrow("no longer available");
    expect(h.provider.readArtifactAsset).not.toHaveBeenCalled();
    await h.invoke(CHANNELS.engineYDocClose, { sessionId: openPayload.sessionId });
    h.provider.doc.destroy();
  });
});

const policyRoots: string[] = [];
afterEach(async () => {
  await Promise.all(
    policyRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
async function policyWorkspace() {
  const path = await mkdtemp(join(tmpdir(), "dohc-history-policy-"));
  policyRoots.push(path);
  await mkdir(join(path, ".dohc"));
  return path;
}
function historyDetail(path = "notes/a.md", beforePath: string | null = null, afterPath = path) {
  return {
    protected: false as const,
    moment: {
      id: "moment",
      workspaceId: "workspace",
      versionId: "main",
      objectId: "object",
      path,
      recordedAtMs: 1,
      operation: beforePath && beforePath !== path ? ("rename" as const) : ("write" as const),
      metadata: { origin: "local-file" as const, summary: "Saved latest edits" },
      payload: {
        before: beforePath
          ? {
              path: beforePath,
              contentKind: "text" as const,
              sha256: "b".repeat(64),
              byteLength: 3,
              text: "old",
            }
          : null,
        after: {
          path: afterPath,
          contentKind: "text" as const,
          sha256: "a".repeat(64),
          byteLength: 4,
          text: "body",
        },
      },
    },
  };
}
function historyPage(path = "notes/a.md") {
  return {
    moments: [{ ...historyDetail(path).moment, protected: false, momentOrder: 10 }],
    nextCursor: historyCursor(8),
    latestMomentOrder: 10,
    activeVersionId: "main",
    ...historyPageFields,
  };
}

describe("owner History path policy", () => {
  it("keeps protected activity, its metadata-only detail and its reverse path", async () => {
    const h = await harness();
    const protectedMoment = {
      id: "secret",
      workspaceId: "workspace",
      versionId: "main",
      path: ".env",
      recordedAtMs: 1,
      momentOrder: 10,
      protected: true as const,
      operation: "write" as const,
      metadata: { origin: "local-file" as const },
    };
    h.capture.listMoments.mockResolvedValue({
      ...historyPage(),
      moments: [{ ...protectedMoment, protected: true, momentOrder: 10 }],
    });
    h.capture.readMoment.mockResolvedValue({ protected: true, moment: protectedMoment });
    await expect(h.invoke(CHANNELS.listEngineMoments)).resolves.toMatchObject({
      moments: [{ id: "secret", protected: true }],
    });
    await expect(
      h.invoke(CHANNELS.readEngineMoment, { workspaceId: "workspace", momentId: "secret" }),
    ).resolves.toMatchObject({ moment: { protected: true, beforeText: null, afterText: null } });
    await h.invoke(CHANNELS.restoreEngineMomentFile, {
      workspaceId: "workspace",
      momentId: "secret",
    });
    expect(h.capture.restoreFileToBeforeMoment).toHaveBeenCalledWith("secret", {
      kind: "human",
      humanId: "person-local",
    });
  });

  it("fails closed with typed policy state for malformed files.toml, including protected activity", async () => {
    const path = await policyWorkspace();
    await writeFile(join(path, ".dohc", "files.toml"), "[[rules] invalid");
    const h = await harness(undefined, path);
    const protectedMoment = {
      id: "secret",
      workspaceId: "workspace",
      versionId: "main",
      path: ".env",
      recordedAtMs: 1,
      momentOrder: 10,
      protected: true as const,
      operation: "write" as const,
      metadata: { origin: "local-file" as const },
    };
    h.capture.listMoments.mockResolvedValue({
      ...historyPage(),
      moments: [...historyPage().moments, protectedMoment],
    });
    h.capture.readMoment.mockResolvedValue({ protected: true, moment: protectedMoment });
    const blocked = {
      status: "policy-unreadable",
      unreadable: [".dohc/files.toml"],
      policyErrors: expect.arrayContaining([expect.stringContaining("files.toml")]),
    };
    await expect(h.invoke(CHANNELS.listEngineMoments)).resolves.toEqual(blocked);
    await expect(
      h.invoke(CHANNELS.readEngineMoment, { workspaceId: "workspace", momentId: "moment" }),
    ).resolves.toEqual({ ...blocked, moment: null });
    expect(h.capture.listMoments).not.toHaveBeenCalled();
    expect(h.capture.readMoment).not.toHaveBeenCalled();
    expect(h.capture.restoreFileToBeforeMoment).not.toHaveBeenCalled();
  });

  it("refuses unknown restore ids without writing or notifying", async () => {
    const h = await harness();
    h.capture.restoreFileToBeforeMoment.mockRejectedValue(
      new Error("This history moment is no longer available."),
    );
    await expect(
      h.invoke(CHANNELS.restoreEngineMomentFile, { workspaceId: "workspace", momentId: "unknown" }),
    ).rejects.toThrow("This history moment is no longer available.");
    expect(h.capture.restoreFileToBeforeMoment).toHaveBeenCalledWith("unknown", {
      kind: "human",
      humanId: "person-local",
    });
    expect(h.capture.readMoment).not.toHaveBeenCalled();
    expect(h.readPolicy).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });
});

describe("merged History IPC", () => {
  it("rejects a reply after this renderer changes workspace", async () => {
    const h = await harness(),
      reached = deferred<void>(),
      reply = deferred<Awaited<ReturnType<WorkspaceEngineCapture["listMoments"]>>>();
    h.capture.listMoments.mockImplementation(async () => {
      reached.resolve();
      return reply.promise;
    });
    const result = Promise.resolve(h.invoke(historyOperations.listHistory.channel));
    const rejected = expect(result).rejects.toThrow("window changed workspaces");
    await reached.promise;
    await h.renderers.open(
      h.sender,
      { workspaceId: "other", attachmentId: Symbol("other") },
      "document-1",
    );
    reply.resolve({ ...historyPage(), nextCursor: null });
    await rejected;
  });

  it("fails closed before reading either source when policy is unreadable", async () => {
    const h = await harness();
    h.readPolicy.mockResolvedValue({
      filesPolicy: null,
      visibilityPolicy: null,
      errors: ["Invalid policy"],
      unreadable: [".dohc/files.toml"],
    });
    await expect(h.invoke(historyOperations.listHistory.channel)).resolves.toMatchObject({
      status: "policy-unreadable",
    });
    expect(h.capture.listMoments).not.toHaveBeenCalled();
    expect(h.historyCollections).not.toHaveBeenCalled();
  });

  it("reads imported share scope without owner capture, policy, or Collection access", async () => {
    const listHistoryPage = vi.fn(async () => ({
      activeVersion: { id: "main" },
      ...historyPageFields,
      moments: historyPage().moments,
      nextCursor: null,
      latestMomentOrder: 10,
      protectedMoments: [],
    }));
    const h = await harness({
      listHistoryPage,
      getMoment: vi.fn(async () => null),
    } as unknown as SharedHistoryStore);
    await expect(
      h.invoke(historyOperations.listHistory.channel, {
        workspaceId: "workspace",
        object: { kind: "file", objectId: "object" },
      }),
    ).resolves.toMatchObject({ status: "ready", entries: [{ kind: "file" }] });
    expect(listHistoryPage).toHaveBeenCalledWith({
      workspaceId: "workspace",
      objectId: "object",
      limit: 50,
    });
    expect(h.requireEngineCapture).not.toHaveBeenCalled();
    expect(h.readPolicy).not.toHaveBeenCalled();
    expect(h.historyCollections).not.toHaveBeenCalled();
  });
});

it("scopes listEngineMoments and listHistory by pathPrefix, enforces policy and mount refusals, and skips Collections", async () => {
  const h = await harness();
  const basePage = {
    moments: [
      {
        id: "m-ok",
        versionId: "main",
        objectId: "obj-1",
        path: "apps/island/index.html",
        recordedAtMs: 200,
        operation: "write" as const,
        metadata: { origin: "api" as const },
        momentOrder: 2,
        protected: false,
      },
      {
        id: "m-hidden-before",
        versionId: "main",
        objectId: "obj-2",
        path: "apps/island/moved.md",
        beforePath: "private/secret.md",
        recordedAtMs: 150,
        operation: "rename" as const,
        metadata: { origin: "api" as const },
        momentOrder: 1,
        protected: false,
      },
    ],
    startCursor: {
      format: 1 as const,
      engineUuid: "test",
      workspaceId: "workspace",
      versionId: "main",
      objectId: null,
      operationId: null,
      pathPrefix: "apps/island",
      textFence: 2,
      protectedFence: -1,
      markerFence: -1,
      text: null,
      protected: null,
      marker: null,
    },
    nextCursor: null,
    versionMarkers: [],
    latestMomentOrder: 2,
    activeVersionId: "main",
  };
  h.capture.listMoments.mockResolvedValue(basePage);
  h.readPolicy.mockResolvedValue({
    filesPolicy: [{ path: "private/**", tracked: false }],
    visibilityPolicy: null,
    errors: [],
    unreadable: [],
  });

  // listEngineMoments forwards pathPrefix and filters moments whose beforePath is excluded.
  const momentsResult = (await h.invoke(CHANNELS.listEngineMoments, {
    workspaceId: "workspace",
    pathPrefix: "apps/island",
    limit: 10,
  })) as { moments: Array<{ id: string }> };
  expect(h.capture.listMoments).toHaveBeenCalledWith({ pathPrefix: "apps/island", limit: 10 });
  expect(momentsResult.moments.map((m) => m.id)).toEqual(["m-ok"]);

  // listHistory forwards pathPrefix, skips Collections, and filters hidden beforePath.
  const timelineResult = (await h.invoke(historyOperations.listHistory.channel, {
    workspaceId: "workspace",
    pathPrefix: "apps/island",
  })) as { status: string; entries: Array<{ kind: string; moment?: { id: string } }> };
  expect(timelineResult.status).toBe("ready");
  expect(timelineResult.entries.map((e) => e.moment?.id)).toEqual(["m-ok"]);
  expect(h.historyCollections).not.toHaveBeenCalled();

  // Owner workspace refuses mounted shared-with-me/ prefixes.
  await expect(
    h.invoke(CHANNELS.listEngineMoments, {
      workspaceId: "workspace",
      pathPrefix: "shared-with-me/team",
      limit: 10,
    }),
  ).rejects.toThrow("shared-with-me/");
  await expect(
    h.invoke(historyOperations.listHistory.channel, {
      workspaceId: "workspace",
      pathPrefix: "shared-with-me/team",
    }),
  ).rejects.toThrow("shared-with-me/");

  // Excluded subtree short-circuits after a single engine call instead of scanning 40 pages.
  h.capture.listMoments.mockClear();
  h.capture.listMoments.mockResolvedValue({
    ...basePage,
    moments: [
      {
        id: "m-private",
        versionId: "main",
        path: "private/sub/secret.md",
        recordedAtMs: 250,
        momentOrder: 3,
        operation: "write" as const,
        metadata: { origin: "api" as const },
        protected: false,
      },
    ],
    startCursor: { ...basePage.startCursor, pathPrefix: "private/sub" },
    nextCursor: { ...basePage.startCursor, pathPrefix: "private/sub" },
  });
  const excluded = (await h.invoke(CHANNELS.listEngineMoments, {
    workspaceId: "workspace",
    pathPrefix: "private/sub",
    limit: 1,
  })) as { moments: unknown[]; nextCursor: unknown };
  expect(excluded.moments).toEqual([]);
  expect(excluded.nextCursor).toBeNull();
  expect(h.capture.listMoments).toHaveBeenCalledTimes(1);

  // Protected rows (.env) under an excluded subtree are still preserved.
  h.capture.listMoments.mockClear();
  h.capture.listMoments.mockResolvedValue({
    ...basePage,
    moments: [
      {
        id: "m-private-env",
        versionId: "main",
        path: "private/sub/.env",
        recordedAtMs: 260,
        momentOrder: 4,
        operation: "write" as const,
        metadata: { origin: "api" as const },
        protected: true,
      },
    ],
    startCursor: { ...basePage.startCursor, pathPrefix: "private/sub" },
    nextCursor: null,
  });
  const excludedProtected = (await h.invoke(CHANNELS.listEngineMoments, {
    workspaceId: "workspace",
    pathPrefix: "private/sub",
    limit: 1,
  })) as { moments: Array<{ id: string }>; nextCursor: unknown };
  expect(excludedProtected.moments.map((m) => m.id)).toEqual(["m-private-env"]);
});
