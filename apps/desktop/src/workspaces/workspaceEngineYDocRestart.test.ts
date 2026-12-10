import {
  flushTypingCheckpointsSync,
  writeTypingCheckpointSync,
  flushTypingCheckpoints,
  readTypingCheckpoints,
  writeTypingCheckpoint,
} from "./outageTypingRecovery";
import * as Y from "yjs";
import { insertElementRevision } from "@dohc/excalidraw-scene";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  DaemonRefusalError,
  type EngineYdocProviderSession,
  type EngineYdocProviderSessionOptions,
  YdocReleasedWithSettleFailureError,
  type EngineTransport,
  type JsonValue,
  type Request,
  type Response,
} from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import {
  EngineDaemonUnavailableError,
  EngineWorkspaceSessions,
  type EngineDaemonClient,
} from "@dohc/workspace-engine-client/daemon";
import {
  createWorkspaceEngineCapture as createAttachedWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
  type WorkspaceEngineCaptureOptions,
} from "./workspaceEngineCapture";
import { createTestScratch } from "./testTemp";
import { daemonCaptureLifecycleAnswer } from "../testing/liveEngineSessions";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});

// The close-retry ladders run at test speed: a rung is 20 ms and the cap
// 100 ms. A test that prices the production ladder passes its own
// `teardownRetryMs`.
const TEST_TEARDOWN_RETRY_MS = { initial: 20, cap: 100 };

// The capture exposes no retry hook, so a test that asserts a retry did NOT
// fire waits past every rung the ladder could have scheduled (initial, then
// doubling to the cap: 20 + 40 + 80 + 100 ms) and then some. This is the one
// place a fixed wait remains; it is a bound on the ladder, not a guess.
async function pastRetryRungs(): Promise<void> {
  const { initial, cap } = TEST_TEARDOWN_RETRY_MS;
  let total = 0;
  for (let rung = initial; rung < cap; rung *= 2) total += rung;
  await new Promise((resolve) => setTimeout(resolve, total + cap + 50));
}

function createWorkspaceEngineCapture(
  options: Omit<WorkspaceEngineCaptureOptions, "attachmentId">,
) {
  return createAttachedWorkspaceEngineCapture({
    teardownRetryMs: TEST_TEARDOWN_RETRY_MS,
    ...options,
    attachmentId: Symbol(`test-workspace-attachment:${options.workspaceId}`),
  });
}

async function reconnectFailureCapture(prefix: string) {
  const rootPath = await createTestScratch(prefix);
  const workspaceId = prefix.replace(/-+$/, "");
  const loopback = new VersionedLoopbackEngine();
  const state = {
    generation: 0,
    leaseActive: false,
    moveRefusalAt: null as "preflight" | "native" | null,
    adoptOnClose: false,
    moveRequests: [] as string[],
    ownedUnder: null as string | null,
    ownedPage: null as string | null,
    checkedFolders: [] as Array<{ path: string; folder: boolean }>,
    releaseCalls: [] as Array<{ generation: number; settle?: boolean }>,
    // Capture that never settles: "unsettled" runs healthy, "scanning" is a
    // replacement still on its first scan, "stopped" a driver that stopped.
    // "rescanning" settles, then reads a deliberate rescan's moment.
    captureAnswer: null as "unsettled" | "scanning" | "stopped" | "rescanning" | null,
  };
  const daemonClient: EngineDaemonClient & EngineTransport = {
    close: () => undefined,
    onEvent: () => () => undefined,
    async sendRequest(request: Request): Promise<Response> {
      if (request.method === "workspace.open") {
        return { id: request.id, result: { workspace: workspaceId } };
      }
      if (request.method === "workspace.close") {
        return { id: request.id, result: { closed: true } };
      }
      if (request.method === "versionedText.checkMove") {
        const params = request.params as {
          path: string;
          change?: "movePage" | "moveFolder" | "delete";
        };
        state.checkedFolders.push({ path: params.path, folder: params.change === "moveFolder" });
        if (
          params.change === "moveFolder" &&
          state.ownedUnder !== null &&
          state.ownedUnder.startsWith(`${params.path}/`)
        ) {
          state.moveRequests.push(request.method);
          throw new DaemonRefusalError(
            { code: "INVALID_PARAMS", message: "live-folder-page-owned", retry: "no" },
            new Error("daemon response"),
          );
        }
        if (
          params.change === "delete" &&
          state.ownedUnder !== null &&
          state.ownedUnder.startsWith(`${params.path}/`)
        ) {
          throw new DaemonRefusalError(
            { code: "INVALID_PARAMS", message: "live-folder-page-owned", retry: "no" },
            new Error("daemon response"),
          );
        }
        if (
          (params.change === "movePage" || params.change === "delete") &&
          params.path === state.ownedPage
        ) {
          state.moveRequests.push(request.method);
          throw new DaemonRefusalError(
            { code: "INVALID_PARAMS", message: "live-page-owned", retry: "no" },
            new Error("daemon response"),
          );
        }
      }
      if (
        request.method === "versionedText.checkMove" ||
        request.method === "versionedText.rename"
      ) {
        state.moveRequests.push(request.method);
        if (
          state.moveRefusalAt ===
          (request.method === "versionedText.checkMove" ? "preflight" : "native")
        ) {
          throw new DaemonRefusalError(
            { code: "INVALID_PARAMS", message: "live-document-binding-active", retry: "no" },
            new Error("daemon response"),
          );
        }
      }
      const answer = state.captureAnswer;
      const lifecycle = daemonCaptureLifecycleAnswer(request, () => ({
        deferredWrites: [],
        heldFiles: [],
        degraded: false,
        settled: answer === null || answer === "rescanning",
        running: answer === null || answer === "unsettled",
      }));
      if (
        lifecycle &&
        (answer === "scanning" || answer === "stopped") &&
        request.method === "watcher.status"
      ) {
        return {
          ...lifecycle,
          result: {
            ...(lifecycle.result as { [key: string]: JsonValue }),
            running: false,
            degraded: answer === "stopped",
            phase: "degraded",
          },
        };
      }
      if (lifecycle && answer === "rescanning" && request.method === "watcher.status") {
        return {
          ...lifecycle,
          result: { ...(lifecycle.result as { [key: string]: JsonValue }), running: false },
        };
      }
      if (lifecycle) return lifecycle;
      return await loopback.sendRequest(request);
    },
  };
  const sessions = new EngineWorkspaceSessions({
    currentClient: () => daemonClient,
  });
  // The daemon leases each path to one session.
  const leased = new Set<string>();
  const openProvider = async (
    options: EngineYdocProviderSessionOptions,
  ): Promise<EngineYdocProviderSession> => {
    if (leased.has(options.path)) throw new Error("ydoc-session-busy");
    leased.add(options.path);
    state.leaseActive = true;
    const openedGeneration = ++state.generation;
    const doc = new Y.Doc();
    return {
      doc,
      initialUpdate: Y.encodeStateAsUpdate(doc),
      contentKind: "plaintext",
      path: options.path,
      head: "present" as const,
      lineage: "existing" as const,
      unsettled: false,
      evict: async () => undefined,
      async applyLocalUpdate() {
        throw Object.assign(new Error("control frame encoding failed"), {
          code: "transport-error",
        });
      },
      async settleNow() {
        const markdown = doc.getText("plainText").toString();
        return {
          momentId: `moment-${openedGeneration}`,
          path: options.path,
          content: markdown,
          sha256: createHash("sha256").update(markdown).digest("hex"),
          materialized: true,
          projection: {
            contentKind: "plaintext",
            sourceStateVectorSha256: "a".repeat(64),
            destructive: false,
          },
        };
      },
      async close(closeOptions) {
        if (state.adoptOnClose) state.moveRefusalAt = "preflight";
        state.releaseCalls.push({
          generation: openedGeneration,
          ...(closeOptions?.settle !== undefined ? { settle: closeOptions.settle } : {}),
        });
        leased.delete(options.path);
        state.leaseActive = leased.size > 0;
      },
    };
  };
  const outcomes: boolean[] = [];
  const capture = createWorkspaceEngineCapture({
    workspaceId,
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: openProvider,
    onCaptureOutcome: (failure) => outcomes.push(failure === null),
    onError: () => undefined,
  });
  return { capture, outcomes, rootPath, state };
}

it("refuses deleting an owned page, or a folder that holds one, before anything closes", async () => {
  const { capture, state, rootPath } = await reconnectFailureCapture("dohc-owned-folder-delete-");
  await mkdir(join(rootPath, "notes"));
  await writeFile(join(rootPath, "notes/page.md"), "original");
  state.ownedUnder = "notes/page.md";
  state.ownedPage = "notes/page.md";
  await expect(capture.settleAndCloseLiveSessionsForPath("notes")).rejects.toMatchObject({
    name: "LiveFolderError",
    message: [
      `dohc cannot delete "notes" while a page in it has live editing on`,
      "In Live documents, stop live editing for every page in this folder, then delete the folder again.",
    ].join(String.fromCharCode(10)),
  });
  await expect(capture.settleAndCloseLiveSessionsForPath("notes/page.md")).rejects.toMatchObject({
    name: "LivePageOwnedError",
    message: [
      `dohc cannot delete "notes/page.md" while it has live editing on`,
      "In Live documents, stop live editing for this page, then delete it again.",
    ].join(String.fromCharCode(10)),
  });
  expect(await readFile(join(rootPath, "notes/page.md"), "utf8")).toBe("original");
  await capture.stop();
});

