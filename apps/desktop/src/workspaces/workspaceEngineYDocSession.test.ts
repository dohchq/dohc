import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  VERSIONED_METHOD,
  YDOC_METHOD,
  openEngineYdocProviderSession,
  type EngineTransport,
  type Event,
  type JsonValue,
  type Request,
  type Response,
} from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine, YdocLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import {
  createEngineYDocSaveSeqState,
  noteLocalEdit,
  noteSettleOutcome,
  noteSettleStart,
} from "./engineYDocSaveSeq";
import {
  EngineWorkspaceSessions,
  type EngineDaemonClient,
} from "@dohc/workspace-engine-client/daemon";
import {
  createWorkspaceEngineCapture,
  isYDocPathNotInVersionError,
  YDocPathNotInVersionError,
  YDocUncapturedArtifactError,
} from "./workspaceEngineCapture";
import { workspaceSyncPauseStatus } from "@dohc/workspace-contracts/workspace-sync";
import { createWorkspaceSyncStop } from "./stopWorkspaceSync";
import { createRegistryStore } from "./registryStore";
import { createTestScratch } from "./testTemp";
import { createEngineYDocSessionIpc, DOCUMENT_EDIT_SHARED_WARNING } from "./engineYDocSessionIpc";
import { CHANNELS } from "../ipc/channels";
import { documentEditUpdate, documentMarkdown } from "@dohc/ydoc-projection";
import { createFakeDaemonCapture, type FakeDaemonCapture } from "../testing/fakeDaemonCapture";
import { daemonCaptureLifecycleAnswer } from "../testing/liveEngineSessions";
import { desktopRecordEditContext } from "./desktopRecordEdits";
import { deleteWorkspacePathByHand } from "./workspaceFileMoves";
import { createLocalChangeAuthor } from "@dohc/workspace-core";
import { setCollectionRecordFields } from "@dohc/automation-executor/collection-record-edits";
import { openedLocalState } from "../testing/preparedLocalState";

