import { resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Event, Request, Response } from "@dohc/workspace-engine-client";
import {
  createRustEngineDaemon,
  EngineClient,
  EngineWorkspaceSessions,
  type EngineDaemonClient,
  type EngineDaemonLifecycleOptions,
  type EngineClientSpawnOptions,
} from "@dohc/workspace-engine-client/daemon";
import { createDesktopEngine } from "./desktopEngine";
import type { OwnerLiveLifecycle } from "./ownerLiveDelivery";
import { createEngineOwnerOutbox, type OwnerOutbox } from "./ownerLiveEngine";
import type { NativeOwnerDeliveryPassOptions } from "./nativeOwnerDelivery";
import { OwnerKnownRefusals } from "./ownerYDocOutbox";
import { EngineRelayClient } from "./engineRelayClient";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import type { RegistryEntry } from "./registryStore";
import { deferred } from "../testing/deferred";
import { createTestScratch } from "./testTemp";
import { localStateDir } from "./workspaceLocalState";

const ownerHostMock = vi.hoisted(() => ({ read: vi.fn(), start: vi.fn() }));
vi.mock("./desktopOwnerHost", () => ({
  readDesktopOwnerHostConfig: ownerHostMock.read,
  startDesktopOwnerHost: ownerHostMock.start,
}));
// Use the Linux x64 installation layout on every test host.
vi.mock("./installedReaderConfig", async (importOriginal) => {
  const { installedReaderConfig } =
    await importOriginal<typeof import("./installedReaderConfig")>();
  return {
    installedReaderConfig: (resources: string | undefined) =>
      installedReaderConfig(resources, "linux", "x64"),
  };
});

type State = {
  collectionAutomations: {
    notifyClaimed: Mock<() => void>;
    failuresChanged: Mock<() => void>;
    pauseForEngineRestart: Mock<() => void>;
    resumeAfterEngineRestart: Mock<() => void>;
  };
};
type Dependencies = Parameters<typeof createDesktopEngine<State>>[0];
type NativePass = (
  options: NativeOwnerDeliveryPassOptions,
) => Promise<"empty" | "acknowledged" | "retry">;

function workspaceIdOf(request: Request): unknown {
  return typeof request.params === "object" &&
    request.params !== null &&
    !Array.isArray(request.params)
    ? request.params.workspaceId
    : undefined;
}

class Client implements EngineDaemonClient {
  readonly requests: Request[] = [];
  readonly handlers = new Set<(event: Event) => void>();
  readonly smokeClosed = deferred();
  readonly closed = deferred();
  exitWait: Promise<void> = Promise.resolve();
  respond?: (request: Request) => Promise<Response>;

  async sendRequest(request: Request): Promise<Response> {
    this.requests.push(request);
    if (this.respond) return this.respond(request);
    if (request.method === "workspace.close" && request.workspace === "smoke")
      this.smokeClosed.resolve();
    return {
      id: request.id,
      result:
        request.method === "workspace.open"
          ? {
              workspace: String(workspaceIdOf(request)).startsWith("desktop-startup-smoke-")
                ? "smoke"
                : "workspace-handle",
              // As the engine says once it has kept .dohc/local out of sync.
              localStateReady: true,
            }
          : request.method === "workspace.close"
            ? { closed: true }
            : request.method === "ydoc.ownerStop.list"
              ? { stops: [] }
              : request.method === "engine.ping"
                ? { ok: true }
                : null,
    };
  }

  onEvent(handler: (event: Event) => void) {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }
  emit(name: string, payload: Event["payload"]) {
    for (const handler of this.handlers) handler({ seq: 1, sessionGeneration: 1, name, payload });
  }
  close() {
    this.closed.resolve();
  }
  waitForExit() {
    return this.exitWait;
  }
}

/** The owner host and the engine port take only a real EngineClient: the test client becomes one. */
function asEngineClient(client: Client) {
  Object.setPrototypeOf(
    client,
    Object.defineProperties(
      Object.create(EngineClient.prototype),
      Object.getOwnPropertyDescriptors(Client.prototype),
    ),
  );
}

