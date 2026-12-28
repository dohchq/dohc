import { SYNCED as status } from "../testing/syncStatus";
import { ownActorPresentation } from "../workspaces/actorPresentation";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { resolve } from "node:path";
import { mkdir, readdir, symlink } from "node:fs/promises";
import { createTestScratch } from "../workspaces/testTemp";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { CHANNELS } from "./channels";
import { workspaceSyncPauseStatus } from "@dohc/workspace-contracts/workspace-sync";
import { syncPauseFor } from "../workspaces/syncPauseFor";
import { createWorkspaceSyncStop } from "../workspaces/stopWorkspaceSync";
import { DRIVE_SERVER_ORIGIN, SIGN_IN_UNFINISHED } from "../workspaces/cloudConfiguration";
import { registerCloudIpcHandlers } from "./cloudIpc";
import { usageEventFor } from "../telemetry/telemetry";
import { workspaceSyncOperations } from "./bridgeContract";
import { createWorkspaceRootApproval } from "./workspaceRegistryIpc";
import { CredentialSessionCache } from "../workspaces/credentialSessionCache";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import type { CloudLogin } from "../workspaces/cloudLogin";
import type { EngineRelayWorkspaceClient } from "../workspaces/engineRelayClient";
import type { RegistryEntry } from "../workspaces/registryStore";
import { createJoinedWorkspaceRunner } from "../workspaces/createJoinedWorkspace";
import {
  createWorkspaceAuthorityOwner,
  type PhysicalWorkspace,
} from "../workspaces/workspaceAuthorityOwner";
import {
  createRendererWorkspaceOperationRunner,
  type ExactRendererWorkspaceOperation,
} from "../window/rendererWorkspaceOperation";
import { workspaceWriteRefusal } from "../workspaces/shareWriteGate";
import { chatShareSessionKey } from "../mainChatIpcHandlers";
import { machineRoots } from "../workspaces/machineRoots";
import { buildSyncCode } from "../workspaces/syncCode";
import { deferred } from "../testing/deferred";
import { RelayWorkspaceUnavailableError } from "@dohc/workspace-contracts/relay";
import { wrapWorkspaceDataKey } from "@dohc/security-contract/secret-key-envelope";
import { randomBytes } from "node:crypto";

const credentials: CloudCredentials = {
  serverUrl: "https://account.example.test",
  relayUrl: "https://relay.example.test",
  token: "token",
  userId: "member",
  email: "member@example.test",
};

it("says whose work the windows show, and that signing out leaves them nobody's", async () => {
  const h = await harness();
  await expect(h.invoke(CHANNELS.cloudStatus, {})).resolves.toMatchObject({
    account: { account: "ana", expired: false },
  });
  await h.invoke(CHANNELS.cloudLogout, undefined);
  expect(h.steps[0]).toBe("sign out");
});

it("binds workspace cloud status before reading workspace secrets", async () => {
  const h = await harness();
  h.registry.set("other", {
    ...h.workspace,
    workspaceId: "other",
    rootPath: `${h.workspace.rootPath}-other`,
  });
  await expect(h.invoke(CHANNELS.cloudStatus, { workspaceId: "existing" })).resolves.toMatchObject({
    connected: true,
  });
  h.readSecrets.mockClear();
  await expect(h.invoke(CHANNELS.cloudStatus, { workspaceId: "other" })).rejects.toThrow(
    "no longer active",
  );
  expect(h.readSecrets).not.toHaveBeenCalled();
  await expect(h.invoke(CHANNELS.cloudStatus, {})).resolves.toMatchObject({ connected: true });
});

