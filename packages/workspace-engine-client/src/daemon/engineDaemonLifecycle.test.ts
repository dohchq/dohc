import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "../protocol";
import { type EngineClientSpawnOptions } from "./engineClient";
import { EngineDaemonLifecycle, type EngineDaemonClient } from "./engineDaemonLifecycle";

const WAIT = { timeout: 15_000 } as const;

function deferred() {
  return Promise.withResolvers<void>();
}

class FakeClient implements EngineDaemonClient {
  readonly requests: Request[] = [];
  readonly cancelledRequestIds: number[] = [];
  closed = false;
  waitForExit?: () => Promise<void>;

  inboundActivity(): number {
    return 0;
  }

  constructor(
    private readonly respond: (request: Request) => Response | Promise<Response> = (request) =>
      request.method === "workspace.open"
        ? { id: request.id, result: { workspace: "health-handle" } }
        : { id: request.id, result: null },
  ) {}

  private readonly outstanding = new Set<Request>();

  outstandingRequests(match: (request: Request) => boolean): number {
    return [...this.outstanding].filter(match).length;
  }

  async sendRequest(
    request: Request,
    _signal?: AbortSignal,
    _progress?: () => void,
    cancelSignal?: AbortSignal,
  ): Promise<Response> {
    const cancel = () => this.cancelledRequestIds.push(request.id);
    cancelSignal?.addEventListener("abort", cancel, { once: true });
    this.requests.push(request);
    this.outstanding.add(request);
    try {
      return await this.respond(request);
    } finally {
      cancelSignal?.removeEventListener("abort", cancel);
      this.outstanding.delete(request);
    }
  }

  close(): void {
    this.finishClose();
  }

  closeUnresponsive(): void {
    this.finishClose();
  }

  protected finishClose(): void {
    this.closed = true;
  }
}

function healthyPing(request: Request): Response {
  if (request.method === "workspace.open") {
    return { id: request.id, result: { workspace: "health-handle" } };
  }
  if (request.method === "engine.ping") {
    return { id: request.id, result: { ok: true } };
  }
  return { id: request.id, result: null };
}

// Alive, handshaked, serving the launch smoke — and silent on engine.ping.
// This is the wedge: nothing exits, so nothing in the restart path can see it.
function silentPing(request: Request): Response | Promise<Response> {
  if (request.method === "engine.ping") return new Promise<Response>(() => {});
  return healthyPing(request);
}

// A real client.close() ends the child's stdin and kills a child that ignores
// it; the resulting process exit is what reaches the lifecycle. This fake makes
// that same handoff, so a test can prove the wedge kill lands in the ordinary
// restart machinery.
class SelfExitingClient extends FakeClient {
  exit: EngineClientSpawnOptions["onExit"];

  protected override finishClose(): void {
    if (this.closed) return;
    super.finishClose();
    // A real child's "exit" is an event-loop delivery: node cannot dispatch it
    // inside the close() call that killed the process. Delivering it
    // synchronously here would let a fake reorder failure reports in a way the
    // real transport never can. A microtask keeps that ordering honest without
    // depending on fake timers.
    queueMicrotask(() => this.exit?.(null, "SIGTERM"));
  }
}

const scratchPaths: string[] = [];

