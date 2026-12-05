import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import {
  bindEngineYDoc,
  EngineYDocDeliveryRefusedError,
  type EngineYDocTransport,
} from "../renderer/collab/engineYDocProvider";
import { flushTypingCheckpoints } from "./outageTypingRecovery";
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

function writeFinished(expectedBefore: Record<string, unknown> = { "Finished on": null }) {
  enforceRecordOwner = true;
  return setCollectionRecordFields(recordContext(), {
    recordPath: PATH,
    fields: { "Finished on": "2026-10-01" },
    expectedBefore,
    author: recordAutomation,
    idempotencyKeyPrefix: "finish-run/set",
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

it("keeps typing concurrent with an automation write and waits before owner teardown", async () => {
  const { owner, editor } = await openRecordEditor();
  const entered = deferred();
  const release = deferred();
  beforeRecordUpdate = async () => {
    entered.resolve();
    await release.promise;
  };
  const write = writeFinished();
  await entered.promise;
  typeIntoBody(editor, "Typed during the field write.");
  const close = owner.close();
  release.resolve();
  await write;
  await close;
  const markdown = await readFile(join(root, PATH), "utf8");
  expect(markdown).toContain("Typed during the field write.");
  expect(markdown).toContain("2026-10-01");
  expect(editor.getMap("frontmatter").get("Finished on")).toBe("2026-10-01");
  expect(ydoc.recordedUpdates).toHaveLength(3);
  const typing = requests.filter((request) => request.method === YDOC_METHOD.recordUpdate).at(-1);
  expect(typing?.params).not.toHaveProperty("actorOriginId");
  expect(typing?.params).not.toHaveProperty("attribution");
  editor.destroy();
});

it("keeps typing and attribution when a borrowed keyed write meets a busy store", async () => {
  const { owner, editor } = await openRecordEditor();
  const entered = deferred();
  const release = deferred();
  beforeRecordUpdate = async () => {
    entered.resolve();
    await release.promise;
  };
  nextRecordRefusal = wireRefusal("engine-store-busy", "OVERLOADED");
  const write = writeFinished();
  await entered.promise;
  typeIntoBody(editor, "Typed while the keyed write recovered.");
  release.resolve();
  await write;
  await owner.settleNow();
  expect(editor.getMap("frontmatter").get("Finished on")).toBe("2026-10-01");
  expect(documentMarkdown(Y.encodeStateAsUpdate(owner.doc))).toContain(
    "Typed while the keyed write recovered.",
  );
  const fieldWrites = requests.filter(
    (request) => request.idempotencyKey === "finish-run/set/Finished on",
  );
  expect(fieldWrites.length).toBeGreaterThan(1);
  for (const request of fieldWrites) {
    expect(request.params).toMatchObject({
      actorOriginId: recordAutomation.automationId,
      attribution: {
        actorKind: "automation",
        onBehalfOf: "person",
        depth: 1,
        run: recordAutomation.run,
      },
    });
  }
  expect(ydoc.recordedUpdates).toHaveLength(3);
  await owner.close();
  expect(await readFile(join(root, PATH), "utf8")).toContain(
    "Typed while the keyed write recovered.",
  );
  editor.destroy();
});

it("keeps the open editor's changes when a borrowed write's key is refused", async () => {
  const { owner, editor } = await openRecordEditor();
  await writeFinished();
  editor.getMap("frontmatter").set("Finished on", "2026-09-30");
  typeIntoBody(editor, "Kept after the key refusal.");
  await expect(writeFinished({ "Finished on": "2026-09-30" })).rejects.toThrow(
    "idempotency-key-reuse-mismatch",
  );
  expect(owner.doc.getMap("frontmatter").get("Finished on")).toBe("2026-09-30");
  expect(editor.getMap("frontmatter").get("Finished on")).toBe("2026-09-30");
  expect(ydoc.recordedUpdates).toHaveLength(4);
  typeIntoBody(editor, "Still editable after recovery.");
  await owner.settleNow();
  const markdown = await readFile(join(root, PATH), "utf8");
  expect(markdown).toContain("Kept after the key refusal.");
  expect(markdown).toContain("Still editable after recovery.");
  expect(markdown).toContain("2026-09-30");
  await owner.close();
  editor.destroy();
});

it("checks expected-before against the open session instead of the settled artifact", async () => {
  const owner = await capture.openYDocSession({
    path: PATH,
    contentKind: "richdoc",
    onRemoteUpdate: () => undefined,
  });
  const editor = mirrorEditor(owner);
  editor.getMap("frontmatter").set("Finished on", "2026-09-30");
  const result = await writeFinished();
  expect(result).toMatchObject({ replaced: {}, kept: { "Finished on": "2026-09-30" } });
  expect(owner.doc.getMap("frontmatter").get("Finished on")).toBe("2026-09-30");
  await owner.close();
  editor.destroy();
});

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

it("keeps unsettled live edits available when stopping sync cannot settle them", async () => {
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Do not drop this unsettled edit.");
  settleRefusal = wireRefusal("persist-failed", "INTERNAL");
  await expect(capture.settleAndCloseLiveSessionsForSyncPause()).rejects.toThrow();
  expect(methodCount(YDOC_METHOD.close)).toBe(0);
  settleRefusal = null;
  const resumeAdmission = await capture.settleAndCloseLiveSessionsForSyncPause();
  expect(await readFile(join(root, PATH), "utf8")).toContain("Do not drop this unsettled edit.");
  await expect(
    capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined }),
  ).rejects.toThrow();
  resumeAdmission();
  const local = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  await local.close();
  editor.destroy();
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

it("settles and closes the Rust Y.Doc session before a version switch", async () => {
  const draft = await capture.createVersion("Draft");
  seedYdoc(draft.activeVersionId);
  requests = [];

  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
  });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Unsaved draft edit.");

  await capture.switchVersion("main");

  const methods = requests.map((request) => request.method);
  const settleIndex = methods.indexOf("ydoc.settle");
  const closeIndex = methods.indexOf("ydoc.close");
  const switchIndex = methods.indexOf(VERSIONED_METHOD.versionsSetActive);
  expect(settleIndex).toBeGreaterThan(-1);
  expect(closeIndex).toBeGreaterThan(settleIndex);
  expect(switchIndex).toBeGreaterThan(closeIndex);
  expect(await readFile(join(root, PATH), "utf8")).toBe(INITIAL_MARKDOWN);

  await capture.switchVersion(draft.activeVersionId);
  expect(await readFile(join(root, PATH), "utf8")).toContain("Unsaved draft edit.");
  await session.close();
});

it("reopens a note that changed outside dohc once a busy capture records the change", async () => {
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  const outside = "# Solo\n\nEdited in another app.\n";
  await writeFile(join(root, PATH), outside, "utf8");
  busyOutsideCapture = { path: PATH, text: outside, flushes: 3 };
  capture.noteWriteDeferred(PATH);
  await session.close();
  const reopened = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  expect(documentMarkdown(reopened.initialUpdate)).toBe(outside);
  expect(captureErrors).toEqual([]);
  await reopened.close();
});

it.each(["taken", "kept"] as const)(
  "asks about an outside write to an open note only when the note keeps it: %s",
  async (answer) => {
    outsideTake = answer;
    const onChangedOutside = vi.fn<(unsaved: boolean) => void>();
    const session = await capture.openYDocSession({
      path: PATH,
      onRemoteUpdate() {},
      onChangedOutside,
    });
    try {
      await writeFile(join(root, PATH), "# Solo\n\nAn agent's edit.\n", "utf8");
      capture.noteWriteDeferred(PATH);
      if (answer === "kept") {
        await vi.waitFor(() => expect(onChangedOutside).toHaveBeenCalledExactlyOnceWith(false));
        capture.noteWriteDeferred(PATH);
      } else {
        const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
        await vi.waitFor(() => expect(outsideTaken).toBe(1));
        await settled();
        await writeFile(join(root, PATH), "# Solo\n\nA second agent edit.\n", "utf8");
        capture.noteWriteDeferred(PATH);
        await vi.waitFor(() => expect(outsideTaken).toBe(2));
        await settled();
        // The owner types, then the agent saves the bytes it saved before.
        const editor = mirrorEditor(session);
        typeIntoBody(editor, "Typed in dohc.");
        editor.destroy();
        await session.settleNow();
        await vi.waitFor(async () =>
          expect(await readFile(join(root, PATH), "utf8")).toContain("Typed in dohc."),
        );
        await writeFile(join(root, PATH), "# Solo\n\nA second agent edit.\n", "utf8");
        capture.noteWriteDeferred(PATH);
        await vi.waitFor(() => expect(outsideTaken).toBe(3));
        expect(onChangedOutside).not.toHaveBeenCalled();
      }
      expect(methodCount("ydoc.takeOutsideChange")).toBe(answer === "kept" ? 1 : 3);
    } finally {
      await session.close().catch(() => undefined);
    }
  },
);

it("reports a replaced note before the import's watcher lists the outside write", async () => {
  claimedLineage = true;
  const onChangedOutside = vi.fn<(unsaved: boolean) => void>();
  const states: string[] = [];
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate() {},
    onChangedOutside,
    onSaveState: (state) => states.push(state),
  });
  const editor = mirrorEditor(session);
  const outside = "# Solo\n\nEdited in another app.\n";
  try {
    typeIntoBody(editor, "Typed in dohc.");
    await writeFile(join(root, `${PATH}.tmp`), outside, "utf8");
    await rename(join(root, `${PATH}.tmp`), join(root, PATH));
    busyOutsideCapture = { path: PATH, text: outside, flushes: 100, hideDeferredWrite: true };
    settleRefusal = wireRefusal("conflict-stale-target");
    closeRefusal = wireRefusal("ydoc-unsettled-close");
    capture.start();
    await vi.waitFor(() => expect(methodCount("watcher.status")).toBeGreaterThan(0));
    expect(onChangedOutside).not.toHaveBeenCalled();

    await expect(session.settleNow()).rejects.toThrow("conflict-stale-target");
    expect(states.at(-1)).toBe("changed-on-disk");
    expect(states).not.toContain("error");
    expect(onChangedOutside).toHaveBeenCalledExactlyOnceWith(true);

    busyOutsideCapture!.flushes = 2;
    await session.close();
    expect(methodCount(YDOC_METHOD.evict)).toBe(1);
    expect(busyOutsideCapture).toBeNull();
    expect(await readFile(join(root, PATH), "utf8")).toBe(outside);
  } finally {
    editor.destroy();
  }
});