it("rebinds a live Y.Doc and replays renderer state after the daemon restarts", async () => {
  const rootPath = await createTestScratch("dohc-ydoc-restart-");
  const loopback = new VersionedLoopbackEngine();

  const client = (generation: number): EngineDaemonClient & EngineTransport => ({
    close: () => undefined,
    onEvent: () => () => undefined,
    async sendRequest(request: Request): Promise<Response> {
      if (request.method === "workspace.open") {
        return {
          id: request.id,
          result: { workspace: "ydoc-restart" },
        };
      }
      if (request.method === "workspace.close") {
        return { id: request.id, result: { closed: true } };
      }
      const lifecycle = daemonCaptureLifecycleAnswer(request);
      if (lifecycle) return lifecycle;
      return await loopback.sendRequest(request);
    },
  });
  const firstClient = client(1);
  const secondClient = client(2);
  const thirdClient = client(3);
  let currentClient = firstClient;
  let secondGenerationApplyCount = 0;
  const sessions = new EngineWorkspaceSessions(
    { currentClient: () => currentClient },
    { sleep: async () => undefined },
  );
  const openedDocs: Y.Doc[] = [];
  const seededDoc = new Y.Doc();
  seededDoc.getText("plainText").insert(0, "seed");
  const seedUpdate = Y.encodeStateAsUpdate(seededDoc);
  const durableDoc = new Y.Doc();
  Y.applyUpdate(durableDoc, seedUpdate);

  const openProvider = async (
    options: EngineYdocProviderSessionOptions,
  ): Promise<EngineYdocProviderSession> => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(durableDoc));
    openedDocs.push(doc);
    const generation =
      options.transport === firstClient ? 1 : options.transport === secondClient ? 2 : 3;
    return {
      doc,
      initialUpdate: Y.encodeStateAsUpdate(doc),
      contentKind: "plaintext",
      path: options.path,
      head: "present" as const,
      lineage: "existing" as const,
      unsettled: false,
      evict: async () => undefined,
      async applyLocalUpdate(update) {
        Y.applyUpdate(doc, update);
        Y.applyUpdate(durableDoc, update);
        if (generation === 2 && secondGenerationApplyCount++ === 0) {
          const beforeRemote = Y.encodeStateVector(doc);
          doc.getText("plainText").insert(doc.getText("plainText").length, " remote");
          const remote = Y.encodeStateAsUpdate(doc, beforeRemote);
          Y.applyUpdate(durableDoc, remote);
          options.onRemoteUpdate(remote);
          return;
        }
        if (generation === 1 || generation === 2) {
          currentClient = generation === 1 ? secondClient : thirdClient;
          throw Object.assign(new Error("daemon exited"), {
            code: "transport-error",
          });
        }
      },
      async settleNow() {
        const markdown = doc.getText("plainText").toString();
        const result = {
          momentId: `moment-${generation}`,
          path: options.path,
          content: markdown,
          sha256: createHash("sha256").update(markdown).digest("hex"),
          materialized: true,
          projection: {
            contentKind: "plaintext" as const,
            sourceStateVectorSha256: "a".repeat(64),
            destructive: false,
          },
        };
        await options.onSettled?.(result, 1);
        return result;
      },
      async close() {
        return;
      },
    };
  };

  const capture = createWorkspaceEngineCapture({
    workspaceId: "ydoc-restart",
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: openProvider,
  });
  let rendererDoc: Y.Doc | null = null;
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: (update) => {
      if (rendererDoc) Y.applyUpdate(rendererDoc, update);
    },
  });
  rendererDoc = new Y.Doc();
  Y.applyUpdate(rendererDoc, session.initialUpdate);
  const stableDoc = session.doc;
  const before = Y.encodeStateVector(rendererDoc);
  rendererDoc.getText("plainText").insert(4, " survives");
  session.applyLocalUpdate(Y.encodeStateAsUpdate(rendererDoc, before));

  const settled = await session.settleNow();
  expect(settled?.content).toBe("seed survives remote");
  expect(openedDocs).toHaveLength(2);
  expect(openedDocs[1].getText("plainText").toString()).toBe("seed survives remote");
  expect(session.doc).toBe(stableDoc);
  expect(stableDoc.getText("plainText").toString()).toBe("seed survives remote");

  const beforeSecondRestart = Y.encodeStateVector(rendererDoc);
  rendererDoc.getText("plainText").insert(13, " twice");
  session.applyLocalUpdate(Y.encodeStateAsUpdate(rendererDoc, beforeSecondRestart));

  const settledAfterSecondRestart = await session.settleNow();
  expect(settledAfterSecondRestart?.content).toBe("seed survives twice remote");
  expect(openedDocs).toHaveLength(3);
  expect(openedDocs[2].getText("plainText").toString()).toBe("seed survives twice remote");
  expect(stableDoc.getText("plainText").toString()).toBe("seed survives twice remote");
  expect(rendererDoc.getText("plainText").toString()).toBe("seed survives twice remote");

  await session.close({ settle: false });
  await capture.stop();
});

it("replaces rather than merges an independently rooted lineage after restart", async () => {
  const rootPath = await createTestScratch("dohc-ydoc-lineage-restart-");
  const loopback = new VersionedLoopbackEngine();
  const client = (): EngineDaemonClient & EngineTransport => ({
    close: () => undefined,
    onEvent: () => () => undefined,
    async sendRequest(request: Request): Promise<Response> {
      if (request.method === "workspace.open") {
        return { id: request.id, result: { workspace: "lineage-restart" } };
      }
      if (request.method === "workspace.close") {
        return { id: request.id, result: { closed: true } };
      }
      const lifecycle = daemonCaptureLifecycleAnswer(request);
      if (lifecycle) return lifecycle;
      return await loopback.sendRequest(request);
    },
  });
  const losingClient = client();
  const winningClient = client();
  let currentClient = losingClient;
  const sessions = new EngineWorkspaceSessions(
    { currentClient: () => currentClient },
    { sleep: async () => undefined },
  );
  const openProvider = async (
    options: EngineYdocProviderSessionOptions,
  ): Promise<EngineYdocProviderSession> => {
    const losing = options.transport === losingClient;
    const doc = new Y.Doc();
    doc.getText("plainText").insert(0, losing ? "losing root" : "winning root");
    return {
      doc,
      initialUpdate: Y.encodeStateAsUpdate(doc),
      lineageClaimId: losing ? null : "winning-claim",
      contentKind: "plaintext",
      path: options.path,
      head: "present",
      lineage: "existing",
      unsettled: false,
      evict: async () => undefined,
      async applyLocalUpdate() {
        return;
      },
      async settleNow() {
        if (losing) {
          currentClient = winningClient;
          throw Object.assign(new Error("daemon exited"), {
            code: "transport-error",
          });
        }
        return {
          momentId: "winner-moment",
          path: options.path,
          content: "winning root",
          sha256: createHash("sha256").update("winning root").digest("hex"),
          materialized: true,
          projection: {
            contentKind: "plaintext",
            sourceStateVectorSha256: "a".repeat(64),
            destructive: false,
          },
        };
      },
      async close() {
        return;
      },
    };
  };
  const capture = createWorkspaceEngineCapture({
    workspaceId: "lineage-restart",
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: openProvider,
  });
  const replacements: Array<{ text: string; recoveredPaths: string[] }> = [];
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: () => undefined,
    onLineageReplaced: (update, recoveredPaths) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, update);
      replacements.push({
        text: doc.getText("plainText").toString(),
        recoveredPaths,
      });
    },
  });
  const losingDoc = session.doc;

  await expect(session.settleNow()).resolves.toMatchObject({
    content: "winning root",
  });
  expect(session.doc).not.toBe(losingDoc);
  expect(session.doc.getText("plainText").toString()).toBe("winning root");
  expect(session.doc.getText("plainText").toString()).not.toContain("losing root");
  expect(replacements).toEqual([{ text: "winning root", recoveredPaths: [] }]);

  await session.close({ settle: false });
  await capture.stop();
});

