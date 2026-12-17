import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type {
  JsonValue,
  LiveObjectBinding,
  OwnerYDocOutboxRecovery,
} from "@dohc/workspace-engine-client";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import { deferred } from "../testing/deferred";
import { openedLocalState } from "../testing/preparedLocalState";
import {
  fakeOwnerEngine,
  fakeServerOwnerDelivery,
  type FakeOwnerPass,
} from "../testing/fakeOwnerLive";
import { directDocumentProjection } from "./documentProjection";
import { createOwnerLiveDelivery, type ServerOwnerDelivery } from "./ownerLiveDelivery";
import type { OwnerEngineCalls } from "./ownerLiveEngine";
import { type OwnerLiveQuarantineRecord } from "./ownerLiveQuarantine";
import { liveRecoveryUpdates, parseLiveRecoveryPackage } from "./ownerLiveRecoveryCopy";
import {
  createUnwrittenReleases,
  recoverySnapshot,
  type UnwrittenRelease,
  type UnwrittenReleases,
} from "./ownerLiveReleases";
import type { OwnerLiveStop } from "./ownerLiveStop";
import type { RegistryEntry } from "./registryStore";
import { OwnerLiveDiscoveryError } from "./serverOwnerConnection";
import { createTestScratch } from "./testTemp";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import { readLocalStateFrom } from "./workspaceLocalState";

type Dependencies = Parameters<typeof createOwnerLiveDelivery>[0];
type ServerSession = NonNullable<Awaited<ReturnType<ServerOwnerDelivery["connect"]>>>;
type Released = Awaited<ReturnType<OwnerEngineCalls["ownerYDocRelease"]>>;

const ended = "This live editing session ended.";
// Lets every pending promise callback run, so work that did not wait has finished.
const settle = () => new Promise<void>((done) => setImmediate(done));

const bindingOf = (path: string, objectId: string, lineageClaimId = "a".repeat(64)) => ({
  workspaceId: "owner",
  mainVersionId: "main",
  objectId,
  lineageClaimId,
  currentPath: path,
  selectorPaths: [path],
  restoreFenceGeneration: 1,
});
/** A row of the server's live document list for a note it hosts. */
const ready = (path: string, objectId: string, extra: object = {}) => ({
  path,
  status: "ready",
  document: { binding: bindingOf(path, objectId), relayDatabaseNamespace: "namespace" },
  ...extra,
});