it("keeps a reopen waiting after the close stops waiting for an import to record a replaced note", async () => {
  claimedLineage = true;
  const onChangedOutside = vi.fn<(unsaved: boolean) => void>();
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate() {},
    onChangedOutside,
  });
  const editor = mirrorEditor(session);
  const outside = "# Solo\n\nEdited in another app.\n";
  try {
    typeIntoBody(editor, "Typed in dohc.");
    await writeFile(join(root, `${PATH}.tmp`), outside, "utf8");
    await rename(join(root, `${PATH}.tmp`), join(root, PATH));
    busyOutsideCapture = { path: PATH, text: outside, flushes: 100, hideDeferredWrite: true };
    settleRefusal = wireRefusal("conflict-stale-target");
    closeRefusal = wireRefusal("ydoc-unsettled-close");
    await expect(session.settleNow()).rejects.toThrow("conflict-stale-target");
    expect(onChangedOutside).toHaveBeenCalledExactlyOnceWith(true);

    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 6_000));
    try {
      await session.close();
    } finally {
      clock.mockRestore();
    }
    expect(captureErrors.some((error) => error.includes("after its close"))).toBe(true);
    await expect(
      capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined }),
    ).rejects.toThrow("capture has not recorded that version yet");

    busyOutsideCapture!.flushes = 0;
    settleRefusal = null;
    closeRefusal = null;
    const reopened = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
    expect(busyOutsideCapture).toBeNull();
    await reopened.close();
  } finally {
    editor.destroy();
  }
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

// A synced engine releases over unsettled text, so an edit made while the
// close reads the disk must keep the ordinary close and its failed save.
async function captureKeepingDrafts(): Promise<string[]> {
  const drafts: string[] = [];
  await capture.stop();
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    onError: onCaptureError,
    preserveUnsentState: async ({ doc }) => {
      drafts.push(documentMarkdown(Y.encodeStateAsUpdate(doc)));
      return "draft";
    },
    discardUnsentState: async () => undefined,
  });
  return drafts;
}

