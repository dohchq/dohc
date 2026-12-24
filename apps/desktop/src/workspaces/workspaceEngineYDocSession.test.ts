import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  openEngineYdocProviderSession,
  VERSIONED_METHOD,
  YDOC_METHOD,
  type EngineTransport,
  type Event,
  type JsonValue,
  type Request,
  type Response,
} from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine, YdocLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import {
  EngineWorkspaceSessions,
  type EngineDaemonClient,
} from "@dohc/workspace-engine-client/daemon";
import {
  createWorkspaceEngineCapture,
  isYDocPathNotInVersionError,
  YDocPathNotInVersionError,
} from "./workspaceEngineCapture";
import { workspaceSyncPauseStatus } from "@dohc/workspace-contracts/workspace-sync";
import { createWorkspaceSyncStop } from "./stopWorkspaceSync";
import { createRegistryStore } from "./registryStore";
import { YDocSessionClosedError } from "./restartSafeYDocSession";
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
import { listLiveDraftRecovery, workspaceDraftStore } from "./liveDraftRecovery";
import {
  flushTypingCheckpoints,
  readTypingCheckpoints,
  writeTypingCheckpoint,
} from "./outageTypingRecovery";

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
// The engine answers nothing: every request fails as a lost connection does.
let engineDown = false;
// Sessions whose daemon was killed. A relaunched one answers everything else.
let lostSessions = new Set<string>();
const clientChanged = new Set<() => void>();
let evictRefusal: unknown = null;
let clientGeneration = 0;
// What each committed save put in History.
let saved: string[] = [];
let createRefusal: unknown = null;
let recordRefusal: unknown = null;
function killDaemon(): void {
  lostSessions = new Set(ydoc.activeSessionIds());
  clientGeneration += 1;
  for (const handler of [...clientChanged]) handler();
}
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
      if (root !== fixtureRoot || engineDown) throw transportLost();
      const sent = request.params as Record<string, JsonValue | undefined>;
      if (lostSessions.has(String(sent?.sessionId))) throw transportLost();
      if (request.method === YDOC_METHOD.evict && evictRefusal !== null) throw evictRefusal;
      if (request.method === YDOC_METHOD.recordUpdate && recordRefusal !== null)
        throw recordRefusal;
      if (request.method === "versions.createNamed" && createRefusal !== null) throw createRefusal;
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
        if (request.method === YDOC_METHOD.settle)
          saved.push(String((answered.result as Record<string, JsonValue>).content));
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
  const clients = [client];
  return new EngineWorkspaceSessions({
    // A relaunched daemon answers through a client of its own.
    currentClient: () => (clients[clientGeneration] ??= { ...client }),
    onClientChanged: (handler) => {
      clientChanged.add(handler);
      return () => clientChanged.delete(handler);
    },
  });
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
  engineDown = false;
  lostSessions = new Set();
  clientGeneration = 0;
  saved = [];
  clientChanged.clear();
  evictRefusal = null;
  createRefusal = null;
  recordRefusal = null;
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
it("saves open notes before a copy, keeps them from opening meanwhile and opens them after", async () => {
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Typed just before the copy.");

  const release = await capture.holdLiveSessionsForCopy();
  expect(await readFile(join(root, PATH), "utf8")).toContain("Typed just before the copy.");
  expect(daemon.leases.size).toBe(0);
  await expect(
    capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined }),
  ).rejects.toThrow();

  release();
  const again = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  const editorAgain = mirrorEditor(again);
  typeIntoBody(editorAgain, "Typed after the copy.");
  await again.settleNow();
  expect(await readFile(join(root, PATH), "utf8")).toContain("Typed after the copy.");
  await again.close();
  editor.destroy();
  editorAgain.destroy();
});