function fixture() {
  const rows = new Map<string, RegistryEntry>();
  const states = new Map<string, State>();
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: (id) => rows.get(id) ?? null,
    canonicalizeRoot: resolve,
    createState: (binding): State => {
      const state = {
        collectionAutomations: {
          notifyClaimed: vi.fn(),
          failuresChanged: vi.fn(),
          pauseForEngineRestart: vi.fn(),
          resumeAfterEngineRestart: vi.fn(),
        },
      };
      states.set(binding.workspaceId, state);
      return state;
    },
  });
  const client = new Client();
  let launch: (options: EngineClientSpawnOptions) => Promise<EngineDaemonClient> = async () =>
    client;
  let daemonOptions!: EngineDaemonLifecycleOptions;
  let configureDaemon = (_daemon: ReturnType<typeof createRustEngineDaemon>) => {};
  const daemons: ReturnType<typeof createRustEngineDaemon>[] = [];
  const spawns: EngineClientSpawnOptions[] = [];
  let quitting = false;
  // Owner live delivery as the engine drives it; a test that needs its passes runs them on `port`.
  const ownerLive = {
    prepare: vi.fn<OwnerLiveLifecycle["prepare"]>(async () => undefined),
    start: vi.fn<OwnerLiveLifecycle["start"]>(),
    stop: vi.fn<OwnerLiveLifecycle["stop"]>(async () => {}),
    usesWorkspace: vi.fn<OwnerLiveLifecycle["usesWorkspace"]>((id) => id === "owner"),
    workspaceOpened: vi.fn<OwnerLiveLifecycle["workspaceOpened"]>(),
  } satisfies OwnerLiveLifecycle;
  const dependencies: Dependencies = {
    ownerLive,
    resourcesBasePath: () => "resources",
    findWorkspace: (id) => rows.get(id) ?? null,
    app: { isPackaged: false, getAppPath: vi.fn(() => "app-root") },
    dialog: { showErrorBox: vi.fn() },
    process: { env: {}, resourcesPath: "resources", platform: "win32" },
    createRustEngineDaemon: vi.fn((input) => {
      daemonOptions = input;
      const daemon = createRustEngineDaemon({
        ...input,
        fileExists: () => true,
        launch: (spawnOptions) => {
          spawns.push(spawnOptions);
          return launch(spawnOptions);
        },
        sleep: async () => undefined,
        pingIntervalMs: 60_000,
        healthyResetMs: 60_000,
      });
      daemons.push(daemon);
      configureDaemon(daemon);
      return daemon;
    }),
    defaultEngineBinaryPath: vi.fn(() => resolve("test-engine")),
    isQuitting: () => quitting,
    recordEngineProblem: vi.fn(),
    workspaceAuthorities: authorities,
    collectionAutomations: {
      current: (id) => (rows.has(id) ? states.get(id)?.collectionAutomations : undefined),
    },
    notifyRenderer: vi.fn(),
    noteNoAtomicPlacement: vi.fn(),
    noteWriteDeferred: vi.fn(),
    launchMarks: { daemonReady: vi.fn() },
    desktopMarks: { markOnce: vi.fn() },
    logLaunchMarksOnce: vi.fn(),
  };
  const engine = createDesktopEngine(dependencies);
  // The native pass each delivery on `port` runs.
  const native = vi.fn<NativePass>(async () => "empty");
  const port = createEngineOwnerOutbox({
    daemon: () => engine.daemon,
    sessions: () => engine.sessions,
    native: async () => ({
      runNativeOwnerDeliveryPass: native as never,
      OwnerKnownRefusals,
    }),
  });
  return {
    engine,
    ownerLive,
    port,
    native,
    dependencies,
    client,
    rows,
    states,
    authorities,
    daemons,
    spawns,
    options: () => daemonOptions,
    setQuitting: (value: boolean) => {
      quitting = value;
    },
    setLaunch: (value: typeof launch) => {
      launch = value;
    },
    setDaemon: (value: typeof configureDaemon) => {
      configureDaemon = value;
    },
    async addWorkspace(workspaceId: string) {
      const workspace: RegistryEntry = {
        workspaceId,
        rootPath: resolve(workspaceId),
        kind: "personal",
        mode: "local-first",
      };
      rows.set(workspaceId, workspace);
      authorities.acquire(workspaceId).release();
      return workspace;
    },
    /** Registers workspace "owner" and answers it as the engine names it. */
    async owner() {
      const rootPath = await createTestScratch("dohc-owner-live-");
      rows.set("owner", { workspaceId: "owner", rootPath, kind: "personal", mode: "local-first" });
      return authorities.withAuthority("owner", (lease) => ({
        workspaceId: "owner",
        rootPath: lease.binding.canonicalRootPath,
        attachmentId: lease.binding.attachmentId,
      }));
    },
    async close() {
      quitting = true;
      try {
        await engine.closeAllRelayTransportWorkspaces();
      } finally {
        await Promise.all(daemons.map((daemon) => daemon.stop()));
        await authorities.close();
      }
    },
  };
}