it("keeps a synced document's edit made while its close checks the deleted file", async () => {
  claimedLineage = true;
  const drafts = await captureKeepingDrafts();
  const states: string[] = [];
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
    onSaveState: (state) => states.push(state),
  });
  ydoc.markSessionReplicated(ydoc.activeSessionIds()[0]!);
  const editor = mirrorEditor(session);
  states.length = 0;
  await rm(join(root, PATH));
  settleRefusal = wireRefusal("conflict-stale-target");
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  lstatGate.held = { path: join(root, PATH), entered: checking.resolve, release: release.promise };
  const closing = session.close();
  await checking.promise;
  typeIntoBody(editor, "Typed during the close.");
  release.resolve();
  await expect(closing).rejects.toThrow(/released, but its pre-close settle failed/);
  expect(states).toEqual(["settling", "error"]);
  expect(methodCount(YDOC_METHOD.settle)).toBe(1);
  await vi.waitFor(() =>
    expect(drafts).toEqual([expect.stringContaining("Typed during the close.")]),
  );
  editor.destroy();
});

it("still throws when an ordinary settle failure fails the close", async () => {
  const states: string[] = [];
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
    onSaveState: (state) => states.push(state),
  });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Typed in dohc.");
  await session.settleNow();
  states.length = 0;
  captureErrors.length = 0;

  settleRefusal = wireRefusal("persist-failed", "INTERNAL");
  await expect(session.settleNow()).rejects.toThrow("persist-failed");
  states.length = 0;
  captureErrors.length = 0;
  await expect(session.close()).rejects.toThrow(/released, but its pre-close settle failed/);

  expect(states.at(-1)).toBe("error");
  expect(captureErrors).toContain(`ydoc settle of ${PATH}`);
});

// The transient lock gets its own state: the engine keeps the write
// durably pending and the provider retries by itself, so "error"'s advice
// (try another edit) would be noise and "saved" a lie about the disk. The
// surface needs to know which one it is showing.
it("reports file-locked, not error, for a lock refusal", async () => {
  const states: string[] = [];
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
    onSaveState: (state) => states.push(state),
  });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Typed in dohc.");
  await session.settleNow();
  states.length = 0;
  captureErrors.length = 0;

  settleRefusal = wireRefusal("file-locked", "OVERLOADED");
  await expect(session.settleNow()).rejects.toThrow("file-locked");

  expect(states).toContain("file-locked");
  expect(states).not.toContain("error");
  expect(captureErrors).toContain(`ydoc settle of ${PATH}`);
  settleRefusal = null;
  await session.close({ settle: false });
});

async function expectBusyBudgetFailure(
  operation: () => Promise<unknown>,
  message: string | RegExp = "engine-store-busy",
) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setTimerTickMode("nextTimerAsync");
  try {
    const startedAt = Date.now();
    await expect(operation()).rejects.toThrow(message);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(10_000);
  } finally {
    vi.useRealTimers();
  }
}

// The other busy thing needs the other answer. A busy engine database
// is dohc's own writers meeting inside SQLite: nothing of the user's is held,
// nobody can act, and the provider retries by itself. So the surface stays
// quiet and keeps saying what is true — dohc is still saving. `file-locked`
// copy would name a program that does not exist, and "Couldn't save" would
// report a failure that has not happened.
it("stays on settling for a busy engine store, because the retry is coming", async () => {
  const states: string[] = [];
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
    onSaveState: (state) => states.push(state),
  });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Typed in dohc.");
  await session.settleNow();
  states.length = 0;
  captureErrors.length = 0;

  settleRefusal = wireRefusal("engine-store-busy", "OVERLOADED");
  await expectBusyBudgetFailure(() => session.settleNow());

  expect(states.at(-1)).toBe("settling");
  expect(states).not.toContain("error");
  expect(states).not.toContain("file-locked");
  expect(captureErrors).toContain(`ydoc settle of ${PATH}`);
  settleRefusal = null;
  await session.close({ settle: false });
});

it("keeps the close loud when the file still holds this document's bytes", async () => {
  const states: string[] = [];
  const onChangedOutside = vi.fn();
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
    onChangedOutside,
    onSaveState: (state) => states.push(state),
  });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Typed in dohc.");
  await session.settleNow();
  states.length = 0;
  captureErrors.length = 0;

  typeIntoBody(editor, "More typing in dohc.");
  settleRefusal = wireRefusal("conflict-stale-target");
  await expect(session.settleNow()).rejects.toThrow("conflict-stale-target");
  expect(states.at(-1)).toBe("error");
  expect(onChangedOutside).not.toHaveBeenCalled();
  states.length = 0;
  captureErrors.length = 0;
  await expect(session.close()).rejects.toThrow(/released, but its pre-close settle failed/);

  expect(states).toEqual(["settling", "error"]);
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

it("duplicates the latest queued edit from a settled new page", async () => {
  await capture.stop();
  const entered = deferred();
  const release = deferred();
  let holdJournal = false;
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    onError: onCaptureError,
    openRustYDocProviderSession: async (options) => {
      const provider = await openEngineYdocProviderSession(options);
      const apply = provider.applyLocalUpdate.bind(provider);
      provider.applyLocalUpdate = async (update, applyOptions) => {
        if (holdJournal) {
          entered.resolve();
          await release.promise;
        }
        await apply(update, applyOptions);
      };
      return provider;
    },
  });
  const path = "Reading notes.md";
  const destination = "Reading notes copy.md";
  await writeFile(join(root, path), "", "utf8");
  const session = await capture.openYDocSession({
    path,
    contentKind: "richdoc",
    onRemoteUpdate: () => undefined,
  });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "hello");
  await session.settleNow();
  holdJournal = true;
  typeIntoBody(editor, "world");
  await entered.promise;
  const checksBefore = methodCount(VERSIONED_METHOD.textCheckMove);
  const duplicate = capture.changePathsAs(
    [path],
    {
      operation: "duplicate",
      operationId: "dohc-operation:22222222-2222-4222-8222-222222222222",
      author: { kind: "human", humanId: "person" },
    },
    async (held) => {
      await held.recordDisk(path, [path]);
      await copyFile(join(root, path), join(root, destination));
    },
    () => [],
  );
  try {
    await expect
      .poll(() => methodCount(VERSIONED_METHOD.textCheckMove))
      .toBeGreaterThan(checksBefore);
    // Drain the duplicate preflight's microtasks before releasing the journal.
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    release.resolve();
  }
  await duplicate;
  expect(await readFile(join(root, destination), "utf8")).toContain("world");
  expect(captureErrors).toEqual([]);
  editor.destroy();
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