it("stops a copy when a note's last edits can't reach its file, and opens notes again", async () => {
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Typed while another program holds the file.");
  // The engine keeps the text and couldn't replace the file.
  settleRefusal = wireRefusal("file-locked", "OVERLOADED");

  await expect(capture.holdLiveSessionsForCopy()).rejects.toThrow(PATH);

  settleRefusal = null;
  const again = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  await again.close();
  editor.destroy();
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

// The pending-edit checks below hold across any change to who keeps the list
// of unsaved edits: whatever restarts, drops or quits, the engine and the file
// get each edit once, and a write the engine refused never arrives later.
function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

it("a quit with the engine unreachable checkpoints each unsaved edit once", async () => {
  await capture.stop();
  const directory = join(root, "recovery");
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    onError: onCaptureError,
    writeTypingCheckpoint: (checkpoint) => writeTypingCheckpoint(directory, checkpoint),
  });
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate() {} });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Saved first.");
  await session.settleNow();

  engineDown = true;
  typeIntoBody(editor, "Unsaved one.");
  typeIntoBody(editor, "Unsaved two.");
  await expect(session.settleNow()).rejects.toThrow();
  capture.beginShutdown();
  sessions.beginShutdown();
  await session.close({ shuttingDown: true }).catch(() => undefined);
  await flushTypingCheckpoints(WORKSPACE_ID);

  const [row] = await readTypingCheckpoints(directory, WORKSPACE_ID);
  const saved = row!.checkpoint;
  expect(saved.updates).toHaveLength(2);
  expect(new Set(saved.updates.map((update) => update.requestId)).size).toBe(2);
  const rebuilt = new Y.Doc();
  Y.applyUpdate(rebuilt, Buffer.from(saved.admittedBaseBase64, "base64"));
  for (const update of saved.updates) {
    Y.applyUpdate(rebuilt, Buffer.from(update.updateBase64, "base64"));
  }
  const rebuiltMarkdown = documentMarkdown(Y.encodeStateAsUpdate(rebuilt));
  for (const text of ["Saved first.", "Unsaved one.", "Unsaved two."]) {
    expect.soft(occurrences(saved.text, text), `${text} in the checkpoint`).toBe(1);
    expect.soft(occurrences(rebuiltMarkdown, text), `${text} rebuilt from its updates`).toBe(1);
  }
  rebuilt.destroy();
  editor.destroy();
});

// The window keeps nothing once main accepts an edit, so a session that is
// letting go must refuse one instead of dropping it.
async function heldRelease(prepare?: () => Promise<void>) {
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  const editor = new Y.Doc();
  Y.applyUpdate(editor, session.initialUpdate);
  // A refused edit never reaches the editor, so a later one does not build on it.
  const type = (text: string) => {
    const edited = new Y.Doc();
    Y.applyUpdate(edited, Y.encodeStateAsUpdate(editor));
    typeIntoBody(edited, text);
    const update = Y.encodeStateAsUpdate(edited, Y.encodeStateVector(editor));
    session.applyLocalUpdate(update);
    Y.applyUpdate(editor, update);
  };
  await session.settleNow();
  await prepare?.();
  requests = [];
  const releasing = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  beforeClose = async () => {
    releasing.resolve();
    await answer.promise;
  };
  return { session, type, releasing: releasing.promise, answer };
}

it.each(["saved", "deleted"] as const)(
  "refuses an edit that arrives while a %s page is being released",
  async (file) => {
    const { session, type, releasing, answer } = await heldRelease(async () => {
      if (file === "deleted") await rm(join(root, PATH));
    });
    const closing = session.close();
    await releasing;
    expect(() => type("Too late.")).toThrow(YDocSessionClosedError);
    answer.resolve();
    await closing;
    expect(captureErrors).toEqual([]);
    expect(methodCount(YDOC_METHOD.recordUpdate)).toBe(0);
    expect(daemon.leases.size).toBe(0);
  },
);

it("records an edit accepted while a close waits its turn, before it releases", async () => {
  const { session, type, releasing, answer } = await heldRelease();
  const recording = Promise.withResolvers<void>();
  const record = Promise.withResolvers<void>();
  beforeRecordUpdate = async () => {
    recording.resolve();
    await record.promise;
  };
  type("First.");
  await recording.promise;
  const closing = session.close();
  await new Promise((resolve) => setImmediate(resolve));
  type("Accepted while the close waits.");
  record.resolve();
  await releasing;
  expect(methodCount(YDOC_METHOD.recordUpdate)).toBe(2);
  expect(() => type("Too late.")).toThrow(YDocSessionClosedError);
  answer.resolve();
  await closing;
  expect(captureErrors).toEqual([]);
  expect(await readFile(join(root, PATH), "utf8")).toContain("Accepted while the close waits.");
});

it("takes edits again once a release fails", async () => {
  const { session, type, releasing, answer } = await heldRelease();
  closeRefusal = wireRefusal("ydoc-unsettled-close");
  const closing = session.close();
  const failed = expect(closing).rejects.toThrow("ydoc-unsettled-close");
  await releasing;
  expect(() => type("Too late.")).toThrow(YDocSessionClosedError);
  answer.resolve();
  await failed;
  closeRefusal = null;
  type("After the failed release.");
  await session.settleNow();
  expect(await readFile(join(root, PATH), "utf8")).toContain("After the failed release.");
  await session.close();
});

