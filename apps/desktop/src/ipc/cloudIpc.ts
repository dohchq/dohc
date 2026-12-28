import type { z } from "zod";
import { withWorkspaceSyncTransition } from "../workspaces/stopWorkspaceSync";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";
import { shareViewWriterOf } from "../workspaces/shareWriteGate";
import { ownActorPresentation } from "../workspaces/actorPresentation";
import { CHANNELS } from "./channels";
import { registerOperations } from "./operationTable";
import {
  CloudEnableSyncPayload,
  workspaceSyncOperations,
  type CloudStopSyncResult,
  CloudJoinWorkspacePayload,
  CloudJoinWorkspaceResult,
  CloudLoginStartPayload,
  CloudLoginStartResult,
  CloudLoginPollPayload,
  CloudLoginPollResult,
  CloudStatusPayload,
  CloudStatusResult,
  type WindowAccountAnswer,
} from "./contracts/accounts";
import { SyncStatusResult } from "./contracts/capture";
import { WorkspaceSummary } from "./contracts/workspaces";
import {
  adoptCompletedCloudLoginSession,
  runCloudLogoutTransition,
  type CloudLogin,
} from "../workspaces/cloudLogin";
import { SIGN_IN_UNFINISHED, signedInServerName } from "../workspaces/cloudConfiguration";
import { chatShareSessionKey } from "../mainChatIpcHandlers";
import {
  assertSyncEnrollmentCredentials,
  workspaceRemoteMatchesCredentials,
} from "../workspaces/chatRelayIdentity";
import { requireCredentials } from "../workspaces/credentialScopedOperation";
import { parseSyncCode, relayUrlsMatch } from "../workspaces/syncCode";
import { pendingJoinFor } from "../workspaces/cloudSyncedHomes";
import { folderSegment } from "./workspaceRegistryIpc";
import { firstFreeFolderName } from "./workspaceFolderNameIpc";
import { isInsideOrUnknownSync } from "../security/pathContainment";
import { existingAncestor } from "../workspaces/workspaceFiles";
import {
  RelayClaimRefusedError,
  RelayUnauthorizedError,
  RelayWorkspaceUnavailableError,
  type RelayWorkspaceBootstrapResult,
} from "@dohc/workspace-contracts/relay";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import type { CloudCredentials, RemovedSignIn } from "../workspaces/cloudCredentialStore";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { CreatedWorkspace } from "../workspaces/createWorkspaceFolder";
import type { createReceivedShareEngineAccess } from "../workspaces/receivedShareEngineAccess";
import type { EngineRelayWorkspaceClient } from "../workspaces/engineRelayClient";
import { NOT_ON_SERVER } from "../workspaces/syncFailureWords";
import { cloudSyncFolderCancelledError } from "../workspaces/cloudSyncFolder";
import type { createJoinedWorkspaceRunner } from "../workspaces/createJoinedWorkspace";
import { machineRoots } from "../workspaces/machineRoots";
import {
  assertServerKeepsWorkspace,
  type fetchRelayKeyEnvelope,
  type probeRelayWorkspace,
} from "../workspaces/relayWorkspaceProbe";
import {
  createSetupRetry,
  failureCode,
  setupStopped,
  type SetupRetry,
} from "../workspaces/setupRetry";
import type { readSyncHistory } from "../workspaces/syncHistory";
import type {
  readWorkspaceSecretState,
  readWorkspaceDataKeyForEnrollment,
  WorkspaceSecretState,
} from "../workspaces/workspaceSecretEnrollmentState";
import {
  unlockWorkspaceKeyEnvelope,
  type enrollWorkspaceKeyEnvelope,
} from "../workspaces/workspaceKeyEnvelopeEnrollment";
import type { bootstrapJoinedWorkspace } from "../workspaces/workspaceJoinEnrollment";
import { SecretFileStoreError, type installWorkspaceDataKey } from "../workspaces/workspaceDataKey";

export function registerCloudIpcHandlers<
  Sender,
  Event extends { sender: Sender },
  Operation extends {
    readonly workspace: RegistryEntry & { readonly attachmentId: symbol };
    readonly signal: AbortSignal;
    assertCurrent(): void;
  },
