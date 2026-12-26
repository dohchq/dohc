import { emptyRendererRetirement } from "../testing/emptyRendererRetirement";
import { createTestScratch } from "../workspaces/testTemp";
import type { TimelineReads } from "../workspaces/historyTimeline";
import { historyCursor, historyPageFields } from "../testing/historyPageFixture";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readWorkspaceEnginePolicy,
  type WorkspaceEnginePolicySnapshot,
} from "../workspaces/workspaceEnginePolicyFile";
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
  engineYDocImageOperations,
  engineYDocSaveOperations,
} from "./bridgeContract";
import { engineMomentSourceLabel } from "../renderer/workbench/EngineHistory";
import {
  createWorkspaceAuthorityOwner,
  type WorkspaceAuthorityLease,
} from "../workspaces/workspaceAuthorityOwner";
import { RendererWorkspaceSessionOwner } from "../window/rendererWorkspaceSessionOwner";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";
import { createReceivedShareEngineAccess } from "../workspaces/receivedShareEngineAccess";
import {
  createEngineYDocSessionIpc,
  type EngineYDocIpcSender,
} from "../workspaces/engineYDocSessionIpc";
import type {
  WorkspaceEngineCapture,
  probeEngineStoreRefusal,
} from "../workspaces/workspaceEngineCapture";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { SyncHistory } from "../workspaces/syncHistory";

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

async function harness(policyRoot?: string) {
  const workspace: RegistryEntry = {
    workspaceId: "workspace",
    rootPath: policyRoot ?? "C:/alias",
    kind: "personal",
    mode: "local-first",
  };
  const other: RegistryEntry = {
    workspaceId: "other",
    rootPath: "C:/other",
    kind: "personal",
    mode: "local-first",
  };
  const sender = new Sender(7);
  const authority = createWorkspaceAuthorityOwner({
    findWorkspace: (id) =>
      id === workspace.workspaceId ? workspace : id === other.workspaceId ? other : null,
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
    retirement: emptyRendererRetirement,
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
  const sessions = new EngineWorkspaceSessions({
    currentClient: () => {
      throw new Error("daemon boundary");
    },
  });
  const receivedShareEngine = createReceivedShareEngineAccess({
    sessions: () => sessions,
    relayClient: () => {
      throw new Error("unused relay");
    },
    createStores: () => {
      throw new Error("unexpected shared store");
    },
  });
  const openYDocSession = vi.fn<WorkspaceEngineCapture["openYDocSession"]>();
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
        return { restored: "text", restoredMomentId: "restored", path: "notes/a.md" };
      },
    ),
  };
  const requireEngineCapture = vi.fn(async (_id: string, _feature: "History") => ({
    capture,
  }));
  const getStatus = vi.fn<(_id: string) => SyncStatusResult>(() => refused);
  const hasAgentRun = vi.fn((_id: string, _root: string) => false);
  const closeActivity = vi.fn(async () => undefined);
  const probe = vi.fn<typeof probeEngineStoreRefusal>(async () => {
    return "foreign-database" as const;
  });
  const move = vi.fn(async (_root: string) => {
    return "moved" as const;
  });
  const reopen = vi.fn(
    async (_workspace: RegistryEntry, options: { afterReopenRecoverySettled: () => void }) => {
      options.afterReopenRecoverySettled();
      getStatus.mockReturnValue(healthy);
      return healthy;
    },
  );
  const notify = vi.fn();
  const writable = vi.fn((_workspace: RegistryEntry) => undefined);
  const displayName = vi.fn((agentId: string): string | undefined =>
    agentId === "agent" ? "You" : undefined,
  );
  const syncProjection = vi.fn(
    async (_workspace: RegistryEntry, status: SyncStatusResult) => status,
  );
  const handlers = new Map<string, (event: { sender: Sender }, payload: unknown) => unknown>();
  const routed: unknown[] = [];
  const requireSessions = vi.fn(() => sessions);
  const retryOwnerLiveDelivery = vi.fn();
  const retryFileObservation = vi.fn(async (_workspaceId: string) => undefined);
  const retryCloudSync = vi.fn(
    async (_workspaceId: string, _reason: "person" | "reconnect") => undefined,
  );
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
    currentCredentials: () => null,
    localPerson: async () => ({ kind: "human", humanId: "person-local" }),
    registerHandler: (channel, handler) => {
      handlers.set(channel, handler);
    },
    assertTrustedSender: (event: { sender: Sender }) => {
      if (event.sender.id === -1) throw new Error("untrusted");
    },
    withRendererWorkspaceOperation,
    receivedShareEngine,
    withEngineAdapter: async (workspace) => {
      routed.push(workspace);
      return null;
    },
    requireEngineCapture,
    agentName: displayName,
    automationAuthor: (_workspaceId, automationId) => ({ name: automationId, collection: "Tasks" }),
    notifyRenderer: notify,
    recordHeldFiles,
    namedAuthorLabels: () => ({ prepare: prepareNamed, named: () => "Someone you shared with" }),
    recordHistoryPersonName,
    prepareRecordHistoryPeople,
    retryOwnerLiveDelivery,
    retryCloudSync,
    retryFileObservation,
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
    openYDocSession,
    capture,
    requireEngineCapture,
    getStatus,
    closeActivity,
    probe,
    move,
    reopen,
    notify,
    writable,
    syncProjection,
    canonicalWorkspaceFor,
    requireSessions,
    invoke,
    routed,
  };
}

const channels = [
  CHANNELS.listCollections,
  CHANNELS.getCollection,
  CHANNELS.queryCollectionRecords,
  historyOperations.listHistory.channel,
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
  engineYDocImageOperations.addEngineYDocImage.channel,
  CHANNELS.engineYDocOpen,
  CHANNELS.engineYDocReadArtifactAsset,
  CHANNELS.engineYDocApplyUpdate,
  CHANNELS.engineYDocAcknowledgeLineageReplacement,
  CHANNELS.engineYDocClose,
  CHANNELS.engineYDocPrepareOwnerHandoff,
];

describe("workspace engine IPC registrations", () => {
  it("rejects untrusted callers before parsing", async () => {
    const h = await harness();
    for (const channel of channels) {
      await expect(
        Promise.resolve().then(() => h.invoke(channel, null, new Sender(-1))),
      ).rejects.toThrow("untrusted");
    }
    expect(h.routed).toEqual([]);
    expect(h.requireEngineCapture).not.toHaveBeenCalled();
    expect(h.openYDocSession).not.toHaveBeenCalled();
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
    expect(listed).not.toHaveProperty("startCursor");
    expect(listed).not.toHaveProperty("versionMarkers");
    expect(listed.moments.map((moment) => moment.personAuthorName)).toEqual(["Ice", undefined]);
    expect(listed.moments.map(engineMomentSourceLabel)).toEqual(["Ice", "Restore"]);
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
  it("fails closed with typed policy state for malformed files.toml, including protected activity", async () => {
    const path = await policyWorkspace();
    await writeFile(join(path, ".dohc", "files.toml"), "[[rules] invalid");
    const h = await harness(path);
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
});