// A crash between an edit and its settle leaves the edit only in the lineage,
// which `evict` stands in for here: it ends the session and writes nothing.
// `settle` first models a document whose edit reached the file before it
// closed.
async function retainLineage(
  edit: string | null,
  options: { path?: string; settle?: boolean } = {},
): Promise<void> {
  const previous = await openEngineYdocProviderSession({
    transport: ydoc,
    workspace: WORKSPACE_ID,
    versionId: "main",
    path: options.path ?? PATH,
    contentKind: "richdoc",
    onRemoteUpdate: () => undefined,
    scheduleSettle: () => () => undefined,
  });
  const editor = new Y.Doc();
  Y.applyUpdate(editor, previous.initialUpdate);
  const before = Y.encodeStateVector(editor);
  if (edit !== null) {
    typeIntoBody(editor, edit);
    await previous.applyLocalUpdate(Y.encodeStateAsUpdate(editor, before));
  }
  if (options.settle) await previous.settleNow();
  await previous.evict();
  editor.destroy();
}

it("reports a likely secret token in the settled file, and none once it goes", async () => {
  const secrets: Array<string | null | undefined> = [];
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
    onSaveState: (state, _token, event, _capacity, _cause, _failure, secret) => {
      if (state === "saved" && event === "outcome") secrets.push(secret);
    },
  });
  const editor = mirrorEditor(session);
  const token = `xoxp-${"a".repeat(30)}`;
  typeIntoBody(editor, `Slack ${token}`);
  await session.settleNow();
  expect(await readFile(join(root, PATH), "utf8")).toContain(token);
  expect(secrets).toEqual(["xoxp-"]);

  editor.getText("sequence").delete(0, editor.getText("sequence").length);
  typeIntoBody(editor, "Moved to .env.");
  await session.settleNow();
  expect(secrets).toEqual(["xoxp-", null]);
  editor.destroy();
  await session.close();
});

it("finds a likely secret token split across two reads of the settled file", async () => {
  const secrets: Array<string | null | undefined> = [];
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
    onSaveState: (state, _token, event, _capacity, _cause, _failure, secret) => {
      if (state === "saved" && event === "outcome") secrets.push(secret);
    },
  });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Marker.");
  await session.settleNow();
  const next = (await readFile(join(root, PATH), "utf8")).indexOf("Marker.") + "Marker.".length + 2;
  const filler = `${"w".repeat(65_536 - next - 11)} `;
  const token = `ghp_${"a".repeat(30)}`;
  typeIntoBody(editor, `${filler}${token}`);
  await session.settleNow();
  const saved = await readFile(join(root, PATH), "utf8");
  expect(saved.indexOf(token)).toBe(65_526);
  expect(secrets).toEqual([null, "ghp_"]);
  editor.destroy();
  await session.close();
});

async function openRecordingStates(path = PATH) {
  const states: string[] = [];
  const saveSeq = createEngineYDocSaveSeqState();
  const events: Array<{ state: string; token: number; event: string }> = [];
  let reportSaved!: () => void;
  const saved = new Promise<void>((resolve) => {
    reportSaved = resolve;
  });
  const opened = await capture.openYDocSession({
    path,
    onRemoteUpdate: () => undefined,
    onSaveState: (state, token, event) => {
      states.push(state);
      events.push({ state, token, event });
      if (event === "start") noteSettleStart(saveSeq, token);
      else if (event === "outcome") noteSettleOutcome(saveSeq, token);
      if (state === "saved") reportSaved();
    },
  });
  return { opened, states, saved, saveSeq, events };
}

// A release that writes nothing, queued behind anything the open armed on the
// same session: a settle the open requested runs before it, so a count taken
// after it has seen that settle.
async function releaseWithoutSettling(
  session: Awaited<ReturnType<typeof capture.openYDocSession>>,
): Promise<void> {
  await session.close({ settle: false, settleOnRefusal: false }).catch(() => undefined);
}

it("writes nothing and reports the error when a retained document reopens over an outside edit", async () => {
  await retainLineage("Retained human edit.");
  await writeFile(join(root, PATH), "Outside edit.\n");
  const settlesBeforeOpen = methodCount("ydoc.settle");
  const { opened, states } = await openRecordingStates();
  expect(states).toEqual(["error"]);
  expect(opened.doc.getText("sequence").toString()).toContain("Retained human edit.");
  await releaseWithoutSettling(opened);
  expect(methodCount("ydoc.settle")).toBe(settlesBeforeOpen);
  expect(await readFile(join(root, PATH), "utf8")).toBe("Outside edit.\n");
});

it("writes a retained edit when its document reopens, and says Saving… before the open returns", async () => {
  await retainLineage("Typed before the crash.");
  expect(await readFile(join(root, PATH), "utf8")).toBe(INITIAL_MARKDOWN);
  const { states, saved, saveSeq, events } = await openRecordingStates();
  // Reported on the open's own task, so main queues it ahead of the open's
  // answer and the editor never shows Saved first.
  expect(states[0]).toBe("settling");
  expect(states).not.toContain("saved");
  await saved;
  expect(events).toEqual([
    { state: "settling", token: 0, event: "status" },
    { state: "settling", token: 1, event: "start" },
    { state: "saved", token: 1, event: "outcome" },
  ]);
  expect([...saveSeq.inFlight.keys()]).toEqual([]);
  expect(states.filter((state) => state !== "settling")).toEqual(["saved"]);
  expect(await readFile(join(root, PATH), "utf8")).toContain("Typed before the crash.");
});