// A claim can reach the engine while this session's generation is gone. The
// next keystroke finds the generation gone, and the reopened generation
// carries the claim. `claimedState` is the lineage the claim names.
async function typeIntoLostGeneration(input: {
  base: string;
  claimedState: (base: Uint8Array) => Uint8Array;
  originatedHere: boolean;
  claimedObjectId?: string;
  edit: (text: Y.Text) => void;
}) {
  const rootPath = await createTestScratch("dohc-ydoc-lineage-claim-typing-");
  const loopback = new VersionedLoopbackEngine();
  const client = (): EngineDaemonClient & EngineTransport => ({
    close: () => undefined,
    onEvent: () => () => undefined,
    async sendRequest(request: Request): Promise<Response> {
      if (request.method === "workspace.open") {
        return { id: request.id, result: { workspace: "claim-typing" } };
      }
      if (request.method === "workspace.close") {
        return { id: request.id, result: { closed: true } };
      }
      const lifecycle = daemonCaptureLifecycleAnswer(request);
      if (lifecycle) return lifecycle;
      return await loopback.sendRequest(request);
    },
  });
  const unclaimedClient = client();
  const claimedClient = client();
  let currentClient = unclaimedClient;
  const sessions = new EngineWorkspaceSessions(
    { currentClient: () => currentClient },
    { sleep: async () => undefined },
  );
  const base = new Y.Doc();
  base.getText("plainText").insert(0, input.base);
  const baseUpdate = Y.encodeStateAsUpdate(base);
  const claimedUpdate = input.claimedState(baseUpdate);
  const claimId = createHash("sha256").update(claimedUpdate).digest("hex");
  const claimedRecords: Uint8Array[] = [];
  const claimedDocs: Y.Doc[] = [];
  const reopenObjectIds: Array<string | undefined> = [];
  const claimedObjectId = input.claimedObjectId ?? "original-object";
  const openProvider = async (
    options: EngineYdocProviderSessionOptions,
  ): Promise<EngineYdocProviderSession> => {
    const unclaimed = options.transport === unclaimedClient;
    if (!unclaimed) {
      reopenObjectIds.push(options.expectedObjectId);
      if (options.expectedObjectId !== undefined && options.expectedObjectId !== claimedObjectId) {
        throw new DaemonRefusalError(
          { code: "INVALID_PARAMS", message: "ydoc-object-changed", retry: "no" },
          new Error("daemon response"),
        );
      }
    }
    const doc = new Y.Doc();
    Y.applyUpdate(doc, unclaimed ? baseUpdate : claimedUpdate);
    if (!unclaimed) claimedDocs.push(doc);
    return {
      doc,
      initialUpdate: Y.encodeStateAsUpdate(doc),
      objectId: unclaimed ? "original-object" : claimedObjectId,
      lineageClaimId: unclaimed ? null : claimId,
      lineageOriginatedHere: !unclaimed && input.originatedHere,
      contentKind: "plaintext",
      path: options.path,
      head: "present",
      lineage: "existing",
      unsettled: false,
      evict: async () => undefined,
      async applyLocalUpdate(update) {
        if (unclaimed) {
          currentClient = claimedClient;
          throw Object.assign(new Error("daemon exited"), {
            code: "transport-error",
          });
        }
        Y.applyUpdate(doc, update);
        claimedRecords.push(update);
      },
      async settleNow() {
        const markdown = doc.getText("plainText").toString();
        return {
          momentId: "claimed-moment",
          path: options.path,
          content: markdown,
          sha256: createHash("sha256").update(markdown).digest("hex"),
          materialized: true,
          projection: {
            contentKind: "plaintext",
            sourceStateVectorSha256: "a".repeat(64),
            destructive: false,
          },
        };
      },
      async close() {
        return;
      },
    };
  };
  const capture = createWorkspaceEngineCapture({
    workspaceId: "claim-typing",
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: openProvider,
  });
  const replacements: string[] = [];
  let objectChanges = 0;
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: () => undefined,
    onLineageReplaced: (update) => {
      const replacement = new Y.Doc();
      Y.applyUpdate(replacement, update);
      replacements.push(replacement.getText("plainText").toString());
    },
    onObjectChanged: () => {
      objectChanges += 1;
    },
  });
  const openedDoc = session.doc;
  const rendererDoc = new Y.Doc();
  Y.applyUpdate(rendererDoc, session.initialUpdate);
  const before = Y.encodeStateVector(rendererDoc);
  input.edit(rendererDoc.getText("plainText"));
  session.applyLocalUpdate(Y.encodeStateAsUpdate(rendererDoc, before));
  const settled = await session.settleNow().then(
    (value) => value,
    (error: unknown) => ({ refused: error }),
  );
  return {
    settled,
    reopenObjectIds,
    objectChanges: () => objectChanges,
    rendererDoc,
    session,
    openedDoc,
    claimId,
    replacements,
    claimedRecords,
    claimedTexts: () => claimedDocs.map((doc) => doc.getText("plainText").toString()),
    close: async () => {
      await session.close({ settle: false });
      await capture.stop();
    },
  };
}

it("refuses to reopen onto another object that moved onto the path", async () => {
  const typed = await typeIntoLostGeneration({
    base: "old document",
    claimedObjectId: "other-object",
    claimedState: () => {
      const other = new Y.Doc();
      other.getText("plainText").insert(0, "different document");
      return Y.encodeStateAsUpdate(other);
    },
    originatedHere: true,
    edit: (text) => text.insert(text.length, " typed"),
  });

  expect(typed.reopenObjectIds[0]).toBe("original-object");
  expect(typed.settled).toMatchObject({ refused: expect.any(Error) });
  expect(typed.replacements).toEqual([]);
  expect(typed.claimedRecords).toEqual([]);
  expect(typed.session.doc.getText("plainText").toString()).toBe("old document typed");
  expect(typed.objectChanges()).toBe(1);
  const before = Y.encodeStateVector(typed.rendererDoc);
  typed.rendererDoc.getText("plainText").insert(0, "more ");
  typed.session.applyLocalUpdate(Y.encodeStateAsUpdate(typed.rendererDoc, before));
  await expect(typed.session.settleNow()).rejects.toThrow();
  expect(typed.reopenObjectIds).toHaveLength(1);
  expect(typed.objectChanges()).toBe(1);
  await typed.close();
});

// The session recorded a word, and sync turned on before its settle ran. The
// generation is gone, its settle fails, and the sync pass claims exactly what
// was recorded. The replacement needs no replay, so the settle the lost
// generation owed must still run, or the file stays behind the document.
// The lost generation can report its failed settle before the drop, or only
// after adoption has already run: its settle waits out a delay, and the drop
// can arrive first through a session event. Both orders must settle.
for (const order of ["settle failure first", "drop first"] as const) {
  it(`settles a recorded word whose settle was lost with its generation (${order})`, async () => {
    const rootPath = await createTestScratch("dohc-ydoc-lineage-owed-settle-");
    const loopback = new VersionedLoopbackEngine();
    const client = (): EngineDaemonClient & EngineTransport => ({
      close: () => undefined,
      onEvent: () => () => undefined,
      async sendRequest(request: Request): Promise<Response> {
        if (request.method === "workspace.open") {
          return { id: request.id, result: { workspace: "owed-settle" } };
        }
        if (request.method === "workspace.close") {
          return { id: request.id, result: { closed: true } };
        }
        const lifecycle = daemonCaptureLifecycleAnswer(request);
        if (lifecycle) return lifecycle;
        return await loopback.sendRequest(request);
      },
    });
    const unclaimedClient = client();
    const claimedClient = client();
    let currentClient = unclaimedClient;
    const sessions = new EngineWorkspaceSessions(
      { currentClient: () => currentClient },
      { sleep: async () => undefined },
    );
    const engineDoc = new Y.Doc();
    engineDoc.getText("plainText").insert(0, "recorded");
    let recorded!: () => void;
    const wordRecorded = new Promise<void>((resolve) => {
      recorded = resolve;
    });
    let settledOnClaim!: (content: string) => void;
    const claimSettled = new Promise<string>((resolve) => {
      settledOnClaim = resolve;
    });
    let lostOptions: EngineYdocProviderSessionOptions | undefined;
    let claimedOpens = 0;
    const openProvider = async (
      options: EngineYdocProviderSessionOptions,
    ): Promise<EngineYdocProviderSession> => {
      const unclaimed = options.transport === unclaimedClient;
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(engineDoc));
      const claimId = createHash("sha256").update(Y.encodeStateAsUpdate(engineDoc)).digest("hex");
      if (unclaimed) lostOptions = options;
      else claimedOpens += 1;
      return {
        doc,
        initialUpdate: Y.encodeStateAsUpdate(doc),
        objectId: "original-object",
        lineageClaimId: unclaimed ? null : claimId,
        lineageOriginatedHere: !unclaimed,
        contentKind: "plaintext",
        path: options.path,
        head: "present",
        lineage: "existing",
        unsettled: false,
        evict: async () => undefined,
        async applyLocalUpdate(update) {
          Y.applyUpdate(doc, update);
          Y.applyUpdate(engineDoc, update);
          recorded();
        },
        async settleNow() {
          const markdown = doc.getText("plainText").toString();
          if (!unclaimed) settledOnClaim(markdown);
          return {
            momentId: "owed-moment",
            path: options.path,
            content: markdown,
            sha256: createHash("sha256").update(markdown).digest("hex"),
            materialized: true,
            projection: {
              contentKind: "plaintext",
              sourceStateVectorSha256: "a".repeat(64),
              destructive: false,
            },
          };
        },
        async close() {
          return;
        },
      };
    };
    const capture = createWorkspaceEngineCapture({
      workspaceId: "owed-settle",
      rootPath,
      rustEngineSessions: sessions,
      openRustYDocProviderSession: openProvider,
    });
    const replacements: Y.Doc[] = [];
    const session = await capture.openYDocSession({
      path: "note.md",
      onRemoteUpdate: () => undefined,
      onLineageReplaced: (update) => {
        const replacement = new Y.Doc();
        Y.applyUpdate(replacement, update);
        replacements.push(replacement);
      },
    });
    const rendererDoc = new Y.Doc();
    Y.applyUpdate(rendererDoc, session.initialUpdate);
    const before = Y.encodeStateVector(rendererDoc);
    rendererDoc.getText("plainText").insert("recorded".length, " typed");
    session.applyLocalUpdate(Y.encodeStateAsUpdate(rendererDoc, before));
    await wordRecorded;

    currentClient = claimedClient;
    const lost = Object.assign(new Error("workspace handle is unavailable"), {
      code: "transport-error",
    });
    if (order === "settle failure first") {
      lostOptions?.onSettleError?.(lost, 1);
      lostOptions?.onSessionError?.(lost);
    } else {
      lostOptions?.onSessionError?.(lost);
      await expect.poll(() => claimedOpens, { timeout: 5_000 }).toBe(1);
      await new Promise((resolve) => setImmediate(resolve));
      lostOptions?.onSettleStart?.(1);
      lostOptions?.onSettleError?.(lost, 1);
    }

    await expect(claimSettled).resolves.toBe("recorded typed");
    expect(replacements).toEqual([]);
    await session.close({ settle: false });
    await capture.stop();
  });
}

