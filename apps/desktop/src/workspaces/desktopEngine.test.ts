import type { RelayLivePause } from "./ownerLivePause";
import { LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES } from "@dohc/live-session-contract/live-frame";
import { resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Event, Request, Response } from "@dohc/workspace-engine-client";
import {
  createRustEngineDaemon,
  EngineClient,
  EngineRequestError,
  type EngineDaemonClient,
  type EngineDaemonLifecycleOptions,
  type EngineClientSpawnOptions,
} from "@dohc/workspace-engine-client/daemon";
import { createDesktopEngine, type ServerOwnerDelivery } from "./desktopEngine";
import type { JsonValue, OwnerYDocOutboxRecovery } from "@dohc/workspace-engine-client";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import type { RegistryEntry } from "./registryStore";
import { deferred } from "../testing/deferred";
import { createTestScratch } from "./testTemp";
import { localStateDir } from "./workspaceLocalState";
import {
  createUnwrittenReleases,
  recoverySnapshot,
  type UnwrittenRelease,
  type UnwrittenReleases,
} from "./ownerLiveReleases";
import { directDocumentProjection } from "./documentProjection";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type OwnerLiveQuarantineRecord } from "./ownerLiveQuarantine";
import { liveRecoveryUpdates, parseLiveRecoveryPackage } from "./ownerLiveRecoveryCopy";
import * as Y from "yjs";
import type { LiveObjectBinding } from "@dohc/workspace-engine-client";

const ownerHostMock = vi.hoisted(() => ({ read: vi.fn(), start: vi.fn() }));
vi.mock("./desktopOwnerHost", () => ({
  readDesktopOwnerHostConfig: ownerHostMock.read,
  startDesktopOwnerHost: ownerHostMock.start,
}));

const ownerDeliveryMock = vi.hoisted(() => ({ read: vi.fn(), start: vi.fn(), pass: vi.fn() }));
vi.mock("./desktopOwnerDelivery", () => ({
  readDesktopOwnerDeliveryConfig: ownerDeliveryMock.read,
  startDesktopOwnerDelivery: ownerDeliveryMock.start,
}));
vi.mock("./nativeOwnerDelivery", async () => ({
  runNativeOwnerDeliveryPass: ownerDeliveryMock.pass,
  OwnerKnownRefusals: (
    await vi.importActual<typeof import("./ownerYDocOutbox")>("./ownerYDocOutbox")
  ).OwnerKnownRefusals,
}));
// Stands in for the engine's durable owner queues, which outlive every desktop process.
const quarantineMock = vi.hoisted(() => ({ read: vi.fn(), retry: vi.fn(), queue: vi.fn() }));
vi.mock("./ownerLiveQuarantine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ownerLiveQuarantine")>()),
  readOwnerLiveQuarantines: quarantineMock.read,
  retryOwnerLiveQuarantine: quarantineMock.retry,
  readOwnerLiveQueue: quarantineMock.queue,
}));
// Stands in for the server's saves of a retired note; ownerLiveStop.test.ts covers the catch-up.
const journalMock = vi.hoisted(() => ({ catchUp: vi.fn(async (): Promise<number | null> => 0) }));
vi.mock("./ownerJournal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ownerJournal")>()),
  catchUpFromJournal: journalMock.catchUp,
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

