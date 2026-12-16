import { installWorkspaceDataKey } from "./workspaceDataKey";
import { VersionedTextStoreError } from "@dohc/workspace-contracts/engine";
import type { MomentAuthor } from "@dohc/workspace-contracts";
import type {
  MaterializeRelayPullPage,
  RelayMaterializedPath,
} from "@dohc/workspace-contracts/relay";
import { createHash } from "node:crypto";
import { existsSync, type PathLike } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { protectedWriteCopies } from "./protectedWriteCopies";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockLiveSessions } from "../testing/liveEngineSessions";
import {
  AuthoredTextChangedError,
  createDefaultDiskWriter,
  createWorkspaceEngineCapture,
  isYDocPathNotInVersionError,
  YDocOpenRacedError,
  YDocSessionUnreleasedError,
  type WorkspaceEngineCapture,
  type WorkspaceEngineCaptureOptions,
  type WorkspaceEngineCaptureFailure,
  type EngineDiskWriter,
} from "./workspaceEngineCapture";
import {
  DaemonRefusalError,
  YdocOwnerDraftPendingError,
  type EngineYdocProviderSession,
  type EngineYdocProviderSessionOptions,
  VERSIONED_METHOD,
  type Request,
} from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import {
  createCaptureLiveStores,
  type CaptureVersionedTextStore,
} from "./workspaceEngineCaptureLiveStore";
import * as Y from "yjs";
import { deferred } from "../testing/deferred";
import { createTestScratch } from "./testTemp";
import { openedLocalState } from "../testing/preparedLocalState";
import { WYSIWYG_MARKDOWN_THRESHOLD_BYTES } from "./workspaceTextLimits";
import { writeWorkspaceFilesAs } from "./workspaceFileWrites";

vi.mock("node:timers/promises", { spy: true });
vi.mock("node:fs/promises", { spy: true });

const RESTORER = { kind: "human", humanId: "local-person" } as const;

afterEach(async () => {
  vi.restoreAllMocks();
});

async function write(root: string, path: string, contents: string | Uint8Array) {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
}

function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const WORKSPACE_ID = "engine-capture-test";
const WORKSPACE_ATTACHMENT_ID = Symbol("workspace-engine-capture-test");

it.each(["text"])("replays a keyed %s restore without reversing a later edit", async (kind) => {
  const root = await createTestScratch("dohc-keyed-restore-");
  const sessions = mockLiveSessions(new VersionedLoopbackEngine());
  const store = createCaptureLiveStores(
    { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
    sessions,
  ).store;
  const target = {
    workspaceId: WORKSPACE_ID,
    versionId: "main",
    path: "notes/file.txt",
    metadata: { origin: "api" as const },
  };
  await store.ensureMainVersion({ workspaceId: WORKSPACE_ID });
  if (kind === "text") await store.writeTextFile({ ...target, text: "old" });
  const changed = await store.writeTextFile({ ...target, text: "new" });
  await write(root, target.path, "new");
  const engine = capture(root, { store, rustEngineSessions: sessions });
  const options = {
    expectedHeadMomentId: changed.moment.id,
    requestId: "restore/saved-session-file",
  };
  const first = await engine.restoreFileToBeforeMoment(changed.moment.id, RESTORER, options);
  const newer = await store.writeTextFile({ ...target, text: "teammate" });
  await write(root, target.path, "teammate");
  await expect(
    engine.restoreFileToBeforeMoment(changed.moment.id, RESTORER, {
      ...options,
      requestId: "another-session",
    }),
  ).rejects.toMatchObject({ name: "RestoreHeadChangedError" });
  expect(
    await engine.restoreFileToBeforeMoment(
      changed.moment.id,
      { kind: "human", humanId: "another-owner" },
      options,
    ),
  ).toEqual(first);
  const moments = await store.listMoments({
    workspaceId: WORKSPACE_ID,
    versionId: "main",
    objectId: changed.moment.objectId,
    limit: 100,
  });
  expect(
    moments.moments.filter(
      (m) => m.metadata.correlationId === options.requestId && m.metadata.origin === "restore",
    ),
  ).toHaveLength(1);
  expect((await store.readTextFile(target))?.objectId).toBe(newer.moment.objectId);
  expect(await readFile(join(root, target.path), "utf8")).toBe("teammate");
  await engine.stop();
});

interface CaptureOptions {
  diskWriter?: EngineDiskWriter;
  preserveUnsentState?: WorkspaceEngineCaptureOptions["preserveUnsentState"];
  discardUnsentState?: WorkspaceEngineCaptureOptions["discardUnsentState"];
  store?: CaptureVersionedTextStore;
  createId?: () => string;
  onError?: (context: string, error: unknown) => void;
  onCaptureOutcome?: (failure: WorkspaceEngineCaptureFailure, detail?: string | null) => void;
  onAtomicPlacementUnavailable?: () => void;
  onRecoveryUnavailable?: (unavailable: boolean) => void;
  onSecretKeyUnavailable?: WorkspaceEngineCaptureOptions["onSecretKeyUnavailable"];
  onOutsideWriteCopies?: WorkspaceEngineCaptureOptions["onOutsideWriteCopies"];
  onProtectedCopies?: (
    copies: readonly (readonly [string, string, number])[] | null,
    readError: string | null,
  ) => void;
  onKeptFiles?: WorkspaceEngineCaptureOptions["onKeptFiles"];
  onRetainedCopies?: WorkspaceEngineCaptureOptions["onRetainedCopies"];
  onHeldFiles?: WorkspaceEngineCaptureOptions["onHeldFiles"];
  onOutsideChanges?: WorkspaceEngineCaptureOptions["onOutsideChanges"];
  onOutsideChangeTaken?: WorkspaceEngineCaptureOptions["onOutsideChangeTaken"];
  rustEngineSessions?: EngineWorkspaceSessions;
  openRustYDocProviderSession?: (
    options: EngineYdocProviderSessionOptions,
  ) => Promise<EngineYdocProviderSession>;
}

function capture(root: string, options: CaptureOptions = {}) {
  const { rustEngineSessions, ...rest } = options;
  return createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: WORKSPACE_ATTACHMENT_ID,
    rustEngineSessions: rustEngineSessions ?? mockLiveSessions(new VersionedLoopbackEngine()),
    ...rest,
  });
}

function caseInsensitiveDisk(root: string, path: string, text: string) {
  const key = (path: string) => path.toLowerCase();
  const files = new Map([[key(join(root, path)), text]]);
  const operations: string[] = [];
  const writer: EngineDiskWriter = {
    async writeTextFile(path, text) {
      operations.push("write");
      files.set(key(path), text);
    },
    async writeBinaryFile() {
      throw new Error("Unexpected binary write");
    },
    async deletePath(path) {
      operations.push("delete");
      files.delete(key(path));
      // A protected write reads the real file first, so it must be gone there too.
      await rm(path, { force: true });
    },
  };
  return { writer, operations, read: (path: string) => files.get(key(join(root, path))) };
}