async function harness() {
  const steps: string[] = [];
  const home = resolve("/cloud-ipc-home").replace(/\\/g, "/");
  const rootPath = `${home}/joined`;
  const roots = createWorkspaceRootApproval(() => home);
  roots.approveRoot(rootPath);
  const workspace: RegistryEntry = {
    workspaceId: "existing",
    rootPath: `${home}/existing`,
    kind: "personal",
    mode: "local-first",
  };
  const registry = new Map([[workspace.workspaceId, workspace]]);
  const disposed = vi.fn();
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: (id: string) => registry.get(id) ?? null,
    canonicalizeRoot: (root: string) => root,
    createState: () => ({}),
    disposeState: disposed,
  });
  const attachmentId = await authorities.withOperation(
    "existing",
    (operation) => operation.workspace.attachmentId,
  );
  let rendererCurrent = true;
  const session = {
    workspaceId: "existing",
    attachmentId,
    generation: 1,
    isCurrent: () => rendererCurrent,
  };
  let rendererSession = session;
  type Event = { sender: string; trusted: boolean };
  type Workspace = PhysicalWorkspace<RegistryEntry>;
  type Operation = ExactRendererWorkspaceOperation<Workspace, object, typeof session>;
  type Dependencies = Parameters<typeof registerCloudIpcHandlers<string, Event, Operation>>[0];
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    string,
    Workspace,
    object,
    typeof session
  >({
    currentSession: () => rendererSession,
    withPhysicalOperation: (id, work) => authorities.withOperation(id, work),
  });
  const cache = new CredentialSessionCache<CloudCredentials>();
  cache.set(credentials);
  const login = {
    start: vi.fn<CloudLogin["start"]>(async () => ({
      userCode: "ABCD",
      verificationUri: "https://account.example.test/verify",
      attempt: 1,
    })),
    poll: vi.fn<CloudLogin["poll"]>(async () => ({ status: "pending" })),
    status: vi.fn<CloudLogin["status"]>(async () => ({
      connected: true,
      email: credentials.email,
    })),
    credentials: vi.fn<CloudLogin["credentials"]>(async () => credentials),
    completedAttempt: vi.fn<CloudLogin["completedAttempt"]>(async () => 1),
    logout: vi.fn<CloudLogin["logout"]>(async () => {
      steps.push("logout");
      return credentials;
    }),
  };
  const stop = vi.fn(async () => {
    steps.push("stop");
  });
  const closeRelay = vi.fn(async () => {
    steps.push("close-relay");
  });
  const claim = vi.fn(async () => {
    steps.push("claim");
  });
  // These opaque collaborators are used only by the injected I/O functions below.
  const sessions = {} as EngineWorkspaceSessions;
  const downloadKeyEnvelope = vi.fn(async () => ({
    envelopeJson: "existing-envelope",
    etag: "a".repeat(64),
  }));
  const uploadKeyEnvelope = vi.fn<EngineRelayWorkspaceClient["uploadKeyEnvelope"]>(async () => ({
    etag: "b".repeat(64),
  }));
  const relay = {
    claim,
    downloadKeyEnvelope,
    uploadKeyEnvelope,
  } as unknown as EngineRelayWorkspaceClient;
  const daemonStartup = vi.fn<() => Promise<void>>(async () => undefined);
  const readSecrets = vi.fn<Dependencies["readWorkspaceSecretState"]>(async () => "none");
  const readDataKey = vi.fn<Dependencies["readWorkspaceDataKeyForEnrollment"]>(async () => null);
  const enroll = vi.fn<Dependencies["enrollWorkspaceKeyEnvelope"]>(async () => {
    steps.push("enroll");
  });
  const installDataKey = vi.fn<Dependencies["installWorkspaceDataKey"]>(async () => undefined);
  const bootstrap = vi.fn<Dependencies["bootstrapJoinedWorkspace"]>(async () => {
    steps.push("bootstrap");
  });
  const probe = vi.fn<Dependencies["probeRelayWorkspace"]>(async () => {
    steps.push("probe");
    return { hasContent: true, identity: { replicationEpoch: "epoch", streamIdentity: "stream" } };
  });
  const fetchKeyEnvelope = vi.fn<NonNullable<Dependencies["fetchRelayKeyEnvelope"]>>(async () => {
    steps.push("key-envelope");
    return null;
  });
  const confirmFolder = vi.fn<NonNullable<Dependencies["confirmNewWorkspaceFolder"]>>(async () => {
    steps.push("confirm-folder");
    return true;
  });
  const readdir = vi.fn(async (_root: string) => [] as string[]);
  const mkdir = vi.fn(async () => {
    steps.push("mkdir");
  });
  const joinFolderIdentity = vi.fn<Dependencies["joinFolderIdentity"]>(async () => "folder-a");
  const closeInterruptedJoin = vi.fn(async () => {});
  const bindRelay = vi.fn<Dependencies["relayClientForWorkspace"]>(() => relay);
  const setRemote = vi.fn<Dependencies["setWorkspaceRemote"]>(async (id, remote) => {
    steps.push("remote");
    registry.get(id)!.remote = remote;
    delete registry.get(id)!.pausedRemote;
    delete registry.get(id)!.syncPause;
  });
  let cloudActive = false;
  const enable = vi.fn<Dependencies["activity"]["enableCloud"]>(async () => {
    steps.push("enable");
    cloudActive = true;
  });
  const isCloudActive = vi.fn(() => cloudActive);
  const unlocked = vi.fn<Dependencies["activity"]["protectedFilesUnlocked"]>(async () => {
    steps.push("unlocked");
  });
  const assertCanStartSync = vi.fn<Dependencies["assertCanStartSync"]>(async () => {});
  const syncHistory = vi.fn<Dependencies["readSyncHistory"]>(async () => "never-synced");
  const sendUp = vi.fn<Dependencies["sendCollectionsUp"]>(async () => {
    steps.push("collections");
  });
  const sendUpLater = vi.fn<Dependencies["sendCollectionsUpLater"]>();
  const notify = vi.fn(() => {
    steps.push("notify");
  });
  const changing = vi.fn<(key: string | null, phase: "changing") => void>();
  const ready = vi.fn<Dependencies["notifyCloudSessionChanged"]>();
  const createFolder = vi.fn(async (input: { workspaceId?: string; rootPath: string }) => {
    steps.push("create");
    return {
      workspaceId: input.workspaceId!,
      rootPath: input.rootPath,
      kind: "personal" as const,
      mode: "local-first" as const,
    };
  });
  const cleanup = vi.fn(async () => {
    steps.push("cleanup");
  });
  const removeJoinedWorkspace = vi.fn<Parameters<typeof createJoinedWorkspaceRunner>[0]["remove"]>(
    (binding, finalize) =>
      authorities.retireBinding(binding, {
        finalize,
        removeBinding: () => {
          registry.delete(binding.workspaceId);
        },
      }),
  );
  const createJoinedWorkspace = createJoinedWorkspaceRunner({
    canonicalizeRoot: (root) => root,
    reserve: (input) => authorities.reserveBinding(input),
    createFolder,
    register: (reservation, entry) =>
      authorities.registerReservedBinding(reservation, entry, {
        persist: () => {
          steps.push("register");
          registry.set(entry.workspaceId, entry);
        },
        rollback: () => {
          registry.delete(entry.workspaceId);
        },
      }),
    remove: removeJoinedWorkspace,
    release: (reservation, finalize) => authorities.releaseReservation(reservation, finalize),
    closeRelay: cleanup,
    rollbackComplete: notify,
    unkeptTyping: async () => [],
    logError: vi.fn(),
  });
  const preparePause = vi.fn(async () => () => {});
  const pauseStatus = (
    pause: import("@dohc/workspace-contracts/workspace-sync").WorkspaceSyncPause,
  ) => workspaceSyncPauseStatus(pause, "local");
  const stopOperation = createWorkspaceSyncStop({
    person: async () => ({ kind: "person", personId: "local" }),
    pauseStatus,
    withOwnerHostPaused: (work) => work(),
    prepare: preparePause,
    resume: enable,
    pauseRemote: (id, syncPause) => {
      const entry = registry.get(id)!;
      entry.pausedRemote = entry.remote;
      delete entry.remote;
      entry.syncPause = syncPause;
    },
    closeActivity: async () => {},
    closeRelay: async () => {},
    openActivity: async () => {},
    collectionsWaiting: async () => false,
    status: (id) => ({
      ...status,
      ...(registry.get(id)?.syncPause
        ? { syncPause: pauseStatus(registry.get(id)!.syncPause!) }
        : {}),
    }),
    notify: () => {},
    cleanupFailed: vi.fn(),
    reopenFailed: vi.fn(),
  });
  const stopWorkspaceSync = vi.fn<Dependencies["stopWorkspaceSync"]>(stopOperation);
  const openActivity = vi.fn<Dependencies["openWorkspaceActivity"]>(async (_entry, options) => {
    steps.push("open");
    await options.afterActivityOpen();
  });
  const confirmAccountSwitch = vi.fn(async () => true);
  const endSession = vi.fn<Dependencies["endSession"]>(() => {
    steps.push("end-session");
  });
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  registerCloudIpcHandlers<string, Event, Operation>({
    registerHandler: (channel, handler) => {
      expect(handlers.has(channel)).toBe(false);
      handlers.set(channel, handler);
    },
    assertTrustedSender: (event) => {
      if (!event.trusted) throw new Error("untrusted");
    },
    cloudLogin: () => login,
    localInstallationId: () => "device",
    clearCachedCredentials: () => {
      steps.push("clear");
      cache.clear();
    },
    signOutCachedCredentials: () => {
      steps.push("sign out");
      cache.clear();
    },
    endSession,
    refreshCredentialCache: async () => {
      steps.push("refresh");
      await cache.refresh(login.credentials);
    },
    warmCredentialCache: async () => {
      await cache.warm(login.credentials);
    },
    currentCredentials: () => cache.snapshot().credentials,
    sessionChanging: () => false,
    windowAccount: () => ({ account: "ana", expired: false, relay: null, changes: 1, answer: 1 }),
    loadAndCacheCurrentCredentials: async () => {
      const loaded = await cache.adoptCurrent(login.credentials);
      if (!loaded.current) throw new Error("Your server session changed. Try again.");
      return loaded.credentials;
    },
    closeAllRelayTransportWorkspaces: closeRelay,
    activity: {
      stopEngines: stop,
      enableCloud: enable,
      isCloudActive,
      protectedFilesUnlocked: unlocked,
      getStatus: () => status,
    },
    currentWorkspaceId: () => (rendererSession.isCurrent() ? rendererSession.workspaceId : null),
    stopWorkspaceSync,
    syncPauseFor: (workspace) => syncPauseFor(workspace, "local"),
    reconcileCloud: () => {
      steps.push("reconcile");
    },
    notifyCloudSessionChanged: ready,
    cloudSessionChange: (key) => ({
      notifySessionChanging: () => changing(key(), "changing"),
      notifyCloudSessionChanged: () => ready("ready"),
    }),
    notifyRenderer: notify,
    findWorkspace: (id) => registry.get(id) ?? null,
    listWorkspaces: () => [...registry.values()],
    engineDaemonStartup: daemonStartup,
    requireEngineSessions: () => sessions,
    currentEngineSessions: () => sessions,
    withRendererWorkspaceOperation,
    receivedShareEngine: { workspaceForRegistered: (entry) => entry },
    readWorkspaceSecretState: readSecrets,
    readWorkspaceDataKeyForEnrollment: readDataKey,
    assertWritableWorkspace: (entry) => {
      const refusal = workspaceWriteRefusal(entry.shareView);
      if (refusal) throw new Error(refusal);
    },
    relayClientForWorkspace: bindRelay,
    enrollWorkspaceKeyEnvelope: enroll,
    installWorkspaceDataKey: installDataKey,
    setWorkspaceRemote: setRemote,
    readSyncHistory: syncHistory,
    assertCanStartSync,
    sendCollectionsUp: sendUp,
    sendCollectionsUpLater: sendUpLater,
    usableRoot: roots.usableRoot,
    defaultJoinRoot: () => {
      roots.approveRoot(`${home}/dohc`);
      return `${home}/dohc`;
    },
    joinFolderIdentity,
    closeInterruptedJoin,
    confirmAccountSwitch,
    confirmNewWorkspaceFolder: confirmFolder,
    readdir,
    mkdir,
    probeRelayWorkspace: probe,
    fetchRelayKeyEnvelope: fetchKeyEnvelope,
    createJoinedWorkspace,
    bootstrapJoinedWorkspace: bootstrap,
    refreshNativeWorkspaceSurfaces: () => {
      steps.push("surfaces");
    },
    openWorkspaceActivity: openActivity,
    completeWorkspaceJoinBootstrap: (id) => {
      steps.push("complete");
      delete registry.get(id)!.joinBootstrapPending;
    },
    desktopMarks: {
      mark: () => {
        steps.push("mark");
      },
      measureSince: () => {
        steps.push("measure");
      },
    },
  });
  const invoke = async (channel: string, payload?: unknown, trusted = true) =>
    handlers.get(channel)!({ sender: "window", trusted }, payload);
  const joinPayload = {
    rootPath,
    sessionKey: chatShareSessionKey(credentials),
    syncCode: buildSyncCode({ workspaceId: "joined", relayUrl: credentials.relayUrl! }),
  };
  return {
    handlers,
    invoke,
    removeJoinedWorkspace,
    stopWorkspaceSync,
    preparePause,
    confirmAccountSwitch,
    downloadKeyEnvelope,
    uploadKeyEnvelope,
    joinPayload,
    roots,
    joinFolderIdentity,
    closeInterruptedJoin,
    syncHistory,
    workspace,
    registry,
    cache,
    login,
    stop,
    claim,
    readSecrets,
    enroll,
    installDataKey,
    probe,
    fetchKeyEnvelope,
    confirmFolder,
    mkdir,
    setRemote,
    enable,
    setCloudActive: (active: boolean) => {
      cloudActive = active;
    },
    unlocked,
    assertCanStartSync,
    sendUp,
    endSession,
    createFolder,
    steps,
    retireRenderer: () => {
      rendererCurrent = false;
    },
    reopenRenderer: () => {
      rendererCurrent = false;
      rendererSession = { ...session, generation: 2, isCurrent: () => true };
    },
  };
}