const WORKSPACE_ID = "engine-ydoc-session-test";
const ATTACHMENT_ID = Symbol("test-workspace-attachment");
const PATH = "notes/solo.md";
const INITIAL_MARKDOWN = "# Solo\n\nStart here.\n";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});
const lstatGate = vi.hoisted(() => ({
  held: null as { path: string; entered: () => void; release: Promise<void> } | null,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const lstat: typeof fs.lstat = (async (
    path: Parameters<typeof fs.lstat>[0],
    ...rest: unknown[]
  ) => {
    const held = lstatGate.held;
    const answer = (fs.lstat as (...args: unknown[]) => ReturnType<typeof fs.lstat>)(path, ...rest);
    if (held && String(path) === held.path) {
      lstatGate.held = null;
      await answer.catch(() => undefined);
      held.entered();
      await held.release;
    }
    return await answer;
  }) as typeof fs.lstat;
  return { ...fs, lstat };
});

let root = "";
// Milliseconds the loopback daemon takes to answer one journal RPC. A busy
// machine is what makes the session's update queue back up behind the settle
// debounce; this is that machine, made deterministic.
let recordUpdateDelayMs = 0;
let requests: Request[] = [];
// Armed by a test to make the next ydoc.settle requests refuse. The loopback
// engine cannot refuse a settle, and it should not learn to: this is what the
// DAEMON does — reject the request over the wire — so it belongs at the
// transport, where the real client turns the envelope into the refusal the
// close path reads.
let settleRefusal: unknown = null;
let claimedLineage = false;
let blockedMaterialization = false;
// The same, for the RELEASE. The daemon refuses a local-only prune-close with
// `unsettled-close` when the CRDT projection no longer matches
// `last_settled_sha` (crates/dohc-engine-collab/src/durable.rs) and reinserts
// the session entry, so the doc stays reserved.
let closeRefusal: unknown = null;
let beforeRecordUpdate: (() => Promise<void>) | null = null;
let beforeClose: (() => Promise<void>) | null = null;
let beforeResync: (() => Promise<void>) | null = null;
let beforeSettle: (() => Promise<void>) | null = null;
let enforceRecordOwner = false;
// Refuses the next journal write once, the way the daemon refuses it on the
// wire, then lets later writes (the adapter's recovery included) through.
let nextRecordRefusal: unknown = null;
let nextOpenRefusal: unknown = null;
let busyRecordAttempts = 0;
// Records the next journal write, then loses its answer with the connection;
// the resync that recovery sends next is lost the same way.
let loseNextRecordAnswer = false;
let loseNextResync = false;
// The claim a claimed lineage answers under. A restore gives it another one.
let servedClaim = "owner-claim";
let resyncCount = 0;
let lostResyncs = new Set<number>();
function transportLost(): Error {
  return Object.assign(new Error("The engine client is closed: transport closed."), {
    code: "transport-error",
  });
}
let captureErrors: string[];
let onCaptureError: (context: string) => void;
let busyOutsideCapture: {
  path: string;
  text: string;
  flushes: number;
  hideDeferredWrite?: boolean;
} | null = null;
let outsideTake: "taken" | "kept" | null = null;
let outsideTaken = 0;
let versioned: VersionedLoopbackEngine;
let ydoc: YdocLoopbackEngine;
// The daemon's disk side: ingests the folder on `capture.flush`, rewrites it
// on a version switch, and skips a path while a `ydoc.open` lease holds it.
let daemon: FakeDaemonCapture;
let sessions: EngineWorkspaceSessions;
let capture: ReturnType<typeof createWorkspaceEngineCapture>;

function daemonSessions(): EngineWorkspaceSessions {
  const fixtureRoot = root;
  const client: EngineDaemonClient & EngineTransport = {
    close: () => undefined,
    get helloAck() {
      return ydoc.helloAck;
    },
    onBlob(handler) {
      return ydoc.onBlob(handler);
    },
    onEvent(handler: (event: Event) => void) {
      return ydoc.onEvent(handler);
    },
    async sendRequest(request: Request): Promise<Response> {
      if (root !== fixtureRoot) throw transportLost();
      requests.push(request);
      if (outsideTake && request.method === "ydoc.takeOutsideChange") {
        const text = await readFile(join(fixtureRoot, PATH));
        return {
          id: request.id,
          result: {
            status: outsideTake,
            fileSha256:
              outsideTake === "taken" ? createHash("sha256").update(text).digest("hex") : null,
          },
        };
      }
      if (busyOutsideCapture && request.method === "watcher.status") {
        const ready = daemonCaptureLifecycleAnswer(request)!;
        return {
          ...ready,
          result: {
            ...(ready.result as Record<string, JsonValue>),
            deferredWrites: busyOutsideCapture.hideDeferredWrite ? [] : [busyOutsideCapture.path],
            phase: busyOutsideCapture.flushes > 0 ? "importing" : "ready",
          },
        };
      }
      if (busyOutsideCapture && request.method === "capture.flush") {
        if (busyOutsideCapture.flushes > 0) {
          busyOutsideCapture.flushes -= 1;
          return {
            id: request.id,
            result: {
              deferredWrites: busyOutsideCapture.hideDeferredWrite ? [] : [busyOutsideCapture.path],
              settled: busyOutsideCapture.hideDeferredWrite === true,
              running: !busyOutsideCapture.hideDeferredWrite,
              degraded: false,
              heldFiles: [],
            },
          };
        }
        seedYdoc("main", busyOutsideCapture.text);
        busyOutsideCapture = null;
      }
      if (request.method === YDOC_METHOD.recordUpdate && beforeRecordUpdate) {
        const hook = beforeRecordUpdate;
        beforeRecordUpdate = null;
        await hook();
      }
      if (request.method === YDOC_METHOD.resync && beforeResync) {
        const hook = beforeResync;
        beforeResync = null;
        await hook();
      }
      if (request.method === YDOC_METHOD.close && beforeClose) {
        const hook = beforeClose;
        beforeClose = null;
        await hook();
      }
      const params = request.params as Record<string, JsonValue | undefined>;
      // The packaged daemon refuses a second owner. The generic loopback
      // also supports replica tests, so enforce that rule for record writes.
      if (
        enforceRecordOwner &&
        request.method === YDOC_METHOD.open &&
        [...daemon.leases.values()].includes(String(params.path))
      ) {
        throw wireRefusal("ydoc-session-busy");
      }
      if (request.method === "workspace.open") {
        return {
          id: request.id,
          result: { workspace: String(params.workspaceId) },
        };
      }
      if (request.method === "workspace.close") {
        return { id: request.id, result: { closed: true } };
      }
      if (request.method === YDOC_METHOD.settle && beforeSettle) {
        const hook = beforeSettle;
        beforeSettle = null;
        await hook();
      }
      if (request.method === "ydoc.settle" && settleRefusal !== null) {
        throw settleRefusal;
      }
      if (
        claimedLineage &&
        request.method === YDOC_METHOD.close &&
        params.settle === true &&
        settleRefusal !== null
      ) {
        throw settleRefusal;
      }
      if (request.method === "ydoc.close" && closeRefusal !== null) {
        throw closeRefusal;
      }
      if (request.method === YDOC_METHOD.open && nextOpenRefusal !== null) {
        const refusal = nextOpenRefusal;
        nextOpenRefusal = null;
        throw refusal;
      }
      if (request.method === YDOC_METHOD.recordUpdate && busyRecordAttempts > 0) {
        busyRecordAttempts -= 1;
        throw wireRefusal("engine-store-busy", "OVERLOADED");
      }
      if (request.method === YDOC_METHOD.recordUpdate && nextRecordRefusal !== null) {
        const refusal = nextRecordRefusal;
        nextRecordRefusal = null;
        throw refusal;
      }
      if (request.method === YDOC_METHOD.resync && loseNextResync) {
        loseNextResync = false;
        throw transportLost();
      }
      if (request.method === YDOC_METHOD.resync) {
        const count = ++resyncCount;
        if (lostResyncs.has(count)) throw transportLost();
      }
      if (request.method === YDOC_METHOD.recordUpdate && loseNextRecordAnswer) {
        loseNextRecordAnswer = false;
        await ydoc.sendRequest(request);
        throw transportLost();
      }
      if (recordUpdateDelayMs > 0 && request.method === YDOC_METHOD.recordUpdate) {
        await new Promise((resolve) => setTimeout(resolve, recordUpdateDelayMs));
      }
      // A claimed lineage is this fixture's; the loopback keeps no claims. It
      // refuses an edit made against any other claim, as the engine does.
      if (
        claimedLineage &&
        request.method === YDOC_METHOD.recordUpdate &&
        params.expectedLineageClaimId !== servedClaim
      ) {
        throw wireRefusal("ydoc-lineage-stale");
      }
      const answered = await daemon.sendRequest(
        claimedLineage && request.method === YDOC_METHOD.recordUpdate
          ? { ...request, params: { ...params, expectedLineageClaimId: null } }
          : request,
      );
      if (answered) {
        if (
          claimedLineage &&
          (request.method === YDOC_METHOD.open ||
            request.method === YDOC_METHOD.resync ||
            request.method === YDOC_METHOD.recordUpdate)
        ) {
          return {
            ...answered,
            result: {
              ...(answered.result as Record<string, JsonValue>),
              lineageClaimId: servedClaim,
              lineageOriginatedHere: true,
            },
          };
        }
        if (request.method === YDOC_METHOD.settle && blockedMaterialization) {
          return {
            ...answered,
            result: { ...(answered.result as Record<string, JsonValue>), materialized: false },
          };
        }
        return answered;
      }
      const lifecycle = daemonCaptureLifecycleAnswer(request);
      if (lifecycle) return lifecycle;
      return await versioned.sendRequest(request);
    },
  };
  return new EngineWorkspaceSessions({ currentClient: () => client });
}

function seedYdoc(versionId: string, content = INITIAL_MARKDOWN): void {
  ydoc.seedFile({
    workspace: WORKSPACE_ID,
    versionId,
    path: PATH,
    content,
    contentKind: "richdoc",
  });
}

function mirrorEditor(session: Awaited<ReturnType<typeof capture.openYDocSession>>): Y.Doc {
  const doc = new Y.Doc();
  const remoteOrigin = Symbol("renderer-remote");
  Y.applyUpdate(doc, session.initialUpdate, remoteOrigin);
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== remoteOrigin) session.applyLocalUpdate(update);
  });
  return doc;
}