function fixture(options: { ownerLiveReleases?: UnwrittenReleases } = {}) {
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
  const unwritten: UnwrittenRelease[] = [];
  const recoveries = new Map<string, string>();
  const dependencies: Dependencies = {
    localPersonId: () => "person",
    ownerLiveReleases: options.ownerLiveReleases ?? {
      list: async (id) => unwritten.filter((row) => row.workspaceId === id),
      put: async (release, recovery) => {
        recoveries.set(release.objectId, recovery);
        unwritten.splice(
          0,
          unwritten.length,
          ...unwritten.filter((row) => row.objectId !== release.objectId),
          release,
        );
      },
      recovery: async (_id, objectId) => recoveries.get(objectId) ?? null,
      endRetry: async (id, objectId) => {
        unwritten.splice(
          0,
          unwritten.length,
          ...unwritten.map((row) =>
            row.workspaceId === id && row.objectId === objectId ? { ...row, retry: false } : row,
          ),
        );
      },
      written: async (id, objectId, { snapshot }) => {
        if (
          !unwritten.some(
            (row) =>
              row.workspaceId === id &&
              row.objectId === objectId &&
              row.retry &&
              snapshot !== null &&
              row.snapshot === snapshot,
          )
        )
          return;
        recoveries.delete(objectId);
        unwritten.splice(
          0,
          unwritten.length,
          ...unwritten.filter((row) => row.workspaceId !== id || row.objectId !== objectId),
        );
      },
      remove: async (id, objectId) => {
        if (!unwritten.some((row) => row.workspaceId === id && row.objectId === objectId)) return;
        recoveries.delete(objectId);
        unwritten.splice(
          0,
          unwritten.length,
          ...unwritten.filter((row) => row.workspaceId !== id || row.objectId !== objectId),
        );
      },
    },
    documentProjection: directDocumentProjection,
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
  return {
    engine,
    dependencies,
    client,
    rows,
    states,
    authorities,
    daemons,
    spawns,
    unwritten,
    recoveries,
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

beforeEach(() => {
  quarantineMock.read.mockReset().mockResolvedValue([]);
  quarantineMock.retry.mockReset().mockResolvedValue(undefined);
  quarantineMock.queue.mockReset();
});

type ServerSession = NonNullable<Awaited<ReturnType<ServerOwnerDelivery["connect"]>>>;
// A server with no paused notes.
const noLivePauses = {
  livePauses: async () => [],
  livePauseCopy: async (): Promise<Uint8Array> => {
    throw new Error("Unexpected paused note copy request.");
  },
  livePauseCopyWritten: async () => {},
  resumeLivePause: async () => {},
};
const unexpectedKeptEdits = async (): Promise<unknown> => {
  throw new Error("Unexpected kept edits request.");
};
const unexpectedOpen = async (): Promise<"hosted" | "refused"> => {
  throw new Error("Unexpected owner open.");
};
async function quarantinedOwner(
  documents: { path: string; objectId: string; head?: () => number }[],
  server: {
    kept?: () => unknown[];
    keptCursor?: number;
    keptEdits?: ServerSession["keptEdits"];
    keptEditsPage?: ServerSession["keptEditsPage"];
    open?: ServerSession["open"];
    listed?: (fresh: boolean | undefined) => Promise<void> | void;
    assertCurrent?: () => void;
    onConnect?: () => void;
    rows?: () => unknown[];
    pauses?: RelayLivePause[];
  } = {},
) {
  const f = fixture(),
    credentials = new AbortController();
  Object.setPrototypeOf(
    f.client,
    Object.defineProperties(
      Object.create(EngineClient.prototype),
      Object.getOwnPropertyDescriptors(Client.prototype),
    ),
  );
  const rootPath = await createTestScratch("dohc-owner-quarantine-");
  mkdirSync(resolve(rootPath, ".dohc", "local"), { recursive: true });
  f.rows.set("owner", { workspaceId: "owner", rootPath, kind: "personal", mode: "local-first" });
  const bindingOf = (path: string, objectId: string) => ({
    workspaceId: "owner",
    mainVersionId: "main",
    objectId,
    lineageClaimId: "a".repeat(64),
    currentPath: path,
    selectorPaths: [path],
    restoreFenceGeneration: 1,
  });
  const config = {
    nativeConfigPath: "native-config",
    nativeClient: { aggregateBytes: 100_000_000, maxUploads: 2 },
    frames: {
      receive: {
        maxFrameBytes: LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES,
        maxStateVectorBytes: 1024,
        maxUpdateBytes: 4096,
        maxSyncBytes: 4096,
      },
      maxQueuedBytes: 4096,
      maxQueuedFrames: 32,
      maxControlBytes: 4096,
      maxControlFrames: 8,
      maxAssemblyBytes: 4096,
    },
    attemptTimeoutMs: 30_000,
    retryDelayMs: 10_000,
  };
  f.dependencies.serverOwnerDelivery = {
    prepare: async () => config,
    workspaceIds: () => ["owner"],
    hasRefusals: () => undefined,
    connect: async () => {
      server.onConnect?.();
      return {
        bearer: "token",
        accountId: "owner-account",
        relayUrl: "https://relay.test",
        signal: credentials.signal,
        assertCurrent: server.assertCurrent ?? (() => {}),
        retire: async () => 0,
        journal: async () => "not-retired" as const,
        refusals: async () => {},
        keptEdits: server.keptEdits ?? unexpectedKeptEdits,
        keptEditsPage: server.keptEditsPage ?? unexpectedKeptEdits,
        ...noLivePauses,
        livePauses: async () => server.pauses ?? [],
        open: server.open ?? unexpectedOpen,
        documents: async (_signal, fresh) => {
          const answer = {
            ok: true,
            documents: documents
              .map(({ path, objectId, head }) => ({
                path,
                status: "ready",
                document: {
                  binding: bindingOf(path, objectId),
                  relayDatabaseNamespace: "namespace",
                },
                ...(head ? { head: head() } : {}),
              }))
              .concat((server.rows?.() as never[]) ?? []),
            ...(server.kept ? { keptEdits: server.kept() } : {}),
            ...(server.keptCursor === undefined ? {} : { keptEditsCursor: server.keptCursor }),
          };
          await server.listed?.(fresh);
          return answer;
        },
      };
    },
  };
  const workspace = () =>
    f.authorities.withAuthority("owner", (lease) => ({
      workspaceId: "owner",
      rootPath: lease.binding.canonicalRootPath,
      attachmentId: lease.binding.attachmentId,
    }));
  return { f, credentials, binding: bindingOf("notes/plan.md", "object"), workspace };
}

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
/** A refused queue read with its checkpoint: the server accepted the first edit, then refused the one that builds on it. */
// `accepted` is a recipient's accepted edit the checkpoint holds.
function recoveryQueue(binding: LiveObjectBinding, accepted?: string, pending?: string) {
  const doc = new Y.Doc();
  doc.getMap("meta").set("schemaVersion", 2);
  doc.getMap("frontmatter").set("title", "Plan");
  const baseUpdate = Y.encodeStateAsUpdate(doc);
  doc.getMap("frontmatter").set("status", "accepted");
  if (accepted !== undefined) doc.getMap("frontmatter").set("note", accepted);
  const checkpoint = Y.encodeStateAsUpdate(doc),
    before = Y.encodeStateVector(doc);
  doc.getMap("frontmatter").set("status", "kept");
  if (pending !== undefined) doc.getMap("frontmatter").set("note", pending);
  const update = Y.encodeStateAsUpdate(doc, before);
  doc.destroy();
  return {
    update,
    queue: {
      outboxId: "outbox",
      binding,
      baseUpdate,
      baseUpdateDigest: digest(baseUpdate),
      checkpoint,
      checkpointDigest: digest(checkpoint),
      state: "quarantined" as const,
      pendingBytes: update.byteLength,
      oldestEntryAtMs: 1,
      quarantineReason: "capacity-refused",
      observedBinding: null,
      retryDeliveryId: null,
      entries: [
        {
          sequence: 2,
          appendKey: "append",
          deliveryId: "delivery",
          updateDigest: digest(update),
          update,
          byteLength: update.byteLength,
          createdAtMs: 1,
        },
      ],
    },
  };
}
/**
 * Serves a refused queue as the server's engine pages it, a few bytes per
 * page, so a read follows every cursor through every part. A cursor from
 * another snapshot reads as changed.
 */
function servedPages(queue: OwnerYDocOutboxRecovery, chunk = 64) {
  const snapshot = digest(Buffer.from(`snapshot:${queue.outboxId}`));
  const cursor = (part: string, sequence = 0, offset = 0) => ({ snapshot, part, sequence, offset });
  const first = queue.entries[0];
  const header = {
    outboxId: queue.outboxId,
    binding: queue.binding,
    baseUpdateDigest: queue.baseUpdateDigest,
    baseByteLength: queue.baseUpdate.byteLength,
    state: queue.state,
    pendingBytes: queue.pendingBytes,
    pendingEntryCount: queue.entries.length,
    nextSequence: (queue.entries.at(-1)?.sequence ?? 0) + 1,
    oldestEntryAtMs: queue.oldestEntryAtMs,
    quarantineReason: queue.quarantineReason,
    observedBinding: queue.observedBinding,
    retryDeliveryId: queue.retryDeliveryId,
    firstEntryCursor: first ? cursor("entryHeader", first.sequence) : null,
    checkpointDigest: queue.checkpoint ? digest(queue.checkpoint) : null,
    frozenAtRefusedSeed: false,
    recoveryCheckpointDigest: null,
  };
  const parts = new Map<string, { bytes: Uint8Array; next: ReturnType<typeof cursor> | null }>([
    ["header:0", { bytes: Buffer.from(JSON.stringify(header)), next: cursor("base") }],
    ["base:0", { bytes: queue.baseUpdate, next: header.firstEntryCursor }],
  ]);
  queue.entries.forEach(({ update, ...entry }, index) => {
    const following = queue.entries[index + 1];
    parts.set(`entryHeader:${entry.sequence}`, {
      bytes: Buffer.from(JSON.stringify(entry)),
      next: cursor("update", entry.sequence),
    });
    parts.set(`update:${entry.sequence}`, {
      bytes: update,
      next: following ? cursor("entryHeader", following.sequence) : null,
    });
  });
  if (queue.checkpoint) parts.set("checkpoint:0", { bytes: queue.checkpoint, next: null });
  return (requested: JsonValue | undefined) => {
    const at = (requested as ReturnType<typeof cursor> | undefined) ?? cursor("header");
    if (at.snapshot !== snapshot) return { kind: "readChanged" };
    const part = parts.get(`${at.part}:${at.sequence}`)!,
      bytes = part.bytes.subarray(at.offset, at.offset + chunk),
      end = at.offset + bytes.byteLength;
    return {
      kind: "page",
      ...at,
      totalBytes: part.bytes.byteLength,
      digest: digest(part.bytes),
      bytesBase64: Buffer.from(bytes).toString("base64"),
      nextCursor: end < part.bytes.byteLength ? cursor(at.part, at.sequence, end) : part.next,
    };
  };
}
const keptBinding = {
  workspaceId: "owner",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "a".repeat(64),
  currentPath: "notes/plan.md",
  selectorPaths: ["notes/plan.md"],
  restoreFenceGeneration: 1,
};
const releasedStop = {
  binding: keptBinding,
  document: { mainVersionId: "main", objectId: "object", currentPath: "notes/plan.md" },
  relayDatabaseNamespace: "namespace",
  retirementOwed: false,
  state: "released",
};
/** A release as the engine answers it: its Stop names the kept edits the request named. */
const releaseAnswer =
  (materialized: boolean) =>
  (request: Request): Response => {
    const { keptSnapshot } = request.params as { keptSnapshot?: string };
    return {
      id: request.id,
      result: {
        stops: [
          {
            ...releasedStop,
            ...(keptSnapshot === undefined ? {} : { keptSnapshot }),
            materialized,
          },
        ],
      },
    };
  };
const releaseConflict = (request: Request): Response => {
  throw new EngineRequestError(request.id, {
    code: "INVALID_PARAMS",
    message: "owner-stop-conflict",
    retry: "no",
  });
};
const stopMethods = (methods: string[]) =>
  methods.filter(
    (method) => method.startsWith("ydoc.ownerStop.") && method !== "ydoc.ownerStop.list",
  );
const listedStop = (stop: { state: string; retirementOwed: boolean }) =>
  stop.state === "requested" || stop.retirementOwed;
/**
 * A Stop's record of refused edits it could not write, from queue "outbox"
 * at head "delivery", with its stored package, in a real file. The engine's
 * reader is stood in for as it lists them: hidden only behind that queue
 * while it holds the same edits. Each launch is a new desktop process on the
 * same records.
 */
async function keptRelease(
  path = "notes/plan.md",
  stored: ReturnType<typeof recoveryQueue>["queue"] = recoveryQueue(keptBinding).queue,
) {
  const rootPath = await createTestScratch("dohc-unwritten-");
  mkdirSync(resolve(rootPath, ".dohc", "local"), { recursive: true });
  const file = join(await createTestScratch("dohc-unwritten-state-"), "owner-live-releases.json");
  const { liveRecoveryPackage } = await import("./ownerLiveRecoveryCopy");
  await createUnwrittenReleases(() => file).put(
    {
      workspaceId: "owner",
      objectId: "object",
      path,
      reason: "invalid-update",
      binding: keptBinding,
      headDeliveryId: "delivery",
      snapshot: recoverySnapshot(stored),
      retry: true,
    },
    JSON.stringify(
      liveRecoveryPackage(stored, { path, reason: "invalid-update", storedOn: "this-computer" }),
    ),
  );
  const engine = {
    queues: [] as OwnerLiveQuarantineRecord[],
    snapshots: new Map<string, string>(),
    stops: [] as (typeof releasedStop)[],
    release: releaseConflict as (request: Request) => Response,
  };
  quarantineMock.read.mockImplementation(
    async (_client, _handle, options?: { unwritten?: UnwrittenRelease[] }) => [
      ...engine.queues,
      ...(options?.unwritten ?? [])
        .filter(
          (release) =>
            !engine.queues.some(
              (row) =>
                row.objectId === release.objectId &&
                row.headDeliveryId === release.headDeliveryId &&
                row.outboxId !== null &&
                engine.snapshots.get(row.outboxId) === release.snapshot,
            ),
        )
        .map((release) => ({
          objectId: release.objectId,
          path: release.path,
          reason: release.reason,
          outboxId: null,
          binding: release.binding,
          headDeliveryId: release.headDeliveryId,
          recovery: release.retry ? "not-written" : "cannot-write",
        })),
    ],
  );
  const launch = async () => {
    const f = fixture({ ownerLiveReleases: createUnwrittenReleases(() => file) });
    Object.setPrototypeOf(
      f.client,
      Object.defineProperties(
        Object.create(EngineClient.prototype),
        Object.getOwnPropertyDescriptors(Client.prototype),
      ),
    );
    const methods: string[] = [];
    f.client.respond = async (request) => {
      methods.push(request.method);
      // As the engine resolves it: a document names its own Stop; a path every Stop that had it, and two refuse.
      if (request.method === "ydoc.ownerStop.clear") {
        const { path, document } = request.params as {
          path?: string;
          document?: { objectId: string };
        };
        const cleared = engine.stops.filter((stop) =>
          document
            ? stop.document.objectId === document.objectId
            : stop.document.currentPath === path || stop.binding.currentPath === path,
        );
        if (cleared.length > 1)
          throw new EngineRequestError(request.id, {
            code: "INVALID_PARAMS",
            message: "owner-stop-conflict",
            retry: "no",
          });
        engine.stops = engine.stops.filter((stop) => !cleared.includes(stop));
        return { id: request.id, result: { stops: cleared } };
      }
      if (request.method === "ydoc.ownerStop.release") return engine.release(request);
      return {
        id: request.id,
        result:
          request.method === "workspace.open"
            ? { workspace: "workspace-handle", localStateReady: true }
            : request.method === "ydoc.ownerStop.list"
              ? { stops: engine.stops.filter(listedStop) }
              : request.method === "workspace.close"
                ? { closed: true }
                : request.method === "engine.ping"
                  ? { ok: true }
                  : null,
      };
    };
    await f.engine.start();
    const workspace = { workspaceId: "owner", rootPath };
    await f.engine.sessions!.run(workspace, async () => undefined);
    await vi.waitFor(() => expect(f.engine.ownerLiveQuarantines("owner")).not.toEqual([]));
    return { f, workspace, methods };
  };
  const records = () => createUnwrittenReleases(() => file);
  const packageFile = join(
    dirname(file),
    `owner-live-recovery-${createHash("sha256").update("owner\0object").digest("hex")}.dohc-recovery.json`,
  );
  return { engine, launch, records, rootPath, packageFile };
}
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
  it("reads waiting notes and refused edits when a workspace this computer owns opens, and neither for a received share", async () => {
    const f = fixture();
    Object.setPrototypeOf(
      f.client,
      Object.defineProperties(
        Object.create(EngineClient.prototype),
        Object.getOwnPropertyDescriptors(Client.prototype),
      ),
    );
    f.client.respond = async (request) => ({
      id: request.id,
      result:
        request.method === "workspace.open"
          ? { workspace: `${String(workspaceIdOf(request))}-handle`, localStateReady: true }
          : request.method === "workspace.close"
            ? { closed: true }
            : { ok: true },
    });
    const opened = vi.fn(),
      waitingNotesMayDiffer = vi.fn();
    f.dependencies.onWorkspaceOpened = opened;
    f.dependencies.notifyOwnerDraftsChanged = waitingNotesMayDiffer;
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
      await vi.waitFor(() => expect(quarantineMock.read).toHaveBeenCalled());
      expect(opened.mock.calls).toEqual([["received"], ["owner"]]);
      expect(waitingNotesMayDiffer.mock.calls).toEqual([["owner"]]);
      expect(quarantineMock.read.mock.calls.map(([, workspace]) => workspace)).toEqual([
        "owner-handle",
      ]);
    } finally {
      await f.close();
    }
  });
});

