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
import { createServerOwnerConnection } from "./serverOwnerConnection";
import { createTestScratch } from "./testTemp";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import { readLocalStateFrom } from "./workspaceLocalState";

type Dependencies = Parameters<typeof createOwnerLiveDelivery>[0];
type ServerSession = NonNullable<Awaited<ReturnType<ServerOwnerDelivery["connect"]>>>;
type Released = Awaited<ReturnType<OwnerEngineCalls["ownerYDocRelease"]>>;

const ended = "This live editing session ended.";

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
      const created = !recoveries.has(release.objectId);
      if (created) recoveries.set(release.objectId, recovery);
      keep([...unwritten.filter((row) => row.objectId !== release.objectId), release]);
      return created;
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
});

describe("what a pass asks the server", () => {
  const pause = {
    pauseId: "11111111-1111-4111-8111-111111111111",
    objectId: "object",
    lineageClaimId: keptBinding.lineageClaimId,
    savedCursor: 0,
    path: "notes/plan.md",
    cause: "refused" as const,
    refusal: "provenance-refused",
    named: [],
    copy: null,
  };
  /** This computer's hold on a paused note whose copy is written. */
  const hold = stopOf({
    ...releasedStop,
    paused: {
      appliedCursor: 0,
      rowCursor: 0,
      copyPath: "notes/plan (unsaved edits).md",
      copyWritten: true,
      leftOut: false,
    },
  });

  /** One simulated hour of the real loop, pass and connection. Only `fetch` answers for the server. */
  async function quietHour(answer: { status?: number; body?: object }) {
    const f = await owner(),
      asked = { list: 0, pauses: 0, refusals: 0 };
    const home = f.dependencies.findWorkspace("owner")!;
    home.remote = { serverUrl: "https://auth.test", ownerUserId: "person" };
    const lifetime = new AbortController();
    const value = {
      serverUrl: "https://auth.test",
      relayUrl: "https://relay.test",
      userId: "person",
      email: "person@test",
      token: "secret",
    };
    f.dependencies.serverOwnerDelivery = createServerOwnerConnection({
      stateDir: () => f.rootPath,
      workspaces: () => [home],
      credentials: () => ({ value, signal: lifetime.signal }),
      async fetch(input) {
        const url = new URL(input);
        const kind = url.pathname.endsWith("/live-pauses")
          ? "pauses"
          : url.searchParams.has("refusals")
            ? "refusals"
            : "list";
        asked[kind] += 1;
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (kind === "pauses") return Response.json({ pauses: [] });
        if (kind === "refusals") return Response.json({ ok: true, refusals: [], nextCursor: null });
        return Response.json(
          { ok: true, diverged: false, documents: [], ...answer.body },
          { status: answer.status ?? 200 },
        );
      },
    });
    await f.ownerLive.prepare({}, false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "Date"] });
    try {
      const end = Date.now() + 60 * 60_000;
      // The desktop's 15 second timer also asks for a pass.
      setInterval(() => f.ownerLive.retryOwnerDelivery("owner"), 15_000);
      f.ownerLive.start();
      while (Date.now() < end) {
        // The clock moves only once the loop waits on it too, not while it reads a real file.
        const since = performance.now();
        for (let turn = 0; turn < 8 || vi.getTimerCount() < 2; turn++) {
          if (performance.now() - since > 10_000) throw new Error("The loop stopped waiting.");
          await new Promise((next) => setImmediate(next));
        }
        vi.advanceTimersToNextTimer();
      }
    } finally {
      vi.useRealTimers();
      lifetime.abort();
      await f.close();
    }
    return asked;
  }

  it.each([
    [
      "a home nobody else can edit",
      { body: { hasPauses: false, hasEditShares: false } },
      { list: 480, pauses: 0, refusals: 0 },
    ],
    [
      "a home shared for editing",
      { body: { hasPauses: false, hasEditShares: true } },
      { list: 480, pauses: 0, refusals: 241 },
    ],
    [
      "a server that does not say, as before it could",
      {},
      { list: 480, pauses: 480, refusals: 241 },
    ],
    ["a list that fails", { status: 503 }, { list: 480, pauses: 0, refusals: 0 }],
  ])("asks each question only when its answer can matter: %s", async (_name, answer, expected) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await quietHour(answer)).toEqual(expected);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("keeps refused edits across interrupted pauses and offers the saved copy after a lost reply", async () => {
    const { queue } = recoveryQueue(keptBinding, "accepted", "kept on this computer");
    const snapshot = recoverySnapshot(queue);
    const bytes = queue.checkpoint;
    const copy = { sha256: digest(bytes), byteLength: bytes.byteLength };
    const livePauseCopyWritten = vi.fn(async () => {});
    const f = await owner(() => [ready(pause.path, pause.objectId)], {
      livePauses: async () => [{ ...pause, copy }],
      livePauseCopy: async () => bytes,
      livePauseCopyWritten,
    });
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = f.engine;
    const paused = {
      ...hold,
      keptSnapshot: snapshot,
      paused: { ...hold.paused!, copyWritten: false },
      materialized: true,
    };
    let applied = false;
    const refreshFailure = new Error("notice read interrupted");
    let failRefresh = true;
    f.engine.readQuarantines.mockImplementation(async (_client, _handle, options) => {
      if (applied && failRefresh) {
        failRefresh = false;
        throw refreshFailure;
      }
      return applied
        ? (options?.unwritten ?? []).map((record): OwnerLiveQuarantineRecord => ({
            ...record,
            outboxId: null,
            recovery: "cannot-write",
          }))
        : [
            {
              objectId: pause.objectId,
              path: pause.path,
              reason: "old queue",
              outboxId: "before-restore",
              binding: { ...keptBinding, restoreFenceGeneration: 0 },
              headDeliveryId: null,
              recovery: "unreadable",
            },
            {
              objectId: pause.objectId,
              path: pause.path,
              reason: "capacity-refused",
              outboxId: queue.outboxId,
              binding: keptBinding,
              headDeliveryId: "delivery",
              recovery: "paused",
            },
          ];
    });
    f.engine.readQueue.mockResolvedValue(queue);
    client.ownerYDocPause.mockImplementation(async (_request, input) => {
      if (!f.recoveries.has(pause.objectId) || input.keptSnapshot !== snapshot)
        throw new Error("missing saved edits");
      if (client.ownerYDocPause.mock.calls.length === 1)
        throw new EngineRequestError(0, {
          code: "INVALID_PARAMS",
          message: "owner-outbox-accepted-state-incomplete",
          retry: "no",
        });
      if (client.ownerYDocPause.mock.calls.length === 2) throw new Error("pause interrupted");
      applied = true;
      throw new Error("lost reply");
    });
    client.ownerYDocPausedCopy.mockImplementation(async () =>
      applied ? { stop: paused, bytes: Buffer.from("copy") } : null,
    );
    client.ownerYDocPausedCopyWritten.mockResolvedValue({
      ...paused,
      paused: { ...paused.paused, copyWritten: true },
    });
    try {
      await f.start();
      await vi.waitFor(() =>
        expect(report).toHaveBeenCalledWith(
          expect.stringContaining("paused note"),
          expect.any(EngineRequestError),
        ),
      );
      expect(client.ownerYDocPause.mock.calls[0]![1].keptSnapshot).toBe(snapshot);
      expect(f.unwritten).toEqual([]);
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(client.ownerYDocPause).toHaveBeenCalledTimes(2));
      expect(f.unwritten).toMatchObject([{ snapshot, retry: false }]);
      expect(livePauseCopyWritten).not.toHaveBeenCalled();
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() =>
        expect(report).toHaveBeenCalledWith(expect.any(String), refreshFailure),
      );
      expect(livePauseCopyWritten).not.toHaveBeenCalled();
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(livePauseCopyWritten).toHaveBeenCalled(), { timeout: 5000 });
      await vi.waitFor(
        () =>
          expect(f.ownerLive.ownerLiveQuarantines("owner")).toMatchObject([
            { incident: expect.stringMatching(/^release:/), recovery: "cannot-write" },
          ]),
        { timeout: 5000 },
      );
      expect(client.ownerYDocPause).toHaveBeenCalledTimes(3);
      const doc = new Y.Doc();
      try {
        for (const part of liveRecoveryUpdates(
          parseLiveRecoveryPackage(f.recoveries.get(pause.objectId)!),
        ))
          Y.applyUpdate(doc, part);
        expect(doc.getMap("frontmatter").get("note")).toBe("kept on this computer");
      } finally {
        doc.destroy();
      }
    } finally {
      report.mockRestore();
      await f.close();
    }
  });

  it("clears a pause resumed on another computer once the list names none, without asking for them", async () => {
    let said: object = { hasPauses: true };
    const livePauses = vi.fn(async () => [pause]);
    const f = await owner(undefined, {
      documents: async () => ({
        ok: true,
        documents: [ready("notes/plan.md", "object")],
        ...said,
      }),
      livePauses,
    });
    f.engine.client.ownerYDocStopList.mockResolvedValue([hold]);
    f.engine.client.ownerYDocStopClear.mockResolvedValue(hold);
    try {
      await f.start();
      await vi.waitFor(() => expect(f.ownerLive.ownerLivePauses("owner")).toHaveLength(1));
      expect(f.engine.client.ownerYDocStopClear).not.toHaveBeenCalled();
      livePauses.mockClear();
      said = { hasPauses: false };
      f.ownerLive.retryOwnerDelivery("owner");
      await vi.waitFor(() => expect(f.ownerLive.ownerLivePauses("owner")).toEqual([]));
      expect(f.engine.client.ownerYDocStopClear).toHaveBeenCalledWith(
        expect.anything(),
        hold.document,
        expect.anything(),
      );
      expect(livePauses).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it("keeps a pause it can't read again, whether the list says there is one or does not say", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let said: object = { hasPauses: true };
    const livePauses = vi.fn<ServerSession["livePauses"]>(async () => [pause]);
    const f = await owner(undefined, {
      documents: async () => ({
        ok: true,
        documents: [ready("notes/plan.md", "object")],
        ...said,
      }),
      livePauses,
    });
    f.engine.client.ownerYDocStopList.mockResolvedValue([hold]);
    try {
      await f.start();
      await vi.waitFor(() => expect(f.ownerLive.ownerLivePauses("owner")).toHaveLength(1));
      livePauses.mockRejectedValue(new Error("The server did not answer."));
      for (const next of [{ hasPauses: true }, {}]) {
        said = next;
        errors.mockClear();
        f.ownerLive.retryOwnerDelivery("owner");
        await vi.waitFor(() =>
          expect(errors).toHaveBeenCalledWith(
            "[desktop] paused notes discovery failed:",
            expect.anything(),
          ),
        );
        expect(f.ownerLive.ownerLivePauses("owner")).toHaveLength(1);
      }
      expect(f.engine.client.ownerYDocStopClear).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      await f.close();
    }
  });

  it("asks for refusals after the list, and a failure there does not stop the pass", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const asked: string[] = [];
    const f = await owner(undefined, {
      documents: async () => {
        asked.push("list");
        return { ok: true, documents: [ready("notes/plan.md", "object")], hasEditShares: true };
      },
      refusals: async () => {
        asked.push("refusals");
        throw new Error("The server did not answer.");
      },
    });
    try {
      await f.start();
      await vi.waitFor(() => expect(f.engine.deliver).toHaveBeenCalled());
      expect(asked.slice(0, 2)).toEqual(["list", "refusals"]);
      expect(errors).toHaveBeenCalledWith(
        "[desktop] owner live refusal discovery failed:",
        expect.anything(),
      );
      expect(f.ownerLive.status("owner").ownerLiveDelivery).toBe("active");
    } finally {
      errors.mockRestore();
      await f.close();
    }
  });
});