function typeIntoBody(doc: Y.Doc, text: string): void {
  const sequence = doc.getText("sequence");
  const paragraph = new Y.XmlElement<Record<string, string | string[]>>("block");
  paragraph.setAttribute("type", "paragraph");
  paragraph.setAttribute("path", []);
  doc.transact(() => {
    doc.getMap("meta").set("schemaVersion", 2);
    sequence.insertEmbed(sequence.length, paragraph);
    sequence.insert(sequence.length, text);
  });
}

function methodCount(method: string): number {
  return requests.filter((request) => request.method === method).length;
}

// Writes the daemon's own capture made into its store. They never cross the
// desktop transport, so `requests` cannot see them.
function daemonWriteCount(): number {
  return versioned.requests.filter((request) => request.method === VERSIONED_METHOD.textWrite)
    .length;
}

// The envelope EngineClient rejects a refused request with. DaemonLiveAdapter
// re-throws it as DaemonRefusalError, which is the shape the close path's
// discriminator reads; a bare Error never reaches that path.
function wireRefusal(
  message: string,
  code: "INVALID_PARAMS" | "INTERNAL" | "OVERLOADED" = "INVALID_PARAMS",
): Error {
  return Object.assign(new Error(message), {
    wireError: { code, message, retry: code === "OVERLOADED" ? "afterBackoff" : "no" },
  });
}

beforeEach(async () => {
  root = await createTestScratch("dohc-engine-ydoc-session-");
  await mkdir(join(root, "notes"), { recursive: true });
  await writeFile(join(root, PATH), INITIAL_MARKDOWN, "utf8");
  requests = [];
  settleRefusal = null;
  claimedLineage = false;
  blockedMaterialization = false;
  closeRefusal = null;
  beforeRecordUpdate = null;
  beforeClose = null;
  beforeResync = null;
  beforeSettle = null;
  enforceRecordOwner = false;
  nextRecordRefusal = null;
  nextOpenRefusal = null;
  busyRecordAttempts = 0;
  loseNextRecordAnswer = false;
  loseNextResync = false;
  servedClaim = "owner-claim";
  resyncCount = 0;
  lostResyncs = new Set();
  const errors: string[] = [];
  captureErrors = errors;
  onCaptureError = (context) => errors.push(context);
  busyOutsideCapture = null;
  outsideTake = null;
  outsideTaken = 0;
  recordUpdateDelayMs = 0;
  versioned = new VersionedLoopbackEngine();
  versioned.seedTextFile({
    workspace: WORKSPACE_ID,
    versionId: "main",
    path: PATH,
    text: INITIAL_MARKDOWN,
  });
  // The daemon materializes a settle to the workspace file itself, and the
  // desktop no longer mirrors settled bytes over a file that holds something
  // else. A loopback that reports `materialized: true` while writing
  // nothing would leave every file below unchanged, so it materializes too.
  ydoc = new YdocLoopbackEngine({
    projectRichdoc: (doc) => documentMarkdown(Y.encodeStateAsUpdate(doc)),
    materialize: ({ path, content }) => {
      if (!blockedMaterialization) writeFileSync(join(root, path), content, "utf8");
    },
  });
  seedYdoc("main");
  daemon = createFakeDaemonCapture({
    rootPath: root,
    workspaceId: WORKSPACE_ID,
    loopback: versioned,
    ydoc,
  });
  sessions = daemonSessions();
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    onError: onCaptureError,
    onOutsideChangeTaken: () => (outsideTaken += 1),
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await capture?.stop().catch(() => undefined);
  await sessions?.closeAll().catch(() => undefined);
  if (root) await rm(root, { recursive: true, force: true });
});

const recordAutomation = {
  kind: "automation",
  automationId: "collection:tasks#finish",
  onBehalfOf: "person",
  depth: 1,
  run: { claimId: "finish-run", automationName: "Finish" },
} as const;

function recordContext(personId = "person") {
  return desktopRecordEditContext({
    capture,
    workspaceRoot: root,
    signal: new AbortController().signal,
    person: { kind: "human", humanId: personId },
    withAdapter: async () => null,
    onCaptureSettled: () => () => undefined,
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function openRecordEditor(assertRecordWritable?: () => void) {
  const editor = new Y.Doc();
  const remoteOrigin = Symbol("record-remote");
  const owner = await capture.openYDocSession({
    path: PATH,
    contentKind: "richdoc",
    assertRecordWritable,
    onRemoteUpdate: (update) => Y.applyUpdate(editor, update, remoteOrigin),
  });
  Y.applyUpdate(editor, owner.initialUpdate, remoteOrigin);
  editor.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== remoteOrigin) owner.applyLocalUpdate(update);
  });
  return { owner, editor };
}