/** Stops that took refused edits and could not write the file, kept in memory. */
function memoryReleases(unwritten: UnwrittenRelease[], recoveries: Map<string, string>) {
  const keep = (rows: UnwrittenRelease[]) => unwritten.splice(0, unwritten.length, ...rows);
  return {
    list: async (id) => unwritten.filter((row) => row.workspaceId === id),
    put: async (release, recovery) => {
      recoveries.set(release.objectId, recovery);
      keep([...unwritten.filter((row) => row.objectId !== release.objectId), release]);
    },
    recovery: async (_id, objectId) => recoveries.get(objectId) ?? null,
    endRetry: async (id, objectId) => {
      keep(
        unwritten.map((row) =>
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
      keep(unwritten.filter((row) => row.workspaceId !== id || row.objectId !== objectId));
    },
    remove: async (id, objectId) => {
      if (!unwritten.some((row) => row.workspaceId === id && row.objectId === objectId)) return;
      recoveries.delete(objectId);
      keep(unwritten.filter((row) => row.workspaceId !== id || row.objectId !== objectId));
    },
  } satisfies UnwrittenReleases;
}

/**
 * Owner live delivery for workspace "owner" on the fake engine and, unless
 * `server` is false, the fake server, which lists `rows`.
 */
async function owner(
  rows: () => unknown[] = () => [],
  session: Partial<ServerSession> = {},
  options: { releases?: UnwrittenReleases; server?: false; rootPath?: string } = {},
) {
  const rootPath = options.rootPath ?? (await createTestScratch("dohc-owner-live-"));
  await openedLocalState({ workspaceId: "owner", rootPath });
  const registry = new Map<string, RegistryEntry>([
    ["owner", { workspaceId: "owner", rootPath, kind: "personal", mode: "local-first" }],
  ]);
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: (id) => registry.get(id) ?? null,
    canonicalizeRoot: resolve,
    createState: () => ({}),
  });
  const engine = fakeOwnerEngine();
  const server = fakeServerOwnerDelivery({
    documents: async () => ({ ok: true, documents: rows() }),
    ...session,
  });
  let quitting = false;
  const unwritten: UnwrittenRelease[] = [],
    recoveries = new Map<string, string>();
  const dependencies: Dependencies = {
    engine: engine.port,
    ...(options.server === false ? {} : { serverOwnerDelivery: server.delivery }),
    ownerLiveReleases: options.releases ?? memoryReleases(unwritten, recoveries),
    localPersonId: () => "person",
    documentProjection: directDocumentProjection,
    findWorkspace: (id) => registry.get(id) ?? null,
    isQuitting: () => quitting,
    workspaceAuthorities: authorities,
    notifyRenderer: vi.fn(),
  };
  const ownerLive = createOwnerLiveDelivery(dependencies);
  return {
    ownerLive,
    engine,
    server,
    dependencies,
    rootPath,
    unwritten,
    recoveries,
    setQuitting(value: boolean) {
      quitting = value;
    },
    /** As the engine lifecycle starts it. Returns the ingress it asks the daemon for. */
    async start(env: NodeJS.ProcessEnv = {}) {
      const ingress = await ownerLive.prepare(env, false);
      ownerLive.start();
      return ingress;
    },
    workspace: () =>
      authorities.withAuthority("owner", (lease) => ({
        workspaceId: "owner",
        rootPath: lease.binding.canonicalRootPath,
        attachmentId: lease.binding.attachmentId,
      })),
    async close() {
      quitting = true;
      server.credentials.abort();
      try {
        await ownerLive.stop();
      } finally {
        await authorities.close();
      }
    },
  };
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
const keptBinding = bindingOf("notes/plan.md", "object");
const releasedStop = {
  binding: keptBinding,
  document: { mainVersionId: "main", objectId: "object", currentPath: "notes/plan.md" },
  relayDatabaseNamespace: "namespace",
  retirementOwed: false,
  state: "released",
};
const stopOf = (row: object) => row as OwnerLiveStop;
/** A release as the engine answers it: its Stop names the kept edits the request named. */
const releaseAnswer =
  (materialized: boolean): OwnerEngineCalls["ownerYDocRelease"] =>
  async (_request, _binding, _person, release) =>
    ({
      ...releasedStop,
      ...(release.keptSnapshot === undefined ? {} : { keptSnapshot: release.keptSnapshot }),
      materialized,
    }) as Released;
const releaseConflict: OwnerEngineCalls["ownerYDocRelease"] = async () => {
  throw new EngineRequestError(0, {
    code: "INVALID_PARAMS",
    message: "owner-stop-conflict",
    retry: "no",
  });
};
// The engine calls that change a Stop.
const stopCalls = new Set([
  "ownerYDocStopRequest",
  "ownerYDocStopRetired",
  "ownerYDocStopClear",
  "ownerYDocRelease",
  "ownerYDocPause",
  "ownerYDocPausedCopyWritten",
]);
const stopMethods = (methods: string[]) => methods.filter((method) => stopCalls.has(method));
const listedStop = (stop: OwnerLiveStop) => stop.state === "requested" || stop.retirementOwed;
/**
 * A Stop's record of refused edits it could not write, from queue "outbox"
 * at head "delivery", with its stored package, in a real file. The engine's
 * reader is stood in for as it lists them: hidden only behind that queue
 * while it holds the same edits. Each launch is a new desktop process on the
 * same records and the same engine state.
 */
async function keptRelease(
  path = "notes/plan.md",
  stored: ReturnType<typeof recoveryQueue>["queue"] = recoveryQueue(keptBinding).queue,
) {
  const rootPath = await createTestScratch("dohc-unwritten-");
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
    stops: [] as OwnerLiveStop[],
    release: releaseConflict,
    queue: undefined as OwnerYDocOutboxRecovery | undefined,
  };
  const launch = async () => {
    const f = await owner(
      () => [],
      {},
      { releases: createUnwrittenReleases(() => file), server: false, rootPath },
    );
    f.engine.readQuarantines.mockImplementation(async (_client, _handle, options) => [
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
        .map((release): OwnerLiveQuarantineRecord => ({
          objectId: release.objectId,
          path: release.path,
          reason: release.reason,
          outboxId: null,
          binding: release.binding,
          headDeliveryId: release.headDeliveryId,
          recovery: release.retry ? "not-written" : "cannot-write",
        })),
    ]);
    f.engine.readQueue.mockImplementation(async () => {
      if (!engine.queue) throw new Error("Unexpected queue read.");
      return engine.queue;
    });
    f.engine.client.ownerYDocStopList.mockImplementation(async () =>
      engine.stops.filter(listedStop),
    );
    // As the engine resolves it: a document names its own Stop.
    f.engine.client.ownerYDocStopClear.mockImplementation(async (_request, document) => {
      const cleared = engine.stops.filter((stop) => stop.document.objectId === document.objectId);
      engine.stops = engine.stops.filter((stop) => !cleared.includes(stop));
      return cleared[0];
    });
    f.engine.client.ownerYDocRelease.mockImplementation((...args) => engine.release(...args));
    const workspace = { workspaceId: "owner", rootPath };
    f.ownerLive.workspaceOpened(workspace);
    await vi.waitFor(() => expect(f.ownerLive.ownerLiveQuarantines("owner")).not.toEqual([]));
    return { f, workspace, methods: () => stopMethods(f.engine.methods()) };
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
  readLocalStateFrom(null);
});

