import { installedReaderConfig } from "./installedReaderConfig";
import { waitForEnginePublicationGate } from "./testEnginePublicationGate";
import type { App, Dialog } from "electron";
import {
  EngineWorkspaceSessions,
  type EngineDaemonLifecycle,
  type EngineWorkspace,
  type createRustEngineDaemon as createRustEngineDaemonImplementation,
  type defaultEngineBinaryPath as defaultEngineBinaryPathImplementation,
} from "@dohc/workspace-engine-client/daemon";
import {
  EngineRelayClient,
  type EngineRelayClientOptions,
  RelayConfiguredDaemonClientSource,
  RelayTransportRouteGuard,
} from "./engineRelayClient";
import {
  CAPTURE_INITIAL_SETTLED_EVENT,
  CAPTURE_MOMENT_RECORDED_EVENT,
  CAPTURE_OPEN_FILE_MOVED_EVENT,
  CAPTURE_WRITE_DEFERRED_EVENT,
  COLLECTIONS_PROJECTED_EVENT,
  bridgeCaptureEventsToRenderer,
  bridgeHeldFile,
  bridgeNoAtomicPlacement,
  scopeOf,
} from "./captureActivityBridge";
import { bridgeAutomationClaimsToExecutors } from "./automationClaimsBridge";
import type { BackgroundLiveStart } from "./backgroundLiveStart";
import type { WorkspaceActivityScope } from "../ipc/workspaceActivityBroadcast";
import type { RegistryEntry } from "./registryStore";
import { shareViewIsPresent } from "./shareViewMarker";
import { readLocalStateFrom } from "./workspaceLocalState";
import type { WorkspaceAuthorityLease } from "./workspaceAuthorityOwner";
import type { launchMarks as launchMarksImplementation } from "../performance/launchMarks";
import type { desktopMarks as desktopMarksImplementation } from "../performance/desktopMarks";
import { EngineClient } from "@dohc/workspace-engine-client/daemon";
import type { ExistingOwnerDeviceConfig } from "@dohc/sync-relay/device-host";
import type { readDesktopOwnerHostConfig, startDesktopOwnerHost } from "./desktopOwnerHost";
import type { OwnerLiveLifecycle } from "./ownerLiveDelivery";

/**
 * Whether this workspace has no ordinary sync configured: Stop sync saved a
 * pause, or the folder was attached again as local work. Sign-out, a lost
 * connection and a detach keep its remote.
 */
export function hasNoOrdinarySync(entry: RegistryEntry | null): boolean {
  return (
    entry !== null &&
    !entry.remote &&
    entry.joinBootstrapPending !== true &&
    !shareViewIsPresent(entry.shareView)
  );
}

type EngineAuthorityState = {
  collectionAutomations: CollectionAutomationsLifecycle;
};

/** The Collection automation executor's part in an engine restart. */
interface CollectionAutomationsLifecycle {
  notifyClaimed(): void;
  failuresChanged(): void;
  workspaceOpened(): Promise<void>;
  pauseForEngineRestart(): void;
  resumeAfterEngineRestart(): void;
}