// An open page with a version change on its way. Drafts go to a real store, as
// the app keeps them, and so does typing from an outage. Once the file is
// `gone`, the daemon refuses every save over it.
async function openPage(settleDebounceMs = 60_000, whileOpening?: (sessionId: string) => void) {
  const told: string[] = [];
  const kept = join(root, ".kept");
  const store = workspaceDraftStore(kept, WORKSPACE_ID, () => {});
  await capture.stop();
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    settleDebounceMs,
    onError: onCaptureError,
    writeTypingCheckpoint: store.writeTypingCheckpoint,
    retireTypingCheckpoint: store.retireTypingCheckpoint,
    preserveUnsentState: store.preserveUnsentState,
    discardUnsentState: store.discardUnsentState,
    onTextKept: (path) => told.push(path),
    ...(whileOpening
      ? {
          openRustYDocProviderSession: async (options) => {
            const provider = await openEngineYdocProviderSession(options);
            whileOpening(ydoc.activeSessionIds()[0]!);
            return provider;
          },
        }
      : {}),
  });
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  return {
    session,
    told,
    editor: mirrorEditor(session),
    gone: async () => {
      await rm(join(root, PATH));
      settleRefusal = wireRefusal("conflict-stale-target");
    },
    text: () => documentMarkdown(Y.encodeStateAsUpdate(session.doc)),
    drafts: async () =>
      (await listLiveDraftRecovery(kept, WORKSPACE_ID)).map((draft) => draft.text),
    outageTyping: () => readTypingCheckpoints(kept, WORKSPACE_ID),
  };
}
type OpenPage = Awaited<ReturnType<typeof openPage>>;

function holdNext(arm: (hook: () => Promise<void>) => void) {
  const reached = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  arm(async () => {
    reached.resolve();
    await answer.promise;
  });
  return { reached: reached.promise, answer: () => answer.resolve() };
}

function editElsewhere(page: Pick<OpenPage, "session">, text: string, sessionId?: string): void {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(page.session.doc));
  const before = Y.encodeStateVector(peer);
  typeIntoBody(peer, text);
  const update = Y.encodeStateAsUpdate(peer, before);
  ydoc.applyRemoteUpdate(sessionId ?? ydoc.activeSessionIds()[0]!, update);
}

async function expectKept(page: OpenPage, text: string): Promise<void> {
  await expect(capture.createVersion("Ideas")).resolves.toMatchObject({ keptPages: [PATH] });
  expect(await page.drafts()).toEqual([expect.stringContaining(text)]);
  expect(page.told).toEqual([PATH]);
}

async function expectNothingKept(page: OpenPage): Promise<void> {
  await expect(capture.createVersion("Ideas")).resolves.not.toHaveProperty("keptPages");
  expect([await page.drafts(), page.told]).toEqual([[], []]);
}

it("keeps an edit a save started before, and every edit still queued behind it", async () => {
  const page = await openPage();
  const recording = holdNext((hook) => (beforeRecordUpdate = hook));
  // The first edit waits on the engine, a save queues behind it, and the
  // second edit behind the save. Main has accepted both.
  typeIntoBody(page.editor, "Saved.");
  await recording.reached;
  const save = page.session.settleNow();
  typeIntoBody(page.editor, "Queued behind the save.");
  recording.answer();
  await save;
  await page.gone();
  await expectKept(page, "Queued behind the save.");
  expect(daemon.leases.size).toBe(0);
});

it("keeps an edit that arrives as the page is released, or refuses it", async () => {
  const page = await openPage();
  await page.gone();
  const saving = holdNext((hook) => (beforeSettle = hook));
  const save = page.session.settleNow().catch(() => undefined);
  await saving.reached;
  const change = capture.createVersion("Ideas");
  typeIntoBody(page.editor, "Accepted while the change waits.");
  saving.answer();
  await save;
  await expect(change).resolves.toMatchObject({ keptPages: [PATH] });
  expect(await page.drafts()).toEqual([
    expect.stringContaining("Accepted while the change waits."),
  ]);
  expect(() => typeIntoBody(page.editor, "Too late.")).toThrow(YDocSessionClosedError);
});