it.each(["borrowed"])(
  "names the person who asked for a %s record write, and an automation's run person",
  async (mode) => {
    const opened = mode === "borrowed" ? await openRecordEditor() : null;
    const context = recordContext("account-alice");
    await expect(
      setCollectionRecordFields(context, {
        recordPath: PATH,
        fields: { Owner: "Alice" },
        author: createLocalChangeAuthor("Alice"),
      }),
    ).resolves.toMatchObject({ replaced: { Owner: null } });
    // A run Bob's synced edit started works for Bob, whoever is signed in here.
    await expect(
      setCollectionRecordFields(context, {
        recordPath: PATH,
        fields: { "Finished on": "2026-10-01" },
        author: { ...recordAutomation, onBehalfOf: "bob" },
      }),
    ).resolves.toMatchObject({ replaced: { "Finished on": null } });
    // A closed record reopens with a seed, which names nobody, before each write.
    const fieldWrites = requests
      .filter(
        (request) =>
          request.method === YDOC_METHOD.recordUpdate &&
          (request.params as { seed?: boolean }).seed !== true,
      )
      .slice(-2);
    // A generated key still names each write, so a refusal reaches only its caller.
    for (const request of fieldWrites) expect(request.idempotencyKey).toEqual(expect.any(String));
    const params = (request: Request) =>
      request.params as { actorOriginId?: string; attribution?: unknown };
    expect(
      fieldWrites.map((request) => ({
        actorOriginId: params(request).actorOriginId,
        attribution: params(request).attribution,
      })),
    ).toEqual([
      {
        actorOriginId: "account-alice",
        attribution: { actorKind: "human", onBehalfOf: "account-alice", depth: 0 },
      },
      {
        actorOriginId: recordAutomation.automationId,
        attribution: {
          actorKind: "automation",
          onBehalfOf: "bob",
          depth: 1,
          run: recordAutomation.run,
        },
      },
    ]);
    if (opened) {
      expect(opened.editor.getMap("frontmatter").get("Owner")).toBe("Alice");
      await opened.owner.close();
      opened.editor.destroy();
    }
  },
);

it.each(["update-too-large"])(
  "refuses an unkeyed agent write without losing queued typing (%s)",
  async (refusal) => {
    const { owner, editor } = await openRecordEditor();
    const entered = deferred();
    const release = deferred();
    beforeRecordUpdate = async () => {
      entered.resolve();
      await release.promise;
    };
    nextRecordRefusal = wireRefusal(refusal);
    const write = setCollectionRecordFields(recordContext(), {
      recordPath: PATH,
      fields: { "Finished on": "2026-10-01" },
      author: { kind: "agent", agentId: "cli-agent", onBehalfOf: "person", depth: 1 },
    });
    const refused = expect(write).rejects.toThrow(refusal);
    await entered.promise;
    typeIntoBody(editor, "Typing queued behind the refused agent write.");
    release.resolve();
    await refused;
    await owner.settleNow();
    expect(editor.getMap("frontmatter").get("Finished on")).toBeUndefined();
    expect(documentMarkdown(Y.encodeStateAsUpdate(owner.doc))).toContain(
      "Typing queued behind the refused agent write.",
    );
    expect(captureErrors).toEqual([]);
    expect(await readFile(join(root, PATH), "utf8")).toContain(
      "Typing queued behind the refused agent write.",
    );
    await owner.close();
    editor.destroy();
  },
);

it("settles an open record before a person's delete and credits the person in History", async () => {
  await mkdir(join(root, ".dohc"), { recursive: true });
  await openedLocalState({ workspaceId: "record-delete", rootPath: root });
  const { editor } = await openRecordEditor();
  typeIntoBody(editor, "Typed before the delete.");
  let trashedText = "";
  const trashed: Array<{ target: string; requestsBefore: number }> = [];
  await expect(
    deleteWorkspacePathByHand(
      {
        workspace: { workspaceId: "record-delete", rootPath: root },
        assertCurrent: () => undefined,
      },
      PATH,
      { kind: "human", humanId: "person" },
      {
        capture,
        requestId: "hand-delete",
        markDeleted: () => undefined,
        trashItem: async (target) => {
          trashed.push({ target, requestsBefore: requests.length });
          trashedText = await readFile(target, "utf8");
          await rm(target);
        },
      },
    ),
  ).resolves.toMatchObject({
    trashed: true,
    operationId: expect.stringMatching(/^dohc-operation:/),
    undo: { available: true },
  });
  // The system trash takes it from its own place, so its Restore returns it there.
  expect(trashed.map((entry) => entry.target)).toEqual([join(root, PATH)]);
  const methods = requests.map((request) => request.method);
  expect(methods.lastIndexOf(YDOC_METHOD.close)).toBeLessThan(trashed[0]!.requestsBefore);
  expect(methods.indexOf(VERSIONED_METHOD.textDelete)).toBeGreaterThanOrEqual(
    trashed[0]!.requestsBefore,
  );
  expect(trashedText).toContain("Typed before the delete.");
  const deleted = (await capture.listMoments()).moments.filter(
    (row) => row.operation === "delete" && row.path === PATH,
  );
  expect(deleted).toMatchObject([
    { metadata: { origin: "local-file" }, authors: [{ kind: "human", humanId: "person" }] },
  ]);
  editor.destroy();
});