function fakeBinary(): string {
  const directory = mkdtempSync(join(tmpdir(), "dohc-engine-lifecycle-test-"));
  scratchPaths.push(directory);
  const path = join(directory, "dohc-workspace-engine");
  writeFileSync(path, "test");
  return path;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const path of scratchPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

// The first launch's startup smoke runs behind start() now, so a test that
// resets `client.requests` after start() must let the smoke finish first or
// its tail requests bleed into the assertion window. workspace.close is the
// smoke's last request, and this fake answers synchronously on push — once
// the close is recorded, its response (and any fake state it mutates) has
// already settled.
async function startupSmokeDone(client: FakeClient): Promise<void> {
  await vi.waitFor(
    () =>
      expect(client.requests.some((request) => request.method === "workspace.close")).toBe(true),
    WAIT,
  );
}

describe("Rust engine daemon lifecycle", () => {
  it("generates a distinct auth token for every launch", async () => {
    const tokens: string[] = [];
    const exits: EngineClientSpawnOptions["onExit"][] = [];
    const lifecycle = new EngineDaemonLifecycle({
      command: fakeBinary(),
      initialBackoffMs: 0,
      launch: async (options) => {
        tokens.push(options.authToken);
        exits.push(options.onExit);
        return new FakeClient();
      },
    });

    await lifecycle.start();
    exits[0]?.(9, null);
    await vi.waitFor(() => expect(tokens).toHaveLength(2), WAIT);

    expect(tokens[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(tokens[1]).toMatch(/^[0-9a-f]{64}$/);
    expect(tokens[1]).not.toBe(tokens[0]);
    await lifecycle.stop();
  });

  it("keeps the replacement client unavailable until previous hosts have stopped", async () => {
    const retiring = deferred();
    const retired = deferred();
    const published = deferred();
    const exits: EngineClientSpawnOptions["onExit"][] = [];
    const clients: FakeClient[] = [];
    let publications = 0;
    const lifecycle = new EngineDaemonLifecycle({
      command: fakeBinary(),
      sleep: async () => undefined,
      launch: async (options) => {
        exits.push(options.onExit);
        const client = new FakeClient();
        clients.push(client);
        return client;
      },
      beforePublish: async () => {
        if (clients.length === 1) return;
        retiring.resolve();
        await retired.promise;
      },
      onLaunch: () => {
        if (++publications === 2) published.resolve();
      },
    });
    try {
      await lifecycle.start();
      exits[0]?.(1, null);
      await retiring.promise;
      expect(() => lifecycle.currentClient()).toThrow("not available");
      expect(publications).toBe(1);
      retired.resolve();
      await published.promise;
      expect(lifecycle.currentClient()).toBe(clients[1]);
    } finally {
      retired.resolve();
      await lifecycle.stop();
    }
  });

  it("bounds restart attempts when every replacement fails", async () => {
    let exit: EngineClientSpawnOptions["onExit"];
    let launchCount = 0;
    let resolveTerminal!: () => void;
    const terminal = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });
    const lifecycle = new EngineDaemonLifecycle({
      command: fakeBinary(),
      maxRestarts: 3,
      initialBackoffMs: 0,
      launch: async (options) => {
        launchCount += 1;
        if (launchCount === 1) {
          exit = options.onExit;
          return new FakeClient();
        }
        throw new Error("replacement handshake failed");
      },
      onFailure: (_error, isTerminal) => {
        if (isTerminal) resolveTerminal();
      },
    });

    await lifecycle.start();
    exit?.(1, null);
    await terminal;
    expect(launchCount).toBe(4);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(launchCount).toBe(4);
    await lifecycle.stop();
  });

  it("restarts a daemon that is alive but stopped answering engine.ping", async () => {
    const clients: SelfExitingClient[] = [];
    const failures: Array<{ error: Error; terminal: boolean }> = [];
    const lifecycle = new EngineDaemonLifecycle({
      command: fakeBinary(),
      // High enough that the restart budget cannot run out first.
      maxRestarts: 10,
      initialBackoffMs: 0,
      healthyResetMs: 20,
      pingIntervalMs: 5,
      pingExpiryMs: 10,
      maxPingExpiries: 2,
      launch: async (options) => {
        const client = new SelfExitingClient(clients.length === 0 ? silentPing : healthyPing);
        client.exit = options.onExit;
        clients.push(client);
        return client;
      },
      onFailure: (error, terminal) => {
        failures.push({ error, terminal });
      },
    });

    try {
      await lifecycle.start();
      await vi.waitFor(() => expect(clients).toHaveLength(2), WAIT);
      expect(clients[0]?.closed).toBe(true);
      expect(failures.map(({ error, terminal }) => [error.message, terminal])).toEqual([
        [
          "The Rust engine is running but sent nothing: " +
            "2 probes in a row expired after 10ms each with no frame of any " +
            "kind from the engine. " +
            "The limit is 2 probes with no traffic. dohc is restarting it.",
          false,
        ],
        // The kill becomes an exit, and the exit is what carries the wedge
        // into the same restart machinery a crash uses — including the rolling
        // window's crash accounting.
        ["Rust engine daemon exited unexpectedly with signal SIGTERM.", false],
      ]);
      // The probe must carry no wire deadline. EngineClient arms its own timer
      // for any request that names one and rejects when it fires, so a deadline
      // here would turn a wedged daemon's silence into a rejection the detector
      // reads as life — and none of the above would ever happen against the
      // real client. This fake cannot model that timer, so assert the input.
      const probes = clients[0]?.requests.filter((request) => request.method === "engine.ping");
      expect(probes?.length).toBeGreaterThanOrEqual(2);
      for (const probe of probes ?? []) {
        expect(probe.deadlineMs ?? null).toBeNull();
      }
    } finally {
      await lifecycle.stop();
    }
  });

  it("waits for an in-flight launch and leaves no daemon starting on shutdown", async () => {
    let resolveLaunch!: (client: EngineDaemonClient) => void;
    let resolveExit!: () => void;
    const launched = new Promise<EngineDaemonClient>((resolve) => {
      resolveLaunch = resolve;
    });
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    let launchSignal: AbortSignal | undefined;
    const client = new FakeClient();
    client.waitForExit = () => exited;
    const lifecycle = new EngineDaemonLifecycle({
      command: fakeBinary(),
      launch: async (options) => {
        launchSignal = options.signal;
        return await launched;
      },
    });

    const start = lifecycle.start();
    await Promise.resolve();
    let stopped = false;
    const stop = lifecycle.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(launchSignal?.aborted).toBe(true);

    resolveLaunch(client);
    await vi.waitFor(() => expect(client.closed).toBe(true), WAIT);
    expect(stopped).toBe(false);

    resolveExit();
    await Promise.all([start, stop]);
    expect(stopped).toBe(true);
  });

  it("resolves start() on the handshake, before the startup smoke completes", async () => {
    // The hello/helloAck handshake already proves the daemon is alive and
    // speaking the protocol; the desktop blocks window creation on start(),
    // so the disk-heavy workspace smoke must not gate it.
    let openRequest: Request | undefined;
    let releaseOpen!: (response: Response) => void;
    const client = new FakeClient((request) => {
      if (request.method === "workspace.open") {
        openRequest = request;
        return new Promise<Response>((resolve) => {
          releaseOpen = resolve;
        });
      }
      return healthyPing(request);
    });
    const lifecycle = new EngineDaemonLifecycle({
      command: fakeBinary(),
      launch: async () => client,
    });

    try {
      await lifecycle.start();
      expect(client.requests.filter((request) => request.method === "workspace.close")).toEqual([]);
      expect(lifecycle.currentClient()).toBe(client);
      await vi.waitFor(() => expect(openRequest).toBeDefined(), WAIT);
      if (!openRequest) throw new Error("smoke open was not sent");
      // stop() joins the held smoke: shutdown must wait out its
      // temp-directory work rather than pulling the directory from under it.
      let stopped = false;
      const stop = lifecycle.stop().then(() => {
        stopped = true;
      });
      await vi.waitFor(() => expect(client.closed).toBe(true), WAIT);
      expect(stopped).toBe(false);
      // A late reply from the retired request cannot continue the smoke.
      releaseOpen({
        id: openRequest.id,
        result: { workspace: "health-handle" },
      });
      await stop;
      expect(client.requests.map((request) => request.method)).toEqual(["workspace.open"]);
    } finally {
      await lifecycle.stop();
    }
  });

  it("ends a slow read at the caller's budget without condemning the engine", async () => {
    let hangRead = false;
    const failures: Error[] = [];
    const client = new FakeClient((request) => {
      if (request.method === "search.queryChatMessagesGranular" && hangRead) {
        return new Promise<Response>(() => {
          // The attach opened; the read itself is slow.
        });
      }
      return healthyPing(request);
    });
    const lifecycle = new EngineDaemonLifecycle({
      command: fakeBinary(),
      workspaceReadTimeoutMs: 100,
      requestProbeDelayMs: 10,
      pingExpiryMs: 40,
      launch: async () => client,
      onFailure: (error) => failures.push(error),
    });

    await lifecycle.start();
    await startupSmokeDone(client);
    client.requests.length = 0;
    hangRead = true;
    await expect(
      lifecycle.requestWorkspace("C:\\workspace", "workspace", "search.queryChatMessagesGranular", {
        query: "needle",
        limit: 50_000,
      }),
    ).rejects.toThrow(/^Rust engine search\.queryChatMessagesGranular timed out after \d+ms\.$/);
    const read = client.requests.find(
      ({ method }) => method === "search.queryChatMessagesGranular",
    );
    expect(read?.deadlineMs).toBeLessThanOrEqual(100);
    expect(client.cancelledRequestIds).toEqual([read?.id]);
    expect(client.requests.some(({ method }) => method === "workspace.close")).toBe(true);
    expect(client.closed).toBe(false);
    expect(failures).toEqual([]);

    hangRead = false;
    await expect(
      lifecycle.requestWorkspace("C:\\workspace", "workspace", "search.queryChatMessagesGranular", {
        query: "needle",
        limit: 1,
      }),
    ).resolves.toBeNull();
    await lifecycle.stop();
  });
});