describe("owner live delivery lifecycle", () => {
  it("reads waiting notes and refused edits when a workspace this computer owns opens, and neither for a received share", async () => {
    const f = await owner();
    const waitingNotesMayDiffer = vi.fn();
    f.dependencies.notifyOwnerDraftsChanged = waitingNotesMayDiffer;
    try {
      f.ownerLive.workspaceOpened({
        workspaceId: "received",
        rootPath: await createTestScratch("dohc-open-received-"),
        shareMount: true,
      });
      f.ownerLive.workspaceOpened({ workspaceId: "owner", rootPath: f.rootPath });
      await vi.waitFor(() => expect(f.engine.readQuarantines).toHaveBeenCalled());
      expect(waitingNotesMayDiffer.mock.calls).toEqual([["owner"]]);
      expect(f.engine.workspaces).toEqual(["owner"]);
      expect(f.engine.readQuarantines.mock.calls.map(([, handle]) => handle)).toEqual([
        "workspace-handle",
      ]);
    } finally {
      await f.close();
    }
  });

  it("stops only once the server pass and the open note's room have ended", async () => {
    const f = await owner(() => [
      ready("notes/other.md", "other"),
      ready("notes/plan.md", "object"),
    ]);
    f.dependencies.ownerHasOpen = (_workspaceId, path) => path === "notes/plan.md";
    const passEntered = deferred(),
      roomEntered = deferred(),
      pass = deferred(),
      room = deferred();
    const signals: AbortSignal[] = [],
      order: string[] = [];
    f.engine.deliver.mockImplementation(async (options) => {
      signals.push(options.signal);
      if (!options.lasting) {
        passEntered.resolve();
        await pass.promise;
        order.push("pass");
      } else {
        // The room sends to the relay outside the session, then takes it for one last engine call.
        roomEntered.resolve();
        await room.promise;
        await options.hold(async () => void order.push("room"));
      }
      options.assertCurrent();
      return "empty";
    });
    try {
      await f.start();
      expect(f.ownerLive.usesWorkspace("owner")).toBe(true);
      expect(f.ownerLive.usesWorkspace("other")).toBe(false);
      await passEntered.promise;
      await roomEntered.promise;
      const stopping = f.ownerLive.stop().then(() => void order.push("stopped"));
      expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
      pass.resolve();
      await vi.waitFor(() => expect(order).toEqual(["pass"]));
      await settle();
      expect(order).toEqual(["pass"]);
      room.resolve();
      await stopping;
      expect(order).toEqual(["pass", "room", "stopped"]);
    } finally {
      pass.resolve();
      room.resolve();
      await f.close();
    }
  });

  it("ends an open note's room when the engine restarts, and its next engine call refuses", async () => {
    const f = await owner(() => [ready("notes/plan.md", "object")]);
    f.dependencies.ownerHasOpen = () => true;
    const entered = deferred(),
      sent = deferred(),
      called = deferred<string>();
    let room!: FakeOwnerPass,
      ran = false;
    f.engine.deliver.mockImplementation(async (options) => {
      if (!options.lasting) return "empty";
      room = options;
      entered.resolve();
      await sent.promise;
      await options
        .hold(async () => void (ran = true))
        .then(
          () => called.resolve("held"),
          (error: Error) => called.resolve(error.message),
        );
      options.assertCurrent();
      return "empty";
    });
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await f.start();
      await entered.promise;
      expect(() => room.assertCurrent()).not.toThrow();
      f.engine.restart();
      expect(() => room.assertCurrent()).toThrow(ended);
      sent.resolve();
      expect(await called.promise).toBe(ended);
      expect(ran).toBe(false);
      await vi.waitFor(() =>
        expect(failed).toHaveBeenCalledWith(
          "[desktop] owner live room failed:",
          expect.objectContaining({ message: ended }),
        ),
      );
    } finally {
      sent.resolve();
      await f.close();
    }
  });
});