describe("merge materialization order", () => {
  it("keeps a protected merge's case-variant target on a case-insensitive disk", async () => {
    const root = await createTestScratch("dohc-protected-merge-order-");
    const loopback = new VersionedLoopbackEngine();
    const send = loopback.sendRequest.bind(loopback);
    vi.spyOn(loopback, "sendRequest").mockImplementation(async (request) =>
      request.method === "conflicts.list"
        ? { id: request.id, result: { conflicts: [], nextAfterConflictId: null } }
        : await send(request),
    );
    loopback.seedSecretFile({
      workspace: WORKSPACE_ID,
      versionId: "main",
      path: "foo.env",
      text: "VALUE=main\n",
    });
    await write(root, "foo.env", "VALUE=main\n");
    const sessions = mockLiveSessions(loopback);
    const stores = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
      sessions,
    );
    const disk = caseInsensitiveDisk(root, "foo.env", "VALUE=main\n");
    const engine = capture(root, {
      store: stores.store,
      rustEngineSessions: sessions,
      diskWriter: disk.writer,
    });
    try {
      const draftId = (await engine.createVersion("Draft")).activeVersionId;
      await stores.secretStore.deleteSecretFile({
        workspaceId: WORKSPACE_ID,
        versionId: draftId,
        path: "foo.env",
        metadata: { origin: "api" },
      });
      loopback.seedSecretFile({
        workspace: WORKSPACE_ID,
        versionId: draftId,
        path: "Foo.env",
        text: "VALUE=draft\n",
      });
      await engine.switchVersion("main");

      await expect(engine.mergeVersionIntoMain(draftId)).resolves.toMatchObject({
        mergedFileCount: 2,
        conflictCount: 0,
      });
      expect(disk.read("Foo.env")).toBe("VALUE=draft\n");
      expect(disk.operations).toEqual(["delete", "write"]);
    } finally {
      await engine.stop();
    }
  });
});

// Daemon-path capture: `rustEngineSessions` selects the Rust engine, and the
// VersionedLoopbackEngine behind it holds real state and real sha256 — so the
// history these tests read back is recorded engine state, not a hand-written
// responder. Passing the same loopback to two captures models two sessions
// against one workspace, the way two sessions shared one engine.db before.
function liveCapture(
  root: string,
  loopback: VersionedLoopbackEngine,
  options: Omit<CaptureOptions, "rustEngineSessions"> & { requests?: Request[] } = {},
): WorkspaceEngineCapture {
  const { requests, ...rest } = options;
  const completed = new Set<string>();
  const publishing = new Proxy(loopback, {
    get(target, property, receiver) {
      if (property !== "sendRequest") return Reflect.get(target, property, receiver);
      return async (request: Request) => {
        const params = request.params as {
          createOnly?: boolean;
          path: string;
          text?: string;
          bytesBase64?: string;
          expectedSha256?: string;
        };
        const writing =
          request.method === VERSIONED_METHOD.textWrite ||
          request.method === VERSIONED_METHOD.textWriteBlob;
        const key = request.idempotencyKey ?? String(request.id);
        if (writing && !completed.has(key)) {
          const current = await readFile(join(root, params.path)).catch(() => null);
          if (params.createOnly && current !== null)
            throw new VersionedTextStoreError("target-path-exists", "target-path-exists");
          if (
            params.expectedSha256 !== undefined &&
            (current === null ||
              createHash("sha256").update(current).digest("hex") !== params.expectedSha256)
          ) {
            throw new VersionedTextStoreError(
              "write-precondition-failed",
              "write-precondition-failed",
            );
          }
        }
        const response = await target.sendRequest(request);
        if (writing && !completed.has(key)) {
          const path = join(root, params.path);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, params.text ?? Buffer.from(params.bytesBase64!, "base64"), {
            flag: params.createOnly ? "wx" : "w",
          });
          completed.add(key);
        }
        return response;
      };
    },
  });
  return capture(root, { rustEngineSessions: mockLiveSessions(publishing, requests), ...rest });
}

async function liveMomentAuthors(
  engine: WorkspaceEngineCapture,
): Promise<Array<MomentAuthor[] | null>> {
  const page = await engine.listMoments({ limit: 500 });
  return [...page.moments]
    .reverse()
    .filter((moment) => !moment.protected)
    .map((moment) => moment.authors ?? null);
}