it("settles live edits into Markdown before stopping sync and permits local editing afterward", async () => {
  const remote = { serverUrl: "https://server.test", ownerUserId: "owner" };
  const registry = createRegistryStore(join(root, "registry.json"));
  registry.register({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    kind: "personal",
    mode: "local-first",
    remote,
  });
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Typed immediately before stopping sync.");
  const closeRelay = vi.fn(async () => {
    const settledMarkdown = await readFile(join(root, PATH), "utf8");
    expect(settledMarkdown).toContain("Typed immediately before stopping sync.");
    // The loopback's file map must observe the artifact written by settlement.
    seedYdoc("main", settledMarkdown);
    expect(daemon.leases.size).toBe(0);
    expect(registry.find(WORKSPACE_ID)?.remote).toBeUndefined();
    await sessions.closeWorkspace({
      workspaceId: WORKSPACE_ID,
      rootPath: root,
      attachmentId: ATTACHMENT_ID,
    });
  });
  const stop = createWorkspaceSyncStop({
    person: async () => ({ kind: "person", personId: "local" }),
    cleanupFailed: vi.fn(),
    reopenFailed: vi.fn(),
    pauseStatus: (pause) => workspaceSyncPauseStatus(pause, "local"),
    withOwnerHostPaused: (work) => work(),
    prepare: () => capture.settleAndCloseLiveSessionsForSyncPause(),
    resume: async () => {},
    pauseRemote: (id, pause) => registry.pauseRemote(id, pause),
    closeActivity: async () => {
      await expect(
        capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined }),
      ).rejects.toThrow();
      await capture.settleAndCloseAllLiveSessions();
      await capture.stop();
    },
    closeRelay,
    openActivity: async () => {
      capture = createWorkspaceEngineCapture({
        workspaceId: WORKSPACE_ID,
        rootPath: root,
        attachmentId: ATTACHMENT_ID,
        rustEngineSessions: sessions,
        onError: onCaptureError,
      });
    },
    collectionsWaiting: async () => false,
    notify: () => {},
    status: () => ({
      state: "synced",
      pendingChangeCount: 0,
      lastSyncedAtMs: null,
      historyRecordingUnavailable: false,
      historyShareView: false,
      liveSessionsGeneration: 1,
      ...(registry.find(WORKSPACE_ID)?.syncPause
        ? { syncPause: workspaceSyncPauseStatus(registry.find(WORKSPACE_ID)!.syncPause!, "local") }
        : {}),
    }),
  });
  await expect(
    stop({ workspace: registry.find(WORKSPACE_ID)!, assertCurrent: () => {} }),
  ).resolves.toMatchObject({
    workspaceSynced: false,
    syncPause: { author: { kind: "person", personId: "local", self: true } },
  });
  expect(registry.find(WORKSPACE_ID)?.syncPause?.author).toEqual({
    kind: "person",
    personId: "local",
  });
  expect(closeRelay).toHaveBeenCalledOnce();
  const methods = requests.map((request) => request.method);
  expect(methods.indexOf(YDOC_METHOD.settle)).toBeLessThan(methods.indexOf(YDOC_METHOD.close));
  const local = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  const localEditor = mirrorEditor(local);
  typeIntoBody(localEditor, "Edited after stopping sync.");
  await local.settleNow();
  const localText = await readFile(join(root, PATH), "utf8");
  expect(localText).toContain("Edited after stopping sync.");
  expect(localText).toContain("Typed immediately before stopping sync.");
  await local.close();
  editor.destroy();
  localEditor.destroy();
});

it("refuses a new live session before it can recreate a path inside a removal window", async () => {
  const finishDelete = await capture.settleAndCloseLiveSessionsForPath(PATH);
  await rm(join(root, PATH));
  const opensBeforeRace = methodCount(YDOC_METHOD.open);
  const settlesBeforeRace = methodCount(YDOC_METHOD.settle);

  const raced = await capture
    .openYDocSession({
      path: PATH,
      onRemoteUpdate: () => undefined,
    })
    .then(
      (session) => ({ kind: "opened" as const, session }),
      (error: unknown) => ({ kind: "refused" as const, error }),
    );
  if (raced.kind === "opened") {
    const editor = mirrorEditor(raced.session);
    typeIntoBody(editor, "Typed while delete was on disk.");
    await raced.session.settleNow().catch(() => undefined);
  }

  await expect(readFile(join(root, PATH), "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(raced.kind).toBe("refused");
  if (raced.kind === "refused") {
    expect(raced.error).toMatchObject({
      name: "YDocRemovalInProgressError",
      code: "removal-in-progress",
      workspacePath: PATH,
    });
  }
  expect(methodCount(YDOC_METHOD.open)).toBe(opensBeforeRace);
  expect(methodCount(YDOC_METHOD.settle)).toBe(settlesBeforeRace);
  finishDelete(true);
});

it("keeps a completed delete absent after a live-session race and closes its removal window", async () => {
  const first = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
  });
  const editor = mirrorEditor(first);
  typeIntoBody(editor, "Typed before delete.");
  const finishDelete = await capture.settleAndCloseLiveSessionsForPath(PATH);
  await rm(join(root, PATH));
  const settlesAfterVacate = methodCount(YDOC_METHOD.settle);

  const raced = await capture
    .openYDocSession({
      path: PATH,
      onRemoteUpdate: () => undefined,
    })
    .then(
      (session) => ({ kind: "opened" as const, session }),
      (error: unknown) => ({ kind: "refused" as const, error }),
    );
  if (raced.kind === "opened") {
    const racedEditor = mirrorEditor(raced.session);
    typeIntoBody(racedEditor, "Typed during delete.");
    await raced.session.settleNow().catch(() => undefined);
  }
  finishDelete(true);

  await expect(readFile(join(root, PATH), "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(raced.kind).toBe("refused");
  expect(methodCount(YDOC_METHOD.settle)).toBe(settlesAfterVacate);

  // A successful open after the finisher proves the removal window closed.
  await writeFile(join(root, PATH), "", "utf8");
  const reopened = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
  });
  await reopened.close({ settle: false });
});