describe("registered cloud handlers", () => {
  it("registers cloud channels and rejects untrusted senders before any work", async () => {
    const h = await harness();
    expect(new Set(h.handlers.keys())).toEqual(
      new Set([
        CHANNELS.cloudLoginStart,
        CHANNELS.cloudLoginPoll,
        CHANNELS.cloudStatus,
        CHANNELS.cloudLogout,
        CHANNELS.cloudEnableSync,
        workspaceSyncOperations.cloudStopSync.channel,
        CHANNELS.cloudJoinWorkspace,
      ]),
    );
    for (const channel of h.handlers.keys())
      await expect(h.invoke(channel, null, false)).rejects.toThrow("untrusted");
    for (const method of Object.values(h.login)) expect(method).not.toHaveBeenCalled();
    expect(h.steps).toEqual([]);
  });

  it("ends on the server exactly the session Disconnect removed, and nothing when it stays", async () => {
    const h = await harness();
    await h.invoke(CHANNELS.cloudLogout);
    expect(h.endSession).toHaveBeenCalledExactlyOnceWith(credentials);
    // The cached credentials go first, which starts the chat runners' withdrawal the ending waits for.
    expect(h.steps.slice(0, 3)).toEqual(["sign out", "logout", "end-session"]);

    h.endSession.mockClear();
    h.login.logout.mockRejectedValueOnce(new Error("disk full"));
    await expect(h.invoke(CHANNELS.cloudLogout)).rejects.toThrow("disk full");
    h.login.logout.mockResolvedValueOnce(null);
    await h.invoke(CHANNELS.cloudLogout);
    expect(h.endSession).not.toHaveBeenCalled();
  });

  it("derives stop from the current window and refuses renderer-supplied identities", async () => {
    const h = await harness();
    await expect(
      h.invoke(workspaceSyncOperations.cloudStopSync.channel, { workspaceId: "joined" }),
    ).rejects.toThrow();
    expect(h.stopWorkspaceSync).not.toHaveBeenCalled();
    h.stopWorkspaceSync.mockImplementationOnce(async (operation) => {
      expect(operation.workspace).toMatchObject({
        workspaceId: "existing",
        attachmentId: expect.any(Symbol),
      });
      return { workspaceId: operation.workspace.workspaceId, workspaceSynced: false, status };
    });
    await expect(h.invoke(workspaceSyncOperations.cloudStopSync.channel)).resolves.toMatchObject({
      workspaceId: "existing",
      workspaceSynced: false,
    });
    expect(h.stopWorkspaceSync).toHaveBeenCalledOnce();
  });

  it("refuses a queued stop from an earlier visit to the same workspace", async () => {
    const h = await harness();
    const entered = deferred(),
      held = deferred();
    h.claim.mockImplementationOnce(() => {
      entered.resolve();
      return held.promise;
    });
    const enabling = h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" });
    await entered.promise;
    const stopping = h.invoke(workspaceSyncOperations.cloudStopSync.channel);
    h.reopenRenderer();
    const refused = Promise.all([
      expect(enabling).rejects.toThrow(),
      expect(stopping).rejects.toThrow(),
    ]);
    held.resolve();
    await refused;
    expect(h.preparePause).not.toHaveBeenCalled();
    await expect(h.invoke(workspaceSyncOperations.cloudStopSync.channel)).resolves.toMatchObject({
      workspaceId: "existing",
    });
  });

  it("reports the named workspace's connection without exposing cached credentials", async () => {
    const h = await harness();
    h.workspace.remote = { serverUrl: credentials.serverUrl, ownerUserId: credentials.userId };
    h.login.status.mockResolvedValue({ ...credentials, connected: true });
    await expect(h.invoke(CHANNELS.cloudStatus, { workspaceId: "existing" })).resolves.toEqual({
      ownPresentation: ownActorPresentation("device", credentials),
      account: { account: "ana", expired: false, relay: null, changes: 1, answer: 1 },
      connected: true,
      email: credentials.email,
      serverUrl: credentials.serverUrl,
      relayUrl: credentials.relayUrl,
      sessionKey: chatShareSessionKey(credentials),
      settled: true,
      workspaceSyncOwned: true,
      workspaceSynced: true,
      workspaceServerUrl: credentials.serverUrl,
      workspaceSyncConnected: true,
      workspaceSecretState: "none",
    });
    h.cache.set({ ...credentials, userId: "other" });
    await expect(
      h.invoke(CHANNELS.cloudStatus, { workspaceId: "existing" }),
    ).resolves.toMatchObject({
      workspaceSyncConnected: false,
      sessionKey: chatShareSessionKey({ ...credentials, userId: "other" }),
    });
    h.cache.set(credentials);
    await expect(
      h.invoke(CHANNELS.cloudStatus, { workspaceId: "existing" }),
    ).resolves.toMatchObject({
      workspaceSynced: true,
      workspaceSyncConnected: true,
    });
    expect(h.workspace.remote).toEqual({
      serverUrl: credentials.serverUrl,
      ownerUserId: credentials.userId,
    });
    expect(h.workspace.syncPause).toBeUndefined();
    expect(h.workspace.pausedRemote).toBeUndefined();
  });

  it("keeps the home local while an app still delivers to its private list", async () => {
    const h = await harness();
    h.assertCanStartSync.mockRejectedValueOnce(new Error("Finish receiving submissions."));
    await expect(h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" })).rejects.toThrow(
      "Finish receiving submissions",
    );
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.sendUp).not.toHaveBeenCalled();
    expect(h.setRemote).not.toHaveBeenCalled();
  });

  it("rechecks the account after waiting for the home to be ready for sync", async () => {
    const h = await harness();
    h.assertCanStartSync.mockImplementationOnce(async () => {
      h.cache.set({ ...credentials, userId: "other" });
    });
    await expect(
      h.invoke(CHANNELS.cloudEnableSync, {
        workspaceId: "existing",
        expectedSessionKey: chatShareSessionKey(credentials),
      }),
    ).rejects.toThrow("another sign-in replaced this session");
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.sendUp).not.toHaveBeenCalled();
    expect(h.setRemote).not.toHaveBeenCalled();
  });

  it("rejects credentials retired during enrollment's load before claiming a relay workspace", async () => {
    const h = await harness();
    const started = deferred();
    const held = deferred<CloudCredentials>();
    h.login.credentials.mockImplementation(() => {
      started.resolve();
      return held.promise;
    });
    const result = h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" });
    await started.promise;
    h.cache.clear();
    held.resolve(credentials);
    await expect(result).rejects.toThrow("session changed");
    expect(h.claim).not.toHaveBeenCalled();
  });

  it("starts sync only after the remote and its folder record are written, and not when that write fails", async () => {
    const h = await harness();
    const started = deferred();
    const held = deferred();
    h.setRemote.mockImplementationOnce(() => {
      started.resolve();
      return held.promise;
    });
    const result = h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" });
    await started.promise;
    expect(h.enable).not.toHaveBeenCalled();
    const failure = Object.assign(new Error("EPERM: operation not permitted, rename"), {
      code: "EPERM",
    });
    held.reject(failure);
    await expect(result).rejects.toBe(failure);
    expect(h.enable).not.toHaveBeenCalled();
  });

  it.each(["the first upload", "the window", "the protected files"])(
    "says sync is on once the home is saved, even when %s fails next",
    async (step) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const h = await harness();
      if (step === "the first upload")
        h.enable.mockRejectedValueOnce(new Error("no engine could start"));
      if (step === "the window")
        h.enable.mockImplementationOnce(async () => {
          h.retireRenderer();
        });
      if (step === "the protected files")
        h.unlocked.mockRejectedValueOnce(new Error("could not restore"));
      await expect(
        h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" }),
      ).resolves.toMatchObject({ state: expect.any(String) });
      expect(h.workspace.remote).toEqual({
        serverUrl: credentials.serverUrl,
        ownerUserId: credentials.userId,
      });
      expect(log).toHaveBeenCalled();
      log.mockRestore();
    },
  );

  it("starts the homes that already sync once a sign-in it couldn't read at first can be read", async () => {
    const h = await harness();
    h.login.poll.mockResolvedValue({ status: "complete", email: credentials.email });
    const locked = new Error("The keychain is locked.");
    h.login.credentials.mockRejectedValueOnce(locked).mockRejectedValueOnce(locked);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(h.invoke(CHANNELS.cloudLoginPoll, { attempt: 1 })).rejects.toMatchObject({
      message: SIGN_IN_UNFINISHED,
      cause: locked,
    });
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
    expect(h.steps).not.toContain("reconcile");
    await h.invoke(CHANNELS.cloudStatus, {});
    expect(h.steps.filter((step) => step === "reconcile")).toHaveLength(1);
    await h.invoke(CHANNELS.cloudStatus, {});
    expect(h.steps.filter((step) => step === "reconcile")).toHaveLength(1);
  });

  it("keeps the server's key copy when a saved home turns sync on again without a passphrase", async () => {
    const h = await harness();
    h.workspace.remote = { serverUrl: credentials.serverUrl, ownerUserId: credentials.userId };
    await h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" });
    expect(h.enroll).toHaveBeenLastCalledWith(expect.objectContaining({ resume: true }));
    h.setCloudActive(false);
    await h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing", passphrase: "a new one" });
    expect(h.enroll).toHaveBeenLastCalledWith(
      expect.objectContaining({ resume: false, passphrase: "a new one" }),
    );
    h.workspace.pausedRemote = h.workspace.remote!;
    delete h.workspace.remote;
    await h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing", passphrase: "a new one" });
    expect(h.enroll).toHaveBeenLastCalledWith(
      expect.objectContaining({ resume: false, passphrase: "a new one" }),
    );
  });

  describe("while the server fails for a moment", () => {
    const busy = () => Object.assign(new Error("Relay request failed (429)"), { status: 429 });
    const key = { envelopeJson: "wrapped" };
    async function failing(step: string, failure: () => Error, times: number) {
      const h = await harness();
      const fail = <Args extends unknown[], Result>(
        mock: Mock<(...args: Args) => Promise<Result>>,
      ) => {
        for (let n = 0; n < times; n += 1) mock.mockRejectedValueOnce(failure());
        return mock;
      };
      h.enroll.mockImplementation(async ({ transport }) => {
        await transport.downloadKeyEnvelope();
        await transport.uploadKeyEnvelope(key);
      });
      h.syncHistory.mockResolvedValue("synced");
      const steps: Record<string, { mock: { calls: unknown[] } }> = {
        probe: h.probe,
        claim: h.claim,
        "key download": h.downloadKeyEnvelope,
        "key upload": h.uploadKeyEnvelope,
      };
      if (step === "probe") fail(h.probe);
      if (step === "claim") fail(h.claim);
      if (step === "key download") fail(h.downloadKeyEnvelope);
      if (step === "key upload") fail(h.uploadKeyEnvelope);
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      return { ...h, log, failed: steps[step]! };
    }
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it.each(["probe", "claim", "key download", "key upload"])(
      "asks again for the %s and turns sync on",
      async (step) => {
        const h = await failing(step, busy, 2);
        const result = h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" });
        await vi.runAllTimersAsync();
        await expect(result).resolves.toMatchObject({ state: "synced" });
        expect(h.failed.mock.calls).toHaveLength(3);
        expect(h.uploadKeyEnvelope.mock.calls.every(([sent]) => sent === key)).toBe(true);
        expect(h.enroll).toHaveBeenCalledOnce();
        expect(h.workspace.remote).toBeDefined();
        expect(h.enable).toHaveBeenCalledOnce();
      },
    );

    it.each(["probe", "claim", "key download", "key upload"])(
      "leaves sync off with the reason when the %s keeps failing",
      async (step) => {
        const h = await failing(step, busy, 20);
        const result = expect(
          h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" }),
        ).rejects.toThrow(
          "dohc couldn't turn on sync because relay.example.test is busy. Wait a minute, then turn on sync again.",
        );
        await vi.runAllTimersAsync();
        await result;
        expect(h.workspace.remote).toBeUndefined();
        expect(h.enable).not.toHaveBeenCalled();
        expect(h.sendUp).not.toHaveBeenCalled();
        expect(h.log).toHaveBeenCalledWith(
          `[desktop] sync setup stopped: step=${step.split(" ")[0]} error=Error status=429`,
        );
      },
    );

    it("names dohc Drive, not its address", async () => {
      const h = await failing("claim", busy, 20);
      const drive = { ...credentials, serverUrl: DRIVE_SERVER_ORIGIN };
      h.cache.set(drive);
      h.login.credentials.mockResolvedValue(drive);
      const result = expect(
        h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" }),
      ).rejects.toThrow("dohc couldn't turn on sync because dohc Drive is busy.");
      await vi.runAllTimersAsync();
      await result;
    });

    it("says what failed when a home that already syncs only changes its passphrase", async () => {
      const h = await failing("key upload", busy, 20);
      h.workspace.remote = { serverUrl: credentials.serverUrl, ownerUserId: credentials.userId };
      h.setCloudActive(true);
      const result = expect(
        h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing", passphrase: "a new one" }),
      ).rejects.toThrow(
        "dohc couldn't update your protected files because relay.example.test is busy. Wait a minute, then try again.",
      );
      await vi.runAllTimersAsync();
      await result;
      expect(h.claim).not.toHaveBeenCalled();
      expect(h.workspace.remote).toBeDefined();
    });

    it.each([
      [
        "the window changes workspaces",
        "Sync setup stopped because this window changed workspaces.",
      ],
      ["the person signs out", "you're signed out"],
      ["the session renews", "another sign-in replaced this session"],
      ["another account signs in", "another sign-in replaced this session"],
    ])("stops waiting when %s", async (change, words) => {
      const h = await failing("claim", busy, 20);
      const result = expect(
        h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" }),
      ).rejects.toThrow(words);
      await vi.advanceTimersByTimeAsync(500);
      expect(h.claim).toHaveBeenCalledOnce();
      if (change.startsWith("the window")) h.retireRenderer();
      if (change.startsWith("the person")) h.cache.clear();
      if (change.startsWith("the session")) h.cache.set({ ...credentials, token: "renewed" });
      if (change.startsWith("another")) h.cache.set({ ...credentials, userId: "other" });
      await vi.advanceTimersByTimeAsync(1_000);
      await result;
      expect(h.claim).toHaveBeenCalledOnce();
      expect(h.workspace.remote).toBeUndefined();
    });
  });

  it.each(["remote", "pausedRemote"] as const)(
    "does not start again on a server that lost a workspace with a saved %s",
    async (binding) => {
      const h = await harness();
      h.workspace[binding] = {
        serverUrl: credentials.serverUrl,
        ownerUserId: credentials.userId,
      };
      const before = { ...h.workspace };
      h.probe.mockRejectedValueOnce(new RelayWorkspaceUnavailableError());
      await expect(h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" })).rejects.toThrow(
        "Sync stopped. This server doesn't have this workspace for your account. Your work is still on this computer.",
      );
      expect(h.claim).not.toHaveBeenCalled();
      expect(h.sendUp).not.toHaveBeenCalled();
      expect(h.enable).not.toHaveBeenCalled();
      expect(h.workspace).toEqual(before);
    },
  );

  it.each(["the window changes workspaces", "another account signs in"])(
    "claims nothing when %s while the folder's history is read",
    async (change) => {
      const h = await harness();
      h.syncHistory.mockImplementationOnce(async () => {
        if (change.startsWith("the window")) h.reopenRenderer();
        else h.cache.set({ ...credentials, userId: "other" });
        return "never-synced";
      });
      await expect(h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" })).rejects.toThrow(
        "Sync setup stopped",
      );
      expect(h.claim).not.toHaveBeenCalled();
      expect(h.setRemote).not.toHaveBeenCalled();
    },
  );

  it.each(["synced", "unknown"] as const)(
    "asks first for a folder removed and added again whose history is %s",
    async (history) => {
      const h = await harness();
      h.syncHistory.mockResolvedValue(history);
      h.probe.mockRejectedValueOnce(new RelayWorkspaceUnavailableError());
      await expect(h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" })).rejects.toThrow(
        "This server doesn't have this workspace",
      );
      expect(h.claim).not.toHaveBeenCalled();
      expect(h.workspace.remote).toBeUndefined();
      // The server has it after all, so sync starts.
      await h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" });
      expect(h.claim).toHaveBeenCalledOnce();
    },
  );

  it("resumes a workspace its server still has, and claims a new one without asking first", async () => {
    const h = await harness();
    await h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" });
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.claim).toHaveBeenCalledOnce();
    h.workspace.pausedRemote = h.workspace.remote!;
    delete h.workspace.remote;
    await h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" });
    expect(h.probe).toHaveBeenCalledOnce();
    expect(h.claim).toHaveBeenCalledTimes(2);
  });

  it("rejects received views and an existing remote owned by another account before claiming", async () => {
    const h = await harness();
    h.workspace.shareView = {
      shareId: "share",
      granterEmail: null,
      genericChatWritable: false,
      grantedSelector: { paths: ["shared.md"], versionId: null, access: "view" },
    };
    await expect(h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" })).rejects.toThrow();
    expect(h.login.credentials).not.toHaveBeenCalled();
    delete h.workspace.shareView;
    h.workspace.remote = { serverUrl: credentials.serverUrl, ownerUserId: "other" };
    await expect(h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" })).rejects.toThrow(
      "account that synced",
    );
    expect(h.claim).not.toHaveBeenCalled();
  });

  it("refuses a foreign relay and an unapproved root before probing or creating a join", async () => {
    const h = await harness();
    await expect(
      h.invoke(CHANNELS.cloudJoinWorkspace, { ...h.joinPayload, syncCode: "broken" }),
    ).rejects.toThrow("workspace code");
    expect(h.login.credentials).not.toHaveBeenCalled();
    await expect(
      h.invoke(CHANNELS.cloudJoinWorkspace, {
        ...h.joinPayload,
        syncCode: buildSyncCode({
          workspaceId: "joined",
          relayUrl: "https://foreign.example.test",
        }),
      }),
    ).rejects.toThrow("different server");
    await expect(
      h.invoke(CHANNELS.cloudJoinWorkspace, {
        ...h.joinPayload,
        rootPath: `${h.joinPayload.rootPath}-sibling`,
      }),
    ).rejects.toThrow("chosen through dohc");
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.mkdir).not.toHaveBeenCalled();
    expect(h.createFolder).not.toHaveBeenCalled();
  });

  it("fast-paths passphrase updates on an already-connected workspace without re-running sync setup", async () => {
    const h = await harness();
    h.workspace.remote = { serverUrl: credentials.serverUrl, ownerUserId: credentials.userId };
    h.setCloudActive(true);
    h.assertCanStartSync.mockRejectedValueOnce(new Error("should not check start sync"));
    h.sendUp.mockRejectedValueOnce(new Error("should not send collections"));

    await h.invoke(CHANNELS.cloudEnableSync, {
      workspaceId: "existing",
      passphrase: "updated passphrase",
    });

    expect(h.steps).toEqual(["enroll", "unlocked"]);
    expect(h.unlocked).toHaveBeenCalledWith(expect.anything(), { confirmed: true });
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.setRemote).not.toHaveBeenCalled();
    expect(h.enable).not.toHaveBeenCalled();

    // Relinking when the cloud engine is not yet active still runs the full enable sequence.
    h.steps.length = 0;
    h.setCloudActive(false);
    h.assertCanStartSync.mockReset().mockResolvedValue(undefined);
    h.sendUp.mockReset().mockImplementation(async () => {
      h.steps.push("collections");
    });
    await h.invoke(CHANNELS.cloudEnableSync, {
      workspaceId: "existing",
      passphrase: "relink passphrase",
    });
    expect(h.steps).toEqual([
      "probe",
      "claim",
      "enroll",
      "collections",
      "remote",
      "enable",
      "unlocked",
    ]);
  });

  it("rejects a choice from a different account on the same server before reading it", async () => {
    const h = await harness();
    h.login.credentials.mockResolvedValue({ ...credentials, userId: "other" });
    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload)).rejects.toThrow(
      /session changed/,
    );
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.mkdir).not.toHaveBeenCalled();
  });

  it("finishes a join when another window reloads unchanged credentials during the pull", async () => {
    const h = await harness();
    h.enable.mockImplementationOnce(async () => {
      await h.cache.adoptCurrent(async () => ({ ...credentials }));
    });
    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload)).resolves.toMatchObject({
      workspace: { rootPath: h.joinPayload.rootPath },
    });
    expect(h.steps).toContain("complete");
  });

  it("rejects a join if another window replaces the token for the same account", async () => {
    const h = await harness();
    h.confirmFolder.mockImplementationOnce(async () => {
      h.cache.set({ ...credentials, token: "replacement" });
      return true;
    });
    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload)).rejects.toThrow(
      /session changed/,
    );
    expect(h.mkdir).not.toHaveBeenCalled();
  });

  it("chooses a new folder after preflight and skips a folder taken during confirmation", async () => {
    const h = await harness();
    const input = { ...h.joinPayload, rootPath: undefined, preferredName: "Studio" };
    h.mkdir
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Object.assign(new Error(), { code: "EEXIST" }));
    const result = await h.invoke(CHANNELS.cloudJoinWorkspace, input);
    expect(result).toMatchObject({
      workspace: { rootPath: expect.stringMatching(/\/dohc\/Studio 2$/) },
    });
    expect(h.mkdir).toHaveBeenCalledWith(expect.stringMatching(/\/dohc\/Studio$/), {
      recursive: false,
    });
    expect(h.steps.indexOf("probe")).toBeLessThan(h.steps.indexOf("confirm-folder"));
    expect(h.createFolder).toHaveBeenCalledWith(expect.objectContaining({ newFolderOnly: true }));
  });

  it.runIf(process.platform === "win32").each(["default", "picked"])(
    "reserves a %s folder on this computer before making it, and frees it if the join fails",
    async (mode) => {
      const h = await harness();
      const root =
        mode === "picked"
          ? h.joinPayload.rootPath
          : h.joinPayload.rootPath.replace(/\/joined$/u, "/dohc/Studio");
      const reserved: boolean[] = [];
      h.mkdir.mockImplementation(async () => {
        reserved.push(await machineRoots.anyReserved([root]));
      });
      h.createFolder.mockRejectedValueOnce(new Error("disk full"));
      await expect(
        h.invoke(CHANNELS.cloudJoinWorkspace, {
          ...h.joinPayload,
          ...(mode === "picked" ? {} : { rootPath: undefined, preferredName: "Studio" }),
        }),
      ).rejects.toThrow();
      expect(new Set(reserved)).toEqual(new Set([true]));
      expect(await machineRoots.anyReserved([root])).toBe(false);
    },
  );

  it.each(["default", "picked"])(
    "refuses a %s destination inside another home before writing",
    async (mode) => {
      const h = await harness();
      const base = h.joinPayload.rootPath.replace(/\/joined$/u, "/dohc");
      h.registry.set("parent", { ...h.workspace, workspaceId: "parent", rootPath: base });
      const rootPath = mode === "picked" ? `${base}/Studio` : undefined;
      if (rootPath) h.roots.approveRoot(rootPath);
      await expect(
        h.invoke(CHANNELS.cloudJoinWorkspace, {
          ...h.joinPayload,
          preferredName: "Studio",
          rootPath,
        }),
      ).rejects.toThrow(/outside/i);
      expect(h.mkdir).not.toHaveBeenCalled();
      expect(h.createFolder).not.toHaveBeenCalled();
      expect(h.enable).not.toHaveBeenCalled();
    },
  );

  it("refuses a picked folder linked into another registered home", async () => {
    const h = await harness();
    const base = await createTestScratch("join-linked-parent-");
    const parent = resolve(base, "parent");
    const child = resolve(parent, "empty");
    const rootPath = resolve(base, "linked");
    await mkdir(child, { recursive: true });
    await symlink(child, rootPath, process.platform === "win32" ? "junction" : "dir");
    h.registry.set("parent", { ...h.workspace, workspaceId: "parent", rootPath: parent });
    h.roots.approveRoot(rootPath);
    await expect(
      h.invoke(CHANNELS.cloudJoinWorkspace, { ...h.joinPayload, rootPath }),
    ).rejects.toThrow(/outside/i);
    expect(h.mkdir).not.toHaveBeenCalled();
    expect(h.createFolder).not.toHaveBeenCalled();
    expect(await readdir(child)).toEqual([]);
  });

  it("installs newly protected files' key before retry and stays pending if installation fails", async () => {
    const h = await harness();
    h.enable.mockRejectedValueOnce(new Error("offline"));
    await h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload);
    const dataKey = randomBytes(32);
    const passphrase = "illustrated winter travel notebook";
    const { envelopeJson } = await wrapWorkspaceDataKey({
      workspaceId: "joined",
      dataKey,
      passphrase,
    });
    h.fetchKeyEnvelope.mockResolvedValue(envelopeJson);
    const retry = { ...h.joinPayload, rootPath: undefined, resume: true, passphrase };
    h.installDataKey.mockRejectedValueOnce(new Error("could not store the key"));
    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, retry)).rejects.toThrow(/could not store/);
    expect(h.enable).toHaveBeenCalledOnce();
    expect(h.registry.get("joined")?.joinBootstrapPending).toBe(true);
    h.installDataKey.mockImplementationOnce(async (path, key) => {
      expect(path).toBe(h.joinPayload.rootPath);
      expect(key).toEqual(dataKey);
      expect(h.enable).toHaveBeenCalledOnce();
    });
    await h.invoke(CHANNELS.cloudJoinWorkspace, retry);
    expect(h.installDataKey).toHaveBeenCalledTimes(2);
    expect(h.enable).toHaveBeenCalledTimes(2);
    expect(h.registry.get("joined")?.joinBootstrapPending).toBeUndefined();
  });

  it("retries a registered interruption only in the original folder for the same account and stream", async () => {
    const h = await harness();
    h.enable.mockRejectedValueOnce(new Error("offline"));
    const paused = await h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload);
    expect(paused).toEqual({ pendingRoot: h.joinPayload.rootPath });
    expect(usageEventFor(CHANNELS.cloudJoinWorkspace, paused, h.joinPayload)).toBeNull();
    expect(h.registry.get("joined")?.joinBootstrapPending).toBe(true);
    expect(h.closeInterruptedJoin).toHaveBeenCalledOnce();
    expect(h.removeJoinedWorkspace).not.toHaveBeenCalled();
    const retry = { ...h.joinPayload, rootPath: undefined, resume: true };
    const other = { ...credentials, userId: "someone-else" };
    h.login.credentials.mockResolvedValueOnce(other);
    await expect(
      h.invoke(CHANNELS.cloudJoinWorkspace, { ...retry, sessionKey: chatShareSessionKey(other) }),
    ).rejects.toThrow();
    h.joinFolderIdentity.mockResolvedValueOnce("moved");
    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, retry)).rejects.toThrow(/Remove from list/);
    h.probe.mockResolvedValueOnce({
      hasContent: true,
      identity: { replicationEpoch: "changed", streamIdentity: "stream" },
    });
    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, retry)).rejects.toThrow(/Remove from list/);
    expect(h.enable).toHaveBeenCalledOnce();
    h.enable.mockRejectedValueOnce(new Error("offline again"));
    const again = await h.invoke(CHANNELS.cloudJoinWorkspace, retry);
    expect(again).toEqual({ pendingRoot: h.joinPayload.rootPath });
    expect(h.closeInterruptedJoin).toHaveBeenCalledTimes(2);
    expect(h.registry.get("joined")?.joinBootstrapPending).toBe(true);
    const completed = await h.invoke(CHANNELS.cloudJoinWorkspace, retry);
    expect(completed).toMatchObject({
      workspace: { rootPath: h.joinPayload.rootPath },
    });
    expect(
      [paused, again, completed].map((result) =>
        usageEventFor(CHANNELS.cloudJoinWorkspace, result, retry),
      ),
    ).toEqual([null, null, { name: "workspace_added", method: "join_cloud" }]);
    expect(h.enable).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: "joined" }), {
      joinBootstrap: true,
    });
    expect(h.registry.get("joined")?.joinBootstrapPending).toBeUndefined();
    expect(h.createFolder).toHaveBeenCalledOnce();
  });

  it("retains files without offering in-place retry if the folder cannot be identified", async () => {
    const h = await harness();
    h.joinFolderIdentity.mockResolvedValue(null);
    h.enable.mockRejectedValueOnce(new Error("offline"));
    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload)).rejects.toThrow(
      "Files stay in",
    );
    expect(h.removeJoinedWorkspace).toHaveBeenCalledOnce();
    expect(h.registry.has("joined")).toBe(false);
  });

  it("throws instead of pausing if the destination changes during a failed pull", async () => {
    const h = await harness();
    h.enable.mockImplementationOnce(async () => {
      h.joinFolderIdentity.mockResolvedValue("replacement");
      throw new Error("lost connection");
    });
    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload)).rejects.toThrow(
      "Files stay in",
    );
    expect(h.removeJoinedWorkspace).toHaveBeenCalledOnce();
    expect(h.registry.has("joined")).toBe(false);
    expect(h.steps).not.toContain("complete");
  });

  it("closes a restarted pull without completing the home if the account changes", async () => {
    const h = await harness();
    h.enable.mockRejectedValueOnce(new Error("offline"));
    await h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload);
    h.enable.mockImplementationOnce(async () => {
      h.cache.set({ ...credentials, userId: "another" });
    });
    await expect(
      h.invoke(CHANNELS.cloudJoinWorkspace, {
        ...h.joinPayload,
        rootPath: undefined,
        resume: true,
      }),
    ).rejects.toThrow(/session changed/);
    expect(h.closeInterruptedJoin).toHaveBeenCalledTimes(2);
    expect(h.registry.get("joined")?.joinBootstrapPending).toBe(true);
    expect(h.steps).not.toContain("complete");
  });

  it("stops a join when the account changes during folder confirmation", async () => {
    const h = await harness();
    h.confirmFolder.mockImplementationOnce(async () => {
      h.cache.set({ ...credentials, userId: "other" });
      return true;
    });
    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload)).rejects.toThrow(
      /session changed/,
    );
    expect(h.mkdir).not.toHaveBeenCalled();
  });

  it("rolls back a pending join when the account changes during the first pull", async () => {
    const h = await harness();
    h.enable.mockImplementationOnce(async () => {
      h.cache.clear();
    });
    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload)).rejects.toThrow(
      /session changed\. Choose the home again\. Files stay in/,
    );
    expect(h.steps).not.toContain("complete");
    expect(h.registry.has("joined")).toBe(false);
    expect(h.removeJoinedWorkspace).toHaveBeenCalledOnce();
  });

  it("validates protected-file passphrase before confirming or creating the join folder", async () => {
    const h = await harness();
    const { envelopeJson } = await wrapWorkspaceDataKey({
      dataKey: randomBytes(32),
      passphrase: "correct join passphrase",
      workspaceId: "joined",
    });
    h.fetchKeyEnvelope.mockImplementation(async () => {
      h.steps.push("key-envelope");
      return envelopeJson;
    });

    await expect(h.invoke(CHANNELS.cloudJoinWorkspace, h.joinPayload)).rejects.toThrow(
      /^Passphrase required to unlock synced secrets\.$/u,
    );
    expect(h.confirmFolder).not.toHaveBeenCalled();
    expect(h.mkdir).not.toHaveBeenCalled();
    expect(h.createFolder).not.toHaveBeenCalled();

    await expect(
      h.invoke(CHANNELS.cloudJoinWorkspace, { ...h.joinPayload, passphrase: "wrong passphrase" }),
    ).rejects.toThrow(/^Passphrase could not unlock synced secrets\.$/u);
    expect(h.confirmFolder).not.toHaveBeenCalled();
    expect(h.mkdir).not.toHaveBeenCalled();
    expect(h.createFolder).not.toHaveBeenCalled();

    h.steps.length = 0;
    await expect(
      h.invoke(CHANNELS.cloudJoinWorkspace, {
        ...h.joinPayload,
        passphrase: "correct join passphrase",
      }),
    ).resolves.toMatchObject({ workspace: { workspaceId: "joined" } });
    expect(h.steps.slice(0, 6)).toEqual([
      "probe",
      "key-envelope",
      "confirm-folder",
      "mkdir",
      "mark",
      "create",
    ]);
  });
});