/** A delivery pass for the fake native pass, which reads only its signal and room. */
const passOf = (signal: AbortSignal, lasting = false): Parameters<OwnerOutbox["deliver"]>[0] => ({
  document: {} as never,
  config: {} as never,
  signal,
  bearer: "token",
  accountId: "owner-account",
  assertCurrent: () => {},
  ...(lasting
    ? { lasting: { count: () => 0, landed: () => new Promise<void>(() => {}), acknowledged() {} } }
    : {}),
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("desktop engine construction", () => {
  it("lets writers into .dohc/local only while the open that prepared it stands", async () => {
    const f = fixture();
    const workspace = {
      workspaceId: "local-state-workspace",
      rootPath: await createTestScratch("local-state-open-"),
    };
    mkdirSync(resolve(workspace.rootPath, ".dohc", "local"), { recursive: true });
    let localStateReady = true;
    const originalSend = f.client.sendRequest.bind(f.client);
    f.client.sendRequest = async (request) =>
      request.method === "workspace.open" && workspaceIdOf(request) === workspace.workspaceId
        ? { id: request.id, result: { workspace: "local-state-handle", localStateReady } }
        : originalSend(request);
    try {
      await f.engine.start();
      const sessions = f.engine.sessions!;
      await expect(localStateDir(workspace)).rejects.toThrow(
        "dohc has not finished opening this workspace.",
      );
      await sessions.run(workspace, async () => undefined);
      await expect(localStateDir(workspace)).resolves.toMatch(/local$/);
      await sessions.closeWorkspace(workspace);
      await expect(localStateDir(workspace)).rejects.toThrow(
        "dohc has not finished opening this workspace.",
      );
      localStateReady = false;
      await sessions.run(workspace, async () => undefined);
      await expect(localStateDir(workspace)).rejects.toThrow("out of iCloud Drive");
    } finally {
      await f.close();
    }
  });

  const remote = { serverUrl: "https://server.test", ownerUserId: "owner" };
  it.each<[string, Partial<RegistryEntry>, boolean]>([
    ["a saved pause", { pausedRemote: remote }, true],
    ["a folder reopened as local work", {}, true],
    ["ordinary sync with no session", { remote }, false],
    ["a join still bootstrapping", { joinBootstrapPending: true }, false],
    [
      "a received share",
      {
        shareView: {
          shareId: "share",
          granterEmail: null,
          genericChatWritable: false,
          grantedSelector: { paths: ["docs"], versionId: null, access: "view" },
        },
      },
      false,
    ],
  ])(
    "owner opens with %s ask to abandon an unfinished pull: %s",
    async (_case, entry, abandons) => {
      const f = fixture();
      const workspace = {
        workspaceId: "local-only",
        rootPath: await createTestScratch("abandon-open-"),
      };
      f.rows.set(workspace.workspaceId, {
        ...workspace,
        kind: "personal",
        mode: "local-first",
        ...entry,
      });
      try {
        await f.engine.start();
        const sessions = f.engine.sessions!;
        await sessions.run(workspace, async () => undefined);
        await sessions.closeWorkspace(workspace);
        await sessions.run({ ...workspace, captureMode: "none" }, async () => undefined);
        const opens = f.client.requests
          .filter(
            (request) =>
              request.method === "workspace.open" && workspaceIdOf(request) === "local-only",
          )
          .map((request) => request.params);
        expect(opens).toHaveLength(2);
        if (abandons) expect(opens[0]).toMatchObject({ abandonOrdinaryPull: true });
        else expect(opens[0]).not.toHaveProperty("abandonOrdinaryPull");
        expect(opens[1]).not.toHaveProperty("abandonOrdinaryPull");
      } finally {
        await f.close();
      }
    },
  );

  it.each(["closed", "reopened"])(
    "rejects discovered owner handles after a capture directly closes its %s session",
    async (mode) => {
      const f = fixture();
      asEngineClient(f.client);
      const rootPath = await createTestScratch("dohc-owner-capture-close-");
      f.rows.set("owner", {
        workspaceId: "owner",
        rootPath,
        kind: "personal",
        mode: "local-first",
      });
      f.dependencies.process.env.DOHC_DESKTOP_OWNER_HOST_CONFIG = "test-config";
      f.dependencies.existingOwnerFor = vi.fn(() => {
        throw new Error("No editor in this discovery test.");
      });
      ownerHostMock.read.mockReturnValue({
        nativeConfigPath: "native-config",
        workspaceIds: ["owner"],
        transport: { aggregateBytes: 1024, maxUploads: 1 },
      });
      ownerHostMock.start.mockImplementation(() => ({ stop: vi.fn() }));
      let handles = 0;
      const originalSend = f.client.sendRequest.bind(f.client);
      f.client.sendRequest = async (input) =>
        input.method === "workspace.open" && workspaceIdOf(input) === "owner"
          ? { id: input.id, result: { workspace: `owner-${++handles}` } }
          : originalSend(input);
      try {
        expect(await f.engine.start()).toBe(true);
        const lease = f.authorities.acquire("owner");
        const workspace = {
          workspaceId: "owner",
          rootPath,
          attachmentId: lease.binding.attachmentId,
        };
        lease.release();
        const discover = ownerHostMock.start.mock.calls.at(-1)![0].bindings;
        const captured = await discover();
        expect(() => captured.assertCurrent()).not.toThrow();
        await f.engine.sessions!.closeWorkspace(workspace);
        if (mode === "reopened") await f.engine.sessions!.run(workspace, async () => undefined);
        expect(() => captured.assertCurrent()).toThrow();
        const current = await discover();
        expect(current.client).toBe(captured.client);
        expect(current.workspaces[0].workspaceHandle).not.toBe(
          captured.workspaces[0].workspaceHandle,
        );
        expect(() => current.assertCurrent()).not.toThrow();
        expect(() => captured.assertCurrent()).toThrow();
      } finally {
        await f.close();
        ownerHostMock.read.mockReset();
        ownerHostMock.start.mockReset();
      }
    },
  );

  it.each(["credential"])(
    "retires discovered owner bindings before the first relay request after %s rebind",
    async (mode) => {
      const f = fixture();
      asEngineClient(f.client);
      const rootPath = await createTestScratch("dohc-owner-relay-rebind-");
      f.rows.set("owner", {
        workspaceId: "owner",
        rootPath,
        kind: "personal",
        mode: "local-first",
      });
      f.dependencies.process.env.DOHC_DESKTOP_OWNER_HOST_CONFIG = "test-config";
      f.dependencies.existingOwnerFor = vi.fn(() => {
        throw new Error("No editor in this discovery test.");
      });
      ownerHostMock.read.mockReturnValue({
        nativeConfigPath: "native-config",
        workspaceIds: ["owner"],
        transport: { aggregateBytes: 1024, maxUploads: 1 },
      });
      const stops: ReturnType<typeof vi.fn>[] = [];
      ownerHostMock.start.mockImplementation(() => {
        const stop = vi.fn();
        stops.push(stop);
        return { stop };
      });
      let handles = 0,
        blockedHandle: string | undefined;
      let request: Promise<unknown> | undefined;
      const closing = deferred(),
        closeEntered = deferred();
      const originalSend = f.client.sendRequest.bind(f.client);
      f.client.sendRequest = async (input) => {
        if (input.method === "workspace.open" && workspaceIdOf(input) === "owner") {
          f.client.requests.push(input);
          return { id: input.id, result: { workspace: `owner-${++handles}` } };
        }
        if (input.method === "workspace.close" && input.workspace === blockedHandle) {
          closeEntered.resolve();
          await closing.promise;
          if (mode === "rejecting-close") throw new Error("injected binding close failure");
        }
        if (input.method === "sync.probe") {
          f.client.requests.push(input);
          return { id: input.id, result: { hasContent: true } };
        }
        return originalSend(input);
      };
      try {
        expect(await f.engine.start()).toBe(true);
        const lease = f.authorities.acquire("owner");
        const workspace = {
          workspaceId: "owner",
          rootPath,
          attachmentId: lease.binding.attachmentId,
        };
        lease.release();
        let relay = f.engine.relayClient!.bind({
          ...workspace,
          relay: { baseUrl: "https://relay.test", token: "first-token" },
        });
        const rotated = mode === "credential" || mode === "cloud";
        if (rotated) await relay.probe();
        if (mode === "cloud") await f.engine.closeAllRelayTransportWorkspaces();
        if (rotated)
          relay = f.engine.relayClient!.bind({
            ...workspace,
            relay: { baseUrl: "https://relay.test", token: "second-token" },
          });
        const discovered = await ownerHostMock.start.mock.calls.at(-1)![0].bindings();
        blockedHandle = discovered.workspaces[0].workspaceHandle;
        const priorStop = stops.at(-1)!;
        request = relay.probe();
        await closeEntered.promise;
        expect(() => discovered.assertCurrent()).toThrow("This live editing session ended.");
        expect(priorStop).toHaveBeenCalledOnce();
        const startsBeforeClose = ownerHostMock.start.mock.calls.length;
        if (mode === "quitting") f.setQuitting(true);
        closing.resolve();
        await expect(request).resolves.toEqual({ hasContent: true });
        if (mode === "quitting") {
          expect(ownerHostMock.start).toHaveBeenCalledTimes(startsBeforeClose);
          return;
        }
        const current = await ownerHostMock.start.mock.calls.at(-1)![0].bindings();
        expect(() => current.assertCurrent()).not.toThrow();
        expect(current.client).toBe(discovered.client);
        expect(current.workspaces[0].workspaceHandle).not.toBe(blockedHandle);
        expect(
          f.client.requests.filter((row) => row.method === "sync.probe").at(-1)?.workspace,
        ).toBe(current.workspaces[0].workspaceHandle);
        const opened = f.client.requests
          .filter((row) => row.method === "workspace.open" && workspaceIdOf(row) === "owner")
          .at(-1)!;
        expect(opened.params).toMatchObject({
          relay: { bearerToken: rotated ? "second-token" : "first-token" },
        });
        const starts = ownerHostMock.start.mock.calls.length;
        await relay.probe();
        expect(ownerHostMock.start).toHaveBeenCalledTimes(starts);
      } finally {
        closing.resolve();
        await request?.catch(() => undefined);
        await f.close();
        ownerHostMock.read.mockReset();
        ownerHostMock.start.mockReset();
      }
    },
  );

  it.each([
    ["the same", 1024],
    ["a different", 2048],
  ])("starts both private owner modes only with %s native ingress", async (_case, peerBytes) => {
    const f = fixture();
    f.dependencies.process.env.DOHC_DESKTOP_OWNER_HOST_CONFIG = "host-config";
    f.dependencies.existingOwnerFor = vi.fn(() => {
      throw new Error("No editor in this ingress test.");
    });
    const ingress = {
      configPath: "native-config",
      client: { aggregateBytes: 1024, maxUploads: 1 },
    };
    ownerHostMock.read.mockReturnValue({
      nativeConfigPath: "native-config",
      workspaceIds: ["owner"],
      transport: ingress.client,
    });
    ownerHostMock.start.mockImplementation(() => ({ stop: vi.fn() }));
    // As owner live delivery answers for a private peer's configuration.
    f.ownerLive.prepare.mockResolvedValue({
      configPath: "native-config",
      client: { aggregateBytes: peerBytes, maxUploads: 1 },
    });
    try {
      const started = await f.engine.start();
      expect(f.ownerLive.prepare).toHaveBeenCalledWith(f.dependencies.process.env, true);
      if (peerBytes === 1024) {
        expect(started).toBe(true);
        expect(f.options().privateOwnerHost).toEqual(ingress);
        expect(ownerHostMock.start).toHaveBeenCalled();
        expect(f.ownerLive.start).toHaveBeenCalled();
      } else {
        expect(started).toBe(false);
        expect(f.dependencies.createRustEngineDaemon).not.toHaveBeenCalled();
        expect(f.ownerLive.start).not.toHaveBeenCalled();
        expect(f.dependencies.dialog.showErrorBox).toHaveBeenCalledWith(
          "dohc could not start the workspace engine",
          expect.stringContaining(
            "Private owner modes require the same native ingress configuration and client budget.",
          ),
        );
      }
    } finally {
      await f.close();
      ownerHostMock.read.mockReset();
      ownerHostMock.start.mockReset();
    }
  });

  it("starts the engine with no private ingress when owner live delivery asks for none", async () => {
    const f = fixture();
    try {
      expect(await f.engine.start()).toBe(true);
      expect(f.ownerLive.prepare).toHaveBeenCalledWith(f.dependencies.process.env, false);
      expect(f.options().privateOwnerHost).toBeUndefined();
      expect(f.ownerLive.start).toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it("waits for failed-start stop before clearing constructed handles and reporting the failure", async () => {
    const f = fixture();
    const held = deferred();
    f.client.exitWait = held.promise;
    const error = new Error("marks failed");
    f.dependencies.launchMarks.daemonReady = () => {
      throw error;
    };
    let settled = false;
    const started = f.engine.start();
    void started.then(() => {
      settled = true;
    });
    try {
      await f.client.closed.promise;
      expect(f.engine.daemon).toBe(f.daemons[0]);
      expect(f.engine.sessions).toBeInstanceOf(EngineWorkspaceSessions);
      expect(f.engine.relayClient).toBeInstanceOf(EngineRelayClient);
      expect(settled).toBe(false);
      held.resolve();
      expect(await started).toBe(false);
      expect(f.engine.daemon).toBeNull();
      expect(f.engine.sessions).toBeNull();
      expect(f.engine.relayClient).toBeNull();
    } finally {
      held.resolve();
      await started;
      await f.close();
    }
  });
});

describe("desktop engine restart coordination", () => {
  it("keeps the composed session and relay owners through a real daemon restart", async () => {
    const f = fixture();
    const relaunched = deferred();
    await f.addWorkspace("workspace");
    try {
      await f.engine.start();
      f.engine.launchSettled();
      await f.client.smokeClosed.promise;
      const sessions = f.engine.sessions;
      const relay = f.engine.relayClient;
      const daemon = f.engine.daemon;
      const replacement = new Client();
      f.setLaunch(async () => replacement);
      vi.mocked(f.dependencies.notifyRenderer).mockImplementation(() => {
        relaunched.resolve();
      });
      f.spawns[0]!.onExit!(1, null);
      await relaunched.promise;
      expect(f.engine.daemon).toBe(daemon);
      expect(daemon!.currentClient()).toBe(replacement);
      expect(f.engine.sessions).toBe(sessions);
      expect(f.engine.relayClient).toBe(relay);
      expect(f.dependencies.launchMarks.daemonReady).toHaveBeenCalledOnce();
      // The Collection executor paused before each daemon was published and
      // resumed once it answered: at the first start and at the restart.
      const collection = f.states.get("workspace")!.collectionAutomations;
      expect(collection.pauseForEngineRestart).toHaveBeenCalledTimes(2);
      expect(collection.resumeAfterEngineRestart).toHaveBeenCalledTimes(2);
      replacement.emit("automation.claimed", { workspaceId: "workspace", state: "pending" });
      expect(collection.notifyClaimed).toHaveBeenCalledOnce();
    } finally {
      await f.close();
    }
  });

  it("passes captured notes to the background live start, and pauses it while the engine restarts", async () => {
    const f = fixture();
    const order: string[] = [];
    // Pause stays pending: a start in flight may wait for the engine the restart holds back.
    const paused = deferred();
    const backgroundLiveStart = {
      note: vi.fn(),
      pause: vi.fn(async () => {
        order.push("pause");
        await paused.promise;
      }),
      resume: vi.fn(() => void order.push("resume")),
    };
    f.dependencies.backgroundLiveStart = backgroundLiveStart;
    const relaunched = deferred();
    try {
      await f.engine.start();
      f.engine.launchSettled();
      await f.client.smokeClosed.promise;
      const moment = {
        workspaceId: "workspace",
        paths: ["a.md"],
        appliedCount: 1,
        notOwnedCount: 0,
      };
      f.client.emit("capture.momentRecorded", moment);
      // An announcement that left paths out is a reconcile, not notes to start.
      f.client.emit("capture.momentRecorded", { ...moment, appliedCount: 3 });
      expect(backgroundLiveStart.note.mock.calls).toEqual([["workspace", ["a.md"]]]);

      const replacement = new Client();
      f.setLaunch(async () => replacement);
      vi.mocked(f.dependencies.notifyRenderer).mockImplementation(() => relaunched.resolve());
      f.spawns[0]!.onExit!(1, null);
      await relaunched.promise;
      // Once before each daemon was published, at the first start and at the restart.
      expect(order).toEqual(["pause", "resume", "pause", "resume"]);
      replacement.emit("capture.momentRecorded", { ...moment, paths: ["b.md"] });
      expect(backgroundLiveStart.note).toHaveBeenLastCalledWith("workspace", ["b.md"]);
    } finally {
      paused.resolve();
      await f.close();
    }
  });
});

describe("desktop engine composed sessions and events", () => {
  it("uses the 120 second workspace open deadline and the same relay route owner", async () => {
    const f = fixture();
    const workspace = {
      workspaceId: "workspace",
      rootPath: await createTestScratch("dohc-desktop-engine-"),
    };
    try {
      await f.engine.start();
      f.engine.relayClient!.bind({
        ...workspace,
        relay: { baseUrl: "https://relay.test", token: "token" },
      });
      await f.engine.sessions!.run(workspace, async () => undefined);
      const request = f.client.requests.find(
        (item) => item.method === "workspace.open" && workspaceIdOf(item) === "workspace",
      );
      expect(request).toMatchObject({
        deadlineMs: 120_000,
        params: {
          workspaceId: "workspace",
          relay: { baseUrl: "https://relay.test", bearerToken: "token" },
        },
      });
      expect(() =>
        f.engine.relayClient!.bind({
          ...workspace,
          relay: { baseUrl: "https://other.test", token: "token" },
        }),
      ).toThrow("different relay origin");
      await f.engine.closeRelayTransportWorkspace(workspace);
      expect(() =>
        f.engine.relayClient!.bind({
          ...workspace,
          relay: { baseUrl: "https://other.test", token: "token" },
        }),
      ).not.toThrow();
    } finally {
      await f.close();
    }
  });

  it("tells owner live delivery of each workspace that opens, and which is a received share", async () => {
    const f = fixture();
    f.client.respond = async (request) => ({
      id: request.id,
      result:
        request.method === "workspace.open"
          ? { workspace: `${String(workspaceIdOf(request))}-handle`, localStateReady: true }
          : request.method === "workspace.close"
            ? { closed: true }
            : { ok: true },
    });
    const opened = vi.fn();
    f.dependencies.onWorkspaceOpened = opened;
    const received = {
      workspaceId: "received",
      rootPath: await createTestScratch("dohc-open-received-"),
    };
    const owner = { workspaceId: "owner", rootPath: await createTestScratch("dohc-open-owner-") };
    try {
      await f.engine.start();
      f.engine.sessions!.rememberShareMount({ ...received, shareMount: true });
      await f.engine.sessions!.run(received, async () => undefined);
      await f.engine.sessions!.run(owner, async () => undefined);
      expect(opened.mock.calls).toEqual([["received"], ["owner"]]);
      expect(f.ownerLive.workspaceOpened.mock.calls).toEqual([
        [{ ...received, shareMount: true }],
        [owner],
      ]);
    } finally {
      await f.close();
    }
  });
});

describe("owner live delivery on the engine", () => {
  // The session's own wait covers the pass, which delivers inside it, but not a room between engine calls.
  it.each(["workspace close", "daemon restart"])(
    "holds a %s until the pass and the open note's room release the workspace session",
    async (mode) => {
      const f = fixture();
      asEngineClient(f.client);
      const workspace = await f.owner();
      const passEntered = deferred(),
        roomEntered = deferred(),
        pass = deferred(),
        room = deferred(),
        passDone = deferred();
      const signals: AbortSignal[] = [],
        order: string[] = [];
      let roomCall: number | undefined;
      const closes = () =>
        f.client.requests.filter((request) => request.method === "workspace.close").length;
      f.native.mockImplementation(async (options) => {
        signals.push(options.signal);
        if (!options.lasting) {
          passEntered.resolve();
          await pass.promise;
          order.push("pass");
        } else {
          // The room sends to the relay outside the session, then takes it for one last engine call.
          roomEntered.resolve();
          await room.promise;
          await options.hold!(async () => {
            roomCall ??= closes();
            order.push("room");
          });
        }
        return "empty";
      });
      // As owner live delivery runs a pass and a room, and stops once both have ended.
      let delivery: Promise<unknown> | undefined;
      const lifetime = new AbortController();
      f.ownerLive.start.mockImplementationOnce(() => {
        const passing = f.port.run(workspace, (outbox) => outbox.deliver(passOf(lifetime.signal)));
        void passing.finally(() => passDone.resolve()).catch(() => undefined);
        const rooming = passEntered.promise.then(async () => {
          const outbox = await f.port.attach(workspace);
          return outbox!.deliver(passOf(lifetime.signal, true));
        });
        delivery = Promise.allSettled([passing, rooming]);
      });
      f.ownerLive.stop.mockImplementation(async () => {
        lifetime.abort();
        await delivery;
      });
      try {
        expect(await f.engine.start()).toBe(true);
        await passEntered.promise;
        await roomEntered.promise;
        let done = false;
        const closing = Promise.resolve(
          mode === "daemon restart"
            ? f.options().beforePublish!(new AbortController().signal)
            : f.engine.closeRelayTransportWorkspace(workspace),
        ).then(() => {
          done = true;
        });
        expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
        pass.resolve();
        await passDone.promise;
        expect(order).toEqual(["pass"]);
        expect(done).toBe(false);
        expect(closes()).toBe(0);
        room.resolve();
        await closing;
        expect(order).toEqual(["pass", "room"]);
        expect(roomCall).toBe(0);
        expect(closes()).toBe(mode === "daemon restart" ? 0 : 1);
      } finally {
        pass.resolve();
        room.resolve();
        await f.close();
      }
    },
  );

  // A refusal admitted again would send the refused edits a second time.
  it("gives passes on each side of a real daemon restart the same known refusals", async () => {
    const f = fixture();
    asEngineClient(f.client);
    const workspace = await f.owner();
    // An EngineClient like the first, whose restart smoke reports no progress.
    const replacement: Client = Object.assign(
      Object.setPrototypeOf(new Client(), Object.getPrototypeOf(f.client)),
      { reportsProgress: () => false },
    );
    const first = deferred(),
      restarted = deferred();
    f.native.mockImplementation(async (options) => {
      ((options.client as object) === replacement ? restarted : first).resolve();
      return "empty";
    });
    f.ownerLive.start.mockImplementation(() => {
      void f.port
        .run(workspace, (outbox) => outbox.deliver(passOf(new AbortController().signal)))
        .catch(() => undefined);
    });
    try {
      expect(await f.engine.start()).toBe(true);
      await first.promise;
      f.setLaunch(async () => replacement);
      f.spawns[0]!.onExit!(1, null);
      await restarted.promise;
      const before = f.native.mock.calls[0]![0],
        after = f.native.mock.calls.at(-1)![0];
      expect(before.client).toBe(f.client);
      expect(before.refusals).toBeInstanceOf(OwnerKnownRefusals);
      expect(after.refusals).toBe(before.refusals);
    } finally {
      await f.close();
    }
  });

  it("refuses a room's engine call once its workspace closed and opened again", async () => {
    const f = fixture();
    asEngineClient(f.client);
    const workspace = await f.owner();
    let ran = false;
    f.native.mockImplementation(async (options) => {
      await options.hold!(async () => {
        ran = true;
      });
      return "empty";
    });
    try {
      expect(await f.engine.start()).toBe(true);
      await f.engine.sessions!.run(workspace, async () => undefined);
      const room = (await f.port.attach(workspace))!;
      expect(() => room.assertCurrent()).not.toThrow();
      await f.engine.sessions!.closeWorkspace(workspace);
      await f.engine.sessions!.run(workspace, async () => undefined);
      expect(() => room.assertCurrent()).toThrow();
      await expect(room.deliver(passOf(new AbortController().signal, true))).rejects.toThrow(
        "This live editing session ended.",
      );
      expect(ran).toBe(false);
    } finally {
      await f.close();
    }
  });
});