it("evicts a failed generation before accepting the next edit", async () => {
  const rootPath = await createTestScratch("dohc-ydoc-close-retry-");
  const loopback = new VersionedLoopbackEngine();
  const daemonClient: EngineDaemonClient & EngineTransport = {
    close: () => undefined,
    onEvent: () => () => undefined,
    async sendRequest(request: Request): Promise<Response> {
      if (request.method === "workspace.open") {
        return { id: request.id, result: { workspace: "ydoc-close-retry" } };
      }
      if (request.method === "workspace.close") {
        return { id: request.id, result: { closed: true } };
      }
      const lifecycle = daemonCaptureLifecycleAnswer(request);
      if (lifecycle) return lifecycle;
      return await loopback.sendRequest(request);
    },
  };
  const sessions = new EngineWorkspaceSessions({
    currentClient: () => daemonClient,
  });
  const seed = new Y.Doc();
  seed.getText("plainText").insert(0, "seed");
  const seedUpdate = Y.encodeStateAsUpdate(seed);
  const closeAttempts: Array<{ generation: number; settle?: boolean }> = [];
  const journaledGenerations: number[] = [];
  let generation = 0;
  let leaseActive = false;
  const refusal = new Error("record-update-refused");
  const unsettledClose = new Error("ydoc-unsettled-close");

  const openProvider = async (
    options: EngineYdocProviderSessionOptions,
  ): Promise<EngineYdocProviderSession> => {
    if (leaseActive) throw new Error("ydoc-session-busy");
    leaseActive = true;
    const openedGeneration = ++generation;
    let providerClosed = false;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, seedUpdate);
    return {
      doc,
      initialUpdate: Y.encodeStateAsUpdate(doc),
      contentKind: "plaintext",
      path: options.path,
      head: "present" as const,
      lineage: "existing" as const,
      unsettled: false,
      evict: async () => {
        providerClosed = true;
        closeAttempts.push({ generation: openedGeneration, settle: false });
        leaseActive = false;
      },
      async applyLocalUpdate(update) {
        // Models the provider latch: once close starts, another apply
        // resolves without journaling. Capture must never leave this provider
        // installed after the first close refusal.
        if (providerClosed) return;
        if (openedGeneration === 1) throw refusal;
        Y.applyUpdate(doc, update);
        journaledGenerations.push(openedGeneration);
      },
      async settleNow() {
        const markdown = doc.getText("plainText").toString();
        return {
          momentId: `moment-${openedGeneration}`,
          path: options.path,
          content: markdown,
          sha256: createHash("sha256").update(markdown).digest("hex"),
          materialized: true,
          projection: {
            contentKind: "plaintext",
            sourceStateVectorSha256: "a".repeat(64),
            destructive: false,
          },
        };
      },
      async close(closeOptions) {
        providerClosed = true;
        closeAttempts.push({
          generation: openedGeneration,
          ...(closeOptions?.settle !== undefined ? { settle: closeOptions.settle } : {}),
        });
        if (openedGeneration === 1 && closeOptions?.settle === false) {
          throw unsettledClose;
        }
        leaseActive = false;
      },
    };
  };
  const outcomes: boolean[] = [];
  const capture = createWorkspaceEngineCapture({
    workspaceId: "ydoc-close-retry",
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: openProvider,
    onCaptureOutcome: (failure) => outcomes.push(failure === null),
  });
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: () => undefined,
  });
  const rendererDoc = new Y.Doc();
  Y.applyUpdate(rendererDoc, session.initialUpdate);

  const beforeFirst = Y.encodeStateVector(rendererDoc);
  rendererDoc.getText("plainText").insert(4, " first");
  session.applyLocalUpdate(Y.encodeStateAsUpdate(rendererDoc, beforeFirst));
  await expect(session.settleNow()).resolves.toMatchObject({
    content: "seed first",
  });

  const beforeSecond = Y.encodeStateVector(rendererDoc);
  rendererDoc.getText("plainText").insert(10, " second");
  session.applyLocalUpdate(Y.encodeStateAsUpdate(rendererDoc, beforeSecond));
  await expect(session.settleNow()).resolves.toMatchObject({
    content: "seed first second",
  });

  expect(closeAttempts).toEqual([{ generation: 1, settle: false }]);
  expect(journaledGenerations).toEqual([2, 2]);
  expect(generation).toBe(2);
  expect(leaseActive).toBe(true);
  expect(outcomes).toEqual([]);
  await session.close({ settle: false });
  expect(leaseActive).toBe(false);
  await capture.stop();
});

it("a settle whose materialization was blocked reports an error, never Saved", async () => {
  const rootPath = await createTestScratch("dohc-ydoc-blocked-");
  const loopback = new VersionedLoopbackEngine();
  const daemonClient: EngineDaemonClient & EngineTransport = {
    close: () => undefined,
    onEvent: () => () => undefined,
    async sendRequest(request: Request): Promise<Response> {
      if (request.method === "workspace.open") {
        return { id: request.id, result: { workspace: "ydoc-blocked" } };
      }
      if (request.method === "workspace.close") {
        return { id: request.id, result: { closed: true } };
      }
      const lifecycle = daemonCaptureLifecycleAnswer(request);
      if (lifecycle) return lifecycle;
      return await loopback.sendRequest(request);
    },
  };
  const sessions = new EngineWorkspaceSessions({
    currentClient: () => daemonClient,
  });

  const stale = "the artifact that is still on disk\n";
  await writeFile(join(rootPath, "note.md"), stale);

  const seed = new Y.Doc();
  seed.getText("plainText").insert(0, "seed");
  const seedUpdate = Y.encodeStateAsUpdate(seed);
  const openProvider = async (
    options: EngineYdocProviderSessionOptions,
  ): Promise<EngineYdocProviderSession> => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, seedUpdate);
    return {
      doc,
      initialUpdate: Y.encodeStateAsUpdate(doc),
      contentKind: "plaintext",
      path: options.path,
      head: "present",
      lineage: "existing" as const,
      unsettled: false,
      evict: async () => undefined,
      async applyLocalUpdate(update) {
        Y.applyUpdate(doc, update);
      },
      async settleNow() {
        const result = {
          momentId: "moment-blocked",
          path: options.path,
          content: null,
          sha256: createHash("sha256").update("never landed").digest("hex"),
          materialized: false,
          projection: {
            contentKind: "plaintext" as const,
            sourceStateVectorSha256: "c".repeat(64),
            destructive: false,
          },
        };
        await options.onSettled?.(result, 1);
        return result;
      },
      async close() {
        return;
      },
    };
  };
  const onError = vi.fn();
  const states: string[] = [];
  const capture = createWorkspaceEngineCapture({
    workspaceId: "ydoc-blocked",
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: openProvider,
    onError,
  });
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: () => undefined,
    onSaveState: (state) => states.push(state),
  });
  await session.settleNow();

  expect(states).not.toContain("saved");
  expect(states).toContain("error");
  expect(onError).toHaveBeenCalled();
  expect(String(onError.mock.calls.at(-1)?.[0])).toContain("note.md");
  expect(await readFile(join(rootPath, "note.md"), "utf8")).toBe(stale);

  await session.close({ settle: false });
  await capture.stop();
});