// The save's own draft holds the same text, so both are one file.
it("keeps the only draft when a background save fails during the release", async () => {
  const page = await openPage(1);
  await page.gone();
  const saving = holdNext((hook) => (beforeSettle = hook));
  typeIntoBody(page.editor, "Typed once.");
  await saving.reached;
  const change = expectKept(page, "Typed once.");
  // The release waits for the save, after the draft is written.
  await vi.waitFor(async () => expect(await page.drafts()).toHaveLength(1));
  saving.answer();
  await change;
});

it("keeps nothing of an edit a save recorded after the engine was slow to take it", async () => {
  const page = await openPage(1);
  const recording = holdNext((hook) => (beforeRecordUpdate = hook));
  const starts = methodCount(YDOC_METHOD.settle);
  typeIntoBody(page.editor, "Saved in the end.");
  await recording.reached;
  // The save starts, and waits for the edit.
  await new Promise((resolve) => setTimeout(resolve, 50));
  recording.answer();
  await vi.waitFor(() => expect(methodCount(YDOC_METHOD.settle)).toBeGreaterThan(starts));
  await vi.waitFor(async () =>
    expect(await readFile(join(root, PATH), "utf8")).toContain("Saved in the end."),
  );
  await page.gone();
  await expectNothingKept(page);
});

it.each(["before the delete", "after the delete", "while the page opened"] as const)(
  "keeps another device's edit that no save recorded, arriving %s",
  async (when) => {
    const page = await openPage(
      undefined,
      when === "while the page opened"
        ? (sessionId) => {
            const doc = new Y.Doc();
            typeIntoBody(doc, "From another device.");
            ydoc.applyRemoteUpdate(sessionId, Y.encodeStateAsUpdate(doc));
          }
        : undefined,
    );
    if (when === "after the delete") await page.gone();
    if (when !== "while the page opened") editElsewhere(page, "From another device.");
    await vi.waitFor(() => expect(page.text()).toContain("another device"));
    if (when !== "after the delete") await page.gone();
    await expectKept(page, "From another device.");
  },
);

it("keeps what the engine holds under a new history that no save recorded", async () => {
  claimedLineage = true;
  const page = await openPage();
  await page.session.settleNow();
  const [sessionId] = ydoc.activeSessionIds();
  killDaemon();
  editElsewhere(page, "Arrived while the daemon was gone.", sessionId);
  servedClaim = "another-claim";
  await page.gone();
  // The save finds the daemon gone, and opens the document again.
  await page.session.settleNow().catch(() => undefined);
  await expectKept(page, "Arrived while the daemon was gone.");
});

it("keeps nothing for a page whose newest change set a value it already had", async () => {
  const page = await openPage();
  await page.gone();
  expect(await page.session.applyDecidedLocalUpdate(() => null)).toBe(false);
  await expectNothingKept(page);
});

it("looks again when the file goes just as a version change saves the page", async () => {
  const page = await openPage();
  typeIntoBody(page.editor, "Typed before the delete.");
  beforeSettle = page.gone;
  await expectKept(page, "Typed before the delete.");
});

// Someone else saves a page that is live on a server, so the engine's head and
// the file move together without a save here.
it("leaves a page on its file when the engine wrote that file itself", async () => {
  const page = await openPage();
  editElsewhere(page, "Saved by its host.");
  await vi.waitFor(() => expect(page.text()).toContain("Saved by its host."));
  const text = page.text();
  versioned.seedTextFile({ workspace: WORKSPACE_ID, versionId: "main", path: PATH, text });
  await writeFile(join(root, PATH), text);
  await expectNothingKept(page);
  expect(await readFile(join(root, PATH), "utf8")).toBe(text);
});

it.each(["its file", "a newer file", "no file"] as const)(
  "keeps the typing of a page whose session died over %s, and writes none of it",
  async (over) => {
    const page = await openPage();
    if (over === "no file") await page.gone();
    engineDown = true;
    typeIntoBody(page.editor, "Only in memory.");
    // The edit's own work ends once the session gives up on the engine.
    await vi.waitFor(() => expect(captureErrors).toContain(`Y.Doc local update of ${PATH}`), {
      timeout: 20_000,
    });
    engineDown = false;
    if (over === "a newer file") await writeFile(join(root, PATH), "v2\n");
    const before = await readFile(join(root, PATH), "utf8").catch(() => null);
    await expectKept(page, "Only in memory.");
    expect(await readFile(join(root, PATH), "utf8").catch(() => null)).toBe(before);
    // Typing left there would be written into this path in the next version.
    expect(await page.outageTyping()).toEqual([]);
  },
);