it("releases a verified synced document and reports changed-on-disk after a terminal close settle refusal", async () => {
  claimedLineage = true;
  const states: string[] = [];
  const tokens: number[] = [];
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
    onSaveState: (state, token) => {
      states.push(state);
      tokens.push(token);
    },
  });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Typed in dohc.");
  await session.settleNow();
  ydoc.markSessionReplicated(ydoc.activeSessionIds()[0]!);
  states.length = 0;
  tokens.length = 0;
  captureErrors.length = 0;
  const outside = "# Solo\n\nEdited in another app.\n";
  await writeFile(join(root, PATH), outside, "utf8");
  // Daemon capture can move the durable head while the desktop lease is live.
  await versioned.sendRequest({
    id: 5_000_001,
    workspace: WORKSPACE_ID,
    method: VERSIONED_METHOD.textWrite,
    params: { versionId: "main", path: PATH, text: outside, origin: "local-file" },
  });
  settleRefusal = wireRefusal("conflict-stale-target");
  await expect(session.close()).resolves.toBeUndefined();
  expect(states).toEqual(["settling", "error", "changed-on-disk"]);
  expect(tokens[0]).toBeGreaterThan(0);
  expect(tokens).toEqual([tokens[0], tokens[0], tokens[0]]);
  expect(methodCount(YDOC_METHOD.settle)).toBe(2);
  expect(
    requests
      .filter((request) => request.method === YDOC_METHOD.close)
      .map((request) => request.params),
  ).toEqual([expect.objectContaining({ settle: false })]);
  expect(ydoc.activeSessionIds()).toHaveLength(0);
  expect(daemon.leases.size).toBe(0);
  expect(await readFile(join(root, PATH), "utf8")).toBe(outside);
  settleRefusal = null;
  const writesBefore = daemonWriteCount();
  await writeFile(join(root, PATH), "# Solo\n\nAnother outside edit.\n", "utf8");
  capture.observeFileEvents([{ path: PATH, operation: "update" }]);
  await capture.flush();
  expect(daemonWriteCount()).toBeGreaterThan(writesBefore);
  editor.destroy();
});