// AUDIT-KILLREC. A hard `taskkill /F` on the daemon takes the whole transport
// with it: the generation's applyLocalUpdate fails and the replacement open
// fails, until the supervisor relaunches. This harness reproduces that window,
// which is where the dogfood journey lost the text typed before the kill.
//
// It models the daemon's durable state, not an empty stand-in: a replacement
// generation replays the journaled updates, so the reconcile-then-replay merge
// in adoptGeneration is genuinely exercised. `lineage: "absent"` models a crash
// that lost the durable lineage, where the client would otherwise seed a fresh
// doc from the .md. Retry counts are production's; only the backoff sleep is
// stubbed, so the transport-retry path runs for real without wall time. Every
// delay it asks for is recorded, so a test can price a retry path exactly
// instead of timing it against a machine other tests are also using.
async function daemonDeathCapture(
  prefix: string,
  workspaceId: string,
): Promise<{
  rootPath: string;
  sessions: EngineWorkspaceSessions;
  openProvider: (options: EngineYdocProviderSessionOptions) => Promise<EngineYdocProviderSession>;
  state: {
    daemonAlive: boolean;
    generation: number;
    lineage: "present" | "absent";
    durableUpdates: Uint8Array[];
    recoveryBases: Uint8Array[];
    journalKeys: Array<string | null>;
    applyFaults: Array<
      | "drop"
      | "commit-then-drop"
      | "commit-then-die"
      | "commit-then-cancel"
      | "commit-then-internal"
    >;
    applyRefusals: unknown[];
    dropWhenUnrecorded: Array<boolean | undefined>;
    diskMarkdown: string;
    settled: string[];
    seedRequests: boolean[];
    reportedLineage: Array<"existing" | "absent">;
    refuseApply: boolean;
    failRelease: boolean;
    releasedGenerations: number[];
  };
  generations: Y.Doc[];
  backoff: { delays: number[] };
  loseDurableLineage: () => void;
  applyDaemonSideEdit: (text: string) => void;
}> {
  const rootPath = await createTestScratch(prefix);
  const loopback = new VersionedLoopbackEngine();
  const state = {
    daemonAlive: true,
    generation: 0,
    lineage: "present" as "present" | "absent",
    durableUpdates: [] as Uint8Array[],
    recoveryBases: [] as Uint8Array[],
    journalKeys: [] as Array<string | null>,
    // What the next journal writes meet, one fault per write. "drop": the
    // daemon died before recording, and is already back for the rebind.
    // "commit-then-drop": it recorded, then the response was lost the same
    // way. "commit-then-die": it recorded, then died and stays down.
    applyFaults: [] as Array<
      | "drop"
      | "commit-then-drop"
      | "commit-then-die"
      | "commit-then-cancel"
      | "commit-then-internal"
    >,
    applyRefusals: [] as unknown[],
    dropWhenUnrecorded: [] as Array<boolean | undefined>,
    diskMarkdown: "",
    settled: [] as string[],
    seedRequests: [] as boolean[],
    // What each open reported for the lineage. A fake that hardcodes this
    // cannot be caught by any assertion about the code under test, so the
    // fixture is asserted on directly.
    reportedLineage: [] as Array<"existing" | "absent">,
    // A live daemon refusing the write (not a transport death): the generation
    // still owns its lease, so recovery must release before reopening.
    refuseApply: false,
    failRelease: false,
    releasedGenerations: [] as number[],
  };
  const generations: Y.Doc[] = [];
  // The daemon's request ledger: a key refuses bytes it was not first used
  // with, and outlives any one generation.
  const keyLedger = new Map<string, string>();
  const transportDeath = () =>
    Object.assign(new Error("The engine client is closed: transport closed."), {
      code: "transport-error",
    });
  const daemonClient: EngineDaemonClient & EngineTransport = {
    close: () => undefined,
    onEvent: () => () => undefined,
    async sendRequest(request: Request): Promise<Response> {
      if (!state.daemonAlive) throw transportDeath();
      if (request.method === "workspace.open") {
        return { id: request.id, result: { workspace: workspaceId } };
      }
      if (request.method === "workspace.close") {
        return { id: request.id, result: { closed: true } };
      }
      const lifecycle = daemonCaptureLifecycleAnswer(request);
      if (lifecycle) return lifecycle;
      return await loopback.sendRequest(request);
    },
  };
  // Backoff never sleeps, so no test pays wall time for it; the requested
  // delays are the record a test asserts against.
  const backoff = { delays: [] as number[] };
  const sessions = new EngineWorkspaceSessions(
    {
      // The supervisor stops handing out a client once the daemon process is
      // gone (EngineDaemonLifecycle.requireClient), so a caller that reaches
      // for one during the outage never gets a stale transport to fail on.
      // Returning the dead client here made a rebind look one attempt cheaper
      // than production's.
      currentClient: () => {
        if (!state.daemonAlive) {
          throw new EngineDaemonUnavailableError("Rust engine daemon is not available.");
        }
        return daemonClient;
      },
    },
    {
      sleep: async (delayMs) => {
        backoff.delays.push(delayMs);
      },
    },
  );
  const replayLineage = (doc: Y.Doc): void => {
    for (const update of state.durableUpdates) Y.applyUpdate(doc, update);
  };
  const openProvider = async (
    options: EngineYdocProviderSessionOptions,
  ): Promise<EngineYdocProviderSession> => {
    if (!state.daemonAlive) throw transportDeath();
    const openedGeneration = ++state.generation;
    const seeds = options.seedAbsentLineage !== false;
    state.seedRequests.push(seeds);
    const doc = new Y.Doc();
    if (state.lineage === "present") {
      replayLineage(doc);
    } else if (seeds) {
      // The client's absent-lineage seed: a fresh doc built from the markdown,
      // carrying a client id that overlaps nothing already in the canonical doc.
      const seed = new Y.Doc();
      seed.getText("plainText").insert(0, state.diskMarkdown);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(seed));
    }
    generations.push(doc);
    const reportLineage = (): "existing" | "absent" => {
      // Existing means durable state, as in the daemon: a lineage with no
      // updates yet is absent.
      const reported =
        state.lineage === "present" && state.durableUpdates.length > 0 ? "existing" : "absent";
      state.reportedLineage.push(reported);
      return reported;
    };
    const settle = (): string => {
      const markdown = doc.getText("plainText").toString();
      state.settled.push(markdown);
      state.diskMarkdown = markdown;
      return markdown;
    };
    return {
      doc,
      initialUpdate: Y.encodeStateAsUpdate(doc),
      contentKind: "plaintext",
      path: options.path,
      // The .md exists on disk throughout this fake, so the VERSION SNAPSHOT
      // never goes away: `head` is about that, and stays present.
      head: "present" as const,
      // Mapped from the state this fake models, never hardcoded.
      // `loseDurableLineage()` is the whole point of the fixture — it models a
      // crash that took the durable CRDT rows — and a fake that kept reporting
      // "existing" through it would certify the one state it exists to stage.
      // No production read reaches this today (the guard consults `lineage`
      // only once `head` is absent, which cannot happen here), so the fixture
      // is asserted on directly instead; see `state.reportedLineage`.
      lineage: reportLineage(),
      unsettled: false,
      evict: async () => {
        if (!state.daemonAlive) throw transportDeath();
        if (state.failRelease) throw new Error("release-refused");
        state.releasedGenerations.push(openedGeneration);
      },
      async reestablishAcknowledgedState(update) {
        if (!state.daemonAlive) throw transportDeath();
        expect(state.reportedLineage.at(-1)).toBe("absent");
        expect(state.durableUpdates).toHaveLength(0);
        state.recoveryBases.push(update);
        state.durableUpdates.push(update);
        state.lineage = "present";
        Y.applyUpdate(doc, update);
      },
      async applyLocalUpdate(update, applyOptions) {
        const key = applyOptions?.idempotencyKey;
        const uncertain = (): void => {
          if (key !== undefined) options.onLocalUpdateUncertain?.(key);
        };
        if (!state.daemonAlive) {
          uncertain();
          throw transportDeath();
        }
        state.dropWhenUnrecorded.push(applyOptions?.dropWhenUnrecorded);
        if (state.applyRefusals.length > 0) throw state.applyRefusals.shift();
        const fault = state.applyFaults.shift();
        if (fault !== undefined) uncertain();
        if (fault === "drop") throw transportDeath();
        if (state.refuseApply) throw new Error("record-update-refused");
        const bytes = Buffer.from(update).toString("base64");
        if (key !== undefined && keyLedger.has(key)) {
          if (keyLedger.get(key) !== bytes) {
            throw Object.assign(new Error("idempotency-key-reuse-mismatch"), {
              wireError: {
                code: "INVALID_PARAMS",
                message: "idempotency-key-reuse-mismatch",
                retry: "no",
              },
            });
          }
          return;
        }
        if (key !== undefined) keyLedger.set(key, bytes);
        Y.applyUpdate(doc, update);
        state.durableUpdates.push(update);
        state.journalKeys.push(key ?? null);
        if (fault === "commit-then-cancel" || fault === "commit-then-internal") {
          throw new DaemonRefusalError(
            {
              code: fault === "commit-then-cancel" ? "CANCELLED" : "INTERNAL",
              message: "answer lost after commit",
              retry: "no",
            },
            undefined,
          );
        }
        if (fault === "commit-then-die") state.daemonAlive = false;
        if (fault !== undefined) throw transportDeath();
      },
      async settleNow() {
        if (!state.daemonAlive) throw transportDeath();
        const markdown = settle();
        return {
          momentId: `moment-${openedGeneration}`,
          path: options.path,
          content: markdown,
          sha256: createHash("sha256").update(markdown).digest("hex"),
          materialized: true,
          projection: {
            contentKind: "plaintext",
            sourceStateVectorSha256: "b".repeat(64),
            destructive: false,
          },
        };
      },
      async close(closeOptions) {
        if (!state.daemonAlive) throw transportDeath();
        if (state.failRelease) throw new Error("release-refused");
        if (closeOptions?.settle !== false) settle();
        state.releasedGenerations.push(openedGeneration);
      },
    };
  };
  return {
    rootPath,
    sessions,
    openProvider,
    state,
    generations,
    backoff,
    loseDurableLineage: () => {
      state.lineage = "absent";
      state.durableUpdates = [];
    },
    // An agent/CLI edit landing on the daemon while the editor session is dead:
    // a different client id, so it is genuinely absent from the canonical doc.
    applyDaemonSideEdit: (text: string) => {
      const scratch = new Y.Doc();
      replayLineage(scratch);
      const before = Y.encodeStateVector(scratch);
      const body = scratch.getText("plainText");
      body.insert(body.length, text);
      state.durableUpdates.push(Y.encodeStateAsUpdate(scratch, before));
    },
  };
}

function typeInto(
  rendererDoc: Y.Doc,
  session: { applyLocalUpdate: (update: Uint8Array) => void },
  text: string,
): void {
  const before = Y.encodeStateVector(rendererDoc);
  const body = rendererDoc.getText("plainText");
  body.insert(body.length, text);
  session.applyLocalUpdate(Y.encodeStateAsUpdate(rendererDoc, before));
}