it.each(["clean", "unsaved"] as const)(
  "lets go of an idle %s page whose daemon was killed, without opening it again",
  async (state) => {
    const page = await openPage();
    if (state === "unsaved") {
      typeIntoBody(page.editor, "Recorded, not saved.");
      // Its turn comes once the engine has the edit.
      await page.session.applyDecidedLocalUpdate(() => null);
    }
    killDaemon();
    requests = [];
    if (state === "clean") await expectNothingKept(page);
    else await expectKept(page, "Recorded, not saved.");
    expect(methodCount(YDOC_METHOD.open)).toBe(0);
    expect(methodCount(YDOC_METHOD.settle)).toBe(0);
  },
);

it("stops for a live daemon that refuses the release, and keeps the outage typing", async () => {
  const page = await openPage();
  await page.gone();
  evictRefusal = wireRefusal("the lease is held", "INTERNAL");
  recordRefusal = wireRefusal("the engine broke", "INTERNAL");
  typeIntoBody(page.editor, "Typed as the engine broke.");
  await vi.waitFor(async () => expect(await page.outageTyping()).toHaveLength(1));
  await expect(capture.createVersion("Ideas")).rejects.toThrow("the lease is held");
  expect(await page.outageTyping()).toHaveLength(1);
  evictRefusal = null;
  await expect(capture.createVersion("Ideas")).resolves.toMatchObject({ keptPages: [PATH] });
  expect(await page.outageTyping()).toEqual([]);
});

it("names the pages it kept when a later step refuses the change", async () => {
  const page = await openPage();
  await page.gone();
  typeIntoBody(page.editor, "Kept before the refusal.");
  createRefusal = wireRefusal("version-name-conflict");
  await expect(capture.createVersion("Ideas")).rejects.toMatchObject({ keptPages: [PATH] });
  expect(await page.drafts()).toEqual([expect.stringContaining("Kept before the refusal.")]);
});

// A save of the first edit is still reading the file back when the second one
// goes into the draft. The draft holds more than that save recorded.
it("keeps a draft that holds more than the save finishing after it", async () => {
  const page = await openPage(1);
  const reading = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  lstatGate.held = { path: join(root, PATH), entered: reading.resolve, release: answer.promise };
  typeIntoBody(page.editor, "Saved first.");
  await reading.promise;
  typeIntoBody(page.editor, "Typed while the save finished.");
  await page.session.applyDecidedLocalUpdate(() => null);
  killDaemon();
  const change = capture.createVersion("Ideas");
  await vi.waitFor(async () => expect(await page.drafts()).toHaveLength(1));
  answer.resolve();
  await expect(change).resolves.toMatchObject({ keptPages: [PATH] });
  expect(await page.drafts()).toEqual([expect.stringContaining("Typed while the save finished.")]);
});

it("names a synced page whose tab closes over its deleted file as the change looks at it", async () => {
  const page = await openPage();
  typeIntoBody(page.editor, "Only here.");
  await page.session.applyDecidedLocalUpdate(() => null);
  ydoc.markSessionReplicated(ydoc.activeSessionIds()[0]!);
  const looking = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  lstatGate.held = { path: join(root, PATH), entered: looking.resolve, release: answer.promise };
  const change = capture.createVersion("Ideas");
  await looking.promise;
  await page.gone();
  // Its save is refused, and a synced engine lets the page go all the same.
  await expect(page.session.close()).rejects.toThrow("released, but its pre-close settle failed");
  answer.resolve();
  await expect(change).resolves.toMatchObject({ keptPages: [PATH] });
  expect(await page.drafts()).toEqual([expect.stringContaining("Only here.")]);
});

it("names a synced page whose tab closes in that look, also when its file came back", async () => {
  const onDisk = await readFile(join(root, PATH), "utf8");
  const page = await openPage();
  typeIntoBody(page.editor, "Only here.");
  await page.session.applyDecidedLocalUpdate(() => null);
  ydoc.markSessionReplicated(ydoc.activeSessionIds()[0]!);
  const looking = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  lstatGate.held = { path: join(root, PATH), entered: looking.resolve, release: answer.promise };
  const change = capture.createVersion("Ideas");
  await looking.promise;
  await page.gone();
  await expect(page.session.close()).rejects.toThrow("released, but its pre-close settle failed");
  await writeFile(join(root, PATH), onDisk);
  answer.resolve();
  await expect(change).resolves.toMatchObject({ keptPages: [PATH] });
  expect(await page.drafts()).toEqual([expect.stringContaining("Only here.")]);
});