interface DesktopEngineDependencies<State extends EngineAuthorityState> {
  resourcesBasePath(): string;
  onWorkspaceOpened?(workspaceId: string): void;
  onRefusalsChanged?: () => void;
  onShareViewPullProgress?: EngineRelayClientOptions["onShareViewPullProgress"];
  ownerLive: OwnerLiveLifecycle;
  existingOwnerFor?: ExistingOwnerDeviceConfig["ownerFor"];
  findWorkspace(workspaceId: string): RegistryEntry | null;
  app: Pick<App, "isPackaged" | "getAppPath">;
  dialog: Pick<Dialog, "showErrorBox">;
  process: { env: NodeJS.ProcessEnv; resourcesPath?: string; platform: NodeJS.Platform };
  createRustEngineDaemon: typeof createRustEngineDaemonImplementation;
  defaultEngineBinaryPath: typeof defaultEngineBinaryPathImplementation;
  isQuitting(): boolean;
  // Keeps an engine failure in the crash report on this computer.
  recordEngineProblem(error: unknown, stage: "restarting" | "stopped" | "startup"): void;
  workspaceAuthorities: {
    workspaceIds(): string[];
    withAuthority<Result>(
      workspaceId: string,
      work: (lease: WorkspaceAuthorityLease<RegistryEntry, State>) => Result | Promise<Result>,
    ): Promise<Result>;
  };
  collectionAutomations: {
    current(
      workspaceId: string,
    ):
      | Pick<
          CollectionAutomationsLifecycle,
          "notifyClaimed" | "failuresChanged" | "workspaceOpened"
        >
      | undefined;
    /** Whether dohc records this workspace's files, without which its automations stay closed. */
    mayOpen(workspaceId: string): boolean;
  };
  notifyRenderer(scope?: WorkspaceActivityScope): void;
  // The engine announced that a workspace's drive has no rename that refuses
  // to replace a file.
  noteNoAtomicPlacement(workspaceId: string): void;
  noteWriteDeferred(workspaceId: string, path: string): void;
  noteOpenFileMoved(workspaceId: string, path: string): void;
  backgroundLiveStart?: Pick<BackgroundLiveStart, "note" | "pause" | "resume">;
  launchMarks: Pick<typeof launchMarksImplementation, "daemonReady">;
  desktopMarks: Pick<typeof desktopMarksImplementation, "markOnce">;
  logLaunchMarksOnce(): void;
}