// Only the open is under test here. Startup capture reaching the empty file
// first, and folding it over the draft, is a separate capture-fold loss;
// nothing below covers it.
describe("a crash-kept draft of a file capture never recorded", () => {
  const DRAFT = "notes/draft.md";
  beforeEach(async () => {
    ydoc.seedFile({
      workspace: WORKSPACE_ID,
      versionId: "main",
      path: DRAFT,
      content: "",
      contentKind: "richdoc",
      head: "absent",
    });
    await writeFile(join(root, DRAFT), "");
    await retainLineage("Typed into the new file.", { path: DRAFT });
  });

  it("says the draft is unsaved when its file is gone, and does not recreate it", async () => {
    await rm(join(root, DRAFT));
    const settlesBeforeOpen = methodCount("ydoc.settle");
    const { opened, states } = await openRecordingStates(DRAFT);
    expect(opened.doc.getText("sequence").toString()).toContain("Typed into the new file.");
    await releaseWithoutSettling(opened);
    expect(states).toEqual(["error"]);
    expect(methodCount("ydoc.settle")).toBe(settlesBeforeOpen);
    await expect(readFile(join(root, DRAFT), "utf8")).rejects.toThrow();
  });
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

it("retries a lost keyed acknowledgement with the original record and no second admission", async () => {
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate: () => undefined,
  });
  const opensBefore = methodCount(YDOC_METHOD.open);
  loseNextRecordAnswer = true;
  loseNextResync = true;
  await keyedWrite(session, "Recorded once.");

  expect(methodCount(YDOC_METHOD.open)).toBe(opensBefore + 1);
  const keyed = requests.filter(
    (request) =>
      request.method === YDOC_METHOD.recordUpdate && request.idempotencyKey === "claim/1/0",
  );
  expect(keyed).toHaveLength(2);
  expect(keyed[1]?.params).toMatchObject({
    ...(keyed[0]?.params as Record<string, JsonValue>),
    sessionId: expect.any(String),
  });
  expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toContain("Recorded once.");
  await session.settleNow();
  expect(await readFile(join(root, PATH), "utf8")).toContain("Recorded once.");
  await session.close({ settle: false });
});

it("drops a definitively refused caller-confirmed original so later typing can settle", async () => {
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  nextRecordRefusal = wireRefusal("attribution depth exceeds the supported chain bound");
  await expect(keyedWrite(session, "Refused write.")).rejects.toThrow(
    "attribution depth exceeds the supported chain bound",
  );
  expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).not.toContain("Refused write.");
  expect(requests.filter((request) => request.idempotencyKey === "claim/1/0")).toHaveLength(1);

  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Later typing.");
  await session.settleNow();
  const content = await readFile(join(root, PATH), "utf8");
  expect(content).toContain("Later typing.");
  expect(content).not.toContain("Refused write.");
  await session.close({ settle: false });
  editor.destroy();
});

it("tells an agent the busy engine kept nothing of its write, and never sends it again", async () => {
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  busyRecordAttempts = 2;
  await expect(keyedWrite(session, "Busy write.")).rejects.toThrow(
    `The engine did not record this write to ${PATH}, and nothing of it was kept. Retry with the same request.`,
  );
  expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).not.toContain("Busy write.");

  await keyedWrite(session, "Busy write.", "claim/1/1");
  await session.settleNow();
  await session.close({ settle: false });
  const sent = requests.filter(
    (request) =>
      request.method === YDOC_METHOD.recordUpdate && request.idempotencyKey === "claim/1/0",
  );
  expect(sent).toHaveLength(2);
  expect((await readFile(join(root, PATH), "utf8")).split("Busy write.")).toHaveLength(2);
  expect(journalMarkdown().split("Busy write.")).toHaveLength(2);
});

it.each([
  { retirement: "succeeds", answer: "nothing of it was kept" },
  { retirement: "fails", answer: "may have been recorded" },
] as const)(
  "answers an agent's dropped busy write once retiring the checkpoint holding it $retirement",
  async ({ retirement, answer }) => {
    await capture.stop();
    const checkpointKeys: string[][] = [];
    const retiring = deferred();
    const retire = vi.fn(async () => {
      await retiring.promise;
      if (retirement === "fails") throw new Error("checkpoint retirement refused");
    });
    capture = createWorkspaceEngineCapture({
      workspaceId: WORKSPACE_ID,
      rootPath: root,
      attachmentId: ATTACHMENT_ID,
      rustEngineSessions: sessions,
      openRustYDocProviderSession: async (options) => ({
        ...(await openEngineYdocProviderSession(options)),
        objectId: "checkpoint-object",
        versionId: "main",
      }),
      writeTypingCheckpoint: async (checkpoint) => {
        checkpointKeys.push(checkpoint.updates.map((update) => update.requestId));
      },
      retireTypingCheckpoint: retire,
      onError: onCaptureError,
    });
    const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate() {} });
    busyRecordAttempts = 3;
    loseNextResync = true;
    let answered = false;
    const write = keyedWrite(session, "Dropped agent write.").finally(() => {
      answered = true;
    });
    void write.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(checkpointKeys.flat()).toContain("claim/1/0"));
      await vi.waitFor(() => expect(retire).toHaveBeenCalled());
      expect(answered).toBe(false);
      retiring.resolve();
      await expect(write).rejects.toThrow(answer);
      expect(busyRecordAttempts).toBe(0);
    } finally {
      retiring.resolve();
      await session.close({ settle: false });
    }
  },
);

it("retires a busy refusal's typing checkpoint once the engine records the resent typing", async () => {
  await capture.stop();
  const written: string[] = [];
  const retire = vi.fn(async (_checkpoint: { text: string }) => undefined);
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: async (options) => ({
      ...(await openEngineYdocProviderSession(options)),
      objectId: "checkpoint-object",
      versionId: "main",
    }),
    writeTypingCheckpoint: async (checkpoint) => {
      written.push(checkpoint.text);
    },
    retireTypingCheckpoint: retire,
    onError: onCaptureError,
  });
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate() {} });
  const editor = mirrorEditor(session);
  busyRecordAttempts = 2;
  try {
    typeIntoBody(editor, "Busy typing kept on disk.");
    await vi.waitFor(() => expect(written.at(-1)).toContain("Busy typing kept on disk."));
    await session.settleNow();
    expect(busyRecordAttempts).toBe(0);
    await vi.waitFor(() => expect(retire).toHaveBeenCalledOnce());
    expect(retire.mock.calls[0]![0].text).toBe(written.at(-1));
    expect(captureErrors).toEqual([]);
  } finally {
    await session.close({ settle: false });
    editor.destroy();
  }
});