it("keeps every keystroke typed while the daemon is dead and replays them into the replacement", async () => {
  const { rootPath, sessions, openProvider, state, generations } = await daemonDeathCapture(
    "dohc-ydoc-daemon-death-",
    "ydoc-daemon-death",
  );
  const outcomes: boolean[] = [];
  const capture = createWorkspaceEngineCapture({
    workspaceId: "ydoc-daemon-death",
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: openProvider,
    onCaptureOutcome: (failure) => outcomes.push(failure === null),
    onError: () => undefined,
  });
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: () => undefined,
  });
  const rendererDoc = new Y.Doc();
  Y.applyUpdate(rendererDoc, session.initialUpdate);

  typeInto(rendererDoc, session, "alive ");
  await session.settleNow();
  expect(generations[0]?.getText("plainText").toString()).toBe("alive ");

  state.daemonAlive = false;
  typeInto(rendererDoc, session, "PRE_KILL ");
  typeInto(rendererDoc, session, "DURING_OUTAGE ");
  await expect(session.settleNow()).rejects.toThrow(/closed/i);
  expect(state.generation).toBe(1);
  expect(outcomes.at(-1)).toBe(false);

  state.daemonAlive = true;
  typeInto(rendererDoc, session, "AFTER_RESTART");
  await expect.poll(() => state.generation).toBe(2);

  const settled = await session.settleNow();
  expect(settled?.content).toBe("alive PRE_KILL DURING_OUTAGE AFTER_RESTART");
  expect(generations[1]?.getText("plainText").toString()).toBe(
    "alive PRE_KILL DURING_OUTAGE AFTER_RESTART",
  );
  expect(session.doc.getText("plainText").toString()).toBe(
    "alive PRE_KILL DURING_OUTAGE AFTER_RESTART",
  );
  expect(outcomes.at(-1)).toBe(true);

  await session.close({ settle: false });
  await capture.stop();
});

function keyedUpdate(rendererDoc: Y.Doc, text: string): Uint8Array {
  const scratch = new Y.Doc();
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(rendererDoc));
  const before = Y.encodeStateVector(scratch);
  const body = scratch.getText("plainText");
  body.insert(body.length, text);
  return Y.encodeStateAsUpdate(scratch, before);
}

it("sends a keyed write again under its key after its daemon died, so the key still refuses changed content", async () => {
  const { rootPath, sessions, openProvider, state } = await daemonDeathCapture(
    "dohc-ydoc-death-key-reuse-",
    "ydoc-death-key-reuse",
  );
  const capture = createWorkspaceEngineCapture({
    workspaceId: "ydoc-death-key-reuse",
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: openProvider,
    onError: () => undefined,
  });
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: () => undefined,
  });
  await session.applyDecidedLocalUpdate((doc) => keyedUpdate(doc, "FIRST "), undefined, {
    idempotencyKey: "claim/1/0",
  });

  state.applyFaults.push("drop");
  await expect(
    session.applyDecidedLocalUpdate((doc) => keyedUpdate(doc, "CHANGED "), undefined, {
      idempotencyKey: "claim/1/0",
    }),
  ).rejects.toThrow("idempotency-key-reuse-mismatch");
  expect(session.doc.getText("plainText").toString()).toBe("FIRST ");

  state.applyFaults.push("drop");
  await session.applyDecidedLocalUpdate((doc) => keyedUpdate(doc, "NEXT"), undefined, {
    idempotencyKey: "claim/1/1",
  });
  expect(state.journalKeys).toEqual(["claim/1/0", "claim/1/1"]);
  expect((await session.settleNow())?.content).toBe("FIRST NEXT");
  await session.close({ settle: false });
  await capture.stop();
});

it("merges a daemon-side edit made during the outage into the canonical doc once", async () => {
  const { rootPath, sessions, openProvider, state, applyDaemonSideEdit } = await daemonDeathCapture(
    "dohc-ydoc-death-merge-",
    "ydoc-death-merge",
  );
  const remoteUpdates: Uint8Array[] = [];
  const capture = createWorkspaceEngineCapture({
    workspaceId: "ydoc-death-merge",
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: openProvider,
    onError: () => undefined,
  });
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: (update) => remoteUpdates.push(update),
  });
  const rendererDoc = new Y.Doc();
  Y.applyUpdate(rendererDoc, session.initialUpdate);

  typeInto(rendererDoc, session, "alive ");
  await session.settleNow();

  state.daemonAlive = false;
  typeInto(rendererDoc, session, "TYPED_IN_OUTAGE ");
  await expect(session.settleNow()).rejects.toThrow(/closed/i);

  state.daemonAlive = true;
  applyDaemonSideEdit("AGENT_EDIT ");

  await session.close();

  const merged = state.settled.at(-1) ?? "";
  expect(merged).toContain("TYPED_IN_OUTAGE");
  expect(merged).toContain("AGENT_EDIT");
  expect(merged.match(/AGENT_EDIT/g)).toHaveLength(1);
  expect(merged.match(/TYPED_IN_OUTAGE/g)).toHaveLength(1);
  expect(merged.match(/alive/g)).toHaveLength(1);
  expect(remoteUpdates.length).toBeGreaterThan(0);
  await capture.stop();
});

it("does not duplicate the document when the reopen finds no durable lineage", async () => {
  const { rootPath, sessions, openProvider, state, loseDurableLineage } = await daemonDeathCapture(
    "dohc-ydoc-death-absent-",
    "ydoc-death-absent",
  );
  const capture = createWorkspaceEngineCapture({
    workspaceId: "ydoc-death-absent",
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: openProvider,
    onError: () => undefined,
  });
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: () => undefined,
  });
  const rendererDoc = new Y.Doc();
  Y.applyUpdate(rendererDoc, session.initialUpdate);

  typeInto(rendererDoc, session, "Anchor paragraph. ");
  await session.settleNow();
  expect(state.diskMarkdown).toBe("Anchor paragraph. ");

  state.daemonAlive = false;
  typeInto(rendererDoc, session, "PRE_KILL");
  await expect(session.settleNow()).rejects.toThrow(/closed/i);

  loseDurableLineage();
  state.daemonAlive = true;
  await session.close();

  expect(state.settled.at(-1)).toBe("Anchor paragraph. PRE_KILL");
  expect(state.settled.at(-1)?.match(/Anchor paragraph\./g)).toHaveLength(1);
  // The first open seeds; every replacement declines, because the canonical doc
  // already holds the document and will replay it.
  expect(state.seedRequests).toEqual([true, false]);
  // The fake told the truth about the state it models: no durable state at the
  // first open, and none again once the modelled crash took the lineage. A
  // fixture that hardcoded "existing" here would keep passing every assertion
  // above while certifying the one condition it exists to stage.
  expect(state.reportedLineage).toEqual(["absent", "absent"]);
  expect(state.recoveryBases).toHaveLength(1);
  const base = new Y.Doc();
  Y.applyUpdate(base, state.recoveryBases[0]!);
  expect(base.getText("plainText").toString()).toBe("Anchor paragraph. ");
  base.destroy();
  await capture.stop();
});