describe("private owner peer lifecycle", () => {
  it.each(["credentials"])(
    "holds the workspace session until %s cancellation settles",
    async (mode) => {
      const f = fixture(),
        credentials = new AbortController(),
        entered = deferred(),
        settled = deferred();
      Object.setPrototypeOf(
        f.client,
        Object.defineProperties(
          Object.create(EngineClient.prototype),
          Object.getOwnPropertyDescriptors(Client.prototype),
        ),
      );
      const rootPath = await createTestScratch("dohc-owner-peer-");
      f.rows.set("owner", {
        workspaceId: "owner",
        rootPath,
        kind: "personal",
        mode: "local-first",
      });
      const document = { binding: { workspaceId: "owner" }, outboxId: "pending" };
      const config = {
        nativeConfigPath: "native-config",
        nativeClient: { aggregateBytes: 100_000_000, maxUploads: 2 },
        relayUrl: "https://relay.example.test",
        documents: [document],
      };
      f.dependencies.process.env.DOHC_DESKTOP_OWNER_DELIVERY_CONFIG = "peer-config";
      f.dependencies.ownerDeliveryCredentials = () => ({
        bearer: "actual-token",
        accountId: "owner-account",
        relayUrl: config.relayUrl,
        signal: credentials.signal,
      });
      ownerDeliveryMock.read.mockReturnValue(config);
      let active: Promise<unknown> | undefined, lifetime!: AbortController;
      ownerDeliveryMock.start.mockImplementation((options) => {
        lifetime = new AbortController();
        return {
          stop: async () => {
            lifetime.abort();
            await active?.catch(() => undefined);
          },
        };
      });
      let passOptions!: Parameters<
        (typeof import("./nativeOwnerDelivery"))["runNativeOwnerDeliveryPass"]
      >[0];
      ownerDeliveryMock.pass.mockImplementation(async (options) => {
        passOptions = options;
        entered.resolve();
        await settled.promise;
        options.assertCurrent();
        return "retry";
      });
      try {
        expect(await f.engine.start()).toBe(true);
        expect(f.options().privateOwnerHost).toEqual({
          configPath: "native-config",
          client: config.nativeClient,
        });
        const run = ownerDeliveryMock.start.mock.calls.at(-1)![0].runPass;
        active = run(document, lifetime.signal);
        await entered.promise;
        expect(passOptions.bearer).toBe("actual-token");
        expect(passOptions.accountId).toBe("owner-account");
        if (mode === "credentials") credentials.abort();
        let closed = false;
        const closing = Promise.resolve(
          mode === "daemon"
            ? f.options().beforePublish!(new AbortController().signal)
            : f.engine.closeRelayTransportWorkspace("owner"),
        ).then(() => {
          closed = true;
        });
        expect(passOptions.signal.aborted).toBe(true);
        expect(() => passOptions.assertCurrent()).toThrow();
        await Promise.resolve();
        expect(closed).toBe(false);
        expect(
          f.client.requests.filter(
            (request) =>
              request.method === "workspace.close" && request.workspace === "workspace-handle",
          ),
        ).toHaveLength(0);
        settled.resolve();
        await active?.catch(() => undefined);
        await closing;
        expect(closed).toBe(true);
      } finally {
        settled.resolve();
        await f.close();
        ownerDeliveryMock.read.mockReset();
        ownerDeliveryMock.start.mockReset();
        ownerDeliveryMock.pass.mockReset();
      }
    },
  );
});