it.each(["quit"] as readonly ("quit" | "renderer retirement")[])(
  "%s releases a refused settle without pruning the durable typing",
  async (mode) => {
    const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
    const editor = mirrorEditor(session);
    typeIntoBody(editor, "Typing that must survive quit.");
    const outside = "# Outside\n\nAnother app wrote this.\n";
    await writeFile(join(root, PATH), outside);
    settleRefusal = wireRefusal("conflict-stale-target");
    closeRefusal = wireRefusal("ydoc-unsettled-close");
    await expect(session.settleNow()).rejects.toThrow("conflict-stale-target");
    const closeEntered = Promise.withResolvers<void>();
    const finishClose = Promise.withResolvers<void>();
    beforeClose = async () => {
      closeEntered.resolve();
      await finishClose.promise;
    };
    const closing = session.close(mode === "quit" ? { shuttingDown: true } : undefined);
    await closeEntered.promise;
    capture.beginShutdown();
    sessions.beginShutdown();
    finishClose.resolve();
    try {
      await expect(closing).resolves.toBeUndefined();
      expect(methodCount(YDOC_METHOD.evict)).toBe(1);
      expect(daemon.leases.size).toBe(0);
      await expect(capture.settleAndCloseAllLiveSessions()).resolves.toBeUndefined();
      expect(await readFile(join(root, PATH), "utf8")).toBe(outside);
      settleRefusal = null;
      closeRefusal = null;
      const reopened = await openEngineYdocProviderSession({
        transport: ydoc,
        workspace: WORKSPACE_ID,
        versionId: "main",
        path: PATH,
        contentKind: "richdoc",
        onRemoteUpdate: () => undefined,
      });
      const recovered = new Y.Doc();
      try {
        Y.applyUpdate(recovered, reopened.initialUpdate);
        expect(documentMarkdown(Y.encodeStateAsUpdate(recovered))).toContain(
          "Typing that must survive quit.",
        );
      } finally {
        recovered.destroy();
        await reopened.close();
      }
    } finally {
      editor.destroy();
    }
  },
);

it("retries only eviction after a transient quit release failure", async () => {
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate: () => undefined });
  const editor = mirrorEditor(session);
  typeIntoBody(editor, "Typing that must survive a failed eviction.");
  await writeFile(join(root, PATH), "Outside bytes.");
  settleRefusal = wireRefusal("conflict-stale-target");
  closeRefusal = wireRefusal("ydoc-unsettled-close");
  const send = ydoc.sendRequest.bind(ydoc);
  let blockEvict = true;
  vi.spyOn(ydoc, "sendRequest").mockImplementation(async (request) => {
    if (blockEvict && request.method === YDOC_METHOD.evict)
      throw wireRefusal("engine-store-busy", "OVERLOADED");
    return send(request);
  });
  await expect(session.settleNow()).rejects.toThrow("conflict-stale-target");
  capture.beginShutdown();
  sessions.beginShutdown();
  try {
    await expect(session.close({ shuttingDown: true })).rejects.toThrow("ydoc-unsettled-close");
    expect(captureErrors).toContain(`ydoc evict of ${PATH}`);
    expect(methodCount(YDOC_METHOD.evict)).toBe(1);
    expect(daemon.leases.size).toBe(1);
    blockEvict = false;
    const closes = methodCount(YDOC_METHOD.close);
    await expect(capture.settleAndCloseAllLiveSessions()).resolves.toBeUndefined();
    expect(methodCount(YDOC_METHOD.close)).toBe(closes);
    expect(methodCount(YDOC_METHOD.evict)).toBe(2);
    expect(daemon.leases.size).toBe(0);
    expect(await readFile(join(root, PATH), "utf8")).toBe("Outside bytes.");
  } finally {
    editor.destroy();
  }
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

it.each([false, true])(
  "hands refused renderer typing to the renderer as the replaced history (lost resync answer: %s)",
  async (lostResync) => {
    claimedLineage = true;
    type Replacement = Parameters<Parameters<EngineYDocTransport["onLineageReplacement"]>[0]>[0];
    let deliverReplacement: ((input: Replacement) => void | Promise<void>) | null = null;
    const announced: Replacement[] = [];
    const sender = {
      id: 1,
      isDestroyed: () => false,
      once() {
        return this;
      },
      send: (channel: string, payload: unknown) => {
        if (channel !== CHANNELS.engineYDocLineageReplacement) return;
        announced.push(payload as Replacement);
        queueMicrotask(() => void deliverReplacement?.(payload as Replacement));
      },
    };
    const workspace = { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: ATTACHMENT_ID };
    let provider!: Awaited<ReturnType<typeof capture.openYDocSession>>;
    const ipc = createEngineYDocSessionIpc({
      localPersonId: () => "person-local",
      sessionFor: () => ({
        workspaceId: WORKSPACE_ID,
        attachmentId: ATTACHMENT_ID,
        generation: 1,
        isCurrent: () => true,
      }),
      authorities: { isCurrentAttachment: () => true },
      acquireWorkspace: () => ({ workspace, assertCurrent() {}, release() {} }),
      captureFor: () => ({
        openYDocSession: async (input) => (provider = await capture.openYDocSession(input)),
      }),
      ensureCaptureFor: async () => undefined,
      isSharedView: () => false,
      resolveDocumentPath: async (_workspace, path) => path,
      onError() {},
    });
    let seq = 0;
    const transport: EngineYDocTransport = {
      open: () => ipc.open(sender, { workspaceId: WORKSPACE_ID, sessionId: "editor", path: PATH }),
      stageLocalUpdate: () => ++seq,
      async applyLocalUpdate(update, staged, lineageGeneration, requestId) {
        const result = ipc.applyUpdate(sender, {
          sessionId: "editor",
          update,
          seq: staged,
          lineageGeneration,
          requestId,
        });
        if (!result.accepted) throw new EngineYDocDeliveryRefusedError(result.reason);
      },
      onRemoteUpdate: () => () => undefined,
      onLineageReplacement(listener) {
        deliverReplacement = listener;
        return () => {
          deliverReplacement = null;
        };
      },
      async acknowledgeLineageReplacement(lineageGeneration) {
        const result = ipc.acknowledgeLineageReplacement(sender, {
          sessionId: "editor",
          lineageGeneration,
        });
        if (!result.accepted) throw new EngineYDocDeliveryRefusedError(result.reason);
        return result.updates;
      },
      close: async () => {
        await ipc.close(sender, { sessionId: "editor" });
      },
    };
    const setAside: string[] = [];
    const installed = Promise.withResolvers<Y.Doc>();
    const binding = await bindEngineYDoc(transport, undefined, {
      onDocumentReplacing: (retired) => {
        setAside.push(documentMarkdown(Y.encodeStateAsUpdate(retired)));
      },
    });
    binding.onDocumentReplaced((doc) => installed.resolve(doc));
    const losingDoc = binding.doc!;
    typeIntoBody(losingDoc, "Typed before the restore.");
    await binding.flushPendingLocalUpdates();
    await provider.settleNow();

    servedClaim = "restored-claim";
    resyncCount = 0;
    // The first resync after the restore is the record's own recovery, which
    // finds the new claim. The second carries the replacement and its recovered
    // paths.
    if (lostResync) lostResyncs = new Set([2]);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    beforeRecordUpdate = async () => {
      entered.resolve();
      await release.promise;
    };
    typeIntoBody(losingDoc, "Typed against the old history.");
    await entered.promise;
    typeIntoBody(losingDoc, "Typed during the refusal.");
    await binding.flushPendingLocalUpdates();
    release.resolve();
    if (lostResync) await provider.settleNow().catch(() => undefined);
    const winner = await installed.promise;

    expect(binding.doc).toBe(winner);
    expect(announced.map((replacement) => replacement.recoveredPaths)).toEqual([[]]);
    const winnerText = documentMarkdown(Y.encodeStateAsUpdate(winner));
    expect(winnerText).toContain("Typed before the restore.");
    for (const refused of [
      "Written against the old history.",
      "Typed against the old history.",
      "Typed during the refusal.",
    ]) {
      expect(winnerText).not.toContain(refused);
      expect(journalMarkdown()).not.toContain(refused);
    }
    expect(setAside).toHaveLength(1);
    expect(setAside[0]).toContain("Typed against the old history.");
    expect(setAside[0]).toContain("Typed during the refusal.");
    expect(
      captureErrors.filter(
        (context) => context.startsWith("Y.Doc local update") || context.startsWith("Y.Doc rebind"),
      ),
    ).toEqual([]);

    typeIntoBody(winner, "Typed on the restored history.");
    await binding.flushPendingLocalUpdates();
    await provider.settleNow();
    expect(journalMarkdown()).toContain("Typed on the restored history.");
    expect(await readFile(join(root, PATH), "utf8")).toContain("Typed on the restored history.");
    await binding.destroy();
    await ipc.shutdown();
  },
);