it("keeps resume pinned to the original paused owner", async () => {
  const h = await harness();
  h.workspace.pausedRemote = { serverUrl: credentials.serverUrl, ownerUserId: "someone-else" };
  await expect(h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing" })).rejects.toThrow(
    "account that synced",
  );
  expect(h.claim).not.toHaveBeenCalled();
});

it("passes confirmAccountSwitch into cloudLogin.poll before credentials are saved", async () => {
  const h = await harness();
  h.login.poll.mockImplementationOnce(
    async (options?: {
      attempt?: number;
      confirmCredentials?: (c: typeof credentials) => Promise<boolean>;
    }) => {
      const ok = await options?.confirmCredentials?.(credentials);
      if (!ok) {
        throw new Error("Sign-in cancelled. dohc didn't remove anything from this computer.");
      }
      return { status: "complete" };
    },
  );
  h.confirmAccountSwitch.mockResolvedValueOnce(false);
  await expect(h.invoke(CHANNELS.cloudLoginPoll)).rejects.toThrow("Sign-in cancelled");
  expect(h.confirmAccountSwitch).toHaveBeenCalledOnce();
  expect(h.stop).not.toHaveBeenCalled();
});

it("reports a paused workspace's bound server URL in cloud status", async () => {
  const h = await harness();
  h.workspace.pausedRemote = {
    serverUrl: "https://self-host.example.test",
    ownerUserId: credentials.userId,
  };
  h.login.status.mockResolvedValue({ connected: false });
  await expect(h.invoke(CHANNELS.cloudStatus, { workspaceId: "existing" })).resolves.toMatchObject({
    workspaceSynced: false,
    workspaceServerUrl: "https://self-host.example.test",
  });
});

it("refuses enrollment when another sign-in replaced the initiating login attempt", async () => {
  const h = await harness();
  h.login.completedAttempt.mockResolvedValue(2);
  await expect(
    h.invoke(CHANNELS.cloudEnableSync, { workspaceId: "existing", loginAttempt: 1 }),
  ).rejects.toThrow("another sign-in replaced this session");
  expect(h.claim).not.toHaveBeenCalled();
  expect(h.setRemote).not.toHaveBeenCalled();
});

it("refuses to sync the home under a different account than the one shown", async () => {
  const h = await harness();
  await expect(
    h.invoke(CHANNELS.cloudEnableSync, {
      workspaceId: "existing",
      expectedSessionKey: chatShareSessionKey({ ...credentials, userId: "other" }),
    }),
  ).rejects.toThrow("another sign-in replaced this session");
  expect(h.claim).not.toHaveBeenCalled();
  expect(h.setRemote).not.toHaveBeenCalled();
});