export function createDesktopEngine<State extends EngineAuthorityState>(
  dependencies: DesktopEngineDependencies<State>,
) {
  const {
    app,
    dialog,
    process,
    createRustEngineDaemon,
    defaultEngineBinaryPath,
    isQuitting,
    recordEngineProblem,
    workspaceAuthorities,
    notifyRenderer,
    launchMarks,
    desktopMarks,
    logLaunchMarksOnce,
    ownerLive,
  } = dependencies;

  let rustEngineDaemon: EngineDaemonLifecycle | null = null;
  // A failure since the engine last launched is already in the crash report.
  let engineProblemRecorded = false;
  let rustEngineWorkspaceSessions: EngineWorkspaceSessions | null = null;
  // Writers of this computer's state, and on Windows its readers, ask the
  // current binding, so readiness ends when its open closes, rebinds or fails.
  readLocalStateFrom({
    currentBinding: (workspace) => rustEngineWorkspaceSessions?.currentBinding(workspace) ?? null,
    openInProgress: (workspace) => rustEngineWorkspaceSessions?.openInProgress(workspace) ?? null,
    localStateOpenAt: async (rootPath) =>
      (await rustEngineWorkspaceSessions?.localStateOpenAt(rootPath)) ?? null,
  });
  let rustEngineRelayClient: EngineRelayClient | null = null;
  let rustEngineSessionSource: RelayConfiguredDaemonClientSource | null = null;
  let ownerHost: ReturnType<typeof startDesktopOwnerHost> | undefined;
  let ownerHostConfig: ReturnType<typeof readDesktopOwnerHostConfig> | undefined;
  let ownerHostModule: typeof import("./desktopOwnerHost") | undefined;
  let ownerHostGeneration = 0;
  let ownerWorkspaceCloses = 0;
  const ownerUsesWorkspace = (workspaceId: string) =>
    ownerHostConfig?.workspaceIds.includes(workspaceId) === true ||
    ownerLive.usesWorkspace(workspaceId);
  const stopOwnerHost = () => {
    ownerHostGeneration += 1;
    const previous = ownerHost;
    ownerHost = undefined;
    previous?.stop();
  };
  const startOwnerHost = () => {
    stopOwnerHost();
    if (
      isQuitting() ||
      ownerWorkspaceCloses ||
      !ownerHostModule ||
      !ownerHostConfig ||
      !rustEngineDaemon ||
      !rustEngineWorkspaceSessions ||
      !rustEngineSessionSource ||
      !dependencies.existingOwnerFor
    )
      return;
    const daemon = rustEngineDaemon,
      sessions = rustEngineWorkspaceSessions,
      source = rustEngineSessionSource,
      config = ownerHostConfig;
    const generation = ownerHostGeneration;
    ownerHost = ownerHostModule.startDesktopOwnerHost({
      config,
      ownerFor: dependencies.existingOwnerFor,
      onError: (error) => console.error("[desktop] owner host connection failed:", error),
      bindings: async () => {
        const client = daemon.currentClient();
        if (!(client instanceof EngineClient))
          throw new Error("Owner host requires the desktop daemon client.");
        const workspaces = [];
        const bindingChecks: (() => void)[] = [];
        for (const workspaceId of config.workspaceIds) {
          const entry = dependencies.findWorkspace(workspaceId);
          if (!entry || entry.pausedRemote) continue;
          workspaces.push(
            await workspaceAuthorities.withAuthority(workspaceId, async (lease) => {
              lease.assertCurrent();
              const workspace = {
                workspaceId,
                rootPath: lease.binding.canonicalRootPath,
                attachmentId: lease.binding.attachmentId,
              };
              return sessions.run(workspace, async (binding) => {
                lease.assertCurrent();
                if (daemon.currentClient() !== client || binding.client !== source.currentClient())
                  throw new Error("Owner host daemon changed.");
                bindingChecks.push(() => sessions.assertCurrentBinding(workspace, binding));
                return { workspaceId, workspaceHandle: binding.workspace };
              });
            }),
          );
        }
        if (!workspaces.length) throw new Error("Owner host has no registered workspaces.");
        return {
          client,
          workspaces,
          assertCurrent: () => {
            if (
              isQuitting() ||
              ownerHostGeneration !== generation ||
              daemon.currentClient() !== client
            )
              throw new Error("This live editing session ended.");
            for (const check of bindingChecks) check();
          },
        };
      },
    });
  };
  const startOwnerLive = () => {
    if (!isQuitting() && !ownerWorkspaceCloses && rustEngineDaemon && rustEngineWorkspaceSessions)
      ownerLive.start();
  };
  // Settles with the daemon handshake (false = startup failed and the app will
  // quit). The whenReady continuation creates the window while the daemon
  // starts, so a fast renderer can ask for the engine before the handshake
  // settles; boot-time paths that need engine sessions await this first instead
  // of throwing the broken-invariant error at it.
  let engineDaemonStartup: Promise<boolean> = Promise.resolve(false);
  // A workspace that opens proves the engine's workspace work, so the startup
  // smoke runs only when none has opened by the time the launch settles.
  const startupSmoke = Promise.withResolvers<"run" | "skip">();
  const relayTransportRoutes = new RelayTransportRouteGuard();

  // Narrowing for the engine-access gates. The invariant is real:
  // every boot-time path that can reach the engine awaits engineDaemonStartup
  // first (openWorkspaceActivityWith, cloudStatus, the share-view file and
  // mount lanes), and a failed handshake
  // quits the app; this handle is nulled only on that
  // failure path. A later startup-smoke failure restarts the daemon without
  // nulling it. A throw here means that invariant broke.
  function requireEngineSessions(): EngineWorkspaceSessions {
    if (!rustEngineWorkspaceSessions) {
      throw new Error("Rust engine workspace sessions are unavailable.");
    }
    return rustEngineWorkspaceSessions;
  }

  async function withOwnerHostPaused<Result>(
    pause: boolean,
    work: () => Promise<Result>,
  ): Promise<Result> {
    if (!pause) return work();
    ownerWorkspaceCloses += 1;
    try {
      stopOwnerHost();
      await ownerLive.stop();
      return await work();
    } finally {
      ownerWorkspaceCloses -= 1;
      if (!ownerWorkspaceCloses) {
        startOwnerHost();
        startOwnerLive();
      }
    }
  }

  async function closeRelayTransportWorkspace(workspace: string | EngineWorkspace): Promise<void> {
    const workspaceId = typeof workspace === "string" ? workspace : workspace.workspaceId;
    const reconnectOwner = ownerUsesWorkspace(workspaceId);
    await withOwnerHostPaused(reconnectOwner, async () => {
      if (rustEngineRelayClient) {
        await rustEngineRelayClient.closeWorkspace(workspace);
        return;
      }
      await rustEngineWorkspaceSessions?.closeWorkspace(workspace);
      relayTransportRoutes.releaseWorkspace(workspaceId);
    });
  }

  async function closeAllRelayTransportWorkspaces(options?: {
    accountChanged?: boolean;
  }): Promise<void> {
    await withOwnerHostPaused(true, async () => {
      if (rustEngineRelayClient) {
        await rustEngineRelayClient.closeAll(options);
        return;
      }
      await rustEngineWorkspaceSessions?.closeAll();
      for (const workspaceId of relayTransportRoutes.workspaceIds()) {
        relayTransportRoutes.releaseWorkspace(workspaceId);
      }
    });
  }

  // Test-only daemon restart seam (hermetic E2E: the daemon-kill spec needs the
  // outage to outlive the transport retry window, which production restarts far
  // too fast to reach). Ignored outside DOHC_DESKTOP_TEST like every other
  // DOHC_TEST_* seam.
  function testEngineRestartOverrides(): {
    initialBackoffMs?: number;
    maxBackoffMs?: number;
  } {
    if (process.env.DOHC_DESKTOP_TEST !== "1" || app.isPackaged) return {};
    const backoff = Number(process.env.DOHC_TEST_ENGINE_RESTART_BACKOFF_MS);
    if (!Number.isFinite(backoff) || backoff <= 0) return {};
    return { initialBackoffMs: backoff, maxBackoffMs: backoff };
  }

  async function startRustEngineDaemon(): Promise<boolean> {
    const restartingCollectionAutomations = new Set<CollectionAutomationsLifecycle>();
    // Everything, including resolving the binary path, runs inside the try: a
    // throw while building the options would otherwise reject this whenReady
    // callback and leave the user with no dialog, on the one path whose job is
    // to explain that the engine could not start.
    try {
      if (process.env.DOHC_DESKTOP_OWNER_HOST_CONFIG) {
        if (!dependencies.existingOwnerFor)
          throw new Error("This build is missing a dependency required for live editing.");
        ownerHostModule = await import("./desktopOwnerHost");
        ownerHostConfig = ownerHostModule.readDesktopOwnerHostConfig(
          process.env.DOHC_DESKTOP_OWNER_HOST_CONFIG,
        );
      }
      const ownedIngress = await ownerLive.prepare(process.env, Boolean(ownerHostConfig));
      const hostIngress = ownerHostConfig && {
        configPath: ownerHostConfig.nativeConfigPath,
        client: {
          aggregateBytes: ownerHostConfig.transport.aggregateBytes,
          maxUploads: ownerHostConfig.transport.maxUploads,
        },
      };
      if (
        hostIngress &&
        ownedIngress &&
        (hostIngress.configPath !== ownedIngress.configPath ||
          hostIngress.client.aggregateBytes !== ownedIngress.client.aggregateBytes ||
          hostIngress.client.maxUploads !== ownedIngress.client.maxUploads)
      )
        throw new Error(
          "Private owner modes require the same native ingress configuration and client budget.",
        );
      const ingress = hostIngress ?? ownedIngress;
      let publications = 0;
      rustEngineDaemon = createRustEngineDaemon({
        readerConfig: installedReaderConfig(dependencies.resourcesBasePath()),
        ...(ingress ? { privateOwnerHost: ingress } : {}),
        startupSmoke: startupSmoke.promise,
        // On Linux, Ctrl+C or a stop sent to dohc's process group reaches dohc
        // only. dohc quits and stops the engine at the end of its quit.
        ownProcessGroup: process.platform === "linux",
        ...testEngineRestartOverrides(),
        command: defaultEngineBinaryPath({
          isPackaged: app.isPackaged,
          appPath: app.getAppPath(),
          resourcesPath: process.resourcesPath,
        }),
        onFailure: (error, terminal) => {
          // The supervisor's diagnostic is for us: it names engine.ping, probe
          // counts and wedge budgets, which tell a developer or an agent exactly
          // which limit was hit. It goes to the log in full.
          console.error("[desktop] Rust engine daemon:", error);
          // One problem per crash: the first failure, not each restart
          // attempt after it, then the final verdict if restarts run out.
          if (!isQuitting() && (terminal || !engineProblemRecorded)) {
            recordEngineProblem(error, terminal ? "stopped" : "restarting");
            if (!terminal) engineProblemRecorded = true;
          }
          if (terminal && !isQuitting()) {
            // Use the same workspace engine name as the runner settings.
            //
            // Cause-neutral on purpose: a terminal failure also arrives from the
            // restart limit and the crash window, where the engine crashed
            // rather than went silent. Every one of them ends the same way.
            dialog.showErrorBox(
              "The workspace engine stopped",
              "dohc stopped restarting the workspace engine.\n\n" +
                "Restart dohc. If this happens again, check the desktop logs or reinstall dohc.",
            );
          }
        },
        beforePublish: async (signal) => {
          const gate = process.env.DOHC_TEST_ENGINE_PUBLICATION_GATE;
          if (
            publications++ > 0 &&
            process.env.DOHC_DESKTOP_TEST === "1" &&
            !app.isPackaged &&
            gate
          )
            await waitForEnginePublicationGate(gate, signal);
          void dependencies.backgroundLiveStart?.pause();
          stopOwnerHost();
          await ownerLive.stop();
          await Promise.all(
            workspaceAuthorities.workspaceIds().map((workspaceId) =>
              workspaceAuthorities.withAuthority(workspaceId, (lease) => {
                const automations = lease.state.collectionAutomations;
                automations.pauseForEngineRestart();
                restartingCollectionAutomations.add(automations);
              }),
            ),
          );
        },
        // A capture event can die with the previous daemon's transport after its
        // moment committed; the replacement never re-emits it (its baseline finds
        // disk and manifest agreeing). One repaint per healthy launch closes that
        // staleness window. Scope-free: the lost event could have belonged to
        // any open workspace.
        onLaunch: () => {
          engineProblemRecorded = false;
          startOwnerHost();
          startOwnerLive();
          for (const automations of restartingCollectionAutomations) {
            automations.resumeAfterEngineRestart();
          }
          restartingCollectionAutomations.clear();
          dependencies.backgroundLiveStart?.resume();
          notifyRenderer();
        },
      });
      await rustEngineDaemon.start();
      // Collection projection completion is a separate derived-state wake, and
      // so is the end of a new workspace's first read: reads refused during it
      // can be answered now. Workspace activity owns capture and file
      // observation delivery.
      bridgeCaptureEventsToRenderer(
        {
          onEvent: (listener) =>
            rustEngineDaemon!.onEvent((event) => {
              if (
                event.name === COLLECTIONS_PROJECTED_EVENT ||
                event.name === CAPTURE_INITIAL_SETTLED_EVENT
              )
                listener(event);
            }),
        },
        (scope) => notifyRenderer(scope ? { ...scope, pathSetChanged: false } : undefined),
      );
      // The first placement that falls back on a drive without atomic
      // renames announces it at once; the capture health poll is a backstop.
      bridgeNoAtomicPlacement(rustEngineDaemon, dependencies.noteNoAtomicPlacement);
      bridgeHeldFile(
        rustEngineDaemon,
        CAPTURE_WRITE_DEFERRED_EVENT,
        dependencies.noteWriteDeferred,
      );
      bridgeHeldFile(
        rustEngineDaemon,
        CAPTURE_OPEN_FILE_MOVED_EVENT,
        dependencies.noteOpenFileMoved,
      );
      rustEngineDaemon.onEvent((event) => {
        if (event.name === "sync.refusalsChanged") dependencies.onRefusalsChanged?.();
        // Automations can't open while a new workspace's files are first read.
        if (event.name === CAPTURE_INITIAL_SETTLED_EVENT) {
          const scope = scopeOf(event.payload);
          const { current, mayOpen } = dependencies.collectionAutomations;
          const automations = scope && current(scope.workspaceId);
          if (automations && mayOpen(scope.workspaceId)) void automations.workspaceOpened();
        }
        if (event.name === CAPTURE_MOMENT_RECORDED_EVENT && dependencies.backgroundLiveStart) {
          const scope = scopeOf(event.payload);
          if (scope?.paths) dependencies.backgroundLiveStart.note(scope.workspaceId, scope.paths);
        }
      });
      // The daemon also claims each local record change for its subscribed
      // automations (ADR 0008); its automation.claimed events wake the owning
      // workspace's executors to drain the durable claim table, and a claim
      // inserted already failed (the depth cap's chain-stopped stop report)
      // tells the executor, which sends its failure notice.
      bridgeAutomationClaimsToExecutors(
        rustEngineDaemon,
        (workspaceId) => ({
          notifyClaimed() {
            dependencies.collectionAutomations.current(workspaceId)?.notifyClaimed();
          },
        }),
        (workspaceId) => dependencies.collectionAutomations.current(workspaceId)?.failuresChanged(),
      );
      const relaySource = new RelayConfiguredDaemonClientSource(
        rustEngineDaemon,
        relayTransportRoutes,
        (workspaceId) => hasNoOrdinarySync(dependencies.findWorkspace(workspaceId)),
      );
      rustEngineSessionSource = relaySource;
      // A fresh debug-engine adoption measured 18.7 s for 5,000 files and
      // 101.8 s for 15,000 files on the launch fixture; 120 s bounds that path
      // with headroom. The renderer names the wait.
      rustEngineWorkspaceSessions = new EngineWorkspaceSessions(relaySource, {
        workspaceOpenDeadlineMs: 120_000,
        onOpened: (workspace) => {
          startupSmoke.resolve("skip");
          dependencies.onWorkspaceOpened?.(workspace.workspaceId);
          ownerLive.workspaceOpened(workspace);
        },
      });
      const sessions = rustEngineWorkspaceSessions;
      rustEngineRelayClient = new EngineRelayClient({
        onRefusalsChanged: dependencies.onRefusalsChanged,
        onShareViewPullProgress: dependencies.onShareViewPullProgress,
        sessions,
        routes: relayTransportRoutes,
        closeWorkspaceBinding: (workspace) =>
          withOwnerHostPaused(ownerUsesWorkspace(workspace.workspaceId), () =>
            sessions.closeWorkspaceBinding(workspace).catch(() => undefined),
          ),
      });
      startOwnerHost();
      startOwnerLive();
      console.info("[desktop] Rust engine daemon handshake complete.");
      // Marked here, where the handshake actually completes — the bootstrap
      // gate's await also covers the cached-settings read, which would inflate
      // this mark.
      launchMarks.daemonReady();
      desktopMarks.markOnce("daemon-ready");
      logLaunchMarksOnce();
      return true;
    } catch (error) {
      stopOwnerHost();
      await ownerLive.stop();
      const message = error instanceof Error ? error.message : "Unknown Rust engine startup error.";
      console.error("[desktop] Rust engine daemon failed to start:", error);
      recordEngineProblem(error, "startup");
      dialog.showErrorBox(
        "dohc could not start the workspace engine",
        `${message}\n\ndohc cannot start without the workspace engine. Restart dohc. If it fails again, reinstall dohc.`,
      );
      // Contained: a stop() throw here would reject engineDaemonStartup itself
      // and rethrow from every gated await instead of letting the caller's
      // quit land.
      await rustEngineDaemon?.stop().catch((stopError: unknown) => {
        console.error("[desktop] Rust engine daemon stop after failed start:", stopError);
      });
      rustEngineDaemon = null;
      rustEngineWorkspaceSessions = null;
      rustEngineRelayClient = null;
      rustEngineSessionSource = null;
      // The app lifecycle quits, after it checks for a build that fixes this.
      return false;
    }
  }

  return {
    get daemon() {
      return rustEngineDaemon;
    },
    get sessions() {
      return rustEngineWorkspaceSessions;
    },
    get relayClient() {
      return rustEngineRelayClient;
    },
    get startup() {
      return engineDaemonStartup;
    },
    requireEngineSessions,
    withOwnerHostPaused: <Result>(work: () => Promise<Result>) => withOwnerHostPaused(true, work),
    closeRelayTransportWorkspace,
    closeAllRelayTransportWorkspaces,
    start() {
      engineDaemonStartup = startRustEngineDaemon();
      return engineDaemonStartup;
    },
    launchSettled() {
      startupSmoke.resolve("run");
    },
  };
}