it("quit eviction waits for the active typing checkpoint writer and its queued retirement", async () => {
  await capture.stop();
  const writing = Promise.withResolvers<void>();
  const finishWrite = Promise.withResolvers<void>();
  const retiring = Promise.withResolvers<void>();
  const finishRetirement = Promise.withResolvers<void>();
  let notifyDeath!: (error: unknown) => void;
  const writeCheckpoint = vi.fn(async () => {
    writing.resolve();
    await finishWrite.promise;
  });
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: async (options) => {
      notifyDeath = options.onSessionError!;
      return {
        ...(await openEngineYdocProviderSession(options)),
        objectId: "checkpoint-object",
        versionId: "main",
      };
    },
    writeTypingCheckpoint: writeCheckpoint,
    retireTypingCheckpoint: async () => {
      retiring.resolve();
      await finishRetirement.promise;
    },
    onError: onCaptureError,
  });
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate() {} });
  const editor = mirrorEditor(session);
  const recording = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  beforeRecordUpdate = async () => {
    recording.resolve();
    await acknowledge.promise;
  };
  typeIntoBody(editor, "Checkpoint typing acknowledged before quit.");
  await recording.promise;
  notifyDeath(transportLost());
  await writing.promise;
  acknowledge.resolve();
  await session.settleNow();
  const acknowledged = ydoc.recordedUpdates.length;
  expect(acknowledged).toBeGreaterThan(0);
  closeRefusal = wireRefusal("ydoc-unsettled-close");
  capture.beginShutdown();
  sessions.beginShutdown();
  let completed = false;
  const closing = session.close({ shuttingDown: true }).then(() => {
    completed = true;
  });
  try {
    await expect.poll(() => methodCount(YDOC_METHOD.evict)).toBe(1);
    // The event-loop turn drains the close continuations while disk stays gated.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(completed).toBe(false);
    finishWrite.resolve();
    await retiring.promise;
    expect(completed).toBe(false);
    finishRetirement.resolve();
    await closing;
    expect(ydoc.recordedUpdates).toHaveLength(acknowledged);
    await flushTypingCheckpoints(WORKSPACE_ID);
  } finally {
    acknowledge.resolve();
    finishWrite.resolve();
    finishRetirement.resolve();
    await closing;
    editor.destroy();
  }
});

it("a later quit caller journals missing typing after transient resend refusals", async () => {
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate() {} });
  const editor = mirrorEditor(session);
  const recorded = ydoc.recordedUpdates.length;
  busyRecordAttempts = 100;
  typeIntoBody(editor, "Only main holds this typing until quit retries.");
  await session.applyDecidedLocalUpdate(() => null);
  expect(ydoc.recordedUpdates).toHaveLength(recorded);
  capture.beginShutdown();
  sessions.beginShutdown();
  try {
    await expectBusyBudgetFailure(() => session.close({ shuttingDown: true }));
    expect(ydoc.recordedUpdates).toHaveLength(recorded);
    expect(methodCount(YDOC_METHOD.evict)).toBe(0);
    expect(daemon.leases.size).toBe(1);
    busyRecordAttempts = 0;
    const closes = methodCount(YDOC_METHOD.close);
    const settles = methodCount(YDOC_METHOD.settle);
    await expect(capture.settleAndCloseAllLiveSessions()).resolves.toBeUndefined();
    expect(methodCount(YDOC_METHOD.close)).toBe(closes);
    expect(methodCount(YDOC_METHOD.settle)).toBe(settles);
    expect(methodCount(YDOC_METHOD.evict)).toBe(1);
    expect(daemon.leases.size).toBe(0);
    const reopened = await openEngineYdocProviderSession({
      transport: ydoc,
      workspace: WORKSPACE_ID,
      versionId: "main",
      path: PATH,
      contentKind: "richdoc",
      onRemoteUpdate() {},
    });
    expect(documentMarkdown(reopened.initialUpdate)).toContain(
      "Only main holds this typing until quit retries.",
    );
    await reopened.close();
  } finally {
    busyRecordAttempts = 0;
    editor.destroy();
  }
});