// AUDIT-SILENTSAVE. The save indicator's whole job is to not lie, and
// the seq is how it keeps that promise: a settle may only vouch for edits it
// actually carried. This drives the same wiring main.ts's IPC handlers use —
// noteLocalEdit on the way in, noteSettleStart/noteSettleOutcome on the way
// out — against a daemon slow enough for the update queue to back up behind
// the settle debounce, which is what a loaded machine produces.
//
// Main must count an edit when the session hands it to the settle, not when
// the IPC arrives. Otherwise a settle carrying 3 of 12 edits reports all 12
// and the editor reads "Saved" over a third of the document.
it("never reports a save seq the settled file does not back", async () => {
  // Short enough that the queue cannot drain between settles; the delay below
  // makes every journal RPC outlast it.
  const settleDebounceMs = 5;
  recordUpdateDelayMs = 25;
  const honest = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: async (options) =>
      await openEngineYdocProviderSession({ ...options, settleDebounceMs }),
  });
  const saveSeq = createEngineYDocSaveSeqState();
  const vouched: Array<{ seq: number; markdown: string }> = [];
  const session = await honest.openYDocSession({
    path: PATH,
    contentKind: "richdoc",
    onRemoteUpdate: () => undefined,
    onSaveState: (state, token, event) => {
      if (event === "start") {
        noteSettleStart(saveSeq, token);
        return;
      }
      const seq = event === "outcome" ? noteSettleOutcome(saveSeq, token) : 0;
      if (state === "saved") {
        vouched.push({ seq, markdown: readFileSync(join(root, PATH), "utf8") });
      }
    },
  });

  // One edit per seq, each carrying its own marker, exactly as the renderer
  // ships them: a local Y.Doc update per transaction, counted on the way out.
  const editor = new Y.Doc();
  const remoteOrigin = Symbol("renderer-remote");
  Y.applyUpdate(editor, session.initialUpdate, remoteOrigin);
  let seq = 0;
  editor.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin === remoteOrigin) return;
    seq += 1;
    const edited = seq;
    session.applyLocalUpdate(update, () => noteLocalEdit(saveSeq, edited));
  });
  const EDITS = 4;
  for (let at = 1; at <= EDITS; at += 1) typeIntoBody(editor, `EDIT-${at}.`);
  expect(seq).toBe(EDITS);

  await session.close();
  expect(vouched.length).toBeGreaterThan(1);

  for (const claim of vouched) {
    for (let at = 1; at <= claim.seq; at += 1) {
      expect(
        claim.markdown,
        `a save vouching for seq ${claim.seq} left a file without EDIT-${at}`,
      ).toContain(`EDIT-${at}.`);
    }
  }
  expect(vouched.at(-1)?.seq).toBe(EDITS);
  expect(await readFile(join(root, PATH), "utf8")).toContain(`EDIT-${EDITS}.`);
  await honest.stop().catch(() => undefined);
});
it("refuses a live session for a path the entered version does not have", async () => {
  const DRAFT_ONLY = "notes/draftOnly.md";

  const refusal = await capture
    .openYDocSession({
      path: DRAFT_ONLY,
      contentKind: "richdoc",
      onRemoteUpdate: () => undefined,
    })
    .then(
      () => null,
      (error: unknown) => error,
    );

  expect(refusal).toBeInstanceOf(YDocPathNotInVersionError);
  expect(isYDocPathNotInVersionError(refusal)).toBe(true);
  expect((refusal as YDocPathNotInVersionError).code).toBe("path-not-in-version");
  expect((refusal as Error).message).toContain(DRAFT_ONLY);
  // The daemon session the probe opened is released, not leaked: a retained
  // lease would refuse every later open of the same object as already-live.
  expect(methodCount("ydoc.close")).toBe(methodCount("ydoc.open"));
  await expect(readFile(join(root, DRAFT_ONLY), "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("refuses an uncaptured artifact that has content, without calling it missing", async () => {
  const UNCAPTURED = "notes/uncaptured.md";
  await writeFile(join(root, UNCAPTURED), "# Real content", "utf8");

  const refusal = await capture
    .openYDocSession({
      path: UNCAPTURED,
      contentKind: "richdoc",
      onRemoteUpdate: () => undefined,
    })
    .then(
      () => null,
      (error: unknown) => error,
    );

  expect(refusal).toBeInstanceOf(YDocUncapturedArtifactError);
  expect(isYDocPathNotInVersionError(refusal)).toBe(false);
  expect(await readFile(join(root, UNCAPTURED), "utf8")).toBe("# Real content");
  expect(methodCount("ydoc.close")).toBe(methodCount("ydoc.open"));
});

it("opens a crash-orphaned draft the daemon resurrects, head absent and all", async () => {
  // actor.rs keeps a never-settled local lineage alive: its CRDT rows are the
  // only copy of what the user typed before the crash, and the version has no
  // snapshot for the path. Refusing on `head` alone would strand those edits —
  // and the settle:false close of a dirty lineage is itself refused, wedging
  // the lease so the path could never be opened again.
  const ORPHANED = "notes/orphanedDraft.md";
  ydoc.seedFile({
    workspace: WORKSPACE_ID,
    versionId: "main",
    path: ORPHANED,
    content: "",
    contentKind: "richdoc",
    head: "absent",
  });
  const crashed = await openEngineYdocProviderSession({
    transport: ydoc,
    workspace: WORKSPACE_ID,
    versionId: "main",
    path: ORPHANED,
    contentKind: "richdoc",
    onRemoteUpdate: () => undefined,
    scheduleSettle: () => () => undefined,
  });
  // A head-absent open seeds nothing (there is no captured snapshot to seed
  // from), so the crash's own typed content has to arrive as a
  // real local edit, exactly as it would from a live editor.
  const crashEditor = new Y.Doc();
  Y.applyUpdate(crashEditor, crashed.initialUpdate);
  const beforeTyping = Y.encodeStateVector(crashEditor);
  typeIntoBody(crashEditor, "Typed before the crash.");
  await crashed.applyLocalUpdate(Y.encodeStateAsUpdate(crashEditor, beforeTyping));
  const crashMarker = new Y.Doc();
  crashMarker.getMap("meta").set("crash-orphaned", true);
  await crashed.applyLocalUpdate(Y.encodeStateAsUpdate(crashMarker));
  await crashed.evict();

  const session = await capture.openYDocSession({
    path: ORPHANED,
    contentKind: "richdoc",
    onRemoteUpdate: () => undefined,
  });

  const recovered = new Y.Doc();
  Y.applyUpdate(recovered, session.initialUpdate);
  expect(recovered.getText("sequence").toString()).toContain("Typed before the crash.");
  await session.close({ settle: false });
});

it("merges an agent's edit with typing the editor had not sent yet, through a real provider", async () => {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const sender = {
    id: 1,
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => {
      sent.push({ channel, payload });
    },
    once() {
      return this;
    },
  };
  const workspace = { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: ATTACHMENT_ID };
  const ipc = createEngineYDocSessionIpc({
    localPersonId: () => "person-local",
    sessionFor: () => ({
      workspaceId: WORKSPACE_ID,
      attachmentId: ATTACHMENT_ID,
      generation: 1,
      isCurrent: () => true,
    }),
    authorities: { isCurrentAttachment: () => true },
    acquireWorkspace: () => ({
      workspace,
      assertCurrent: () => undefined,
      release: () => undefined,
    }),
    captureFor: () => capture,
    ensureCaptureFor: async () => undefined,
    isSharedView: () => false,
    resolveDocumentPath: async (_workspace, path) => path,
    onError: onCaptureError,
  });
  const opened = await ipc.open(sender, {
    workspaceId: WORKSPACE_ID,
    sessionId: "editor",
    path: PATH,
  });
  if (!opened.available) throw new Error("The editor session did not open.");
  const editor = new Y.Doc();
  Y.applyUpdate(editor, opened.initialUpdate!);

  // The person types at the start of the paragraph. The editor holds the
  // update, as it does while its send batch is open.
  let typed: Uint8Array | null = null;
  editor.once("update", (update: Uint8Array) => {
    typed = update;
  });
  const sequence = editor.getText("sequence");
  sequence.insert(sequence.length - "Start here.".length, "PERSON ");

  const origin = {
    actorOriginId: "claude-code",
    attribution: {
      actorKind: "agent" as const,
      onBehalfOf: "local",
      depth: 0,
      agentRunId: "run-1",
    },
  };
  await expect(
    ipc.editDocument({
      workspaceId: WORKSPACE_ID,
      path: PATH,
      origin,
      assertEditable: async () => undefined,
      change: async (state, options) =>
        documentEditUpdate(
          state,
          { find: "Start here.", replacement: "Start over here.\n\n## Added" },
          options,
        ),
    }),
  ).resolves.toEqual({ path: PATH, changed: true, warning: DOCUMENT_EDIT_SHARED_WARNING });

  expect(
    ipc.applyUpdate(sender, {
      sessionId: "editor",
      update: typed!,
      seq: 1,
      lineageGeneration: 1,
      requestId: "11111111-1111-4111-8111-111111111111",
    }),
  ).toEqual({ accepted: true });
  for (const { channel, payload } of sent) {
    if (channel === CHANNELS.engineYDocRemoteUpdate) {
      Y.applyUpdate(editor, (payload as { update: Uint8Array }).update);
    }
  }

  const expected = "# Solo\n\nPERSON Start over here.\n\n## Added\n";
  expect(documentMarkdown(Y.encodeStateAsUpdate(editor))).toBe(expected);
  await expect
    .poll(async () => {
      const read = await ipc.readDocument({ workspaceId: WORKSPACE_ID, path: PATH });
      return documentMarkdown(read.state!);
    })
    .toBe(expected);
  await ipc.close(sender, { sessionId: "editor" });
  expect(await readFile(join(root, PATH), "utf8")).toContain("PERSON Start over here.");
  expect(
    requests.some((request) => {
      const params = request.params as {
        actorOriginId?: string;
        attribution?: { agentRunId?: string };
      };
      return (
        request.method === YDOC_METHOD.recordUpdate &&
        params.actorOriginId === "claude-code" &&
        params.attribution?.agentRunId === "run-1"
      );
    }),
  ).toBe(true);
});

function keyedWrite(
  session: Awaited<ReturnType<typeof capture.openYDocSession>>,
  text: string,
  idempotencyKey = "claim/1/0",
): Promise<boolean> {
  return session.applyDecidedLocalUpdate(
    (doc) => {
      const scratch = new Y.Doc();
      Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
      const before = Y.encodeStateVector(scratch);
      typeIntoBody(scratch, text);
      return Y.encodeStateAsUpdate(scratch, before);
    },
    undefined,
    { idempotencyKey },
  );
}

function journalMarkdown(): string {
  const journal = new Y.Doc();
  for (const update of ydoc.recordedUpdates) Y.applyUpdate(journal, update);
  return documentMarkdown(Y.encodeStateAsUpdate(journal));
}

it("refuses a reused idempotency key with other content, and none of that content lands", async () => {
  const notices = vi.fn();
  const replacements = vi.fn();
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
    onEditRefused: notices,
    onLineageReplaced: replacements,
  });
  await keyedWrite(session, "First attempt.");
  await session.settleNow();

  await Promise.all([
    expect(keyedWrite(session, "Changed retry.")).rejects.toThrow("idempotency-key-reuse-mismatch"),
    session.settleNow(),
  ]);

  expect(await readFile(join(root, PATH), "utf8")).not.toContain("Changed retry.");
  expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).not.toContain("Changed retry.");
  expect(journalMarkdown()).not.toContain("Changed retry.");
  expect(captureErrors).toEqual([]);
  expect(notices).not.toHaveBeenCalled();
  expect(replacements).not.toHaveBeenCalled();

  session.applyLocalUpdate(
    (() => {
      const scratch = new Y.Doc();
      Y.applyUpdate(scratch, Y.encodeStateAsUpdate(session.doc));
      const before = Y.encodeStateVector(scratch);
      typeIntoBody(scratch, "Next edit.");
      return Y.encodeStateAsUpdate(scratch, before);
    })(),
  );
  await session.settleNow();
  const settled = await readFile(join(root, PATH), "utf8");
  expect(settled).toContain("First attempt.");
  expect(settled).toContain("Next edit.");
  expect(settled).not.toContain("Changed retry.");
  await session.close({ settle: false });
});