describe("owner live Stops", () => {
  const document = releasedStop.document;
  const requested = stopOf({ ...releasedStop, state: "requested", retirementOwed: true });

  it("asks the engine for a Stop of the named document, reads the refused queues again, and starts a pass", async () => {
    const f = await owner();
    f.engine.client.ownerYDocStopRequest.mockResolvedValue(requested);
    try {
      await f.start();
      await vi.waitFor(() => expect(f.server.delivery.connect).toHaveBeenCalled());
      const workspace = {
        ...(await f.workspace()),
        kind: "personal",
        mode: "local-first",
      } as const;
      await expect(
        f.ownerLive.ownerLiveStop(workspace, "request", "notes/plan.md", keptBinding),
      ).rejects.toThrow("A Stop request names its document.");
      const connects = f.server.delivery.connect.mock.calls.length,
        reads = f.engine.readQuarantines.mock.calls.length;
      expect(await f.ownerLive.ownerLiveStop(workspace, "request", "notes/plan.md", document)).toBe(
        requested,
      );
      expect(f.engine.client.ownerYDocStopRequest).toHaveBeenCalledExactlyOnceWith(
        { id: 0, workspace: "workspace-handle", deadlineMs: 30_000 },
        document,
      );
      expect(f.engine.readQuarantines.mock.calls.length).toBeGreaterThan(reads);
      expect(f.engine.readQuarantines.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
        f.engine.client.ownerYDocStopRequest.mock.invocationCallOrder[0]!,
      );
      await vi.waitFor(() =>
        expect(f.server.delivery.connect.mock.calls.length).toBeGreaterThan(connects),
      );
    } finally {
      await f.close();
    }
  });
});