// A locked-settle rebind harness: every applied update lands in a durable
// journal, and each new generation opens already holding all of it. So the
// adoption's replay is empty, and unless the adoption arms a settle on the
// replacement, the pending locked write sits stale until an unrelated edit.
async function lockedRebindCapture(
  prefix: string,
  options?: {
    monotonic?: () => number;
    teardownRetryMs?: WorkspaceEngineCaptureOptions["teardownRetryMs"];
    wrapProvider?: (
      base: (openOptions: EngineYdocProviderSessionOptions) => Promise<EngineYdocProviderSession>,
    ) => (openOptions: EngineYdocProviderSessionOptions) => Promise<EngineYdocProviderSession>;
  },
) {
  const rootPath = await createTestScratch(prefix);
  const workspaceId = prefix.replace(/-+$/, "");
  const loopback = new VersionedLoopbackEngine();
  const client: EngineDaemonClient & EngineTransport = {
    close: () => undefined,
    onEvent: () => () => undefined,
    async sendRequest(request: Request): Promise<Response> {
      if (request.method === "workspace.open") {
        return { id: request.id, result: { workspace: workspaceId } };
      }
      if (request.method === "workspace.close") {
        return { id: request.id, result: { closed: true } };
      }
      const lifecycle = daemonCaptureLifecycleAnswer(request);
      if (lifecycle) return lifecycle;
      return await loopback.sendRequest(request);
    },
  };
  const sessions = new EngineWorkspaceSessions(
    { currentClient: () => client },
    { sleep: async () => undefined },
  );
  const state = {
    locked: false,
    // The replicated shape: the compaction release succeeds
    // over a failed pre-close settle, so close throws
    // YdocReleasedWithSettleFailureError instead of the refusal itself.
    replicated: false,
    closeFailure: null as Error | null,
    closeSettleFailure: null as Error | null,
    settleFailure: null as Error | null,
    // A JOURNAL write the engine refuses. The busy case is the one the
    // provider retries by itself, so the wrapper must not rebind for it.
    recordFailure: null as Error | null,
    emitUpdateAfterSettle: false,
    // A peer update that lands while a session is retained —
    // after its close unsubscribed and before the daemon accepted the
    // release. It reaches the durable lineage; the deaf session never hears
    // it. This is the window a stale write proof survives into.
    peerEditWhileRetained: false,
    openGate: null as Promise<void> | null,
    // Counts every provider open the ladder attempts, including one that never
    // completes. A test proving a payment did not start reads this, because
    // `generation` only moves once the open succeeds.
    openAttempts: 0,
    // The engine commits the settle and declines to write the
    // target (a symlinked path or ancestor), so the call resolves clean while
    // the artifact stays stale.
    unmaterialized: false,
    closesWithSettleFalse: 0,
    journal: [] as Uint8Array[],
    settleCalls: [] as number[],
    closeCalls: [] as number[],
    settledContents: [] as string[],
    generation: 0,
    generationOptions: [] as EngineYdocProviderSessionOptions[],
    errors: [] as string[],
    // The MESSAGE, not just the context: a debt that gives up has to say
    // what the user can act on, and only the error carries that.
    errorMessages: [] as string[],
    // How many times a session discharged through evict instead
    // of a materializing close. The orphan path already counts on this
    // exit; a suppressed close-retry's own dirty-session refusal needs the
    // same escape or its lease wedges the path busy until restart.
    evicts: 0,
  };
  const openProvider = async (
    options: EngineYdocProviderSessionOptions,
  ): Promise<EngineYdocProviderSession> => {
    // Counted before the gate, so a test can see a parked open.
    state.openAttempts += 1;
    if (state.openGate) {
      const gate = state.openGate;
      state.openGate = null;
      await gate;
    }
    const gen = ++state.generation;
    state.generationOptions.push(options);
    const doc = new Y.Doc();
    for (const update of state.journal) Y.applyUpdate(doc, update);
    let tokens = 0;
    // The real provider unsubscribes from remote updates at the top of
    // close(), before it asks the daemon to release
    // (ydocProviderSession.ts). A fake that keeps forwarding after a refused
    // close models a session that can still hear peers, which no retained
    // session can, and that difference hides defects.
    let listening = true;
    const deliverPeerEdit = (text: string) => {
      // The daemon's lineage advances whether or not this client hears it:
      // the update is journaled, so the next generation opens holding it.
      const peer = new Y.Doc();
      peer.getText("plainText").insert(0, text);
      const update = Y.encodeStateAsUpdate(peer);
      Y.applyUpdate(doc, update);
      state.journal.push(update);
      if (listening) options.onRemoteUpdate(update);
    };
    return {
      doc,
      initialUpdate: Y.encodeStateAsUpdate(doc),
      contentKind: "plaintext",
      path: options.path,
      head: "present" as const,
      // The daemon reports a lineage only once it holds durable state.
      lineage: state.journal.length > 0 ? "existing" : "absent",
      unsettled: false,
      evict: async () => {
        state.evicts += 1;
      },
      async applyLocalUpdate(update) {
        // The provider's contract for a transient journal refusal:
        // it keeps the update (its own ladder resends it from durable state)
        // and rejects so the caller hears the truth. Modelling the rejection
        // without the keep would make the wrapper look safe for the wrong
        // reason — there would be nothing left to lose.
        Y.applyUpdate(doc, update);
        state.journal.push(update);
        if (state.recordFailure) throw state.recordFailure;
      },
      async settleNow() {
        state.settleCalls.push(gen);
        const token = ++tokens;
        // Real provider ordering: the settle announces itself before its
        // outcome is known, whatever that outcome turns out to be.
        options.onSettleStart?.(token);
        if (state.settleFailure) {
          const failure = state.settleFailure;
          options.onSettleError?.(failure, token);
          throw failure;
        }
        if (state.locked) {
          const refusal = new DaemonRefusalError(
            { code: "OVERLOADED", message: "file-locked", retry: "afterBackoff" },
            new Error("daemon response"),
          );
          options.onSettleError?.(refusal, token);
          throw refusal;
        }
        const markdown = doc.getText("plainText").toString();
        const result = {
          momentId: `moment-${gen}-${token}`,
          path: options.path,
          content: markdown,
          sha256: createHash("sha256").update(markdown).digest("hex"),
          materialized: !state.unmaterialized,
          projection: {
            contentKind: "plaintext" as const,
            sourceStateVectorSha256: "a".repeat(64),
            destructive: false,
          },
        };
        await options.onSettled?.(result, token);
        // The array is what landed on disk. An unmaterialized settle
        // committed the lineage and wrote nothing.
        if (!state.unmaterialized) state.settledContents.push(markdown);
        if (state.emitUpdateAfterSettle) {
          // A peer's update lands after this settle resolved: the close
          // that follows cannot vouch for it. It must be a real update —
          // an undecodable one throws inside the settle instead, which
          // re-arms the ladder on its own and proves nothing.
          state.emitUpdateAfterSettle = false;
          deliverPeerEdit("peer edit");
        }
        return result;
      },
      async close(closeOptions) {
        state.closeCalls.push(gen);
        // Ordering copied from the real provider: the subscriptions go first,
        // before the release is even attempted, and they never come back.
        listening = false;
        if (state.peerEditWhileRetained) {
          state.peerEditWhileRetained = false;
          deliverPeerEdit("peer edit while retained");
        }
        // ORDER, copied from the provider: the pre-close settle runs first,
        // and only then is the release attempted. A release that fails has
        // still run its settle, so `closeFailure` cannot be checked up here.
        let preCloseError: unknown = null;
        if (closeOptions?.settle === false) {
          state.closesWithSettleFalse += 1;
        } else {
          // The pre-close settle, same contract as settleNow: refuses while
          // locked, records the settled content when it lands.
          state.settleCalls.push(gen);
          const token = ++tokens;
          if (state.replicated && state.closeSettleFailure) {
            options.onSettleError?.(state.closeSettleFailure, token);
            preCloseError = state.closeSettleFailure;
          } else if (state.locked) {
            const refusal = new DaemonRefusalError(
              {
                code: "OVERLOADED",
                message: "file-locked",
                retry: "afterBackoff",
              },
              new Error("daemon response"),
            );
            options.onSettleError?.(refusal, token);
            preCloseError = refusal;
          } else {
            state.settledContents.push(doc.getText("plainText").toString());
          }
        }
        // The RELEASE. Its failure is what reaches the caller, and it buries
        // the pre-close settle's failure exactly as the provider does.
        if (state.closeFailure) {
          // `settle: false` is a preference, not a promise. A daemon that
          // refuses the release as unsettled makes the provider escalate to a
          // settling close so pending edits survive a transient failure — and
          // that close materializes the artifact on its way out.
          // `settleOnRefusal: false` is the only thing that turns it off.
          if (closeOptions?.settle === false && closeOptions?.settleOnRefusal !== false) {
            state.settleCalls.push(gen);
            if (!state.locked && !state.unmaterialized) {
              state.settledContents.push(doc.getText("plainText").toString());
            }
          }
          throw state.closeFailure;
        }
        if (preCloseError !== null) {
          // The release succeeded over a failed settle. Replicated lineages
          // compact and release cleanly, which is the shape that produces
          // this error; a local-only lineage refuses and the raw refusal is
          // what the escalated settling close ends up throwing.
          if (state.replicated) {
            throw new YdocReleasedWithSettleFailureError(options.path, preCloseError);
          }
          throw preCloseError;
        }
      },
    };
  };
  const capture = createWorkspaceEngineCapture({
    workspaceId,
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: options?.wrapProvider
      ? options.wrapProvider(openProvider)
      : openProvider,
    onError: (context, error) => {
      state.errors.push(context);
      state.errorMessages.push(error instanceof Error ? error.message : String(error));
    },
    ...(options?.monotonic ? { monotonic: options.monotonic } : {}),
    ...(options?.teardownRetryMs ? { teardownRetryMs: options.teardownRetryMs } : {}),
  });
  return { capture, state, loopback, workspaceId, rootPath };
}

/**
 * Open a document and journal one local edit through a renderer mirror.
 *
 * This is the prologue a debt test needs before it can put the path under a
 * lock, and nothing more. Everything a test actually asserts on — when the
 * lock goes on, which failure the fake raises, the order of close and delete,
 * what the journal ends up holding — stays written out in the test, because in
 * most of these the ORDER is the point. A test whose prologue differs at all
 * keeps its own; four do.
 */
async function openWithOneEdit(
  capture: WorkspaceEngineCapture,
  text: string,
  path = "note.md",
): Promise<{
  session: Awaited<ReturnType<WorkspaceEngineCapture["openYDocSession"]>>;
  mirror: Y.Doc;
}> {
  const session = await capture.openYDocSession({
    path,
    onRemoteUpdate: () => undefined,
  });
  const mirror = new Y.Doc();
  Y.applyUpdate(mirror, session.initialUpdate);
  const before = Y.encodeStateVector(mirror);
  mirror.getText("plainText").insert(0, text);
  await session.applyLocalUpdate(Y.encodeStateAsUpdate(mirror, before));
  return { session, mirror };
}

async function expectRemovalOpenRefused(
  capture: WorkspaceEngineCapture,
  path: string,
  inProgress: string,
): Promise<void> {
  const refusal = await capture.openYDocSession({ path, onRemoteUpdate: () => undefined }).then(
    () => null,
    (error: unknown) => error,
  );
  expect(refusal).toMatchObject({
    name: "YDocRemovalInProgressError",
    code: "removal-in-progress",
    workspacePath: path,
  });
  expect((refusal as Error).message).toContain(inProgress);
}