describe("workspaceEngineCapture batch capture", () => {
  it.each(["ownerPending", "engine-store-busy"] as readonly (
    | "ownerPending"
    | "declined"
    | "mismatch"
    | "engine-store-busy"
    | "live-settlement-capacity"
  )[])("defers an open adoption (%s) while another record proceeds", async (status) => {
    const root = await createTestScratch("dohc-engine-capture-");
    const path = "tasks/pending.md";
    const objectId = "pending-object";
    const loopback = new VersionedLoopbackEngine();
    loopback.seedTextFile({
      workspace: WORKSPACE_ID,
      versionId: "main",
      path,
      objectId,
      text: "# Body\n",
    });
    const sessions = mockLiveSessions(loopback);
    const liveStore = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
      sessions,
    ).store;
    let pending = false;
    const transient = status === "engine-store-busy" || status === "live-settlement-capacity";
    let blocked = true;
    let healthyPending = false;
    const reconcile = vi.fn(async () => {
      healthyPending = false;
    });
    const store = new Proxy(liveStore, {
      get(target, property) {
        if (property === "flushCapture") return async () => undefined;
        if (property === "reconcileCapture") return reconcile;
        if (property === "listPendingCollectionAdoptions")
          return async () => ({
            adoptions: [
              ...(pending
                ? [
                    {
                      versionId: "main",
                      recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
                      collectionPath: "tasks",
                      filePath: path,
                      objectId: status === "mismatch" ? "stale-object" : objectId,
                    },
                  ]
                : []),
              ...(healthyPending
                ? [
                    {
                      versionId: "main",
                      recordId: "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb",
                      collectionPath: "tasks",
                      filePath: "tasks/healthy.md",
                      objectId: "healthy-object",
                    },
                  ]
                : []),
            ],
            nextCursor: null,
          });
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("Name", "Manual");
    const close = vi.fn(async () => undefined);
    const evict = vi.fn(async () => undefined);
    const healthyEvict = vi.fn(async () => undefined);
    const open = vi.fn(async (input: EngineYdocProviderSessionOptions) =>
      input.path !== path
        ? ({ path: input.path, evict: healthyEvict } as unknown as EngineYdocProviderSession)
        : {
            doc,
            initialUpdate: Y.encodeStateAsUpdate(doc),
            contentKind: "richdoc" as const,
            path,
            objectId,
            versionId: "main",
            head: "present" as const,
            lineage: "existing" as const,
            unsettled: false,
            close,
            evict,
            applyLocalUpdate: async (update: Uint8Array) => {
              Y.applyUpdate(doc, update);
            },
            adoptCollectionRecord: async () => {
              if (transient && blocked) {
                throw new DaemonRefusalError(
                  { code: "OVERLOADED", message: status, retry: "afterBackoff" },
                  undefined,
                );
              }
              if (transient) {
                pending = false;
                doc.getMap("frontmatter").set("id", "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa");
                return "settled" as const;
              }
              if (status === "ownerPending")
                doc.getMap("frontmatter").set("id", "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa");
              return status === "declined" ? ("declined" as const) : ("ownerPending" as const);
            },
            settleNow: async () => {
              throw new YdocOwnerDraftPendingError({
                binding: {
                  workspaceId: WORKSPACE_ID,
                  mainVersionId: "main",
                  objectId,
                  lineageClaimId: "a".repeat(64),
                  currentPath: path,
                  selectorPaths: [path],
                  restoreFenceGeneration: 0,
                },
                relayDatabaseNamespace: "relay",
                revision: 1,
                acceptedCursor: 0,
                nativeHeadSequence: 1,
                nativeUnsettled: false,
                outboxId: "outbox",
                pendingBytes: 20,
                state: "active",
              });
            },
          },
    );
    const errors: unknown[] = [];
    const engine = capture(root, {
      store,
      rustEngineSessions: sessions,
      openRustYDocProviderSession: open,
      onError: (_context, error) => errors.push(error),
    });
    const session = await engine.openYDocSession({
      path,
      contentKind: "richdoc",
      onRemoteUpdate: () => undefined,
    });
    // The folder becomes a Collection while its note is already open.
    pending = true;
    healthyPending = true;
    await engine.flush();
    expect(session.doc.getMap("frontmatter").toJSON()).toEqual(
      status === "ownerPending"
        ? { Name: "Manual", id: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa" }
        : { Name: "Manual" },
    );
    expect(open).toHaveBeenCalledTimes(2);
    // The note open and the record's adoption both read a seed past the
    // in-band cap, up to the WYSIWYG editor's limit.
    for (const [options] of open.mock.calls) {
      expect(options).toMatchObject({
        largeSeed: { workspaceId: WORKSPACE_ID, maxBytes: WYSIWYG_MARKDOWN_THRESHOLD_BYTES },
      });
    }
    expect(healthyEvict).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(evict).not.toHaveBeenCalled();
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
    healthyPending = true;
    reconcile.mockRejectedValueOnce(
      new DaemonRefusalError(
        {
          code: "INTERNAL",
          message: "reconciliation-failed",
          retry: "no",
        },
        undefined,
      ),
    );
    await expect(engine.flush()).rejects.toThrow("reconciliation-failed");
    healthyPending = false;
    if (transient) blocked = false;
    else pending = false;
    await engine.flush();
    expect(pending).toBe(false);
    if (transient)
      expect(session.doc.getMap("frontmatter").get("id")).toBe("rec_aaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(errors).toEqual([]);
    await session.close({ settle: false });
    await engine.stop();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("pages response history and recovers an interrupted deletion without deleting a restore", async () => {
    const root = await createTestScratch("dohc-response-recovery-");
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    const requests: Request[] = [];
    const sessions = mockLiveSessions(new VersionedLoopbackEngine(), requests);
    const store = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
      sessions,
    ).store;
    await store.ensureMainVersion({ workspaceId: WORKSPACE_ID });
    const created = await store.writeTextFile({
      workspaceId: WORKSPACE_ID,
      versionId: "main",
      path: "responses/accepted-a.md",
      text: "response",
      metadata: { origin: "api" },
    });
    const listMoments = store.listMoments.bind(store);
    vi.spyOn(store, "listMoments").mockImplementation((input) =>
      listMoments({ ...input, limit: Math.min(input.limit ?? 2, 2) }),
    );
    const getMoment = store.getMoment.bind(store);
    vi.spyOn(store, "getMoment").mockImplementation(async (input) => {
      const moment = await getMoment(input);
      return moment?.id === created.moment.id
        ? { ...moment, authors: [{ kind: "public", principalId: "public-a", grantId: "grant" }] }
        : moment;
    });
    const selection = {
      acceptanceId: "accepted-a",
      objectId: created.object.id,
      momentId: created.moment.id,
      path: created.snapshot.path,
      collectionPath: "responses",
      versionId: "main",
      publicPrincipalId: "public-a",
      grantId: "grant",
      requestId: "undo-a",
    };
    const engine = capture(root, { store, rustEngineSessions: sessions });
    for (let i = 0; i < 3; i++)
      await store.writeTextFile({
        workspaceId: WORKSPACE_ID,
        versionId: "main",
        path: created.snapshot.path,
        text: `response ${i}`,
        metadata: { origin: "api" },
      });
    await write(root, created.snapshot.path, "response 2");
    const deleted = await engine.undoAcceptedAppResponse(selection);
    expect(deleted.status).toBe("deleted");
    // Recreate the bytes left by a crash between native commit and materialization.
    await write(root, created.snapshot.path, "response 2");
    expect(await engine.undoAcceptedAppResponse(selection)).toEqual(deleted);
    expect(existsSync(join(root, created.snapshot.path))).toBe(false);
    await engine.restoreFileToBeforeMoment(deleted.momentId!, RESTORER);
    expect(
      requests.filter((request) => request.method === "versionedText.write").at(-1)?.params,
    ).toMatchObject({
      restoreBeforeMomentId: deleted.momentId,
      origin: "restore",
    });
    for (let i = 0; i < 3; i++)
      await store.writeTextFile({
        workspaceId: WORKSPACE_ID,
        versionId: "main",
        path: created.snapshot.path,
        text: `restored ${i}`,
        metadata: { origin: "api" },
      });
    await write(root, created.snapshot.path, "restored 2");
    expect(await engine.undoAcceptedAppResponse(selection)).toEqual(deleted);
    expect(await readFile(join(root, created.snapshot.path), "utf8")).toBe("restored 2");
    expect(requests.filter((request) => request.method === "versionedText.delete")).toHaveLength(1);
    await engine.stop();
  });

  it.each(["moment"])("admits the %s path inside restore before any mutation", async (side) => {
    const root = await createTestScratch("dohc-restore-path-admission-");
    const sessions = mockLiveSessions(new VersionedLoopbackEngine());
    const store = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
      sessions,
    ).store;
    await store.ensureMainVersion({ workspaceId: WORKSPACE_ID });
    const target = {
      workspaceId: WORKSPACE_ID,
      versionId: "main",
      path: "notes/a.md",
      metadata: { origin: "api" as const },
    };
    await store.writeTextFile({ ...target, text: "old" });
    const changed = await store.writeTextFile({ ...target, text: "current" });
    await write(root, target.path, "current");
    await write(root, ".dohc/files.toml", '[[rule]]\npath = "private/**"\ntracked = false\n');
    const original = changed.moment;
    vi.spyOn(store, "getMoment").mockResolvedValue({
      ...original,
      path: side === "moment" ? "private/a.md" : original.path,
      payload: {
        before: {
          ...original.payload.before!,
          path: side === "before" ? "private/a.md" : target.path,
        },
        after: { ...original.payload.after, path: side === "after" ? "private/a.md" : target.path },
      },
    });
    const engine = capture(root, { store, rustEngineSessions: sessions });
    try {
      await expect(engine.restoreFileToBeforeMoment(changed.moment.id, RESTORER)).rejects.toThrow(
        "This history moment is no longer available.",
      );
      expect((await store.readTextFile(target))?.text).toBe("current");
      expect(
        (await store.listMoments({ workspaceId: WORKSPACE_ID, limit: 20 })).moments,
      ).toHaveLength(2);
      expect(await readFile(join(root, target.path), "utf8")).toBe("current");
    } finally {
      await engine.stop();
    }
  });

  it("keeps a live note's held outside change as a copy and puts the note's text back", async () => {
    const root = await createTestScratch("dohc-keep-outside-change-");
    const workspace = {
      workspaceId: WORKSPACE_ID,
      rootPath: root,
      attachmentId: WORKSPACE_ATTACHMENT_ID,
    };
    await openedLocalState(workspace);
    const sessions = mockLiveSessions(new VersionedLoopbackEngine());
    const liveStore = createCaptureLiveStores(workspace, sessions).store;
    const target = { workspaceId: WORKSPACE_ID, versionId: "main", path: "note.md" };
    await liveStore.ensureMainVersion({ workspaceId: WORKSPACE_ID });
    await liveStore.writeTextFile({ ...target, text: "the note\n", metadata: { origin: "api" } });
    await write(root, "note.md", "written outside dohc\n");
    // The engine holds the change until a capture finds the note's text in the file.
    let held = [{ path: "note.md", firstObservedAtMs: 1 }];
    // Captures an open editor's session deferred.
    let deferred: string[] = [];
    let saved = "the note\n";
    const store = new Proxy(liveStore, {
      get(target, property) {
        if (property === "watcherStatus")
          return async () => ({
            running: true,
            degraded: false,
            terminal: false,
            deferredWrites: deferred,
            outsideChanges: held,
          });
        // Capture elsewhere in the workspace has not settled until Keep's own
        // write puts the note's text back.
        if (property === "flushCapture")
          return async () => {
            // The editor closed, so the capture it deferred runs and is held.
            if (deferred.length > 0) {
              held = deferred.map((path) => ({ path, firstObservedAtMs: 2 }));
              deferred = [];
              return;
            }
            if ((await readFile(join(root, "note.md"), "utf8")) !== saved)
              throw new Error("Capture has not settled.");
            held = [];
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const outsideChanges = vi.fn();
    const engine = capture(root, {
      store,
      rustEngineSessions: sessions,
      onOutsideChanges: outsideChanges,
    });
    try {
      await expect(engine.keepOutsideChange("other.md")).resolves.toBe(false);
      await expect(engine.keepOutsideChange("note.md")).resolves.toBe(true);
      expect(await readFile(join(root, "note.md"), "utf8")).toBe("the note\n");
      const copies = (await readdir(root)).filter((name) => name !== "note.md" && name !== ".dohc");
      expect(copies).toHaveLength(1);
      expect(await readFile(join(root, copies[0]!), "utf8")).toBe("written outside dohc\n");
      expect(outsideChanges).toHaveBeenLastCalledWith([]);
      await expect(engine.keepOutsideChange("note.md")).resolves.toBe(false);

      // A Stop closed an editor whose session deferred the capture of a second change.
      await write(root, "note.md", "written outside again\n");
      deferred = ["note.md"];
      await expect(engine.keepOutsideChange("note.md")).resolves.toBe(true);
      expect(await readFile(join(root, "note.md"), "utf8")).toBe("the note\n");
      const kept = (await readdir(root)).filter((name) => name !== "note.md" && name !== ".dohc");
      expect(kept).toHaveLength(2);

      // An outside editor puts back text History recorded earlier. Keep still keeps a copy.
      saved = "the note, edited\n";
      await liveStore.writeTextFile({ ...target, text: saved, metadata: { origin: "api" } });
      await write(root, "note.md", "the note\n");
      held = [{ path: "note.md", firstObservedAtMs: 3 }];
      await expect(engine.keepOutsideChange("note.md")).resolves.toBe(true);
      expect(await readFile(join(root, "note.md"), "utf8")).toBe(saved);
      const restored = (await readdir(root)).filter(
        (name) => name !== "note.md" && name !== ".dohc" && !kept.includes(name),
      );
      expect(restored).toHaveLength(1);
      expect(await readFile(join(root, restored[0]!), "utf8")).toBe("the note\n");
    } finally {
      await engine.stop();
      await liveStore.close();
    }
  });

  it("keeps saves accepted before shutdown and refuses other waiting work and later saves", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const engine = liveCapture(root, new VersionedLoopbackEngine());
    const person = { kind: "human", humanId: "local-person" } as const;
    const admitted = deferred<void>();
    const release = deferred<void>();
    try {
      const kept = engine
        .writeAuthoredFile(join(root, "kept.md"), "kept\n", person, {
          beforeWrite: async () => {
            admitted.resolve();
            await release.promise;
          },
        })
        .catch((error: unknown) => error);
      await admitted.promise;
      // Both wait behind the running save when quit starts.
      const count = engine.compareVersionsChangedCount("main").catch((error: unknown) => error);
      const queued = engine
        .writeAuthoredFile(join(root, "queued.md"), "queued\n", person)
        .catch((error: unknown) => error);
      engine.beginShutdown();
      const late = engine
        .writeAuthoredFile(join(root, "late.md"), "late\n", person)
        .catch((error: unknown) => error);
      release.resolve();
      expect(await kept).toMatchObject({ materializeOutcome: "applied" });
      expect(await count, "Work that isn't a save still stops at quit").toMatchObject({
        name: "AbortError",
      });
      expect(await queued, "A save queued before quit still lands").toMatchObject({
        materializeOutcome: "applied",
      });
      expect(await late).toMatchObject({ name: "AbortError" });
      expect(await readFile(join(root, "kept.md"), "utf8")).toBe("kept\n");
      expect(await readFile(join(root, "queued.md"), "utf8")).toBe("queued\n");
      expect(existsSync(join(root, "late.md"))).toBe(false);
    } finally {
      release.resolve();
      await engine.stop();
    }
  });

  // The engine owns the.md: it materializes a changed projection and
  // leaves a drifted file alone. The desktop mirrored the settled content
  // over the file anyway, so an edit made outside dohc while the document was
  // open vanished from disk. The desktop no longer writes here at all, and
  // every case below drives the real onSettled against a real file; only the
  // daemon session is a fake, and it calls onSettled exactly where
  // ydocProviderSession's runSettle does.
  function driftFixture(settled: { sha256: string; content: string | null; path?: string }) {
    return async (options: EngineYdocProviderSessionOptions) => {
      const doc = new Y.Doc();
      return {
        doc,
        initialUpdate: Y.encodeStateAsUpdate(doc),
        contentKind: "plaintext",
        path: settled.path ?? "note.md",
        // Stated by hand: `as never` below stops tsc checking this literal, and
        // an absent `head` would silently disable the absent-head refusal for
        // every drift case here.
        head: "present" as const,
        // A fresh document: an existing lineage would settle once at open.
        lineage: "absent" as const,
        evict: async () => undefined,
        applyLocalUpdate: async () => undefined,
        settleNow: async () => {
          await options.onSettled?.({ ...settled, materialized: true } as never, 1);
          return settled as never;
        },
        close: async (closeOptions?: { settle?: boolean }) => {
          if (closeOptions?.settle === false) return;
          await options.onSettled?.({ ...settled, materialized: true } as never, 2);
        },
      } as never;
    };
  }

  const EDITOR_TEXT = "typed in dohc\n";

  // Containment, the same invariant the disk writer holds: a parent directory
  // replaced by a link out of the workspace must not be read through. A file
  // out there whose bytes matched would otherwise report a save — and arm a
  // self-write suppression — for an artifact that is not in the workspace.
  it("refuses to read the settled file through a folder that leaves the workspace", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const outside = await createTestScratch("dohc-engine-capture-");
    await write(outside, "note.md", EDITOR_TEXT);
    let linked = true;
    try {
      // A junction needs no privilege on Windows; symlink elsewhere.
      await symlink(
        join(outside),
        join(root, "notes"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      linked = false;
    }
    if (!linked) return;

    const states: string[] = [];
    const errors: Array<{ context: string; error: unknown }> = [];
    const engine = capture(root, {
      onError: (context, error) => errors.push({ context, error }),
      openRustYDocProviderSession: driftFixture({
        sha256: sha256Utf8(EDITOR_TEXT),
        content: EDITOR_TEXT,
        path: "notes/note.md",
      }),
    });
    const session = await engine.openYDocSession({
      path: "notes/note.md",
      onRemoteUpdate: () => undefined,
      onSaveState: (state) => states.push(state),
    });
    await session.close();
    await engine.stop();

    expect(
      states,
      "drop the containment check and the matching file outside the workspace reports ['saved'].",
    ).toEqual(["error"]);
    expect(String(errors[0]?.error)).toContain("outside the workspace");
  });
});

async function withSecretKey(root: string): Promise<void> {
  await mkdir(join(root, ".dohc", "engine"), { recursive: true });
  await installWorkspaceDataKey(root, Buffer.alloc(32, 1));
}

describe("workspaceEngineCapture relay sync materialization", () => {
  it("applies a pulled delete after this device's folder was removed", async () => {
    const root = await createTestScratch("relay-delete-missing-folder-");
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    const loopback = new VersionedLoopbackEngine();
    loopback.seedTextFile({
      workspace: WORKSPACE_ID,
      objectId: "page",
      path: "notes/page.md",
      text: "recorded",
    });
    const sessions = mockLiveSessions(loopback);
    const store = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
      sessions,
    ).store;
    await store.deleteTextFile({
      workspaceId: WORKSPACE_ID,
      versionId: "main",
      path: "notes/page.md",
      metadata: { origin: "sync" },
    });
    const notice = vi.fn();
    const engine = capture(root, {
      store,
      rustEngineSessions: sessions,
      onOutsideWriteCopies: notice,
    });
    try {
      await engine.runRelaySync((page) =>
        page([
          { versionId: "main", path: "notes/page.md", operation: "delete", contentKind: "text" },
        ]),
      );
      expect(existsSync(join(root, "notes"))).toBe(false);
      expect(notice).not.toHaveBeenCalled();
    } finally {
      await engine.stop();
    }
  });

  it.each([false, true])(
    "preserves the outside write before relay commit, copyFails=%s",
    async (copyFails) => {
      const root = await createTestScratch("relay-outside-copy-");
      await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
      const loopback = new VersionedLoopbackEngine();
      loopback.seedTextFile({
        workspace: WORKSPACE_ID,
        versionId: "main",
        path: "n.md",
        text: "OWNER-1",
        origin: "sync",
      });
      await write(root, "n.md", "AGENT-1");
      if (copyFails) await write(root, ".dohc/local/outside-write-copies", "not a folder");
      const engine = liveCapture(root, loopback);
      const commit = vi.fn(async () => undefined);
      try {
        const run = engine.runRelaySync((page) =>
          deliverRelayPage(
            page,
            {
              fastForwardedPaths: [
                {
                  versionId: "main",
                  path: "n.md",
                  operation: "write",
                  contentKind: "text",
                },
              ],
            },
            commit,
          ),
        );
        if (copyFails) {
          await expect(run).rejects.toThrow(
            "dohc could not keep a copy of n.md\nMove .dohc/local/outside-write-copies out of the way, then choose Try again.\nUntil then, dohc leaves n.md as it was.",
          );
          await expect(run).rejects.toThrow(
            `Blocking file: ${join(root, ".dohc/local/outside-write-copies")}`,
          );
          await expect(run).rejects.toThrow("Cause:");
          expect(commit).not.toHaveBeenCalled();
          expect(await readFile(join(root, "n.md"), "utf8")).toBe("AGENT-1");
        } else {
          await run;
          expect(commit).toHaveBeenCalledOnce();
          expect(await readFile(join(root, "n (kept copy).md"), "utf8")).toBe("AGENT-1");
          expect(await readFile(join(root, "n.md"), "utf8")).toBe("OWNER-1");
        }
      } finally {
        await engine.stop();
      }
    },
  );

  async function protectedCopyFiles(root: string): Promise<string[]> {
    const dir = join(root, ".dohc/local/protected-copies");
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map((name) => readFile(join(dir, name), "utf8")),
    );
  }

  async function protectedPullFixture(
    change: "write" | "removal",
    history: readonly string[],
    disk: string,
  ) {
    const root = await createTestScratch("relay-protected-copy-");
    await withSecretKey(root);
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    const loopback = new VersionedLoopbackEngine();
    for (const text of history)
      loopback.seedSecretFile({ workspace: WORKSPACE_ID, versionId: "main", path: ".env", text });
    await write(root, ".env", disk);
    const sessions = mockLiveSessions(loopback);
    const operation = change === "write" ? ("write" as const) : ("delete" as const);
    if (change === "write") {
      loopback.seedSecretFile({
        workspace: WORKSPACE_ID,
        versionId: "main",
        path: ".env",
        text: "TOKEN=theirs\n",
        origin: "sync",
      });
    } else {
      const { secretStore } = createCaptureLiveStores(
        { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
        sessions,
      );
      await secretStore.deleteSecretFile({
        workspaceId: WORKSPACE_ID,
        versionId: "main",
        path: ".env",
        metadata: { origin: "sync" },
      });
    }
    const page = (commit: () => Promise<void>) => (materializePage: MaterializeRelayPullPage) =>
      deliverRelayPage(
        materializePage,
        {
          fastForwardedPaths: [
            { versionId: "main", path: ".env", operation, contentKind: "secret" as const },
          ],
        },
        commit,
      );
    return { root, loopback, sessions, page };
  }

  it("leaves a protected file as it was and holds the pull when dohc cannot keep its copy", async () => {
    const { root, sessions, page } = await protectedPullFixture(
      "write",
      ["TOKEN=saved\n"],
      "TOKEN=mine\n",
    );
    await write(root, ".dohc/local/protected-copies", "not a folder");
    const engine = capture(root, { rustEngineSessions: sessions, onError: () => undefined });
    const commit = vi.fn(async () => undefined);
    try {
      const run = engine.runRelaySync(page(commit));
      await expect(run).rejects.toThrow(
        "dohc could not keep a copy of .env\nMove .dohc/local/protected-copies out of the way, then choose Try again.\nUntil then, dohc leaves .env as it was.",
      );
      await expect(run).rejects.not.toThrow("TOKEN=mine");
      expect(commit).not.toHaveBeenCalled();
      expect(await readFile(join(root, ".env"), "utf8")).toBe("TOKEN=mine\n");
    } finally {
      await engine.stop();
    }
  });

  it("keeps and restores no protected text through a folder swapped for an outside link after the check", async () => {
    const root = await createTestScratch("relay-protected-copy-");
    const outside = await createTestScratch("relay-protected-copy-");
    await write(outside, ".env", "TOKEN=outside\n");
    await write(root, "real/.env", "TOKEN=inside\n");
    const type = process.platform === "win32" ? "junction" : "dir";
    const link = join(root, "linked");
    try {
      await symlink(join(root, "real"), link, type);
    } catch {
      return;
    }
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let swap = true;
    vi.mocked(lstat).mockImplementation((async (path: PathLike) => {
      if (swap && String(path) === join(link, ".env")) {
        swap = false;
        await actual.rm(link);
        await actual.symlink(outside, link, type);
      }
      return await actual.lstat(path);
    }) as typeof lstat);
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    const loopback = new VersionedLoopbackEngine();
    loopback.seedSecretFile({
      workspace: WORKSPACE_ID,
      versionId: "main",
      path: "linked/.env",
      text: "TOKEN=theirs\n",
      origin: "sync",
    });
    const sessions = mockLiveSessions(loopback);
    const engine = capture(root, { rustEngineSessions: sessions, onError: () => undefined });
    try {
      await engine
        .runRelaySync((materializePage) =>
          deliverRelayPage(materializePage, {
            fastForwardedPaths: [
              {
                versionId: "main",
                path: "linked/.env",
                operation: "write" as const,
                contentKind: "secret" as const,
              },
            ],
          }),
        )
        .catch(() => undefined);
      expect((await protectedCopyFiles(root)).join()).not.toContain("TOKEN=outside");

      swap = true;
      await actual.rm(link);
      await actual.symlink(join(root, "real"), link, type);
      const copies = protectedWriteCopies({ workspaceId: WORKSPACE_ID, rootPath: root });
      await copies.keep("linked/.env", "TOKEN=mine\n", "main");
      for (const [, id] of await copies.list())
        await engine.restoreProtectedCopy(id).catch(() => undefined);
      const { secretStore } = createCaptureLiveStores(
        { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
        sessions,
      );
      expect(
        await secretStore.secretTextRecorded({
          workspaceId: WORKSPACE_ID,
          path: "linked/.env",
          text: "TOKEN=outside\n",
        }),
      ).toBe(false);
    } finally {
      await engine.stop();
    }
  });

  async function deliverRelayPage<
    T extends {
      fastForwardedPaths: readonly RelayMaterializedPath[];
    },
  >(
    materializePage: MaterializeRelayPullPage,
    result: T,
    commit: () => Promise<void> = async () => undefined,
  ): Promise<T> {
    await materializePage(result.fastForwardedPaths);
    await commit();
    return result;
  }

  // Data-safety gate finding: the relay fetch cursor must only commit after
  // the pulled state is safely on disk. A failed materialization leaves the
  // cursor un-advanced so the next pass retries the same ops.
  it("commits the relay fetch cursor only after disk materialization succeeds", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const loopback = new VersionedLoopbackEngine();
    const engine = liveCapture(root, loopback);
    loopback.seedTextFile({
      workspace: WORKSPACE_ID,
      versionId: "main",
      path: "notes/remote.md",
      text: "remote machine wrote this\n",
      origin: "sync",
    });

    await write(root, "notes/remote.md/keep.txt", "mine\n");
    const commit = vi.fn(async () => {});
    const pullResult = () => ({
      fastForwardedPaths: [
        {
          versionId: "main",
          path: "notes/remote.md",
          operation: "write" as const,
          contentKind: "text" as const,
        },
      ],
    });
    await expect(
      engine.runRelaySync(
        async (materializePage) => await deliverRelayPage(materializePage, pullResult(), commit),
      ),
    ).rejects.toThrow("Could not update notes/remote.md on disk:");
    expect(commit).not.toHaveBeenCalled();

    await rm(join(root, "notes/remote.md"), { recursive: true, force: true });
    await engine.runRelaySync(
      async (materializePage) => await deliverRelayPage(materializePage, pullResult(), commit),
    );
    expect(commit).toHaveBeenCalledTimes(1);
    expect(await readFile(join(root, "notes/remote.md"), "utf8")).toBe(
      "remote machine wrote this\n",
    );

    // A quiescent pass (chat-only or own-origin ops) still commits: cursor
    // progress must not depend on file materialization work existing.
    const quiescentCommit = vi.fn(async () => {});
    await engine.runRelaySync(
      async (materializePage) =>
        await deliverRelayPage(materializePage, { fastForwardedPaths: [] }, quiescentCommit),
    );
    await engine.stop();
    expect(quiescentCommit).toHaveBeenCalledTimes(1);
  });
});

describe("createDefaultDiskWriter symlink containment", () => {
  it("refuses to write through a symlink leaf", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const outside = await createTestScratch("dohc-engine-capture-");
    await write(outside, "target.md", "original outside content\n");
    await symlink(join(outside, "target.md"), join(root, "notes.md"));

    const writer = createDefaultDiskWriter(root);
    await expect(writer.writeTextFile(join(root, "notes.md"), "engine text\n")).rejects.toThrow(
      /symlink/,
    );
    expect(await readFile(join(outside, "target.md"), "utf8")).toBe("original outside content\n");
  });

  it("refuses a delete through an alias of .dohc", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    await write(root, ".dohc/settings.json", "{}\n");
    await symlink(join(root, ".dohc"), join(root, "meta"), "dir");
    const writer = createDefaultDiskWriter(root);
    for (const path of [
      join(root, "meta", "settings.json"),
      join(root, "meta", "absent", "x.md"),
    ]) {
      await expect(writer.deletePath(path)).rejects.toThrow(
        /Engine delete path leads to a reserved area/,
      );
    }
    expect(await readdir(join(root, ".dohc"))).toEqual(["settings.json"]);
  });
});

describe("createDefaultDiskWriter replaces a file whole", () => {
  const actualFs = () => vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const restoreFs = () => {
    for (const mocked of [open, rename, rm, writeFile]) vi.mocked(mocked).mockRestore();
  };

  it("keeps the old bytes and leaves no temp file when a write fails partway", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    await write(root, "notes.md", "old");
    const fs = await actualFs();
    const diskFull = Object.assign(new Error("ENOSPC: no space left on device"), {
      code: "ENOSPC",
    });
    // Every write stops after two bytes, as a full disk leaves it.
    vi.mocked(writeFile).mockImplementation(async (file, data) => {
      await fs.writeFile(file, String(data).slice(0, 2));
      throw diskFull;
    });
    vi.mocked(open).mockImplementation(async (...args) => {
      const handle = await fs.open(...args);
      handle.writeFile = async (data) => {
        await handle.write(String(data).slice(0, 2));
        throw diskFull;
      };
      return handle;
    });
    try {
      await expect(
        createDefaultDiskWriter(root).writeTextFile(join(root, "notes.md"), "new contents\n"),
      ).rejects.toBe(diskFull);
    } finally {
      restoreFs();
    }
    expect(await readFile(join(root, "notes.md"), "utf8")).toBe("old");
    expect(await readdir(root)).toEqual(["notes.md"]);
  });

  it.each([
    [
      "deleted",
      (writer: EngineDiskWriter, path: string) => writer.deletePath(path),
      [] as string[],
    ],
    [
      "written again",
      (writer: EngineDiskWriter, path: string) => writer.writeTextFile(path, "TOKEN=rotated\n"),
      [".env"],
    ],
  ])(
    "leaves no copy of a secret a crashed write left behind once the path is %s",
    async (_, next, left) => {
      const root = await createTestScratch("dohc-engine-capture-");
      await write(root, ".env", "TOKEN=old\n");
      const writer = createDefaultDiskWriter(root);
      // The app stops after the temp is flushed and before the rename, so
      // nothing renames or removes the temp. The mocked `rm` is the cleanup in
      // atomicReplaceFile's catch; an earlier `rm` in the write would use it up.
      vi.mocked(rename).mockRejectedValueOnce(new Error("the app stopped"));
      vi.mocked(rm).mockResolvedValueOnce(undefined);
      try {
        await expect(writer.writeTextFile(join(root, ".env"), "TOKEN=secret\n")).rejects.toThrow(
          "the app stopped",
        );
      } finally {
        restoreFs();
      }
      const crashed = (await readdir(root)).filter((name) => name.startsWith(".dohc-write-"));
      expect(crashed).toHaveLength(1);
      expect(await readFile(join(root, crashed[0]!), "utf8")).toBe("TOKEN=secret\n");

      await next(writer, join(root, ".env"));
      expect(await readdir(root)).toEqual(left);
    },
  );
});

describe("workspaceEngineCapture agent attribution", () => {
  it("refuses a queued Main placement when the new version has an identical layout", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const path = "canvas-311cc01e-efad-4dd1-8f21-78ed4ec9492f/canvas.dohc.json";
    const engine = liveCapture(root, new VersionedLoopbackEngine());
    const author = { kind: "agent", agentId: "room", onBehalfOf: "local" } as const;
    try {
      const target = join(root, path);
      const layout = '{"cards":[]}';
      await engine.writeAuthoredFile(target, layout, author);
      const { activeVersionId } = await engine.listVersions();
      expect(activeVersionId).toBe("main");
      const switching = engine.createVersion("Draft");
      const placement = writeWorkspaceFilesAs(
        {
          workspace: { rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
          state: {},
          signal: new AbortController().signal,
          assertCurrent() {},
        },
        [
          {
            path,
            expectedSha256: sha256Utf8(layout),
            contentBase64: Buffer.from("changed").toString("base64"),
          },
        ],
        author,
        { capture: engine, expectedVersionId: activeVersionId },
      );
      const draft = (await switching).activeVersionId;
      expect(draft).not.toBe("main");
      expect(await placement).toMatchObject({
        ok: false,
        written: [],
        reason: expect.stringContaining("version changed"),
      });
      expect(await readFile(target, "utf8")).toBe(layout);
      const edits = async (versionId: string) =>
        (await engine.listMoments({ versionId })).moments.filter((m) => m.path === path);
      expect(await edits(draft)).toHaveLength(0);
      expect(await edits("main")).toHaveLength(1);
    } finally {
      await engine.stop();
    }
  });

  it("returns stable object and moment ids from authored text and binary retries", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const engine = liveCapture(root, new VersionedLoopbackEngine());
    const author = { kind: "agent", agentId: "local-app", onBehalfOf: "local" } as const;
    try {
      for (const [name, content] of [
        ["record.md", "record\n"],
        ["record.bin", new Uint8Array([0, 255])],
      ] as const) {
        const options = {
          createOnly: true,
          requestId: "request-" + name,
          momentId: "moment-" + name,
          versionId: "main",
        };
        const first = await engine.writeAuthoredFile(join(root, name), content, author, options);
        expect(first).toMatchObject({
          objectId: expect.any(String),
          momentId: options.momentId,
          deduped: false,
        });
        const retry = await engine.writeAuthoredFile(join(root, name), content, author, options);
        expect(retry).toMatchObject({
          objectId: first.objectId,
          momentId: first.momentId,
          deduped: true,
        });
      }
    } finally {
      await engine.stop();
    }
  });

  it("writes an authored change only while the file is as it was read", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const engine = liveCapture(root, new VersionedLoopbackEngine());
    const target = join(root, "automations.yaml");
    await writeFile(target, "version: 1\n");
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    // The loopback engine models agent authors; the daemon takes an automation's the same way.
    const author = {
      kind: "agent",
      agentId: "test-agent",
      onBehalfOf: "local",
      agentRunId: "spawn",
    } as const;

    await expect(
      engine.writeAuthoredFile(target, "changed\n", author, {
        expectedContentHash: hash("something else\n"),
      }),
    ).rejects.toBeInstanceOf(AuthoredTextChangedError);
    expect(await readFile(target, "utf8")).toBe("version: 1\n");

    await engine.writeAuthoredFile(target, "version: 1\nautomations: []\n", author, {
      expectedContentHash: hash("version: 1\n"),
    });
    expect(await readFile(target, "utf8")).toBe("version: 1\nautomations: []\n");
    expect(await liveMomentAuthors(engine)).toContainEqual([author]);
    await engine.stop();
  });

  it("summarizes an authored create as Created and a change as Updated", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const engine = liveCapture(root, new VersionedLoopbackEngine());
    const author = { kind: "agent", agentId: "test-agent", onBehalfOf: "local" } as const;
    try {
      await engine.writeAuthoredFile(join(root, "trip.md"), "Trip\n", author, { createOnly: true });
      await engine.writeAuthoredFile(join(root, "trip.md"), "Trip to Kyoto\n", author);
      const page = await engine.listMoments({ limit: 500 });
      expect(
        [...page.moments]
          .reverse()
          .filter((moment) => moment.path === "trip.md")
          .map((moment) => moment.metadata.summary),
      ).toEqual(["Created trip.md", "Updated trip.md"]);
    } finally {
      await engine.stop();
    }
  });
});

// A Y.Doc session's version binding and its registry entry are decided
// one daemon round trip apart: `openYDocSession` reads the active version,
// opens the provider, and only then records the session as live. Off the
// capture chain, a version operation running inside that gap swept a registry
// the session had not reached yet — so the sweep vacated nothing, and the
// session went live against the version the user had just LEFT. Everything
// typed into it settled into that version's lineage and materialized its
// projection over the folder the operation had just written.
//
// The test stages the interleaving rather than racing it. The daemon request
// that marks "this version operation is past its live-session sweep" blocks,
// the open is issued inside that window, and the window is then held open for
// a full daemon round trip the test drives itself (`listVersions`) — strictly
// more turns than an unserialized open needs to reach the provider. So an
// empty provider log at that point is PROOF the open is queued behind the
// chain, not evidence that it happened to be slower.
describe("workspaceEngineCapture Y.Doc session ordering against version operations", () => {
  function recordingProvider(openedVersionIds: string[]) {
    return async (
      options: EngineYdocProviderSessionOptions,
    ): Promise<EngineYdocProviderSession> => {
      openedVersionIds.push(options.versionId);
      const doc = new Y.Doc();
      return {
        doc,
        initialUpdate: Y.encodeStateAsUpdate(doc),
        contentKind: "plaintext",
        path: options.path,
        // `as never` below stops tsc checking this literal, so these two are
        // stated by hand. Without them `head` was undefined here and the
        // absent-head refusal never ran in this test at all.
        head: "present" as const,
        lineage: "existing" as const,
        evict: async () => undefined,
        applyLocalUpdate: async () => undefined,
        settleNow: async () => ({ sha256: "c".repeat(64), content: "" }) as never,
        close: async () => undefined,
      } as never;
    };
  }

  it("opens a session against the version a running switch is ENTERING, never the one it is leaving", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const loopback = new VersionedLoopbackEngine();
    loopback.seedTextFile({
      workspace: WORKSPACE_ID,
      versionId: "main",
      path: "plan.md",
      text: "main\n",
    });
    const openedVersionIds: string[] = [];
    const switchReachedMaterialization = deferred();
    const releaseSwitch = deferred();
    // The daemon materializes the entered version inside versions.setActive,
    // so blocking that request holds the switch exactly where the issue puts
    // it: past the live-session sweep, still rewriting the folder.
    const sessions = mockLiveSessions(loopback, undefined, undefined, async (request) => {
      if (request.method !== VERSIONED_METHOD.versionsSetActive) return;
      const params = request.params as { versionId?: string };
      // createVersion's own set-active is not the switch under test.
      if (params.versionId !== "main") return;
      switchReachedMaterialization.resolve();
      await releaseSwitch.promise;
    });
    const engine = capture(root, {
      rustEngineSessions: sessions,
      openRustYDocProviderSession: recordingProvider(openedVersionIds),
    });

    // Create-and-switch leaves "Draft" active; the switch under test returns
    // to Main, so the two versions are distinguishable in the assertion.
    const created = await engine.createVersion("Draft");
    const draftVersionId = created.activeVersionId;
    expect(draftVersionId).not.toBe("main");

    const switching = engine.switchVersion("main");
    await switchReachedMaterialization.promise;
    const opening = engine.openYDocSession({
      path: "plan.md",
      onRemoteUpdate: () => undefined,
    });
    // Hold the window open for two full daemon round trips. The open's own
    // active-version read was issued first and travels the same transport, so
    // an off-chain open has already reached the provider by the time these
    // return.
    await engine.listVersions();
    await engine.listVersions();
    expect(
      openedVersionIds,
      "drop the enqueueResult wrapper from openYDocSession. The open reads the active version while set-active is still blocked and opens the provider on [draftVersionId] — a live session on the version the user left, which the switch's sweep had already passed and could not vacate.",
    ).toEqual([]);

    releaseSwitch.resolve();
    const session = await opening;
    await switching;

    expect(openedVersionIds).toEqual(["main"]);
    await session.close({ settle: false });
    await engine.stop();
  });
});