describe("server owner peer lifecycle", () => {
  it("names a refused document in its own quarantine, keeps the workspace delivering, and counts each Try again as a new incident", async () => {
    // A list with a head: refusals are read outside the note's pass all the same.
    const f = await owner(() => [ready("notes/plan.md", "object", { head: 0 })]);
    const binding = keptBinding;
    const refused = (recovery: "paused" | "retrying"): OwnerLiveQuarantineRecord[] => [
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
    f.engine.readQuarantines.mockResolvedValue(refused("paused"));
    f.engine.deliver.mockResolvedValue("frozen");
    try {
      await f.start();
      await vi.waitFor(() =>
        expect(f.ownerLive.ownerLiveQuarantines("owner")).toEqual([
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
      await vi.waitFor(() => expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("active"));
      expect(f.ownerLive.status("owner").ownerLiveDeliveryReason).toBeUndefined();
      expect(f.dependencies.notifyRenderer).toHaveBeenCalledWith({ workspaceId: "owner" });
      const workspace = await f.workspace();
      await expect(
        f.ownerLive.retryOwnerLiveQuarantine(workspace, "object", "outbox:delivery:9"),
      ).rejects.toThrow("This document changed.");
      expect(f.engine.retryQuarantine).not.toHaveBeenCalled();
      f.engine.readQuarantines
        .mockResolvedValueOnce(refused("paused"))
        .mockResolvedValue(refused("retrying"));
      await f.ownerLive.retryOwnerLiveQuarantine(workspace, "object", "outbox:delivery:0");
      expect(f.engine.retryQuarantine).toHaveBeenCalledExactlyOnceWith(
        f.engine.client,
        "workspace-handle",
        refused("paused")[0],
      );
      expect(f.ownerLive.ownerLiveQuarantines("owner")).toMatchObject([
        { incident: "outbox:delivery:1", recovery: "retrying" },
      ]);
      f.engine.readQuarantines.mockResolvedValue(refused("paused"));
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() =>
        expect(f.ownerLive.ownerLiveQuarantines("owner")).toMatchObject([
          { incident: "outbox:delivery:1", recovery: "paused" },
        ]),
      );
      await expect(
        f.ownerLive.retryOwnerLiveQuarantine(workspace, "object", "outbox:delivery:0"),
      ).rejects.toThrow("This document changed.");
      f.engine.readQuarantines.mockResolvedValue([]);
      f.engine.deliver.mockResolvedValue("acknowledged");
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(f.ownerLive.ownerLiveQuarantines("owner")).toEqual([]));
    } finally {
      await f.close();
    }
  });

  it("keeps one connection for a shared note its owner has open, and passes wake it instead of delivering", async () => {
    const f = await owner(() => [
      ready("notes/plan.md", "object"),
      ready("notes/other.md", "other"),
    ]);
    f.dependencies.ownerHasOpen = (_workspaceId, path) => path === "notes/plan.md";
    let wakes = 0;
    // While set, a woken room is still sending what its queue holds.
    let sending: Promise<void> | undefined;
    f.engine.deliver.mockImplementation(async (options) => {
      if (!options.lasting) return "empty";
      // The room waits for an edit until something ends it.
      for (;;) {
        await options.lasting.landed(options.lasting.count(), options.signal);
        wakes += 1;
        await sending;
      }
    });
    const calls = (path: string) =>
      f.engine.deliver.mock.calls
        .map(([options]) => options)
        .filter((options) => options.document.binding.currentPath === path);
    try {
      await f.start();
      await vi.waitFor(() => expect(calls("notes/plan.md")).toHaveLength(1));
      for (let pass = 0; pass < 2; pass++) {
        const before = calls("notes/other.md").length;
        f.ownerLive.retryOwnerDelivery("owner");
        await vi.waitFor(() => expect(calls("notes/other.md").length).toBeGreaterThan(before));
      }
      // The note's turns wake its room, so an entry the engine queued without an edit goes.
      await vi.waitFor(() => expect(wakes).toBeGreaterThan(0));
      expect(calls("notes/plan.md")).toHaveLength(1);
      expect(calls("notes/plan.md")[0].lasting).toBeDefined();
      expect(calls("notes/other.md").every((options) => !options.lasting)).toBe(true);

      // The engine refused an edit to the room's note: its queue is full, so another note's
      // pass does not lift the pause until the room has sent it and waits again.
      const sendingDone = deferred();
      sending = sendingDone.promise;
      const woken = wakes;
      f.ownerLive.noteOwnerLiveEditsPaused("owner", "notes/plan.md");
      await vi.waitFor(() => expect(wakes).toBe(woken + 1));
      const before = calls("notes/other.md").length;
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(calls("notes/other.md").length).toBeGreaterThan(before));
      expect(f.ownerLive.status("owner").ownerLivePausedPaths).toEqual(["notes/plan.md"]);
      sending = undefined;
      sendingDone.resolve();
      await vi.waitFor(() => {
        f.ownerLive.retryOwnerDelivery("owner");
        expect(f.ownerLive.status("owner").ownerLivePausedPaths).toEqual([]);
      });
    } finally {
      await f.close();
    }
  });

  it("saves exactly the kept edits a row's incident names", async () => {
    const kept = await keptRelease();
    kept.engine.queues = [
      {
        objectId: "object",
        path: "notes/plan.md",
        reason: "invalid-update",
        outboxId: "rebuilt-outbox",
        binding: keptBinding,
        headDeliveryId: "rebuilt-delivery",
        recovery: "paused",
      },
    ];
    kept.engine.queue = { ...recoveryQueue(keptBinding).queue, outboxId: "rebuilt-outbox" };
    const { f, workspace } = await kept.launch();
    const outboxOf = async (packagePath: string) =>
      (JSON.parse(await readFile(join(kept.rootPath, packagePath), "utf8")) as { outboxId: string })
        .outboxId;
    try {
      const [queueRow, recordRow] = f.ownerLive.ownerLiveQuarantines("owner");
      expect([queueRow?.incident, recordRow?.incident]).toEqual([
        "rebuilt-outbox:rebuilt-delivery:0",
        `release:${"a".repeat(64)}:1`,
      ]);
      const queued = await f.ownerLive.saveOwnerLiveRecoveryCopy(
        workspace,
        "notes/plan.md",
        queueRow!.incident,
      );
      expect(queued.keptEdits).toBe("kept");
      expect(await outboxOf(queued.packagePath)).toBe("rebuilt-outbox");
      expect(await kept.records().list("owner")).toHaveLength(1);
      for (const stale of ["rebuilt-outbox:rebuilt-delivery:9", "server:rebuilt-outbox:1"]) {
        await expect(
          f.ownerLive.saveOwnerLiveRecoveryCopy(workspace, "notes/plan.md", stale),
        ).rejects.toThrow("This document changed.");
      }
      const record = await f.ownerLive.saveOwnerLiveRecoveryCopy(
        workspace,
        "notes/plan.md",
        recordRow!.incident,
      );
      expect(record.keptEdits).toBe("ended");
      expect(await outboxOf(record.packagePath)).toBe("outbox");
      expect(await kept.records().list("owner")).toEqual([]);
      await expect(
        f.ownerLive.saveOwnerLiveRecoveryCopy(workspace, "notes/plan.md", recordRow!.incident),
      ).rejects.toThrow("This document changed.");
    } finally {
      await f.close();
    }
  });

  it("refuses a release and a save of a queue the engine cannot read, keeps its row, and reads it again on Try again", async () => {
    const f = await owner();
    const binding = keptBinding;
    const refused = new EngineRequestError(1, {
      code: "INVALID_PARAMS",
      message: "owner-outbox-accepted-state-incomplete",
      retry: "no",
    });
    const unreadable: OwnerLiveQuarantineRecord = {
      objectId: "object",
      path: "notes/plan.md",
      reason: refused.message,
      outboxId: "outbox",
      binding,
      headDeliveryId: null,
      recovery: "unreadable",
    };
    let readable = false;
    f.engine.readQuarantines.mockImplementation(async (_client, _handle, options) => {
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
    });
    f.engine.readQueue.mockResolvedValue(recoveryQueue(binding).queue);
    f.engine.client.ownerYDocRelease.mockImplementation(releaseAnswer(false));
    try {
      await f.start();
      const workspace = await f.workspace();
      f.ownerLive.workspaceOpened(workspace);
      const row = {
        objectId: "object",
        path: "notes/plan.md",
        reason: "owner-outbox-accepted-state-incomplete",
        storedOn: "this-computer",
        incident: "unreadable:outbox",
        recovery: "unreadable",
      };
      await vi.waitFor(() => expect(f.ownerLive.ownerLiveQuarantines("owner")).toEqual([row]));
      await expect(
        f.ownerLive.ownerLiveStop(
          { ...workspace, kind: "personal", mode: "local-first" },
          "release",
          "notes/plan.md",
          binding,
          0,
        ),
      ).rejects.toBe(refused);
      expect(f.engine.client.ownerYDocRelease).not.toHaveBeenCalled();
      expect(f.engine.readQueue).not.toHaveBeenCalled();
      expect(f.unwritten).toEqual([]);
      await expect(f.ownerLive.saveOwnerLiveRecoveryCopy(workspace, "notes/plan.md")).rejects.toBe(
        refused,
      );
      await expect(
        f.ownerLive.saveOwnerLiveRecoveryCopy(workspace, "notes/plan.md", row.incident),
      ).rejects.toBe(refused);
      expect(f.ownerLive.ownerLiveQuarantines("owner")).toEqual([row]);
      await expect(
        f.ownerLive.retryOwnerLiveQuarantine(workspace, "object", row.incident),
      ).rejects.toBe(refused);
      readable = true;
      await f.ownerLive.retryOwnerLiveQuarantine(workspace, "object", row.incident);
      expect(f.engine.retryQuarantine).not.toHaveBeenCalled();
      expect(f.ownerLive.ownerLiveQuarantines("owner")).toMatchObject([
        { recovery: "paused", incident: "outbox:delivery:0" },
      ]);
    } finally {
      await f.close();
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
    const f = await owner(() => [], {
      documents: async () => ({
        ok: true,
        documents: [ready("notes/plan.md", "object", { head: 0 })],
        keptEdits: kept,
      }),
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
    });
    f.engine.deliver.mockResolvedValue("frozen");
    try {
      await f.start();
      await vi.waitFor(() =>
        expect(f.ownerLive.ownerLiveQuarantines("owner")).toEqual([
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
      const saved = await f.ownerLive.saveOwnerLiveRecoveryCopy(
        await f.workspace(),
        "notes/plan.md",
      );
      expect(saved).toEqual({
        copyPath: "notes/plan (recovered).md",
        packagePath: ".dohc/local/live-recovery/notes/plan (recovered).dohc-recovery.json",
        notInNote: 0,
        storedOn: "server",
        keptEdits: "copied",
      });
      const stored = await readFile(join(f.rootPath, saved.packagePath), "utf8");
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
      expect(await readFile(join(f.rootPath, saved.copyPath!), "utf8")).toContain("Recipient text");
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
      expect(f.ownerLive.ownerLiveQuarantines("owner")).toMatchObject([
        { storedOn: "server", recovery: "copied" },
      ]);
      expect(f.engine.readQueue).not.toHaveBeenCalled();
      await expect(
        f.ownerLive.retryOwnerLiveQuarantine(
          await f.workspace(),
          "object",
          "server:server-outbox:0",
        ),
      ).rejects.toThrow("This document changed.");
      await f.ownerLive.retryOwnerLiveQuarantine(
        await f.workspace(),
        "object",
        "server:server-outbox:1",
      );
      expect(requests.at(-1)).toEqual({
        action: "retry",
        outboxId: "server-outbox",
        generation: 1,
      });
      expect(f.engine.retryQuarantine).not.toHaveBeenCalled();
      expect(f.ownerLive.ownerLiveQuarantines("owner")).toMatchObject([{ recovery: "retrying" }]);
    } finally {
      await f.close();
    }
  });

  it("reports a document the server refused ahead of every other reason but one it cannot start or whose server copy diverged", async () => {
    const document = {
      binding: bindingOf("a.md", "object"),
      relayDatabaseNamespace: "namespace",
    };
    const refused = { path: "refused.md", status: "unavailable", reason: "session-host-refused" };
    const unopened = {
      path: "unopened.md",
      status: "unavailable",
      reason: "live-document-without-lineage",
    };
    const divergedRow = {
      path: "diverged.md",
      status: "unavailable",
      reason: "session-host-diverged",
    };
    const edited = { path: "edited.md", status: "unavailable", reason: "live-edit-unadmitted" };
    const held = { path: "held.md", status: "unavailable", reason: "conflict-parent-withheld" };
    const long = { path: "long.md", status: "unavailable", reason: "live-history-over-budget" };
    const formatOld = { path: "off.md", status: "unavailable", reason: "note-format-old" };
    const failing = {
      path: "failing.md",
      status: "unavailable",
      reason: "live-start-failing",
      failure: { word: "engine-refused", since: "2026-11-13T01:00:00.000Z" },
    };
    const others = [
      { path: "changed.md", status: "unavailable", reason: "workspace-changed" },
      { path: "moved.md", status: "unavailable", reason: "document-unavailable" },
    ];
    const ready = { path: "a.md", status: "ready", document };
    // The server says the workspace diverged whenever any of its rows does, and after its owner stopped every one.
    let rows: unknown[] = others,
      diverged = false,
      lists = 0;
    const f = await owner(() => [], {
      documents: async () => {
        lists += 1;
        if (rows[0] instanceof Error) throw rows[0];
        return { ok: true, diverged, documents: rows };
      },
    });
    f.engine.deliver.mockResolvedValue("frozen");
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reasonBecomes = async (reason: string | undefined) => {
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() =>
        expect(f.ownerLive.status("owner").ownerLiveDeliveryReason).toBe(reason),
      );
    };
    try {
      await f.start();
      await vi.waitFor(() =>
        expect(f.ownerLive.status("owner").ownerLiveDeliveryReason).toBe("workspace-changed"),
      );
      rows = [...others, failing];
      await reasonBecomes("live-start-failing");
      // A document whose history the server can't check outranks it: the server would keep failing that one.
      rows = [...others, failing, long];
      await reasonBecomes("live-history-over-budget");
      rows = [...others, failing, long, refused, unopened, edited, held, formatOld];
      await reasonBecomes("note-format-old");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      rows = [...others, refused];
      await reasonBecomes("session-host-refused");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      rows = [ready, ...others];
      await reasonBecomes("document-unavailable");
      rows = [ready, ...others, refused];
      await reasonBecomes("session-host-refused");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      rows = [...others, refused, unopened];
      await reasonBecomes("live-document-without-lineage");
      rows = [ready, refused];
      await reasonBecomes("session-host-refused");
      rows = [ready, ...others, unopened, refused];
      await reasonBecomes("live-document-without-lineage");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      // A diverged server copy outranks all of them, with or without a frozen document.
      // Each step changes the reason, so no step passes on the one before it.
      rows = [...others, refused, unopened, divergedRow];
      diverged = true;
      await reasonBecomes("session-host-diverged");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      rows = [ready, unopened];
      diverged = false;
      await reasonBecomes("live-document-without-lineage");
      rows = [ready, divergedRow, ...others, unopened, refused];
      diverged = true;
      await reasonBecomes("session-host-diverged");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      rows = [ready, ...others];
      diverged = false;
      await reasonBecomes("document-unavailable");
      rows = [ready, refused, divergedRow];
      await reasonBecomes("session-host-diverged");
      rows = [ready, ...others];
      await reasonBecomes("document-unavailable");
      rows = [ready, ...others, edited];
      await reasonBecomes("live-edit-unadmitted");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      rows = [...others, edited, refused];
      await reasonBecomes("session-host-refused");
      rows = [held, { path: "preparing.md", status: "preparing" }];
      await reasonBecomes("conflict-parent-withheld");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      rows = [ready, ...others, edited, held];
      await reasonBecomes("live-edit-unadmitted");
      rows = [ready, ...others, held];
      await reasonBecomes("conflict-parent-withheld");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      rows = [ready, held, refused];
      await reasonBecomes("session-host-refused");
      rows = [];
      diverged = true;
      await reasonBecomes("session-host-diverged");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      diverged = false;
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(f.ownerLive.status("owner").ownerLiveDelivery).toBeUndefined());
      f.engine.deliver.mockResolvedValue("empty");
      rows = [ready];
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("active"));
      rows = [{ ...formatOld, path: "a.md" }];
      await reasonBecomes("note-format-old");
      const passes = f.engine.deliver.mock.calls.length,
        listed = lists;
      for (let turn = 1; turn <= 2; turn++) {
        f.ownerLive.retryOwnerDelivery("owner");
        await vi.waitFor(() => expect(lists).toBeGreaterThanOrEqual(listed + turn));
      }
      expect(f.engine.deliver).toHaveBeenCalledTimes(passes);
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      rows = [ready];
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("active"));
      expect(f.engine.deliver.mock.calls.length).toBeGreaterThan(passes);
      expect(f.ownerLive.status("owner").ownerLiveDeliveryReason).toBeUndefined();
      // A held History save leaves its note live but behind until its next checkpoint. Any other reason outranks it.
      const behind = {
        ...ready,
        historyHeld: { since: "2026-11-13T01:00:00.000Z", limitBytes: 10 },
      };
      rows = [behind];
      await reasonBecomes("live-history-held");
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      rows = [behind, refused];
      await reasonBecomes("session-host-refused");
      rows = [ready];
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("active"));
      expect(f.ownerLive.status("owner").ownerLiveDeliveryReason).toBeUndefined();
      // A server that doesn't host live editing, or can't be reached, says so. A later failure with no cause doesn't keep it.
      for (const reason of ["live-hosting-unavailable", "server-unreachable"] as const) {
        rows = [new OwnerLiveDiscoveryError(reason)];
        await reasonBecomes(reason);
        expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
        expect(warned).toHaveBeenLastCalledWith(
          `[desktop] owner live editing of workspace owner is retrying: ${reason}`,
        );
      }
      rows = [new Error("Owner live document discovery failed.")];
      await reasonBecomes(undefined);
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("retrying");
      expect(warned).toHaveBeenLastCalledWith(
        "[desktop] owner live editing of workspace owner is retrying: Owner live document discovery failed.",
      );
      rows = [ready];
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("active"));
    } finally {
      await f.close();
    }
  });
});