it("replays no deletion history and settles nothing after the file changed outside dohc", async () => {
  // A deletion the lost generation already recorded still appears in any
  // diff, because a diff against a state vector carries the whole delete set.
  // The replacement lacks nothing, so nothing may be journaled into it, and
  // after a stale-target refusal nothing may settle over the outside change.
  const { capture, state } = await lockedRebindCapture("dohc-ydoc-stale-delete-");
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: () => undefined,
  });
  const rendererDoc = new Y.Doc();
  Y.applyUpdate(rendererDoc, session.initialUpdate);
  let before = Y.encodeStateVector(rendererDoc);
  rendererDoc.getText("plainText").insert(0, "abc");
  await session.applyLocalUpdate(Y.encodeStateAsUpdate(rendererDoc, before));
  before = Y.encodeStateVector(rendererDoc);
  rendererDoc.getText("plainText").delete(1, 1);
  await session.applyLocalUpdate(Y.encodeStateAsUpdate(rendererDoc, before));

  state.settleFailure = new DaemonRefusalError(
    { code: "INVALID_PARAMS", message: "conflict-stale-target", retry: "no" },
    new Error("daemon response"),
  );
  await expect(session.settleNow()).rejects.toThrow("conflict-stale-target");
  state.settleFailure = null;
  const journaled = state.journal.length;

  state.generationOptions[0]!.onSessionError?.(
    Object.assign(new Error("daemon exited"), { code: "transport-error" }),
  );
  await expect.poll(() => state.generation, { timeout: 5_000 }).toBe(2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(state.journal).toHaveLength(journaled);
  expect(state.settleCalls).toEqual([1]);
  expect(state.settledContents).toEqual([]);

  await session.close({ settle: false }).catch(() => undefined);
  await capture.stop();
});

it("a destructive delete cancels the detached locked debt instead of recreating the file", async () => {
  const { capture, state } = await lockedRebindCapture("dohc-ydoc-delete-cancel-");
  const { session } = await openWithOneEdit(capture, "deleted edit");

  state.locked = true;
  state.replicated = true;
  await expect(session.close()).rejects.toThrow(/released, but its pre-close settle failed/);

  const finishDelete = await capture.settleAndCloseLiveSessionsForPath("note.md");
  finishDelete(true); // the delete succeeded: the path is provably gone
  state.locked = false;

  await expect
    .poll(() => state.errors.filter((context) => context.includes("close retry")))
    .toHaveLength(1);
  await pastRetryRungs();
  expect(state.generation).toBe(1);
  expect(state.settledContents).toEqual([]);
  await capture.stop();
});

it("a folder move settles and closes a live child session before opening its window", async () => {
  // The move seam's vacate is prefix-based, like the delete seam's. Vacating
  // only the exact fromPath/toPath would let a live Y.Doc session on a
  // folder's child survive into the open window, and its later settle (a
  // reopen's flush, a daemon-armed debounced settle) could materialize the
  // moved-away child path mid-move.
  //
  const { capture, state, rootPath } = await lockedRebindCapture(
    "dohc-ydoc-foldermove-child-vacate-",
  );
  await mkdir(join(rootPath, "dir"), { recursive: true });
  await writeFile(join(rootPath, "dir", "note.md"), "stale artifact\n", "utf8");
  const { session } = await openWithOneEdit(
    capture,
    "child settles before the window opens",
    "dir/note.md",
  );

  const finishMove = await capture.beginFileRename("dir", "moved");
  // GREEN proof 1: the child's edit landed through the move's own vacate
  // settle, before the window ever opened — not through some later,
  // racing settle.
  expect(state.settledContents).toEqual(["child settles before the window opens"]);
  // GREEN proof 2: the session is already gone, so closing it again is a
  // harmless no-op instead of a fresh settle racing the window.
  const settlesAtClose = state.settleCalls.length;
  await session.close();
  expect(state.settleCalls).toHaveLength(settlesAtClose);

  // Refusal side, on the settle door itself: a stray settle on the same
  // handle — the shape a straggling debounced timer would produce — still
  // meets the removal window and refuses there, independent of the vacate
  // above.
  //
  const settleRefusal = await session.settleNow().then(
    () => null,
    (error: unknown) => error,
  );
  expect(
    settleRefusal,
    "drop the removal-window check from the settle door (capture.ts ~2137-2145) -> this settle reaches the daemon instead of refusing.",
  ).toMatchObject({
    name: "YDocRemovalInProgressError",
    code: "removal-in-progress",
    workspacePath: "dir/note.md",
    operation: "settle",
    removalOperation: "move",
  });
  expect((settleRefusal as Error).message).toBe(
    "dohc could not save dir/note.md. dohc is still moving dir. Wait for that to finish. Then save again.",
  );

  // Refusal side, on the open door: the window still covers the child by
  // prefix, so a reopen cannot slip in and recreate the very race the
  // vacate just closed off.
  await expectRemovalOpenRefused(capture, "dir/note.md", "dohc is still moving dir.");

  await finishMove(true);
  await capture.stop();
});

it("checkpoints outage typing before quit and flushes edits queued behind reconnect without daemon calls", async () => {
  const { rootPath, sessions, openProvider, state } = await daemonDeathCapture(
    "outage-checkpoint-",
    "outage-checkpoint",
  );
  const directory = join(rootPath, "recovery");
  const writes = vi.fn((checkpoint) => writeTypingCheckpoint(directory, checkpoint));
  const capture = createWorkspaceEngineCapture({
    workspaceId: "outage-checkpoint",
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: async (options) => ({
      ...(await openProvider(options)),
      objectId: "object",
      versionId: "main",
    }),
    onError: () => undefined,
    writeTypingCheckpoint: writes,
  });
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: () => undefined,
  });
  const renderer = new Y.Doc();
  Y.applyUpdate(renderer, session.initialUpdate);
  typeInto(renderer, session, "base ");
  await session.settleNow();
  state.daemonAlive = false;
  typeInto(renderer, session, "OUTAGE_ONE");
  await expect(session.settleNow()).rejects.toThrow(/closed/i);
  await expect.poll(() => writes.mock.calls.length).toBeGreaterThan(0);
  typeInto(renderer, session, " OUTAGE_TWO");
  typeInto(renderer, session, " OUTAGE_THREE");
  await flushTypingCheckpoints("outage-checkpoint");
  const saved = (await readTypingCheckpoints(directory, "outage-checkpoint"))[0]!.checkpoint;
  expect(saved.text).toBe("base OUTAGE_ONE OUTAGE_TWO OUTAGE_THREE");
  expect(saved.updates).toHaveLength(3);
  expect(new Set(saved.updates.map((u) => u.requestId)).size).toBe(3);
  expect(state.generation).toBe(1);
  await session.close({ shuttingDown: true });
  expect((await readTypingCheckpoints(directory, "outage-checkpoint"))[0]!.checkpoint.text).toBe(
    saved.text,
  );
  state.daemonAlive = true;
  await capture.stop();
  renderer.destroy();
});

it("keeps drawing changes made while the engine is gone in a checkpoint", async () => {
  const workspaceId = "scene-outage-checkpoint";
  const { rootPath, sessions, openProvider, state } = await daemonDeathCapture(
    "scene-outage-checkpoint-",
    workspaceId,
  );
  const directory = join(rootPath, "recovery");
  const capture = createWorkspaceEngineCapture({
    workspaceId,
    rootPath,
    rustEngineSessions: sessions,
    openRustYDocProviderSession: async (options) => ({
      ...(await openProvider(options)),
      contentKind: "scene" as const,
      objectId: "scene",
      versionId: "main",
    }),
    onError: () => {},
    writeTypingCheckpoint: (checkpoint) => writeTypingCheckpoint(directory, checkpoint),
    writeTypingCheckpointSync: (checkpoint) => writeTypingCheckpointSync(directory, checkpoint),
  });
  const session = await capture.openYDocSession({
    path: "drawing.excalidraw",
    contentKind: "scene",
    onRemoteUpdate: () => {},
  });
  const renderer = new Y.Doc();
  Y.applyUpdate(renderer, session.initialUpdate);
  onTestFinished(async () => {
    state.daemonAlive = true;
    await capture.stop();
    renderer.destroy();
  });
  state.daemonAlive = false;
  const draw = (id: string) => {
    const before = Y.encodeStateVector(renderer);
    insertElementRevision(renderer, {
      id,
      type: "rectangle",
      x: 1,
      y: 2,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
    });
    session.applyLocalUpdate(Y.encodeStateAsUpdate(renderer, before));
  };
  draw("outage-stroke");
  await expect(session.settleNow()).rejects.toThrow();
  await flushTypingCheckpoints(workspaceId);
  const [kept] = await readTypingCheckpoints(directory, workspaceId);
  expect(kept!.checkpoint.path).toBe("drawing.excalidraw");
  expect(JSON.parse(kept!.checkpoint.text).elements.map((e: { id: string }) => e.id)).toEqual([
    "outage-stroke",
  ]);
  draw("quit-stroke");
  flushTypingCheckpointsSync(workspaceId);
  const [atQuit] = await readTypingCheckpoints(directory, workspaceId);
  expect(JSON.parse(atQuit!.checkpoint.text).elements.map((e: { id: string }) => e.id)).toEqual([
    "outage-stroke",
    "quit-stroke",
  ]);
});