describe("server owner peer lifecycle", () => {
  it("names a refused document in its own quarantine, keeps the workspace delivering, and counts each Try again as a new incident", async () => {
    const f = fixture(),
      credentials = new AbortController();
    Object.setPrototypeOf(
      f.client,
      Object.defineProperties(
        Object.create(EngineClient.prototype),
        Object.getOwnPropertyDescriptors(Client.prototype),
      ),
    );
    const rootPath = await createTestScratch("dohc-server-owner-quarantine-");
    mkdirSync(resolve(rootPath, ".dohc", "local"), { recursive: true });
    f.rows.set("owner", { workspaceId: "owner", rootPath, kind: "personal", mode: "local-first" });
    const binding = {
      workspaceId: "owner",
      mainVersionId: "main",
      objectId: "object",
      lineageClaimId: "a".repeat(64),
      currentPath: "notes/plan.md",
      selectorPaths: ["notes/plan.md"],
      restoreFenceGeneration: 1,
    };
    const document = { binding, relayDatabaseNamespace: "namespace" };
    const config = {
      nativeConfigPath: "native-config",
      nativeClient: { aggregateBytes: 100_000_000, maxUploads: 2 },
      frames: {
        receive: {
          maxFrameBytes: LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES,
          maxStateVectorBytes: 1024,
          maxUpdateBytes: 4096,
          maxSyncBytes: 4096,
        },
        maxQueuedBytes: 4096,
        maxQueuedFrames: 32,
        maxControlBytes: 4096,
        maxControlFrames: 8,
        maxAssemblyBytes: 4096,
      },
      attemptTimeoutMs: 30_000,
      retryDelayMs: 10_000,
    };
    f.dependencies.serverOwnerDelivery = {
      prepare: async () => config,
      workspaceIds: () => ["owner"],
      hasRefusals: () => undefined,
      connect: async () => ({
        bearer: "token",
        accountId: "owner-account",
        relayUrl: "https://relay.test",
        signal: credentials.signal,
        assertCurrent() {},
        retire: async () => 0,
        journal: async () => "not-retired" as const,
        refusals: async () => {},
        keptEdits: unexpectedKeptEdits,
        keptEditsPage: unexpectedKeptEdits,
        ...noLivePauses,
        open: unexpectedOpen,
        documents: async () => ({
          ok: true,
          // A list with a head: refusals are read outside the note's pass all the same.
          documents: [{ path: "notes/plan.md", status: "ready", document, head: 0 }],
        }),
      }),
    };
    const refused = (recovery: "paused" | "retrying") => [
      {
        objectId: "object",
        path: "notes/plan.md",
        reason: "invalid-update",
        outboxId: "outbox",
        binding,
        headDeliveryId: "delivery",
        recovery,
      },
    ];
    quarantineMock.read.mockResolvedValue(refused("paused"));
    ownerDeliveryMock.pass.mockResolvedValue("frozen");
    try {
      expect(await f.engine.start()).toBe(true);
      await vi.waitFor(() =>
        expect(f.engine.ownerLiveQuarantines("owner")).toEqual([
          {
            objectId: "object",
            path: "notes/plan.md",
            reason: "invalid-update",
            storedOn: "this-computer",
            incident: "outbox:delivery:0",
            recovery: "paused",
          },
        ]),
      );
      await vi.waitFor(() => expect(f.engine.ownerLiveDeliveryStatus("owner")).toBe("active"));
      expect(f.engine.ownerLiveDeliveryReason("owner")).toBeUndefined();
      expect(f.dependencies.notifyRenderer).toHaveBeenCalledWith({ workspaceId: "owner" });
      const workspace = await f.authorities.withAuthority("owner", (lease) => ({
        workspaceId: "owner",
        rootPath: lease.binding.canonicalRootPath,
        attachmentId: lease.binding.attachmentId,
      }));
      await expect(
        f.engine.retryOwnerLiveQuarantine(workspace, "object", "outbox:delivery:9"),
      ).rejects.toThrow("This document changed.");
      expect(quarantineMock.retry).not.toHaveBeenCalled();
      quarantineMock.read
        .mockResolvedValueOnce(refused("paused"))
        .mockResolvedValue(refused("retrying"));
      await f.engine.retryOwnerLiveQuarantine(workspace, "object", "outbox:delivery:0");
      expect(quarantineMock.retry).toHaveBeenCalledExactlyOnceWith(
        expect.any(EngineClient),
        "workspace-handle",
        refused("paused")[0],
      );
      expect(f.engine.ownerLiveQuarantines("owner")).toMatchObject([
        { incident: "outbox:delivery:1", recovery: "retrying" },
      ]);
      quarantineMock.read.mockResolvedValue(refused("paused"));
      f.engine.retryOwnerDelivery("owner");
      await vi.waitFor(() =>
        expect(f.engine.ownerLiveQuarantines("owner")).toMatchObject([
          { incident: "outbox:delivery:1", recovery: "paused" },
        ]),
      );
      await expect(
        f.engine.retryOwnerLiveQuarantine(workspace, "object", "outbox:delivery:0"),
      ).rejects.toThrow("This document changed.");
      quarantineMock.read.mockResolvedValue([]);
      ownerDeliveryMock.pass.mockResolvedValue("acknowledged");
      f.engine.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(f.engine.ownerLiveQuarantines("owner")).toEqual([]));
    } finally {
      credentials.abort();
      await f.close();
      ownerDeliveryMock.pass.mockReset();
    }
  });

  it.each([true])(
    "follows background Stop recovery in the notices when the release writes the file: %s",
    async (materialized) => {
      const { f, credentials, binding, workspace } = await quarantinedOwner([]);
      const stopRow = (state: "requested" | "released") => ({
        binding,
        document: { mainVersionId: "main", objectId: "object", currentPath: "notes/plan.md" },
        relayDatabaseNamespace: "namespace",
        retirementOwed: state === "requested",
        state,
        ...(state === "released" ? { materialized } : {}),
      });
      let released = false,
        failRelease = true;
      f.client.respond = async (request) => {
        if (request.method === "ydoc.ownerStop.release") {
          if (failRelease) throw new Error("dohc could not write the file.");
          released = true;
          const { keptSnapshot } = request.params as { keptSnapshot?: string };
          expect(keptSnapshot).toBe(f.unwritten[0]?.snapshot);
          return { id: request.id, result: { stops: [{ ...stopRow("released"), keptSnapshot }] } };
        }
        if (request.method === "ydoc.ownerStop.list")
          return { id: request.id, result: { stops: released ? [] : [stopRow("requested")] } };
        if (request.method === "ydoc.ownerStop.request")
          return { id: request.id, result: { stops: [stopRow("requested")] } };
        return {
          id: request.id,
          result:
            request.method === "workspace.open"
              ? { workspace: "workspace-handle", localStateReady: true }
              : request.method === "engine.ping"
                ? { ok: true }
                : null,
        };
      };
      const queue = [
        {
          objectId: "object",
          path: "notes/plan.md",
          reason: "invalid-update",
          outboxId: "outbox",
          binding,
          headDeliveryId: "delivery",
          recovery: "stopping",
        },
      ];
      quarantineMock.read.mockImplementation(async () => (released ? [] : queue));
      const kept = recoveryQueue(binding);
      quarantineMock.queue.mockResolvedValue(kept.queue);
      vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await f.engine.start()).toBe(true);
        await vi.waitFor(() => expect(f.engine.ownerLiveStopFailures("owner")).toHaveLength(1));
        expect(f.engine.ownerLiveQuarantines("owner")).toMatchObject([{ recovery: "stopping" }]);
        // The release first applies the server's saves this computer has not.
        expect(journalMock.catchUp).toHaveBeenCalledWith(
          expect.objectContaining({ target: { binding, relayDatabaseNamespace: "namespace" } }),
        );
        // Written before the release, in case it commits and then fails.
        expect(f.unwritten).toMatchObject([
          { workspaceId: "owner", objectId: "object", reason: "invalid-update" },
        ]);
        expect(JSON.parse(f.recoveries.get("object")!)).toMatchObject({
          path: "notes/plan.md",
          checkpoint: { sha256: digest(kept.queue.checkpoint) },
        });
        failRelease = false;
        f.engine.retryOwnerDelivery("owner");
        await vi.waitFor(() => expect(f.engine.ownerLiveQuarantines("owner")).toEqual([]));
        expect(f.engine.ownerLiveStopFailures("owner")).toEqual([]);
        // Only a release that wrote the file ends the record; otherwise its notice and Try again stay.
        expect(f.unwritten).toHaveLength(materialized ? 0 : 1);
        expect(quarantineMock.read).toHaveBeenLastCalledWith(
          expect.anything(),
          "workspace-handle",
          expect.objectContaining({
            unwritten: materialized ? [] : [expect.objectContaining({ objectId: "object" })],
          }),
        );
        if (materialized) return;
        const queueReads = quarantineMock.queue.mock.calls.length;
        const saved = await f.engine.saveOwnerLiveRecoveryCopy(await workspace(), "notes/plan.md");
        expect(saved).toEqual({
          copyPath: "notes/plan (recovered).md",
          packagePath: ".dohc/local/live-recovery/notes/plan (recovered).dohc-recovery.json",
          notInNote: 0,
          storedOn: "this-computer",
          keptEdits: "ended",
        });
        expect(
          await readFile(join(f.rows.get("owner")!.rootPath, saved.copyPath!), "utf8"),
        ).toContain("kept");
        expect(quarantineMock.queue).toHaveBeenCalledTimes(queueReads);
      } finally {
        credentials.abort();
        await f.close();
        quarantineMock.read.mockReset();
        quarantineMock.queue.mockReset();
        vi.restoreAllMocks();
      }
    },
  );

  it.each([
    ["a restart, then a Try again that writes the file", "materialized"],
    ["an engine store reset, then a Try again that finds no release left", "conflict"],
  ] as const)(
    "keeps the edits a release owed to a renamed file through %s, until the file or a recovery copy holds them",
    async (_title, outcome) => {
      // The record keeps the path the document had when it stopped; it has since been renamed.
      const kept = await keptRelease("notes/old plan.md");
      if (outcome !== "conflict") kept.engine.release = releaseAnswer(outcome === "materialized");
      try {
        await (await kept.launch()).f.close();
        const second = await kept.launch();
        try {
          expect(second.f.engine.ownerLiveQuarantines("owner")).toMatchObject([
            { objectId: "object", path: "notes/old plan.md", recovery: "not-written" },
          ]);
          const released = await second.f.engine.retryOwnerLiveRelease(second.workspace, "object");
          expect(stopMethods(second.methods)).toEqual(["ydoc.ownerStop.release"]);
          expect(released === "requested" ? released : released?.materialized).toBe(
            outcome === "conflict" ? undefined : outcome === "materialized",
          );
        } finally {
          await second.f.close();
        }
        if (outcome === "materialized") {
          expect(await kept.records().list("owner")).toEqual([]);
          expect(await kept.records().recovery("owner", "object")).toBeNull();
          return;
        }
        // After a restart the row stays, offering Try again only while the engine may still hold the release.
        const { f, workspace, methods } = await kept.launch();
        try {
          expect(f.engine.ownerLiveQuarantines("owner")).toMatchObject([
            { recovery: outcome === "conflict" ? "cannot-write" : "not-written" },
          ]);
          if (outcome === "conflict")
            await expect(f.engine.retryOwnerLiveRelease(workspace, "object")).rejects.toThrow(
              "This document changed.",
            );
          expect(await kept.records().recovery("owner", "object")).toEqual(expect.any(String));
          const saved = await f.engine.saveOwnerLiveRecoveryCopy(workspace, "notes/old plan.md");
          expect(saved.keptEdits).toBe("ended");
          expect(await readFile(join(kept.rootPath, saved.copyPath!), "utf8")).toContain("kept");
          expect(await readFile(join(kept.rootPath, saved.packagePath), "utf8")).toContain(
            "dohc.live-recovery",
          );
          expect(stopMethods(methods)).toEqual([]);
          expect(await kept.records().list("owner")).toEqual([]);
          expect(await kept.records().recovery("owner", "object")).toBeNull();
          await vi.waitFor(() => expect(f.engine.ownerLiveQuarantines("owner")).toEqual([]));
        } finally {
          await f.close();
        }
      } finally {
        quarantineMock.read.mockReset();
      }
    },
  );

  it("refuses a release and a save of a queue the engine cannot read, keeps its row, and reads it again on Try again", async () => {
    const { f, credentials, binding, workspace } = await quarantinedOwner([]);
    const refused = new EngineRequestError(1, {
      code: "INVALID_PARAMS",
      message: "owner-outbox-accepted-state-incomplete",
      retry: "no",
    });
    const unreadable = {
      objectId: "object",
      path: "notes/plan.md",
      reason: refused.message,
      outboxId: "outbox",
      binding,
      headDeliveryId: null,
      recovery: "unreadable",
    };
    let readable = false;
    quarantineMock.read.mockImplementation(
      async (_client, _handle, options?: { strict?: (queue: LiveObjectBinding) => boolean }) => {
        if (readable)
          return [
            {
              ...unreadable,
              reason: "invalid-update",
              headDeliveryId: "delivery",
              recovery: "paused",
            },
          ];
        if (options?.strict?.(binding)) throw refused;
        return [unreadable];
      },
    );
    quarantineMock.queue.mockResolvedValue(recoveryQueue(binding).queue);
    f.client.respond = async (request) => ({
      id: request.id,
      result:
        request.method === "ydoc.ownerStop.release"
          ? { stops: [{ ...releasedStop, binding, materialized: false }] }
          : request.method === "workspace.open"
            ? { workspace: "workspace-handle", localStateReady: true }
            : request.method === "ydoc.ownerStop.list"
              ? { stops: [] }
              : request.method === "engine.ping"
                ? { ok: true }
                : null,
    });
    try {
      expect(await f.engine.start()).toBe(true);
      const owner = await workspace();
      await f.engine.refreshOwnerLiveQuarantines(owner);
      const row = {
        objectId: "object",
        path: "notes/plan.md",
        reason: "owner-outbox-accepted-state-incomplete",
        storedOn: "this-computer",
        incident: "unreadable:outbox",
        recovery: "unreadable",
      };
      expect(f.engine.ownerLiveQuarantines("owner")).toEqual([row]);
      await expect(
        f.engine.releaseOwnerLiveStop(
          { ...owner, kind: "personal", mode: "local-first" },
          binding,
          0,
        ),
      ).rejects.toBe(refused);
      expect(f.client.requests.map((request) => request.method)).not.toContain(
        "ydoc.ownerStop.release",
      );
      expect(quarantineMock.queue).not.toHaveBeenCalled();
      expect(f.unwritten).toEqual([]);
      await expect(f.engine.saveOwnerLiveRecoveryCopy(owner, "notes/plan.md")).rejects.toBe(
        refused,
      );
      await expect(
        f.engine.saveOwnerLiveRecoveryCopy(owner, "notes/plan.md", row.incident),
      ).rejects.toBe(refused);
      expect(f.engine.ownerLiveQuarantines("owner")).toEqual([row]);
      await expect(f.engine.retryOwnerLiveQuarantine(owner, "object", row.incident)).rejects.toBe(
        refused,
      );
      readable = true;
      await f.engine.retryOwnerLiveQuarantine(owner, "object", row.incident);
      expect(quarantineMock.retry).not.toHaveBeenCalled();
      expect(f.engine.ownerLiveQuarantines("owner")).toMatchObject([
        { recovery: "paused", incident: "outbox:delivery:0" },
      ]);
    } finally {
      credentials.abort();
      await f.close();
      quarantineMock.read.mockReset();
      quarantineMock.queue.mockReset();
    }
  });

  it("saves edits the server keeps from the server's queue, then confirms the copy, and tries them again on the server", async () => {
    let kept = [
      {
        objectId: "object",
        path: "notes/plan.md",
        outboxId: "server-outbox",
        reason: "invalid-update",
        generation: 1,
        store: "store",
        recovery: "paused",
      },
    ];
    const requests: {
      action: string;
      outboxId: string;
      generation: number;
      checkpointDigest?: string | null;
    }[] = [];
    const served = {
      ...recoveryQueue(keptBinding, "Recipient text").queue,
      outboxId: "server-outbox",
    };
    const pages = servedPages(served);
    const { f, credentials, workspace } = await quarantinedOwner(
      [{ path: "notes/plan.md", objectId: "object", head: () => 0 }],
      {
        kept: () => kept,
        keptEdits: async (input) => {
          if (input.action === "page") {
            if (input.cursor === undefined)
              requests.push({
                action: "page",
                outboxId: input.outboxId,
                generation: input.generation,
              });
            return { ok: true, page: pages(input.cursor) };
          }
          requests.push(input);
          kept = [{ ...kept[0]!, recovery: input.action === "copied" ? "copied" : "retrying" }];
          return { ok: true };
        },
      },
    );
    ownerDeliveryMock.pass.mockResolvedValue("frozen");
    try {
      expect(await f.engine.start()).toBe(true);
      await vi.waitFor(() =>
        expect(f.engine.ownerLiveQuarantines("owner")).toEqual([
          {
            objectId: "object",
            path: "notes/plan.md",
            reason: "invalid-update",
            storedOn: "server",
            incident: "server:server-outbox:1",
            recovery: "paused",
          },
        ]),
      );
      const saved = await f.engine.saveOwnerLiveRecoveryCopy(await workspace(), "notes/plan.md");
      expect(saved).toEqual({
        copyPath: "notes/plan (recovered).md",
        packagePath: ".dohc/local/live-recovery/notes/plan (recovered).dohc-recovery.json",
        notInNote: 0,
        storedOn: "server",
        keptEdits: "copied",
      });
      const root = f.rows.get("owner")!.rootPath;
      const stored = await readFile(join(root, saved.packagePath), "utf8");
      expect(JSON.parse(stored)).toMatchObject({
        storedOn: "server",
        outboxId: "server-outbox",
        checkpoint: { sha256: served.checkpointDigest },
      });
      const rebuilt = new Y.Doc();
      for (const part of liveRecoveryUpdates(parseLiveRecoveryPackage(stored)))
        Y.applyUpdate(rebuilt, part);
      expect(rebuilt.getMap("frontmatter").toJSON()).toMatchObject({
        note: "Recipient text",
        status: "kept",
      });
      rebuilt.destroy();
      expect(await readFile(join(root, saved.copyPath!), "utf8")).toContain("Recipient text");
      // The copy was on disk before the server heard of it, and the server hears which checkpoint it holds.
      expect(requests).toEqual([
        { action: "page", outboxId: "server-outbox", generation: 1 },
        {
          action: "copied",
          outboxId: "server-outbox",
          generation: 1,
          checkpointDigest: served.checkpointDigest,
        },
      ]);
      expect(f.engine.ownerLiveQuarantines("owner")).toMatchObject([
        { storedOn: "server", recovery: "copied" },
      ]);
      expect(quarantineMock.queue).not.toHaveBeenCalled();
      await expect(
        f.engine.retryOwnerLiveQuarantine(await workspace(), "object", "server:server-outbox:0"),
      ).rejects.toThrow("This document changed.");
      await f.engine.retryOwnerLiveQuarantine(
        await workspace(),
        "object",
        "server:server-outbox:1",
      );
      expect(requests.at(-1)).toEqual({
        action: "retry",
        outboxId: "server-outbox",
        generation: 1,
      });
      expect(quarantineMock.retry).not.toHaveBeenCalled();
      expect(f.engine.ownerLiveQuarantines("owner")).toMatchObject([{ recovery: "retrying" }]);
    } finally {
      credentials.abort();
      await f.close();
      ownerDeliveryMock.pass.mockReset();
    }
  });
});