it("successful eviction stays closed when checkpoint retirement fails", async () => {
  await capture.stop();
  const writing = Promise.withResolvers<void>();
  const finishWrite = Promise.withResolvers<void>();
  let notifyDeath!: (error: unknown) => void;
  let failRetirement = true;
  const retire = vi.fn(async () => {
    if (failRetirement) throw new Error("checkpoint disk failure");
  });
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: async (options) => {
      notifyDeath = options.onSessionError!;
      return {
        ...(await openEngineYdocProviderSession(options)),
        objectId: "checkpoint-object",
        versionId: "main",
      };
    },
    writeTypingCheckpoint: async () => {
      writing.resolve();
      await finishWrite.promise;
    },
    retireTypingCheckpoint: retire,
    onError: onCaptureError,
  });
  const session = await capture.openYDocSession({ path: PATH, onRemoteUpdate() {} });
  const editor = mirrorEditor(session);
  const recording = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  beforeRecordUpdate = async () => {
    recording.resolve();
    await acknowledge.promise;
  };
  typeIntoBody(editor, "Typing durable before checkpoint retirement fails.");
  await recording.promise;
  notifyDeath(transportLost());
  await writing.promise;
  acknowledge.resolve();
  await session.settleNow();
  const leasesBeforeClose = daemon.leases.size;
  closeRefusal = wireRefusal("ydoc-unsettled-close");
  capture.beginShutdown();
  sessions.beginShutdown();
  const closing = session.close({ shuttingDown: true });
  const closed = expect(closing).resolves.toBeUndefined();
  try {
    await expect.poll(() => methodCount(YDOC_METHOD.evict)).toBe(1);
    finishWrite.resolve();
    await closed;
    expect(daemon.leases.size).toBe(leasesBeforeClose - 1);
    expect(() => session.applyLocalUpdate(new Uint8Array())).toThrow("closed");
    expect(captureErrors).toContain("Typing checkpoint");
    expect(captureErrors).not.toContain(`ydoc evict of ${PATH}`);
    await expect(capture.settleAndCloseAllLiveSessions()).resolves.toBeUndefined();
    const attempts = retire.mock.calls.length;
    failRetirement = false;
    await flushTypingCheckpoints(WORKSPACE_ID);
    expect(retire.mock.calls.length).toBeGreaterThan(attempts);
  } finally {
    acknowledge.resolve();
    finishWrite.resolve();
    failRetirement = false;
    await closing.catch(() => undefined);
    await flushTypingCheckpoints(WORKSPACE_ID);
    editor.destroy();
  }
});

it("pauses an open editor behind the typing it already handed over, then shows the note", async () => {
  await capture.stop();
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    // The engine no longer edits the note live once it leaves.
    openRustYDocProviderSession: async (options) => ({
      ...(await openEngineYdocProviderSession(options)),
      ownerBound: false,
    }),
    onError: onCaptureError,
  });
  const replaced = deferred();
  const replacements = vi.fn(replaced.resolve);
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate() {},
    onLineageReplaced: replacements,
  });
  const editor = mirrorEditor(session);
  try {
    typeIntoBody(editor, "Typed before the pause.");
    const recordedAtPause: string[] = [];
    await expect(
      session.leaveLiveEditing!(async () => {
        recordedAtPause.push(journalMarkdown());
        return "paused";
      }),
    ).resolves.toBe("paused");
    expect(recordedAtPause[0]).toContain("Typed before the pause.");
    await replaced.promise;
    expect(replacements).toHaveBeenCalledOnce();
    expect(documentMarkdown(Y.encodeStateAsUpdate(session.doc))).toContain(
      "Typed before the pause.",
    );
    expect(captureErrors).toEqual([]);
  } finally {
    await session.close({ settle: false });
    editor.destroy();
  }
});

it("hands typing that reached it during the pause to late, with what it builds on", async () => {
  await capture.stop();
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: async (options) => ({
      ...(await openEngineYdocProviderSession(options)),
      ownerBound: false,
    }),
    onError: onCaptureError,
  });
  const replacements = vi.fn();
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate() {},
    onLineageReplaced: replacements,
  });
  const editor = mirrorEditor(session);
  try {
    typeIntoBody(editor, "Typed before the pause.");
    const late: Uint8Array[] = [];
    // The engine's state takes a moment to arrive, and the owner types on until it does.
    let typedAfterPause = false;
    beforeResync = async () => {
      typedAfterPause = true;
      typeIntoBody(editor, " Typed before the note came back.");
    };
    await session.leaveLiveEditing!(
      async () => {
        typeIntoBody(editor, " Typed during the pause.");
      },
      (edits) => late.push(edits),
    );
    expect(typedAfterPause).toBe(true);
    expect(replacements).toHaveBeenCalledOnce();
    expect(late).toHaveLength(1);
    const copy = documentMarkdown(late[0]!);
    expect(copy).toContain("Typed before the pause.");
    expect(copy).toContain("Typed during the pause.");
    expect(copy).toContain("Typed before the note came back.");
    expect(journalMarkdown()).not.toContain("Typed during the pause.");
  } finally {
    await session.close({ settle: false });
    editor.destroy();
  }
});

it("hands typing during the pause to late when live editing ended but the answer failed", async () => {
  await capture.stop();
  capture = createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: async (options) => ({
      ...(await openEngineYdocProviderSession(options)),
      ownerBound: false,
    }),
    onError: onCaptureError,
  });
  const replacements = vi.fn();
  const session = await capture.openYDocSession({
    path: PATH,
    onRemoteUpdate() {},
    onLineageReplaced: replacements,
  });
  const editor = mirrorEditor(session);
  try {
    const late: Uint8Array[] = [];
    const lost = new Error("The answer was lost.");
    await expect(
      session.leaveLiveEditing!(
        async () => {
          typeIntoBody(editor, " Typed during the pause.");
          throw lost;
        },
        (edits) => late.push(edits),
      ),
    ).rejects.toBe(lost);
    expect(replacements).toHaveBeenCalledOnce();
    expect(late).toHaveLength(1);
    expect(documentMarkdown(late[0]!)).toContain("Typed during the pause.");
  } finally {
    await session.close({ settle: false });
    editor.destroy();
  }
});