>(dependencies: {
  registerHandler(channel: string, handler: (event: Event, payload: unknown) => unknown): void;
  assertTrustedSender(event: Event): void;
  cloudLogin(): Pick<
    CloudLogin,
    "start" | "poll" | "status" | "logout" | "credentials" | "completedAttempt"
  >;
  afterPublication?(change: () => Promise<void>): Promise<void>;
  clearCachedCredentials(): void;
  /** The same, for signing out, which leaves the windows nobody's. */
  signOutCachedCredentials(): void;
  /** Ends a session Disconnect removed from this computer on its server, in the background. */
  endSession(session: RemovedSignIn): void;
  clearAccountCaches?: () => Promise<void>;
  refreshCredentialCache(): Promise<void>;
  warmCredentialCache(): Promise<void>;
  currentCredentials(): CloudCredentials | null;
  sessionChanging(): boolean;
  windowAccount(): z.infer<typeof WindowAccountAnswer>;
  localInstallationId(): string;
  loadAndCacheCurrentCredentials(): Promise<CloudCredentials | null>;
  closeAllRelayTransportWorkspaces(options?: { accountChanged?: boolean }): Promise<void>;
  activity: {
    stopEngines(): Promise<void>;
    enableCloud(workspace: RegistryEntry, options?: { joinBootstrap?: boolean }): Promise<unknown>;
    isCloudActive(workspaceId: string): boolean;
    protectedFilesUnlocked(
      workspace: RegistryEntry,
      options?: { confirmed?: boolean },
    ): Promise<void>;
    getStatus(workspaceId: string): SyncStatusResult;
  };
  currentWorkspaceId(sender: Sender): string | null;
  stopWorkspaceSync(operation: Operation): Promise<CloudStopSyncResult>;
  syncPauseFor(workspace: RegistryEntry): SyncStatusResult["syncPause"];
  reconcileCloud(): void;
  notifyCloudSessionChanged(phase: "changing" | "ready"): void;
  // One session change's two broadcasts. `sessionKey`: the incoming session's.
  cloudSessionChange(sessionKey: () => string | null): {
    notifySessionChanging(): void;
    notifyCloudSessionChanged(): void;
  };
  notifyRenderer(): void;
  findWorkspace(workspaceId: string): RegistryEntry | null;
  listWorkspaces(): RegistryEntry[];
  engineDaemonStartup(): Promise<unknown>;
  requireEngineSessions(): EngineWorkspaceSessions;
  currentEngineSessions(): EngineWorkspaceSessions | null;
  withRendererWorkspaceOperation<Result>(
    sender: Sender,
    workspaceId: string,
    inactiveMessage: string,
    work: (operation: Operation) => Result | Promise<Result>,
  ): Promise<Result>;
  receivedShareEngine: Pick<
    ReturnType<typeof createReceivedShareEngineAccess>,
    "workspaceForRegistered"
  >;
  readWorkspaceSecretState: typeof readWorkspaceSecretState;
  readWorkspaceDataKeyForEnrollment: typeof readWorkspaceDataKeyForEnrollment;
  assertWritableWorkspace(workspace: RegistryEntry): void;
  assertCanStartSync(
    workspace: RegistryEntry,
    signal: AbortSignal,
    retry: SetupRetry,
  ): Promise<void>;
  relayClientForWorkspace(input: {
    workspaceId: string;
    rootPath: string;
    attachmentId?: symbol;
    accountId: string;
    relay: { baseUrl: string; token: string };
  }): EngineRelayWorkspaceClient;
  enrollWorkspaceKeyEnvelope: typeof enrollWorkspaceKeyEnvelope;
  installWorkspaceDataKey: typeof installWorkspaceDataKey;
  setWorkspaceRemote(
    workspaceId: string,
    remote: NonNullable<RegistryEntry["remote"]>,
  ): Promise<void>;
  readSyncHistory: typeof readSyncHistory;
  /** Sends the Collections this computer keeps to the workspace's server, or rejects with why one couldn't go. */
  sendCollectionsUp(
    workspace: RegistryEntry,
    credentials: CloudCredentials,
    retry: SetupRetry,
  ): Promise<void>;
  /** Sends, in the background, the Collections this computer still keeps once the workspace syncs. */
  sendCollectionsUpLater(workspace: RegistryEntry): void;
  usableRoot(rootPath: string): string;
  defaultJoinRoot(): string;
  joinFolderIdentity(workspace: CreatedWorkspace): Promise<string | null>;
  closeInterruptedJoin(workspace: CreatedWorkspace): Promise<void>;
  confirmAccountSwitch(credentials: CloudCredentials, event: Event): Promise<boolean>;
  confirmNewWorkspaceFolder(rootPath: string, event: Event): Promise<boolean>;
  readdir(rootPath: string): Promise<string[]>;
  mkdir(rootPath: string, options: { recursive: boolean }): Promise<unknown>;
  probeRelayWorkspace: typeof probeRelayWorkspace;
  fetchRelayKeyEnvelope: typeof fetchRelayKeyEnvelope;
  createJoinedWorkspace: ReturnType<typeof createJoinedWorkspaceRunner>;
  bootstrapJoinedWorkspace: typeof bootstrapJoinedWorkspace;
  refreshNativeWorkspaceSurfaces(): void;
  openWorkspaceActivity(
    workspace: CreatedWorkspace,
    options: { afterActivityOpen: () => Promise<void> },
  ): Promise<unknown>;
  completeWorkspaceJoinBootstrap(workspaceId: string): unknown;
  desktopMarks: { mark(name: string): void; measureSince(name: string, start: string): unknown };
}): void {
  const {
    registerHandler,
    assertTrustedSender,
    cloudLogin,
    clearCachedCredentials,
    signOutCachedCredentials,
    refreshCredentialCache,
    warmCredentialCache,
    currentCredentials,
    loadAndCacheCurrentCredentials,
    closeAllRelayTransportWorkspaces,
    activity,
    currentWorkspaceId,
    stopWorkspaceSync,
    syncPauseFor,
    reconcileCloud,
    notifyCloudSessionChanged,
    cloudSessionChange,
    notifyRenderer,
    findWorkspace,
    engineDaemonStartup,
    requireEngineSessions,
    currentEngineSessions,
    withRendererWorkspaceOperation,
    receivedShareEngine,
    readWorkspaceSecretState,
    readWorkspaceDataKeyForEnrollment,
    assertWritableWorkspace,
    relayClientForWorkspace,
    enrollWorkspaceKeyEnvelope,
    installWorkspaceDataKey,
    setWorkspaceRemote,
    readSyncHistory,
    sendCollectionsUp,
    sendCollectionsUpLater,
    usableRoot,
    confirmAccountSwitch,
    confirmNewWorkspaceFolder,
    readdir,
    mkdir,
    probeRelayWorkspace,
    fetchRelayKeyEnvelope,
    createJoinedWorkspace,
    bootstrapJoinedWorkspace,
    refreshNativeWorkspaceSurfaces,
    openWorkspaceActivity,
    completeWorkspaceJoinBootstrap,
    desktopMarks,
  } = dependencies;

  // A sign-in was saved, but its credentials couldn't be read then, so homes
  // that already sync have no engine until a later read of them works.
  let reconcileOwed = false;
  const afterPublication =
    dependencies.afterPublication ?? ((change: () => Promise<void>) => change());

  registerHandler(CHANNELS.cloudLoginStart, async (event, payload) => {
    assertTrustedSender(event);
    const input = CloudLoginStartPayload.parse(payload ?? {});
    return CloudLoginStartResult.parse(await cloudLogin().start(input.serverUrl));
  });

  registerHandler(CHANNELS.cloudLoginPoll, async (event, payload) => {
    assertTrustedSender(event);
    const input = CloudLoginPollPayload.parse(payload ?? {});
    const result = await cloudLogin().poll({
      ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
      confirmCredentials: (incoming) => confirmAccountSwitch(incoming, event),
    });
    if (result.status === "complete") {
      // The incoming session's identity, computed before anything is
      // cleared: the immediate broadcast says where the session is going, so
      // a same-account rotation carries the same key and mounted views keep
      // their rows instead of reading a signed-out interim as a switch.
      // A read that fails here fails again below, which this handler reports.
      const incomingKey = chatShareSessionKey(
        await cloudLogin()
          .credentials()
          .catch(() => null),
      );
      // A completed login can rotate the bearer token without changing the
      // server or user id. Rebuild every relay-bound engine from the new
      // credential snapshot instead of letting an existing engine keep the
      // previous token.
      await afterPublication(() =>
        adoptCompletedCloudLoginSession({
          clearCachedCredentials: () => clearCachedCredentials(),
          stopEngines: async () => await activity.stopEngines(),
          closeRelayTransportWorkspaces: async () =>
            await closeAllRelayTransportWorkspaces({ accountChanged: true }),
          refreshCredentialCache: async () => {
            reconcileOwed = true;
            await refreshCredentialCache();
            reconcileOwed = false;
          },
          // Attach engines to already-open cloud-enabled workspaces that were
          // opened local-only because no session existed yet.
          reconcileCloud,
          ...cloudSessionChange(() => incomingKey),
        }),
      ).catch((error: unknown) => {
        console.error(`[desktop] sign-in saved, change to it failed: ${failureCode(error)}`);
        throw new Error(SIGN_IN_UNFINISHED, { cause: error });
      });
    }
    return CloudLoginPollResult.parse(result);
  });

  registerHandler(CHANNELS.cloudStatus, async (event, payload) => {
    assertTrustedSender(event);
    const input = CloudStatusPayload.parse(payload ?? {});
    const status = await cloudLogin().status();
    await warmCredentialCache();
    if (reconcileOwed && currentCredentials() && !dependencies.sessionChanging()) {
      reconcileOwed = false;
      reconcileCloud();
    }
    let workspace: RegistryEntry | undefined;
    let workspaceSecretState: WorkspaceSecretState | undefined;
    if (input.workspaceId) {
      // The shell asks at mount, which can precede the daemon handshake now
      // that the window loads during it.
      await engineDaemonStartup();
      const sessions = requireEngineSessions();
      ({ workspace, workspaceSecretState } = await withRendererWorkspaceOperation(
        event.sender,
        input.workspaceId,
        "This workspace is no longer active.",
        async (operation) => {
          return {
            workspace: operation.workspace,
            workspaceSecretState: await readWorkspaceSecretState(
              receivedShareEngine.workspaceForRegistered(operation.workspace),
              sessions,
            ),
          };
        },
      ));
    }
    const sessionKey = chatShareSessionKey(currentCredentials());
    return CloudStatusResult.parse({
      ...status,
      ...(sessionKey === null ? {} : { sessionKey }),
      settled: !dependencies.sessionChanging(),
      account: dependencies.windowAccount(),
      ownPresentation: ownActorPresentation(
        dependencies.localInstallationId(),
        currentCredentials(),
      ),
      ...(input.workspaceId
        ? {
            workspaceSyncOwned: !!workspace && !shareViewIsPresent(workspace.shareView),
            workspaceSynced: !!workspace?.remote,
            ...(workspace?.remote || workspace?.pausedRemote
              ? { workspaceServerUrl: (workspace.remote ?? workspace.pausedRemote)!.serverUrl }
              : {}),
            ...(!shareViewIsPresent(workspace?.shareView) && workspace?.syncPause
              ? { syncPause: syncPauseFor(workspace) }
              : {}),
            ...(shareViewIsPresent(workspace?.shareView)
              ? {
                  joinedBySignedInAccount:
                    shareViewWriterOf(workspace?.shareView ?? {}, currentCredentials()) !== "other",
                }
              : {}),
            workspaceSyncConnected:
              !!workspace?.remote &&
              workspaceRemoteMatchesCredentials(workspace.remote, currentCredentials()),
            ...(workspaceSecretState ? { workspaceSecretState } : {}),
          }
        : {}),
    });
  });

  registerHandler(CHANNELS.cloudLogout, async (event) => {
    assertTrustedSender(event);
    await afterPublication(() =>
      runCloudLogoutTransition({
        clearCachedCredentials: () => signOutCachedCredentials(),
        logout: async () => {
          const removed = await cloudLogin().logout();
          if (removed) dependencies.endSession(removed);
        },
        clearAccountCaches: dependencies.clearAccountCaches,
        stopEngines: () => activity.stopEngines(),
        closeRelayTransportWorkspaces: () =>
          closeAllRelayTransportWorkspaces({ accountChanged: true }),
        // Scope-free: logout changes every workspace's sync state at once.
        notifyWorkspaceActivity: () => notifyRenderer(),
        // Logout is a one-event transition to a known state: signed out. The
        // key change is what makes every view clear and refresh.
        notifyCloudSessionChanged: () => notifyCloudSessionChanged("ready"),
      }),
    );
  });

  // Enabling sync claims the workspace id. The first claimant owns it. The
  // owner can retry, and another account gets the relay's fixed 404. The
  // handler then records the verified binding and starts the merge engine.
  registerHandler(CHANNELS.cloudEnableSync, async (event, payload) => {
    assertTrustedSender(event);
    const input = CloudEnableSyncPayload.parse(payload);
    // Once the home is saved as synced, sync is on whatever fails next: the
    // engine tries again by itself, and its status says what it waits for.
    let saved: SyncStatusResult | null = null;
    // What the log says setup was doing when it stopped.
    let step = "sign-in";
    let server = "";
    let alreadySyncs = false;
    const status = () => SyncStatusResult.parse(activity.getStatus(input.workspaceId));
    const afterSaving = (error: unknown) =>
      console.error(
        `[desktop] sync is on, but a later step of its setup failed: ${failureCode(error)}`,
      );
    return withRendererWorkspaceOperation(
      event.sender,
      input.workspaceId,
      "Sync setup stopped because this window changed workspaces.",
      (operation) =>
        withWorkspaceSyncTransition(input.workspaceId, async () => {
          operation.assertCurrent();
          const workspace = operation.workspace;
          // A received share replicates through its pinned share lane. Enrolling its
          // projection as an owned workspace would claim someone else's filtered
          // copy and creates another engine-open path that has no reason to exist.
          assertWritableWorkspace(workspace);
          const credentials = await loadAndCacheCurrentCredentials();
          operation.assertCurrent();
          if (!credentials) throw new Error("Sign in to your server first.");
          const account = chatShareSessionKey(credentials);
          const assertExpectedSession = async () => {
            if (
              (input.loginAttempt !== undefined &&
                (await cloudLogin().completedAttempt()) !== input.loginAttempt) ||
              (input.expectedSessionKey !== undefined && input.expectedSessionKey !== account) ||
              dependencies.sessionChanging() ||
              chatShareSessionKey(currentCredentials()) !== account
            ) {
              throw new Error("Sync setup stopped because another sign-in replaced this session.");
            }
          };
          await assertExpectedSession();
          operation.assertCurrent();
          if (!credentials.relayUrl) {
            throw new Error("Sync requires a relay URL.");
          }
          server = signedInServerName(credentials);
          const retry = createSetupRetry({
            signal: operation.signal,
            assertCurrent: async () => {
              operation.assertCurrent();
              const token = currentCredentials()?.token;
              if (token === undefined)
                throw new Error(
                  "dohc couldn't turn on sync because you're signed out. Sign in, then turn on sync again.",
                );
              // A renewed session ends setup too: its requests still carry the old one.
              if (token !== credentials.token)
                throw new Error(
                  "Sync setup stopped because another sign-in replaced this session.",
                );
              await assertExpectedSession();
              operation.assertCurrent();
            },
          });
          assertSyncEnrollmentCredentials(workspace, credentials);
          const relay = {
            baseUrl: credentials.relayUrl,
            token: credentials.token,
          };
          const daemonRelay = relayClientForWorkspace({
            workspaceId: workspace.workspaceId,
            accountId: credentials.userId,
            rootPath: workspace.rootPath,
            attachmentId: workspace.attachmentId,
            relay,
          });
          const keyOnlyUpdate =
            input.passphrase !== undefined &&
            workspace.remote !== undefined &&
            workspaceRemoteMatchesCredentials(workspace.remote, credentials) &&
            activity.isCloudActive(workspace.workspaceId);
          alreadySyncs = keyOnlyUpdate;
          if (!keyOnlyUpdate) {
            step = "forms";
            await dependencies.assertCanStartSync(workspace, operation.signal, retry);
            operation.assertCurrent();
            await assertExpectedSession();
            operation.assertCurrent();
            // A folder removed from the list and added again has no saved
            // server, but its own history still says it synced.
            if (
              workspace.remote ||
              workspace.pausedRemote ||
              ["synced", "unknown"].includes(await readSyncHistory(workspace.rootPath))
            ) {
              step = "probe";
              await retry
                .run(() =>
                  assertServerKeepsWorkspace(
                    (signal) =>
                      probeRelayWorkspace({ workspaceId: workspace.workspaceId, relay, signal }),
                    { signal: operation.signal },
                  ),
                )
                .catch((error: unknown) => {
                  if (!(error instanceof RelayWorkspaceUnavailableError)) throw error;
                  throw new RelayClaimRefusedError(
                    `Sync stopped. ${NOT_ON_SERVER} Your work is still on this computer.`,
                  );
                });
            }
            operation.assertCurrent();
            await assertExpectedSession();
            operation.assertCurrent();
            step = "claim";
            await retry.run(() => daemonRelay.claim());
            operation.assertCurrent();
          }
          step = "key";
          const sessions = currentEngineSessions();
          if (!sessions) {
            throw new Error("Rust engine workspace sessions are unavailable.");
          }
          const dataKey = await readWorkspaceDataKeyForEnrollment(
            receivedShareEngine.workspaceForRegistered(workspace),
            sessions,
          );
          operation.assertCurrent();
          const hasLocalKey = Buffer.isBuffer(dataKey);
          await assertExpectedSession();
          operation.assertCurrent();
          await enrollWorkspaceKeyEnvelope({
            workspaceId: workspace.workspaceId,
            dataKey,
            // A home already saved here keeps the server's key copy, unless the
            // person typed a passphrase to replace it.
            resume:
              input.passphrase === undefined &&
              (workspace.pausedRemote !== undefined || workspace.remote !== undefined),
            ...(input.passphrase === undefined ? {} : { passphrase: input.passphrase }),
            transport: {
              ...daemonRelay,
              // The same wrapped bytes go again, which the server accepts.
              uploadKeyEnvelope: (envelope) =>
                retry.run(() => daemonRelay.uploadKeyEnvelope(envelope)),
              downloadKeyEnvelope: () => retry.run(() => daemonRelay.downloadKeyEnvelope()),
            },
            installDataKey: async (unwrapped) =>
              await installWorkspaceDataKey(workspace.rootPath, unwrapped),
          });
          operation.assertCurrent();
          if (!keyOnlyUpdate) {
            // Before any file syncs, so no other computer sees a Collection's folder before its records are on the server.
            await assertExpectedSession();
            operation.assertCurrent();
            step = "collections";
            await sendCollectionsUp(workspace, credentials, retry);
            await assertExpectedSession();
            operation.assertCurrent();
            step = "save";
            // Read first, so nothing can fail between saving and knowing it.
            const before = status();
            await setWorkspaceRemote(workspace.workspaceId, {
              serverUrl: credentials.serverUrl,
              ownerUserId: credentials.userId,
            });
            saved = before;
            // A Collection made here while the others went up stayed here. New ones go to the server from now on.
            sendCollectionsUpLater(workspace);
            await activity.enableCloud(workspace).catch(afterSaving);
          }
          if (dataKey !== "missing" || input.passphrase !== undefined) {
            await activity.protectedFilesUnlocked(workspace, {
              confirmed: hasLocalKey || input.passphrase !== undefined,
            });
          }
          return status();
        }),
    ).catch((error: unknown) => {
      if (!saved) {
        console.error(`[desktop] sync setup stopped: step=${step} ${failureCode(error)}`);
        throw setupStopped(error, { server, alreadySyncs }) ?? error;
      }
      afterSaving(error);
      try {
        return status();
      } catch {
        // The home closed meanwhile. It syncs again when it opens.
        return saved;
      }
    });
  });

  registerOperations<typeof workspaceSyncOperations, Event, Operation>(
    {
      handle: registerHandler,
      assertTrustedSender,
      withActiveWorkspace: (event: Event, workspaceId, message, work) =>
        withRendererWorkspaceOperation(event.sender, workspaceId, message, work),
    },
    workspaceSyncOperations,
    {
      cloudStopSync: async (_input, { event }) => {
        const workspaceId = currentWorkspaceId(event.sender);
        if (!workspaceId) throw new Error("Open a workspace to stop its sync.");
        return withRendererWorkspaceOperation(
          event.sender,
          workspaceId,
          "This window changed workspaces. Open the workspace again to check its sync.",
          (operation) => stopWorkspaceSync(operation),
        );
      },
    },
  );

  // Join a synced workspace on this machine. Everything
  // is validated before any local state is created, so a mistyped code can
  // never mint an empty workspace; the first pull brings files, history,
  // and chats through the same engine sync path every later pull uses.
  const joining = new Set<string>();
  registerHandler(CHANNELS.cloudJoinWorkspace, async (event, payload) => {
    assertTrustedSender(event);
    const input = CloudJoinWorkspacePayload.parse(payload);
    const parsed = parseSyncCode(input.syncCode);
    if (!parsed) {
      throw new Error(
        "That does not look like a workspace code. Copy it again from the other computer.",
      );
    }
    if (joining.has(parsed.workspaceId)) throw new Error("This home is already downloading.");
    joining.add(parsed.workspaceId);
    try {
      return await machineRoots.withReservations((reserveRoot) =>
        download(event, input, parsed, reserveRoot),
      );
    } finally {
      joining.delete(parsed.workspaceId);
    }
  });

  async function download(
    event: Event,
    input: CloudJoinWorkspacePayload,
    parsed: NonNullable<ReturnType<typeof parseSyncCode>>,
    reserveRoot: (rootPath: string) => Promise<void>,
  ) {
    const credentials = requireCredentials(await loadAndCacheCurrentCredentials());
    const sessionChanged = new Error("Your server session changed. Choose the home again.");
    function assertJoinSession() {
      const current = currentCredentials();
      if (
        dependencies.sessionChanging() ||
        current?.token !== credentials.token ||
        chatShareSessionKey(current) !== input.sessionKey ||
        chatShareSessionKey(credentials) !== input.sessionKey
      ) {
        throw sessionChanged;
      }
    }
    assertJoinSession();
    if (!credentials.relayUrl || !relayUrlsMatch(credentials.relayUrl, parsed.relayUrl)) {
      // Security gate, not cosmetics: the session token is only ever sent to
      // the relay this machine signed in with — never to a URL that arrived
      // inside a pasted code.
      throw new Error(
        "This workspace syncs through a different server than the one you are signed in to. " +
          "Connect to the server that hosts this workspace, then join again.",
      );
    }
    const existing = findWorkspace(parsed.workspaceId);
    const recovery = existing && pendingJoinFor(existing, input.sessionKey);
    const unsafeRetry =
      "dohc could not verify this unfinished download. In Manage workspaces, choose Remove from list for this home, then join again. Its files stay in their folder.";
    if (
      input.resume &&
      (!existing ||
        !recovery ||
        input.rootPath ||
        (existing.remote && !workspaceRemoteMatchesCredentials(existing.remote, credentials)))
    ) {
      throw new Error(unsafeRetry);
    }
    if (existing && !input.resume) {
      if (existing.joinBootstrapPending) throw new Error(unsafeRetry);
      throw new Error("This workspace is already on this computer.");
    }
    const custom = input.rootPath ? usableRoot(input.rootPath) : null;
    const existingEntries = custom
      ? await readdir(custom).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        })
      : [];
    if (existingEntries.length > 0) {
      throw new Error(
        "Choose an empty folder. The synced workspace's files will be placed inside it.",
      );
    }
    const relay = { baseUrl: credentials.relayUrl, token: credentials.token };
    async function requireSeparateFolder(path: string) {
      const real = await existingAncestor(path);
      for (const entry of dependencies.listWorkspaces()) {
        if (entry.workspaceId === parsed.workspaceId) continue;
        if (
          isInsideOrUnknownSync(entry.rootPath, path) ||
          isInsideOrUnknownSync(entry.rootPath, real)
        ) {
          throw new Error("Choose an empty folder outside your other workspaces.");
        }
      }
    }
    async function checkRecoveryFolder(entry: RegistryEntry) {
      await requireSeparateFolder(entry.rootPath);
      if (
        !recovery?.folder ||
        (await dependencies.joinFolderIdentity(entry).catch(() => null)) !== recovery.folder ||
        findWorkspace(entry.workspaceId)?.joinRecovery?.folder !== recovery.folder
      )
        throw new Error(unsafeRetry);
      assertJoinSession();
    }
    let probe: RelayWorkspaceBootstrapResult;
    try {
      probe = await probeRelayWorkspace({
        workspaceId: parsed.workspaceId,
        relay,
      });
      if (!probe.hasContent) {
        throw new Error(
          "That workspace has not synced anything yet. Check that sync is on for it on the other computer, then try again.",
        );
      }
      assertJoinSession();
      const envelopeJson = await fetchRelayKeyEnvelope({ workspaceId: parsed.workspaceId, relay });
      if (existing && recovery) {
        if (
          !probe.identity ||
          probe.identity.replicationEpoch !== recovery.identity?.replicationEpoch ||
          probe.identity.streamIdentity !== recovery.identity.streamIdentity
        )
          throw new Error(unsafeRetry);
      }
      if (envelopeJson !== null) {
        await unlockWorkspaceKeyEnvelope({
          workspaceId: parsed.workspaceId,
          envelopeJson,
          passphrase: input.passphrase,
          // A home can gain protected files while its first download is paused.
          installDataKey: async (key) => {
            if (!existing) return;
            await checkRecoveryFolder(existing);
            await installWorkspaceDataKey(existing.rootPath, key);
          },
        });
      }
    } catch (error) {
      if (error instanceof RelayWorkspaceUnavailableError) {
        throw new Error(
          "No synced workspace matches that code for your account. Check the code and that you are signed in with the same account.",
        );
      }
      if (error instanceof RelayUnauthorizedError) {
        throw new Error("Your server session expired. Sign in again, then try again.");
      }
      throw error;
    }
    assertJoinSession();
    // The bootstrap binds the engine's relay client, and a join can start
    // before the daemon handshake now that the window loads during it.
    await engineDaemonStartup();
    assertJoinSession();

    let paused = false;
    const populate = async (created: CreatedWorkspace) => {
      let pulling = false;
      try {
        await openWorkspaceActivity(created, {
          afterActivityOpen: () =>
            withWorkspaceSyncTransition(created.workspaceId, async () => {
              assertJoinSession();
              const current = findWorkspace(created.workspaceId);
              if (
                !current?.joinBootstrapPending ||
                current.rootPath !== created.rootPath ||
                (recovery && pendingJoinFor(current, input.sessionKey)?.folder !== recovery.folder)
              )
                throw new Error(unsafeRetry);
              await setWorkspaceRemote(created.workspaceId, {
                serverUrl: credentials.serverUrl,
                ownerUserId: credentials.userId,
              });
              assertJoinSession();
              // The first successful pull materializes files and commits its cursor
              // before this engine may push. A restart keeps the same ordering.
              pulling = true;
              await activity.enableCloud(created, { joinBootstrap: true });
              pulling = false;
              assertJoinSession();
              completeWorkspaceJoinBootstrap(created.workspaceId);
            }),
        });
      } catch (cause) {
        // Let the failed open unwind without launching ordinary workspace hooks.
        // Only a verified owner download can outlive its first pull.
        const entry = findWorkspace(created.workspaceId);
        const pin = entry && pendingJoinFor(entry, input.sessionKey);
        if (!pin?.folder || entry?.rootPath !== created.rootPath) throw cause;
        // A retry has no fresh registration for the join runner to roll back.
        // Stop its engine even if the session changed while it was pulling.
        await dependencies.closeInterruptedJoin(created);
        if (!pulling) throw cause;
        assertJoinSession();
        if (
          !entry.remote ||
          !workspaceRemoteMatchesCredentials(entry.remote, credentials) ||
          (await dependencies.joinFolderIdentity(created).catch(() => null)) !== pin.folder
        )
          throw cause;
        assertJoinSession();
        paused = true;
      }
    };

    if (existing && recovery) {
      await checkRecoveryFolder(existing);
      await populate(existing);
      notifyRenderer();
      return CloudJoinWorkspaceResult.parse(
        paused
          ? { pendingRoot: existing.rootPath }
          : { workspace: findWorkspace(existing.workspaceId) },
      );
    }

    const confirm = async (path: string) => {
      if (!(await confirmNewWorkspaceFolder(path, event))) {
        throw cloudSyncFolderCancelledError();
      }
      await requireSeparateFolder(path);
      assertJoinSession();
    };
    const reserveDefault = async () => {
      const base = dependencies.defaultJoinRoot();
      const name =
        folderSegment(input.preferredName ?? "") ?? folderSegment(parsed.workspaceId) ?? "Home";
      const reserved = await firstFreeFolderName(base, name, usableRoot, async (path) => {
        await confirm(path);
        await reserveRoot(path);
        await mkdir(base, { recursive: true });
        try {
          await mkdir(path, { recursive: false });
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          return false;
        }
      });
      return usableRoot(`${base}/${reserved}`);
    };
    const rootPath = custom ?? (await reserveDefault());
    if (custom) {
      await confirm(custom);
      await reserveRoot(custom);
      await mkdir(custom, { recursive: true });
    }
    assertJoinSession();
    let summary!: ReturnType<typeof WorkspaceSummary.parse>;
    desktopMarks.mark("workspace-join-start");
    await createJoinedWorkspace({
      workspaceId: parsed.workspaceId,
      rootPath,
      newFolderOnly: true,
      prepare: async (created) => {
        assertJoinSession();
        summary = WorkspaceSummary.parse(created);
        // Bootstrap the relay coordinate through a capture-free daemon session
        // before registration exposes the workspace or activity.open can build
        // capture and start its watcher. An unset relay is claimed; otherwise
        // the pristine daemon adopts the relay's existing epoch and stream with
        // its own new origin. The bootstrap session closes before the captured
        // activity session opens.
        const daemonRelay = relayClientForWorkspace({
          workspaceId: parsed.workspaceId,
          accountId: credentials.userId,
          rootPath: created.rootPath,
          relay,
        });
        await bootstrapJoinedWorkspace({
          workspaceId: parsed.workspaceId,
          identity: probe.identity,
          ...(input.passphrase === undefined ? {} : { passphrase: input.passphrase }),
          transport: daemonRelay,
          installDataKey: async (unwrapped) =>
            await installWorkspaceDataKey(created.rootPath, unwrapped),
        });

        const folder = await dependencies.joinFolderIdentity(created);
        assertJoinSession();
        return {
          ...created,
          joinBootstrapPending: true,
          joinedCopy: true,
          ...(folder && probe.identity
            ? { joinRecovery: { folder, identity: probe.identity, sessionKey: input.sessionKey } }
            : {}),
        };
      },
      populate: async (created) => {
        refreshNativeWorkspaceSurfaces();

        await populate(created);
      },
      rollbackLabel: "join",
      cleanupFailureMessage: `dohc could not close the failed download. Files stay in ${rootPath}. Restart dohc. If this folder appears in the workspace list, choose Remove from list on its row in Manage workspaces before joining again. Its folder stays. Then choose another empty folder.`,
      failure: (error) => {
        if (error === sessionChanged)
          return new Error(
            sessionChanged.message +
              " Files stay in " +
              rootPath +
              ". Choose a new folder when you try again.",
          );
        if (error instanceof SecretFileStoreError && error.code === "key-install-unsupported") {
          return new Error(
            `This drive cannot store the workspace's secret key safely. Files stay in ${rootPath}. Choose an empty folder on an NTFS, APFS, or ext4 drive to try again.`,
          );
        }
        if (
          error instanceof Error &&
          /^(?:Passphrase required|Passphrase could not)\b/u.test(error.message)
        ) {
          return new Error(
            `${error.message} Files stay in ${rootPath}. dohc will use a new folder when you try again.`,
          );
        }
        return new Error(
          `dohc could not download the workspace. Files stay in ${rootPath}. Check your connection, then try again in a new folder.`,
        );
      },
    });
    if (!paused) desktopMarks.measureSince("workspace-join", "workspace-join-start");
    // Scope-free: the join added a registry entry no window has active yet.
    notifyRenderer();
    return CloudJoinWorkspaceResult.parse(
      paused ? { pendingRoot: summary.rootPath } : { workspace: summary },
    );
  }
}