describe("workspaceEngineCapture absent-head refusal against replication", () => {
  it("refuses without settling, and without calling it missing, when an update wins the release gap", async () => {
    // The narrower seam: the count is read, THEN the release is queued through
    // the operation chain, so an update can still arrive before the close
    // reaches the daemon. The daemon answers UnsettledClose — "content arrived
    // after all". The session cannot be handed back (its provider already
    // closed itself and dropped every subscription) and cannot be reopened (a
    // refused close reinserts the daemon entry with its lease held).
    //
    // Two things must be true of the answer. It may never call the path
    // missing, because something is writing it, and it may never leave the
    // surface writable over a session the daemon still holds.
    //
    // The orphan evicts when its close is refused, so the daemon does not
    // hold the session and the second hazard cannot arise. What remains is
    // the first, and `YDocOpenRacedError` is exactly it: this open's answer is
    // already stale, open it again — and the next open binds the lineage the
    // eviction preserved. The path this test guards is that the refusal is
    // decided by the refused close, not by a second look at the disk.
    const root = await createTestScratch("dohc-engine-capture-");
    const loopback = new VersionedLoopbackEngine();
    loopback.seedTextFile({
      workspace: WORKSPACE_ID,
      versionId: "main",
      path: "unrelated.md",
      text: "main",
    });
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "arrived from a peer");
    const peerUpdate = Y.encodeStateAsUpdate(doc);
    const closeCalls: Array<{ settle?: boolean; settleOnRefusal?: boolean }> = [];
    const settles: string[] = [];
    let evicts = 0;
    const engine = capture(root, {
      rustEngineSessions: mockLiveSessions(loopback),
      openRustYDocProviderSession: async (options) => {
        let deliver: (() => void) | null = () => options.onRemoteUpdate(peerUpdate);
        return {
          doc,
          initialUpdate: Y.encodeStateAsUpdate(doc),
          contentKind: "plaintext",
          path: options.path,
          head: "absent" as const,
          lineage: "absent" as const,
          evict: async () => {
            evicts += 1;
          },
          applyLocalUpdate: async () => undefined,
          settleNow: async () => {
            settles.push("settle");
            return { sha256: "e".repeat(64), content: "arrived from a peer" } as never;
          },
          close: async (closeOptions?: { settle?: boolean; settleOnRefusal?: boolean }) => {
            closeCalls.push({ ...closeOptions });
            // The update lands in the gap the release was queued across, and
            // the daemon refuses because the lineage is now dirty.
            if (deliver) {
              deliver();
              deliver = null;
              throw new DaemonRefusalError(
                {
                  code: "INVALID_PARAMS",
                  message: "ydoc-unsettled-close",
                  retry: "no",
                },
                undefined,
              );
            }
          },
        } as never;
      },
    });

    const refusal = await engine
      .openYDocSession({ path: "peer-created.md", onRemoteUpdate: () => undefined })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(
      refusal,
      "drop the `dischargedByEvict` arm (#665) -> the recheck finds the path still absent and the refusal claims the version does not have a file a peer is writing into it.",
    ).toBeInstanceOf(YDocOpenRacedError);
    expect(isYDocPathNotInVersionError(refusal)).toBe(false);
    // The lease is gone, so the surface may fall back. That is what makes the
    // raced refusal safe here, where a held lease would need the unreleased one.
    expect(refusal).not.toBeInstanceOf(YDocSessionUnreleasedError);
    expect(evicts).toBe(1);
    expect(closeCalls).toEqual([{ settle: false, settleOnRefusal: false }]);
    expect(settles).toEqual([]);
    await expect(readFile(join(root, "peer-created.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await engine.stop();
  });
});