it("changes version over a page whose engine died as the page was opened on it", async () => {
  const page = await openPage();
  typeIntoBody(page.editor, "Before the first kill.");
  await page.session.applyDecidedLocalUpdate(() => null);
  killDaemon();
  // The next daemon dies while it takes the edit it is handed.
  beforeRecordUpdate = async () => {
    killDaemon();
    // The one after that cannot open the page either.
    nextOpenRefusal = wireRefusal("ydoc-open-storage-failed", "INTERNAL");
    throw transportLost();
  };
  typeIntoBody(page.editor, "Typed between the two.");
  await vi.waitFor(() => expect(captureErrors).not.toEqual([]), { timeout: 20_000 });
  await expect(capture.createVersion("Ideas")).resolves.toMatchObject({ keptPages: [PATH] });
  expect((await page.drafts()).join()).toContain("Typed between the two.");
});

it("names a page a live daemon then refused to let go", async () => {
  const page = await openPage();
  await page.gone();
  typeIntoBody(page.editor, "Kept before the refusal.");
  evictRefusal = wireRefusal("the lease is held", "INTERNAL");
  await expect(capture.createVersion("Ideas")).rejects.toMatchObject({ keptPages: [PATH] });
  expect(page.told).toEqual([PATH]);
});

// Seeded, so a failure names the ordering that caused it.
function random(seed: number): (below: number) => number {
  let state = seed + 1;
  return (below) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9;
    return (state >>> 8) % below;
  };
}

it.each(Array.from({ length: 300 }, (_, seed) => seed))(
  "loses no accepted edit in random ordering %i",
  async (seed) => {
    const next = random(seed);
    const page = await openPage(1 + next(8));
    const accepted: string[] = [];
    let deleted = false;
    let refused = false;
    let changes = 0;
    const pause = () => new Promise<void>((resolve) => setTimeout(resolve, next(6)));
    const change = () =>
      capture.createVersion(`Ideas ${(changes += 1)}`).then(
        () => true,
        () => false,
      );
    const pending: Promise<unknown>[] = [];
    // Short, because the change that ends a run is what meets work still going on.
    for (let steps = 3 + next(6); steps > 0; steps -= 1) {
      const pick = next(10);
      if (pick < 4 && !refused) {
        const text = `Edit ${accepted.length} of ${seed}.`;
        try {
          typeIntoBody(page.editor, text);
          accepted.push(text);
        } catch (error) {
          // The window keeps a refused edit, and sends no more to this session.
          expect(error).toBeInstanceOf(YDocSessionClosedError);
          refused = true;
        }
      } else if (pick === 4) beforeSettle = pause;
      // The save ends only once it has read the file back.
      else if (pick < 7)
        lstatGate.held = {
          path: join(root, PATH),
          entered: () => undefined,
          release: new Promise((resolve) => setTimeout(resolve, 10 + next(30))),
        };
      else if (pick === 7) {
        killDaemon();
        // Half the time the next one can't open the page, and typing stays in memory.
        if (next(2) === 0) nextOpenRefusal = wireRefusal("ydoc-open-storage-failed", "INTERNAL");
      } else if (pick === 8 && !deleted && next(2) === 0) {
        deleted = true;
        await page.gone();
      } else if (next(3) === 0) pending.push(change());
      if (next(3) > 0) await pause();
    }
    await Promise.all(pending);
    await vi.waitFor(async () => expect(await change()).toBe(true), { timeout: 10_000 });

    const file = await readFile(join(root, PATH), "utf8").catch(() => "");
    const drafts = (await page.drafts()).join("\n");
    const log = new Y.Doc();
    for (const update of ydoc.recordedUpdates) Y.applyUpdate(log, update);
    // The engine forgets a page's log once History has its deletion, not its saves.
    const recorded = deleted ? "" : documentMarkdown(Y.encodeStateAsUpdate(log));
    for (const text of accepted) {
      const safe = [file, recorded, ...saved].some((held) => held.includes(text));
      expect(safe || drafts.includes(text), `${text} is in no file, History, log or draft`).toBe(
        true,
      );
      if (!safe) expect(page.told, `${text} is only in a draft`).toContain(PATH);
      // A page that was named has all it could not save in Notices.
      if (page.told.length > 0 && ![file, ...saved].some((held) => held.includes(text)))
        expect(drafts, `the page was named without ${text}`).toContain(text);
    }
  },
);
