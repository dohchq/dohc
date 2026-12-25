import { resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Event, Request, Response } from "@dohc/workspace-engine-client";
import {
  createRustEngineDaemon,
  EngineClient,
  type EngineDaemonClient,
  type EngineClientSpawnOptions,
} from "@dohc/workspace-engine-client/daemon";
import { createDesktopEngine } from "./desktopEngine";
import type { OwnerLiveLifecycle } from "./ownerLiveDelivery";
import { createEngineOwnerOutbox, type OwnerOutbox } from "./ownerLiveEngine";
import type { NativeOwnerDeliveryPassOptions } from "./nativeOwnerDelivery";
import { OwnerKnownRefusals } from "./ownerYDocOutbox";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import type { RegistryEntry } from "./registryStore";
import { deferred } from "../testing/deferred";
import { createTestScratch } from "./testTemp";
import { localStateDir } from "./workspaceLocalState";

type State = {
  collectionAutomations: {
    notifyClaimed: Mock<() => void>;
    failuresChanged: Mock<() => void>;
    workspaceOpened: Mock<() => Promise<void>>;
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

  async sendRequest(request: Request): Promise<Response> {
    this.requests.push(request);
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
  close() {}
  async waitForExit() {}
}

/** The engine port takes only a real EngineClient: the test client becomes one. */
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
          workspaceOpened: vi.fn(async () => {}),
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
      return daemon;
    }),
    defaultEngineBinaryPath: vi.fn(() => resolve("test-engine")),
    isQuitting: () => quitting,
    recordEngineProblem: vi.fn(),
    workspaceAuthorities: authorities,
    collectionAutomations: {
      current: (id) => (rows.has(id) ? states.get(id)?.collectionAutomations : undefined),
      mayOpen: (id) => id !== "not recorded",
    },
    notifyRenderer: vi.fn(),
    noteNoAtomicPlacement: vi.fn(),
    noteWriteDeferred: vi.fn(),
    noteOpenFileMoved: vi.fn(),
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
    setLaunch: (value: typeof launch) => {
      launch = value;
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

afterEach(() => vi.restoreAllMocks());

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
    ["ordinary sync with no session", { remote }, false],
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
});

describe("desktop engine composed sessions and events", () => {
  it("opens automations again once a new workspace's files are first read", async () => {
    const f = fixture();
    await f.addWorkspace("workspace");
    await f.addWorkspace("not recorded");
    try {
      await f.engine.start();
      const { workspaceOpened } = f.states.get("workspace")!.collectionAutomations;
      f.client.emit("capture.importProgress", { workspaceId: "workspace" });
      expect(workspaceOpened).not.toHaveBeenCalled();
      f.client.emit("capture.initialSettled", { workspaceId: "workspace" });
      expect(workspaceOpened).toHaveBeenCalledOnce();
      // The engine can open a workspace whose automations dohc keeps closed.
      f.client.emit("capture.initialSettled", { workspaceId: "not recorded" });
      const kept = f.states.get("not recorded")!.collectionAutomations;
      expect(kept.workspaceOpened).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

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
});

describe("owner live delivery on the engine", () => {
  // The session's own wait covers the pass, which delivers inside it, but not a room between engine calls.
  it("holds a workspace close until the pass and the open note's room release the workspace session", async () => {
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
      const closing = f.engine.closeRelayTransportWorkspace(workspace).then(() => {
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
      expect(closes()).toBe(1);
    } finally {
      pass.resolve();
      room.resolve();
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