it("quit waits for typing still unacknowledged when close starts before eviction", async () => {
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate() {} });
  const editor = mirrorEditor(session);
  const acknowledgedBefore = ydoc.recordedUpdates.length;
  const recording = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  beforeRecordUpdate = async () => {
    recording.resolve();
    await acknowledge.promise;
  };
  typeIntoBody(editor, "Unacknowledged when quit starts.");
  typeIntoBody(editor, "Queued behind the unacknowledged write.");
  await recording.promise;
  expect(ydoc.recordedUpdates).toHaveLength(acknowledgedBefore);
  settleRefusal = wireRefusal("conflict-stale-target");
  closeRefusal = wireRefusal("ydoc-unsettled-close");
  capture.beginShutdown();
  sessions.beginShutdown();
  const closing = session.close({ shuttingDown: true });
  try {
    expect(methodCount(YDOC_METHOD.evict)).toBe(0);
    acknowledge.resolve();
    await closing;
    expect(ydoc.recordedUpdates).toHaveLength(acknowledgedBefore + 2);
    expect(daemon.leases.size).toBe(0);
    expect(() => session.applyLocalUpdate(new Uint8Array())).toThrow("closed");
    settleRefusal = null;
    closeRefusal = null;
    const reopened = await openEngineYdocProviderSession({
      transport: ydoc,
      workspace: WORKSPACE_ID,
      versionId: "main",
      path: PATH,
      contentKind: "richdoc",
      onRemoteUpdate() {},
    });
    expect(documentMarkdown(reopened.initialUpdate)).toContain("Unacknowledged when quit starts.");
    expect(documentMarkdown(reopened.initialUpdate)).toContain(
      "Queued behind the unacknowledged write.",
    );
    await reopened.close();
  } finally {
    acknowledge.resolve();
    await closing.catch(() => undefined);
    editor.destroy();
  }
});
