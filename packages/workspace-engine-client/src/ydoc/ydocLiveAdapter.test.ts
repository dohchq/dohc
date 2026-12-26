import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import * as ydocProjection from "@dohc/ydoc-projection";
import commonmark from "../../../ydoc-projection/src/fixtures/commonmark-edit-meaning.json";
import * as Y from "yjs";
import { EXCALIDRAW_SCENE_ROOTS } from "@dohc/workspace-contracts/live-documents";
import { EngineRequestDeadlineError } from "../daemon/engineClient";
import {
  DaemonRefusalError,
  isYdocUnsettledCloseRefusal,
  YdocUpdateNotRecordedError,
} from "../live/daemonLiveAdapter";
import type { JsonValue, Request, Response } from "../protocol";
import {
  buildRichdocSeed,
  DEFAULT_RICHDOC_WORKER_SEED_MIN_CHARS,
  ENGINE_DELIVERED_ORIGIN,
  IllFormedUtf16EditError,
  registerDefaultRichdocSeedBuilder,
  RemoteYdocApplyError,
  YDOC_OPEN_DEADLINE_MS,
  YdocOpenTimedOutError,
  YdocResyncNeededError,
  YdocSessionQuarantinedError,
  YdocLiveAdapter,
  YdocOwnerDraftPendingError,
  type EngineTransport,
  type YdocDeliveredHead,
} from "./ydocLiveAdapter";
import { ScriptedTransport } from "../testing/scriptedTransport";
import { YdocLoopbackEngine } from "../testing/ydocLoopbackEngine";
import {
  openEngineYdocProviderSession,
  YdocReleasedWithSettleFailureError,
} from "./ydocProviderSession";
import { YDOC_EVENT, YDOC_METHOD, type YdocSettleResult } from "./ydocWireContract";
import { YdocPendingEdits } from "./ydocPendingEdits";

// A list that reports each refused edit by its key, as a restart-safe owner sees it.
function refusalsInto(refused: (key: string, error: unknown) => void): YdocPendingEdits {
  return new YdocPendingEdits((edits, outcome) => {
    if (outcome.kind !== "refused") return;
    for (const edit of edits) refused(edit.idempotencyKey, outcome.error);
  });
}

const WORKSPACE = "workspace-handle-1";
const VERSION = "version-1";
const PATH = "notes/live.txt";

describe("closing a settled revision", () => {
  it.each(["untouched", "edited"])(
    "settles an absent lineage on close only after an edit (%s)",
    async (state) => {
      const edited = state === "edited";
      const engine = new YdocLoopbackEngine();
      const settle = vi.fn();
      const onSettleError = vi.fn();
      const provider = await openEngineYdocProviderSession({
        transport: {
          ...forwardYdocBlobEgress(engine),
          onEvent: (handler) => engine.onEvent(handler),
          async sendRequest(request) {
            if (request.method === YDOC_METHOD.settle) {
              settle();
              if (!engine.requests.some((request) => request.method === YDOC_METHOD.recordUpdate)) {
                throw new DaemonRefusalError(
                  {
                    code: "INVALID_PARAMS",
                    message: "workspace operation failed",
                    retry: "no",
                  },
                  undefined,
                );
              }
            }
            return engine.sendRequest(request);
          },
        },
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
        onRemoteUpdate: () => undefined,
        scheduleSettle: () => () => undefined,
        onSettleError,
      });
      expect(provider.head).toBe("absent");
      expect(provider.lineage).toBe("absent");
      if (edited) {
        await provider.applyLocalUpdate(
          plaintextUpdate(provider.initialUpdate, (text) => text.insert(0, "first edit")),
        );
      }

      await expect(provider.close()).resolves.toBeUndefined();

      expect(settle).toHaveBeenCalledTimes(edited ? 1 : 0);
      expect(onSettleError).not.toHaveBeenCalled();
      expect(
        engine.requests.filter((request) => request.method === YDOC_METHOD.close),
      ).toHaveLength(1);
    },
  );

  async function fixture(
    onSettled?: (result: YdocSettleResult) => boolean | void | Promise<boolean | void>,
  ) {
    const engine = seedPlaintextEngine("seed");
    const provider = await openEngineYdocProviderSession({
      transport: engine,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      scheduleSettle: () => () => undefined,
      onSettled,
    });
    await provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (text) => text.insert(0, "edited ")),
    );
    return { engine, provider };
  }

  it("settles and verifies once before releasing an unchanged record", async () => {
    const onSettled = vi.fn();
    const { engine, provider } = await fixture(onSettled);
    await provider.settleNow();
    await provider.close();
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
      1,
    );
    expect(onSettled).toHaveBeenCalledOnce();
    expect(engine.activeSessionIds()).toHaveLength(0);
  });

  it("does not certify edits arriving while the settle callback waits", async () => {
    let provider: Awaited<ReturnType<typeof openEngineYdocProviderSession>>;
    const onSettled = vi.fn(async () => {
      if (onSettled.mock.calls.length === 1) {
        await provider.applyLocalUpdate(
          plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) => text.insert(0, "late ")),
        );
      }
    });
    const opened = await fixture(onSettled);
    provider = opened.provider;
    await provider.settleNow();
    await provider.close();
    expect(onSettled).toHaveBeenCalledTimes(2);
  });

  it("withdraws proof when a resync is required without new Y.Doc bytes", async () => {
    const { engine, provider } = await fixture();
    await provider.settleNow();
    engine.emitEvent({
      name: YDOC_EVENT.remoteUpdate,
      seq: 1000,
      sessionGeneration: 1,
      payload: { sessionId: provider.nativeOwner!.sessionId, resyncRequired: true },
    });
    await provider.close();
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
      2,
    );
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.resync)).toHaveLength(
      1,
    );
  });
});

it("keeps owner draft durability distinct from native settlement and preserves it on close", async () => {
  const engine = new YdocLoopbackEngine();
  const path = "notes/owner.md";
  engine.seedFile({
    workspace: WORKSPACE,
    versionId: VERSION,
    path,
    objectId: "owner-object",
    content: "seed",
    contentKind: "richdoc",
  });
  const seedAdapter = new YdocLiveAdapter(engine);
  const seed = await seedAdapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path,
    contentKind: "richdoc",
  });
  engine.markSessionReplicated(seed.sessionId);
  const objectId = seed.objectId;
  await seed.close({ settle: false });
  seedAdapter.dispose();
  let revision = 1;
  let accepted = false;
  const descriptor = () => ({
    binding: {
      workspaceId: "workspace",
      mainVersionId: VERSION,
      objectId,
      lineageClaimId: "a".repeat(64),
      currentPath: path,
      selectorPaths: [path],
      restoreFenceGeneration: 0,
    },
    relayDatabaseNamespace: "relay",
    revision,
    acceptedCursor: accepted ? 1 : 0,
    nativeHeadSequence: 1,
    nativeUnsettled: false,
    outboxId: "outbox",
    pendingBytes: accepted ? 0 : 20,
    state: "active",
  });
  const transport: EngineTransport = {
    ...forwardYdocBlobEgress(engine),
    onEvent: (handler) => engine.onEvent(handler),
    async sendRequest(request) {
      if (request.method === YDOC_METHOD.recordUpdate) {
        const response = await recordUnderClaim(engine, request, "a".repeat(64));
        return {
          ...response,
          result: {
            lineageClaimId: "a".repeat(64),
            lineageOriginatedHere: false,
            ownerDraft: {
              outboxId: "outbox",
              sequence: 2,
              deliveryId: "delivery",
              updateDigest: "b".repeat(64),
              pendingBytes: 40,
              state: "active",
            },
          },
        };
      }
      const response = await engine.sendRequest(request);
      if (request.method === YDOC_METHOD.open || request.method === YDOC_METHOD.resync) {
        return {
          ...response,
          result: {
            ...(response.result as Record<string, JsonValue>),
            lineageClaimId: "a".repeat(64),
            ownerDraft: descriptor(),
          },
        };
      }
      return response;
    },
  };
  const scheduler = settleScheduler();
  const onSettled = vi.fn();
  const onSettleError = vi.fn();
  const provider = await openEngineYdocProviderSession({
    transport,
    workspace: WORKSPACE,
    versionId: VERSION,
    path,
    contentKind: "richdoc",
    onRemoteUpdate: () => undefined,
    onSettled,
    onSettleError,
    scheduleSettle: scheduler.schedule,
  });
  const update = richdocUpdate(provider.initialUpdate, "pending edit");
  await provider.applyLocalUpdate(update);
  await expect(provider.settleNow()).rejects.toBeInstanceOf(YdocOwnerDraftPendingError);
  expect(onSettled).not.toHaveBeenCalled();
  expect(onSettleError.mock.calls.at(-1)?.[0]).toMatchObject({ draft: { pendingBytes: 40 } });
  expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
    0,
  );
  // An accepted echo can contain no new Yjs bytes. Its descriptor still
  // changes the save status, without claiming local Markdown settlement.
  accepted = true;
  engine.emitEvent({
    name: YDOC_EVENT.remoteUpdate,
    seq: 100,
    sessionGeneration: 1,
    payload: { sessionId: provider.nativeOwner!.sessionId, resyncRequired: true },
  });
  await drain();
  expect(scheduler.armed).toHaveLength(1);
  scheduler.fire();
  await vi.waitFor(() =>
    expect(onSettleError.mock.calls.at(-1)?.[0]).toMatchObject({
      draft: { pendingBytes: 0, acceptedCursor: 1 },
    }),
  );
  expect(onSettled).not.toHaveBeenCalled();
  expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
    0,
  );
  await provider.close();
  expect(engine.activeSessionIds()).toHaveLength(0);
  revision = 2;
  const reopened = await openEngineYdocProviderSession({
    transport,
    workspace: WORKSPACE,
    versionId: VERSION,
    path,
    contentKind: "richdoc",
    onRemoteUpdate: () => undefined,
    scheduleSettle: scheduler.schedule,
  });
  expect(ydocProjection.yDocToMarkdown(reopened.doc)).toContain("pending edit");
  await expect(reopened.settleNow()).rejects.toMatchObject({ draft: { revision: 2 } });
  await reopened.close();
});

it("records the owner's typing while a resync is pending, and reads the queue again after it", async () => {
  const engine = new YdocLoopbackEngine();
  const path = "notes/owner.md";
  engine.seedFile({
    workspace: WORKSPACE,
    versionId: VERSION,
    path,
    objectId: "owner-object",
    content: "seed",
    contentKind: "richdoc",
  });
  const seedAdapter = new YdocLiveAdapter(engine);
  const seed = await seedAdapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path,
    contentKind: "richdoc",
  });
  engine.markSessionReplicated(seed.sessionId);
  const objectId = seed.objectId;
  await seed.close({ settle: false });
  seedAdapter.dispose();
  const claim = "a".repeat(64);
  let release!: () => void,
    resyncs = 0,
    pendingBytes = 0;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const draft = {
    binding: {
      workspaceId: "workspace",
      mainVersionId: VERSION,
      objectId,
      lineageClaimId: claim,
      currentPath: path,
      selectorPaths: [path],
      restoreFenceGeneration: 0,
    },
    relayDatabaseNamespace: "relay",
    revision: 1,
    acceptedCursor: 1,
    nativeHeadSequence: 1,
    nativeUnsettled: false,
    outboxId: "outbox",
    pendingBytes: 0,
    state: "active",
  };
  const transport: EngineTransport = {
    ...forwardYdocBlobEgress(engine),
    onEvent: (handler) => engine.onEvent(handler),
    async sendRequest(request) {
      if (request.method === YDOC_METHOD.recordUpdate) {
        const response = await recordUnderClaim(engine, request, claim);
        pendingBytes = 10;
        return {
          ...response,
          result: {
            lineageClaimId: claim,
            lineageOriginatedHere: false,
            ownerDraft: {
              outboxId: "outbox",
              sequence: 1,
              deliveryId: "delivery",
              updateDigest: "b".repeat(64),
              pendingBytes,
              state: "active",
            },
          },
        };
      }
      // A resync reads the owner's queue before the read is held.
      const read = { ...draft, pendingBytes };
      if (request.method === YDOC_METHOD.resync) {
        resyncs++;
        await held;
      }
      const response = await engine.sendRequest(request);
      if (request.method !== YDOC_METHOD.open && request.method !== YDOC_METHOD.resync)
        return response;
      return {
        ...response,
        result: {
          ...(response.result as Record<string, JsonValue>),
          lineageClaimId: claim,
          ownerDraft: read,
        },
      };
    },
  };
  const localEditErrors: unknown[] = [],
    sessionErrors: unknown[] = [];
  const provider = await openEngineYdocProviderSession({
    transport,
    workspace: WORKSPACE,
    versionId: VERSION,
    path,
    contentKind: "richdoc",
    onRemoteUpdate: () => undefined,
    scheduleSettle: settleScheduler().schedule,
    onLocalEditError: (error) => localEditErrors.push(error),
    onSessionError: (error) => sessionErrors.push(error),
  });
  // A collaborator's edit reached the owner's queue, so the engine asks the editor to read it.
  engine.emitEvent({
    name: YDOC_EVENT.remoteUpdate,
    seq: 100,
    sessionGeneration: 1,
    payload: { sessionId: provider.nativeOwner!.sessionId, resyncRequired: true },
  });
  await drain();
  expect(resyncs).toBe(1);

  await provider.applyLocalUpdate(
    richdocUpdate(Y.encodeStateAsUpdate(provider.doc), "typed while reading"),
  );
  release();
  await drain();
  // The held read saw an empty queue. Its answer must not say the typed edit was saved.
  await expect(provider.settleNow()).rejects.toMatchObject({ draft: { pendingBytes: 10 } });
  expect(resyncs).toBe(2);
  await provider.applyLocalUpdate(
    richdocUpdate(Y.encodeStateAsUpdate(provider.doc), "typed after reading"),
  );
  expect(
    engine.requests.filter(
      (request) =>
        request.method === YDOC_METHOD.recordUpdate &&
        (request.params as { sessionId: string }).sessionId === provider.nativeOwner!.sessionId,
    ),
  ).toHaveLength(2);
  const markdown = ydocProjection.yDocToMarkdown(provider.doc);
  expect(markdown).toContain("typed while reading");
  expect(markdown).toContain("typed after reading");
  expect(localEditErrors).toEqual([]);
  expect(sessionErrors).toEqual([]);
  await provider.evict();
});

it("retains CommonMark sources and an edited paragraph through client reopen and reconnect", async () => {
  for (const number of [213, 556, 572, 619]) {
    const example = commonmark.examples.find((row) => row.example === number)!;
    const source = example.markdown + "\n\nEditable paragraph.\n";
    const sourceSha256 = createHash("sha256").update(source).digest("hex");
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "commonmark.md",
      content: source,
      contentKind: "richdoc",
    });
    const open = () =>
      openEngineYdocProviderSession({
        transport: engine,
        workspace: WORKSPACE,
        versionId: VERSION,
        path: "commonmark.md",
        contentKind: "richdoc",
        onRemoteUpdate() {},
        scheduleSettle: () => () => {},
      });
    const first = await open();
    const projectionSha256 = first.doc.getMap("meta").get("dohcMarkdownSourceProjectionSha256");
    const assertSource = (doc: Y.Doc) => {
      expect(doc.getMap("meta").get("dohcMarkdownSource")).toBe(source);
      expect(doc.getMap("meta").get("dohcMarkdownSourceSha256")).toBe(sourceSha256);
      expect(doc.getMap("meta").get("dohcMarkdownSourceProjectionSha256")).toBe(projectionSha256);
      expect(ydocProjection.yDocToMarkdown(doc)).toContain("Changed paragraph.");
      expect(ydocProjection.yDocToMarkdown(doc)).not.toContain("Editable paragraph.");
    };
    await first.applyLocalUpdate(
      ydocProjection.documentEditUpdate(
        Y.encodeStateAsUpdate(first.doc),
        { find: "Editable paragraph.", replacement: "Changed paragraph." },
        { keepBlocks: true },
      )!,
      { armSettle: false },
    );
    assertSource(first.doc);
    const sessionId = first.nativeOwner!.sessionId;
    engine.markSessionReplicated(sessionId);
    await first.evict();

    const reopened = await open();
    expect(reopened.lineage).toBe("existing");
    expect(reopened.headSha256).toBe(sourceSha256);
    assertSource(reopened.doc);
    await reopened.nativeOwner!.resyncIfNeeded();
    await reopened.evict();

    const reconnected = await open();
    assertSource(reconnected.doc);
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
      0,
    );
    await reconnected.evict();
  }
});

it("resyncs a native invalidation into an open provider without losing its durable local edit", async () => {
  const engine = seedPlaintextEngine("seed");
  const adapter = new YdocLiveAdapter({
    ...forwardYdocBlobEgress(engine),
    sendRequest: (request) => engine.sendRequest(request),
    onEvent: (handler) =>
      engine.onEvent((event) =>
        handler(
          event.name === YDOC_EVENT.remoteUpdate
            ? {
                ...event,
                payload: {
                  sessionId: (event.payload as { sessionId: string }).sessionId,
                  resyncRequired: true,
                },
              }
            : event,
        ),
      ),
  });
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  await session.applyLocalTextEdit({ root: "plainText", index: 4, insert: " local" });
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(session.doc));
  const vector = Y.encodeStateVector(peer);
  peer.getText("plainText").insert(0, "remote ");
  let resolveUpdate!: () => void;
  const updated = new Promise<void>((resolve) => {
    resolveUpdate = resolve;
  });
  session.onRemoteUpdate(() => {
    if (session.doc.getText("plainText").toString() === "remote seed local") resolveUpdate();
  });
  const errors: YdocResyncNeededError[] = [];
  session.onResyncNeeded((error) => errors.push(error));
  engine.applyRemoteUpdate(session.sessionId, Y.encodeStateAsUpdate(peer, vector));
  await updated;
  expect(errors.map((error) => error.reason)).toEqual(["native-state-changed"]);
  expect(engine.sessionText(session.sessionId)).toBe("remote seed local");
  expect(session.doc.getText("plainText").toString()).toBe("remote seed local");
  expect(engine.requests.filter((request) => request.method === YDOC_METHOD.resync)).toHaveLength(
    1,
  );
  const before = engine.requests.length;
  engine.emitEvent({
    name: YDOC_EVENT.remoteUpdate,
    seq: 100,
    sessionGeneration: 1,
    payload: { sessionId: "closed-other-session", resyncRequired: true },
  });
  expect(engine.requests).toHaveLength(before);
  peer.destroy();
  await session.close();
  adapter.dispose();
});

it("retries a resync refused for egress capacity and keeps the edit made meanwhile", async () => {
  const engine = seedPlaintextEngine("seed"),
    scheduler = settleScheduler();
  const refusal = new DaemonRefusalError(
    { code: "OVERLOADED", message: "blob-egress-capacity", retry: "afterBackoff" },
    new Error("daemon response"),
  );
  let resyncs = 0;
  const transport: EngineTransport = {
    ...forwardYdocBlobEgress(engine),
    onEvent: (handler) =>
      engine.onEvent((event) =>
        handler(
          event.name === YDOC_EVENT.remoteUpdate
            ? {
                ...event,
                payload: {
                  sessionId: (event.payload as { sessionId: string }).sessionId,
                  resyncRequired: true,
                },
              }
            : event,
        ),
      ),
    async sendRequest(request) {
      if (request.method === YDOC_METHOD.resync && ++resyncs === 1) throw refusal;
      return engine.sendRequest(request);
    },
  };
  const provider = await openEngineYdocProviderSession({
    transport,
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
    onRemoteUpdate() {},
    scheduleSettle: scheduler.schedule,
  });
  const peer = new Y.Doc();
  Y.applyUpdate(peer, provider.initialUpdate);
  const vector = Y.encodeStateVector(peer);
  peer.getText("plainText").insert(0, "remote ");
  engine.applyRemoteUpdate(provider.nativeOwner!.sessionId, Y.encodeStateAsUpdate(peer, vector));
  await drain();
  expect(resyncs).toBe(1);
  await provider.applyLocalUpdate(
    plaintextUpdate(provider.initialUpdate, (text) => text.insert(4, " local")),
    { armSettle: false },
  );
  expect(
    scheduler.armed,
    "drop blob-egress-capacity from the transient set -> no retry is armed",
  ).toHaveLength(1);
  scheduler.fire();
  await drain();
  expect(resyncs).toBe(2);
  expect(provider.doc.getText("plainText").toString()).toBe("remote seed local");
  expect(engine.sessionText(provider.nativeOwner!.sessionId)).toBe("remote seed local");
  await provider.close();
  peer.destroy();
});

function resyncRequestTransport(
  engine: YdocLoopbackEngine,
  onResync: () => Promise<void>,
): EngineTransport {
  return {
    ...forwardYdocBlobEgress(engine),
    onEvent: (handler) =>
      engine.onEvent((event) =>
        handler(
          event.name === YDOC_EVENT.remoteUpdate
            ? {
                ...event,
                payload: {
                  sessionId: (event.payload as { sessionId: string }).sessionId,
                  resyncRequired: true,
                },
              }
            : event,
        ),
      ),
    async sendRequest(request) {
      if (request.method === YDOC_METHOD.resync) await onResync();
      return engine.sendRequest(request);
    },
  };
}

it("waits out a pending resync before it saves, instead of failing the save", async () => {
  const engine = seedPlaintextEngine("seed");
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const adapter = new YdocLiveAdapter(resyncRequestTransport(engine, () => held));
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  const peer = new Y.Doc();
  Y.applyUpdate(peer, session.initialUpdate);
  const vector = Y.encodeStateVector(peer);
  peer.getText("plainText").insert(0, "remote ");
  engine.applyRemoteUpdate(session.sessionId, Y.encodeStateAsUpdate(peer, vector));
  await drain();

  const saved = session.settle();
  await drain();
  expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
    0,
  );
  release();
  await expect(saved).resolves.toMatchObject({ materialized: true });
  expect(session.doc.getText("plainText").toString()).toBe("remote seed");
  peer.destroy();
  await session.close();
  adapter.dispose();
});

function seedPlaintextEngine(content = ""): YdocLoopbackEngine {
  const engine = new YdocLoopbackEngine();
  engine.seedFile({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    content,
    contentKind: "plaintext",
  });
  return engine;
}

type BlobHandler = Parameters<NonNullable<EngineTransport["onBlob"]>>[0];
const forwardedBlobHandlers = new WeakMap<YdocLoopbackEngine, Set<BlobHandler>>();

function forwardYdocBlobEgress(
  engine: YdocLoopbackEngine,
): Pick<EngineTransport, "helloAck" | "onBlob"> {
  return {
    helloAck: engine.helloAck,
    onBlob: (handler) => {
      let handlers = forwardedBlobHandlers.get(engine);
      if (handlers === undefined) {
        handlers = new Set();
        forwardedBlobHandlers.set(engine, handlers);
      }
      handlers.add(handler);
      const unsubscribeEngine = engine.onBlob(handler);
      return () => {
        handlers.delete(handler);
        unsubscribeEngine();
      };
    },
  };
}

function emitYdocBlob(engine: YdocLoopbackEngine, requestId: number, bytes: Uint8Array): void {
  for (const handler of forwardedBlobHandlers.get(engine) ?? []) {
    handler({
      requestId,
      streamId: requestId,
      totalBytes: bytes.byteLength,
      bytes,
    });
  }
}

// The loopback keeps no lineage claims. A transport that answers with a claim
// plays the engine for it: it refuses an update made against another claim,
// records the rest in the loopback's unclaimed lineage, and answers with the
// claim it serves.
async function recordUnderClaim(
  engine: YdocLoopbackEngine,
  request: Request,
  claim: string | null,
  lineageOriginatedHere = false,
): Promise<Response> {
  const params = request.params as Record<string, JsonValue>;
  if (params.expectedLineageClaimId !== claim) {
    throw new DaemonRefusalError(
      { code: "INVALID_PARAMS", message: "ydoc-lineage-stale", retry: "no" },
      undefined,
    );
  }
  const response = await engine.sendRequest({
    ...request,
    params: { ...params, expectedLineageClaimId: null },
  });
  return {
    ...response,
    result: {
      ...(response.result as Record<string, JsonValue>),
      lineageClaimId: claim,
      lineageOriginatedHere,
    },
  };
}

function plaintextUpdate(initialUpdate: Uint8Array, edit: (text: Y.Text) => void): Uint8Array {
  const mirror = new Y.Doc();
  mirror.getMap("frontmatter");
  mirror.getMap("meta");
  mirror.getXmlFragment("body");
  const text = mirror.getText("plainText");
  Y.applyUpdate(mirror, initialUpdate);
  const before = Y.encodeStateVector(mirror);
  edit(text);
  return Y.encodeStateAsUpdate(mirror, before);
}

function richdocUpdate(initialUpdate: Uint8Array, text: string): Uint8Array {
  const mirror = new Y.Doc();
  mirror.getMap("frontmatter");
  mirror.getMap("meta");
  const sequence = mirror.getText("sequence");
  Y.applyUpdate(mirror, initialUpdate);
  const before = Y.encodeStateVector(mirror);
  const paragraph = new Y.XmlElement("block");
  paragraph.setAttribute("type", "paragraph");
  paragraph.setAttribute("path", [] as never);
  sequence.insertEmbed(0, paragraph, {});
  sequence.insert(1, text, {});
  return Y.encodeStateAsUpdate(mirror, before);
}

describe("seeding an absent lineage", () => {
  const recordedUpdates = (engine: YdocLoopbackEngine, seed: boolean) =>
    engine.requests.flatMap((request) => {
      if (request.method !== YDOC_METHOD.recordUpdate) return [];
      const params = request.params as { seed?: boolean; updateBase64: string };
      return (params.seed === true) === seed
        ? [new Uint8Array(Buffer.from(params.updateBase64, "base64"))]
        : [];
    });
  const clientsOf = (update: Uint8Array) =>
    new Set(Y.decodeUpdate(update).structs.map((struct) => struct.id.client));

  async function seedFor(
    contentKind: "plaintext" | "richdoc",
    content: string,
    headMomentId: string,
  ): Promise<Uint8Array> {
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content,
      contentKind,
      headMomentId,
    });
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind,
    });
    await session.close({ settle: false });
    adapter.dispose();
    const seeds = recordedUpdates(engine, true);
    expect(seeds).toHaveLength(1);
    return seeds[0]!;
  }

  it.each(["plaintext", "richdoc"] as const)(
    "sends the same %s seed from every device that opens the same head",
    async (contentKind) => {
      const content = "# Shared\n\nStarting together.\n";
      const first = await seedFor(contentKind, content, "replicated-moment");
      expect(await seedFor(contentKind, content, "replicated-moment")).toEqual(first);
      // A later head with the same text, as after a delete and recreate, seeds
      // under another client, so its lineage never reuses the first claim.
      const later = await seedFor(contentKind, content, "later-moment");
      expect(later).not.toEqual(first);
      expect(clientsOf(later)).not.toEqual(clientsOf(first));
    },
  );

  async function openUnder(content: string, seedSchemaVersion?: number) {
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content,
      contentKind: "richdoc",
    });
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        const response = await engine.sendRequest(request);
        if (request.method !== YDOC_METHOD.open || seedSchemaVersion === undefined) return response;
        const result = { ...(response.result as Record<string, JsonValue>), seedSchemaVersion };
        return { id: response.id, result };
      },
    };
    const adapter = new YdocLiveAdapter(transport);
    let refusal: unknown;
    try {
      const session = await adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "richdoc",
        largeSeed: { workspaceId: "workspace-1", maxBytes: 1024 * 1024 },
      });
      await session.close({ settle: false });
    } catch (error) {
      refusal = error;
    } finally {
      adapter.dispose();
    }
    return { engine, refusal, seeds: recordedUpdates(engine, true) };
  }

  it.each([
    ["a link on inline code", "Run [`npm install`](https://docs.example/install) first.\n"],
    ["a note past the relay's capacity", "a\n\n".repeat(29_000)],
  ])("refuses to seed %s and releases the session", async (_name, content) => {
    const { engine, refusal, seeds } = await openUnder(content);
    expect(refusal).toMatchObject({ code: "note-does-not-fit" });
    expect(seeds).toHaveLength(0);
    expect(engine.activeSessionIds()).toEqual([]);
  });

  describe("a seed past the in-band cap", () => {
    const longPath = "notes/long.md";
    const content =
      "# Long\n\n" + "A paragraph of a long note, written outside dohc.\n\n".repeat(1_100);
    const largeSeed = { workspaceId: "workspace-1", maxBytes: 64 * 1024 };
    const seedLongNote = () => {
      const engine = new YdocLoopbackEngine();
      engine.seedFile({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: longPath,
        content,
        contentKind: "richdoc",
      });
      return engine;
    };
    const openLong = (adapter: YdocLiveAdapter, withLargeSeed: boolean) =>
      adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: longPath,
        contentKind: "richdoc",
        ...(withLargeSeed ? { largeSeed } : {}),
      });

    it("reads it as a blob within the open's limit and seeds the same document", async () => {
      expect(Buffer.byteLength(content)).toBeGreaterThan(48 * 1024);
      const engine = seedLongNote();
      const adapter = new YdocLiveAdapter(engine);
      await expect(openLong(adapter, false)).rejects.toThrow("ydoc-seed-too-large");

      const session = await openLong(adapter, true);
      expect(
        engine.requests.filter((request) => request.method === "versionedText.readBlob"),
      ).toHaveLength(1);
      expect(recordedUpdates(engine, true)).toHaveLength(1);
      const opened = new Y.Doc();
      Y.applyUpdate(opened, session.initialUpdate);
      expect(ydocProjection.yDocToMarkdown(opened)).toBe(
        ydocProjection.yDocToMarkdown(ydocProjection.markdownToYDoc(content)),
      );
      await session.close({ settle: false });
      adapter.dispose();
    });

    it("refuses a blob that does not match the digest the open named", async () => {
      const engine = seedLongNote();
      const blobReads = new Set<number>();
      const transport: EngineTransport = {
        helloAck: engine.helloAck,
        onEvent: (handler) => engine.onEvent(handler),
        onBlob: (handler) =>
          engine.onBlob((blob) => {
            if (!blobReads.has(blob.requestId)) return handler(blob);
            const bytes = new Uint8Array(blob.bytes);
            bytes[0] = bytes[0]! ^ 1;
            handler({ ...blob, bytes });
          }),
        async sendRequest(request) {
          if (request.method === "versionedText.readBlob") blobReads.add(request.id);
          return engine.sendRequest(request);
        },
      };
      const adapter = new YdocLiveAdapter(transport);
      await expect(openLong(adapter, true)).rejects.toThrow("does not match the digest");
      expect(recordedUpdates(engine, true)).toEqual([]);
      expect(engine.activeSessionIds()).toEqual([]);
      adapter.dispose();
    });
  });
});

describe("scene artifact seed admission", () => {
  it("rejects text seed content for a scene without recording it as Markdown", async () => {
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "drawings/board.excalidraw",
      content: '{"type":"excalidraw","elements":[]}',
      contentKind: "scene",
    });
    const adapter = new YdocLiveAdapter(engine);

    await expect(
      adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: "drawings/board.excalidraw",
        contentKind: "scene",
      }),
    ).rejects.toMatchObject({
      name: "YdocAdapterError",
      code: "response-mismatch",
      message:
        "The engine returned text seed content for a scene. The engine must seed scenes in the initial Y.Doc update.",
    });
    expect(engine.recordedUpdates).toHaveLength(0);
    expect(engine.activeSessionIds()).toHaveLength(0);
    adapter.dispose();
  });
});

function findPartiallyAppliedMalformedUpdate(fullUpdate: Uint8Array): Uint8Array {
  for (let cut = 1; cut < fullUpdate.byteLength; cut += 1) {
    const candidate = fullUpdate.slice(0, cut);
    const scratch = new Y.Doc();
    const text = scratch.getText("plainText");
    try {
      Y.applyUpdate(scratch, candidate);
    } catch {
      if (text.length > 0) return candidate;
    }
  }
  throw new Error("The fixture did not expose a non-atomic Yjs apply prefix.");
}

// A stand-in for the settle scheduler the provider builds when the caller does
// not supply one (`setTimeout` + `clearTimeout`). It is faithful on the three
// behaviors the provider depends on: the delay reaches the timer, a canceller
// cancels only the timer it was issued for, and a timer that already fired can
// no longer be cancelled — `fire` removes the entry before running it, exactly
// as the event loop does.
function settleScheduler(): {
  armed: ReadonlyArray<{ fn: () => void; ms: number }>;
  delays: number[];
  schedule: (fn: () => void, ms: number) => () => void;
  fire: () => void;
} {
  const armed: Array<{ fn: () => void; ms: number }> = [];
  const delays: number[] = [];
  return {
    armed,
    delays,
    schedule(fn, ms) {
      const entry = { fn, ms };
      armed.push(entry);
      delays.push(ms);
      return () => {
        const index = armed.indexOf(entry);
        if (index >= 0) armed.splice(index, 1);
      };
    },
    fire() {
      const entry = armed.shift();
      if (entry === undefined) {
        throw new Error("No settle timer is armed.");
      }
      entry.fn();
    },
  };
}

// Drain the microtask queue to quiescence. Draining only until the expected
// thing happened stops one tick before anything that happens after it, which
// is how an assertion about what the provider did not do passes without ever
// discriminating.
async function drain(): Promise<void> {
  for (let tick = 0; tick < 100; tick += 1) await Promise.resolve();
}

describe("YdocLiveAdapter", () => {
  it("refuses scene settlement and retains its lineage on close", async () => {
    const materialized: Array<{ path: string; content: string }> = [];
    const engine = new YdocLoopbackEngine({
      materialize: (input) => materialized.push(input),
    });
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "drawing.excalidraw",
      contentKind: "scene",
    });
    await session.applyLocalEdit((doc) => {
      doc.getMap(EXCALIDRAW_SCENE_ROOTS.revisions).set("revision", "one");
    });

    await expect(session.settle()).rejects.toThrow(
      "The Y.Doc loopback cannot project scene documents. Use the workspace engine to settle scenes.",
    );
    expect(materialized).toHaveLength(0);
    expect(
      engine.responses.some((response) => {
        const result = response.result as Record<string, unknown>;
        return result.materialized === true;
      }),
    ).toBe(false);

    await expect(session.close({ settle: true })).rejects.toThrow(
      "The Y.Doc loopback cannot project scene documents. Use the workspace engine to settle scenes.",
    );
    expect(engine.activeSessionIds()).toHaveLength(1);

    await expect(session.close()).resolves.toBeUndefined();
    expect(engine.activeSessionIds()).toHaveLength(0);

    const reopened = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "drawing.excalidraw",
      contentKind: "scene",
    });
    expect(reopened.lineage).toBe("existing");
    expect(reopened.doc.getMap(EXCALIDRAW_SCENE_ROOTS.revisions).get("revision")).toBe("one");
    await reopened.close({ settle: false });
    adapter.dispose();
  });

  it("permits one captured seed, rejects a second seed, and keeps normal edits working", async () => {
    const engine = seedPlaintextEngine("captured seed");
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(engine.recordedUpdates).toHaveLength(1);
    expect(session.doc.getText("plainText").toString()).toBe("captured seed");

    const secondSeed = new Y.Doc();
    secondSeed.getText("plainText").insert(0, "second seed");
    await expect(
      Promise.resolve().then(() => session.applySeedUpdate(Y.encodeStateAsUpdate(secondSeed))),
    ).rejects.toMatchObject({
      name: "YdocAdapterError",
      code: "seed-not-permitted",
      message: "The session already has existing lineage.",
    });
    expect(session.lineage).toBe("absent");

    await expect(
      session.applyLocalUpdate(
        plaintextUpdate(session.initialUpdate, (text) => {
          text.insert(text.length, " and normal edit");
        }),
      ),
    ).resolves.toMatchObject({ seq: 2 });
    expect(session.doc.getText("plainText").toString()).toBe("captured seed and normal edit");

    await session.close({ settle: true });
    adapter.dispose();
  });

  it("rejects and quarantines an opaque ill-formed edit without wedging Yjs", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(() =>
      session.applyLocalEdit((doc) => {
        doc.getText("plainText").insert(0, "\ud800");
      }),
    ).toThrow(IllFormedUtf16EditError);
    expect(engine.recordedUpdates).toHaveLength(0);
    expect(engine.requests.map((request) => request.method)).not.toContain(
      YDOC_METHOD.recordUpdate,
    );
    const text = session.doc.getText("plainText").toString();
    expect(text.charCodeAt(0)).toBe(0xd800);
    expect(() =>
      session.applyLocalEdit((doc) => {
        doc.getText("plainText").insert(1, "safe");
      }),
    ).toThrow(YdocSessionQuarantinedError);
    expect(engine.recordedUpdates).toHaveLength(0);

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("rejects a split masked behind offsetting U+FFFD deletions (BYPASS-1)", async () => {
    // A single raw transaction deletes two pre-existing U+FFFD while a
    // mid-surrogate split adds two, netting to zero. Aggregate counting
    // misses it; deleted-U+FFFD accounting rejects it. Divergence vs the real
    // engine: yrs="😀x" vs editor="�x�"
    // (crates/dohc-engine-collab).
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    // The pre-existing U+FFFD arrives the way a REMOTE update would
    // (ENGINE_DELIVERED_ORIGIN bypasses the local-edit validator below) — a
    // captured file whose own bytes hold raw U+FFFD can no longer open as a
    // live session at all: the seed is now a real LOCAL_EDITOR_ORIGIN
    // recordUpdate, and this same validator would refuse it before
    // the session ever existed.
    session.doc.transact(() => {
      session.doc.getText("plainText").insert(0, "��😀");
    }, ENGINE_DELIVERED_ORIGIN);

    expect(() =>
      session.applyLocalEdit((doc) => {
        const text = doc.getText("plainText");
        text.delete(0, 2);
        text.insert(1, "x");
      }),
    ).toThrow(IllFormedUtf16EditError);
    expect(engine.recordedUpdates).toHaveLength(0);
    expect(engine.requests.map((request) => request.method)).not.toContain(
      YDOC_METHOD.recordUpdate,
    );

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("treats a failed remote apply prefix as authoritative and converges on full delivery", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const source = new Y.Doc();
    const sourceText = source.getText("plainText");
    for (let index = 0; index < 400; index += 1) {
      sourceText.insert(sourceText.length, `${index.toString(16)}·`);
    }
    const fullUpdate = Y.encodeStateAsUpdate(source);
    const malformed = findPartiallyAppliedMalformedUpdate(fullUpdate);
    const surfacedErrors: RemoteYdocApplyError[] = [];
    session.onRemoteApplyError(() => {
      throw new Error("listener failure");
    });
    session.onRemoteApplyError((error) => {
      surfacedErrors.push(error);
    });

    expect(() => engine.emitRemoteUpdate(session.sessionId, malformed)).not.toThrow();

    const surfaced = surfacedErrors[0];
    expect(surfaced).toBeInstanceOf(RemoteYdocApplyError);
    expect(session.doc.getText("plainText").length).toBeGreaterThan(0);
    expect(Array.from(surfaced?.postAttemptStateUpdate ?? [])).toEqual(
      Array.from(session.currentStateUpdate()),
    );

    engine.applyRemoteUpdate(session.sessionId, fullUpdate);

    expect(session.doc.getText("plainText").toString()).toBe(sourceText.toString());
    expect(Array.from(Y.encodeStateVector(session.doc))).toEqual(
      Array.from(Y.encodeStateVector(source)),
    );

    await session.close({ settle: true });
    adapter.dispose();
  });

  it("resyncs and replays a refused update, then journals subsequent edits", async () => {
    const engine = seedPlaintextEngine();
    const recordFailure = new Error("injected one-shot record refusal");
    let refuseNextRecord = true;
    const recordActors: Array<string | undefined> = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          recordActors.push((request.params as { actorOriginId?: string }).actorOriginId);
          if (refuseNextRecord) {
            refuseNextRecord = false;
            throw recordFailure;
          }
        }
        return engine.sendRequest(request);
      },
    };
    const adapter = new YdocLiveAdapter(transport);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });

    const first = session.applyLocalUpdate(
      plaintextUpdate(session.initialUpdate, (text) => {
        text.insert(0, "first");
      }),
      { actorOriginId: "actor-first" },
    );
    const second = session.applyLocalTextEdit(
      {
        root: "plainText",
        index: 5,
        insert: " second",
      },
      { actorOriginId: "actor-second" },
    );
    await Promise.all([first, second]);
    const settled = await session.settle();

    expect(settled.content).toBe("first second");
    expect(engine.recordedUpdates).toHaveLength(2);
    expect(recordActors).toEqual(["actor-first", "actor-first", "actor-second"]);
    expect(engine.requests.filter((request) => request.method === "ydoc.resync")).toHaveLength(1);
    await session.close({ settle: false });
    adapter.dispose();
  });

  it("replaces an independently rooted lineage and binds later writes to the winner claim", async () => {
    const engine = seedPlaintextEngine("losing root");
    const winner = new Y.Doc();
    winner.getText("plainText").insert(0, "winning root");
    const winnerUpdate = Y.encodeStateAsUpdate(winner);
    let recordCount = 0;
    let claim: string | null = null;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.open) {
          const response = await engine.sendRequest(request);
          return {
            ...response,
            result: {
              ...(response.result as Record<string, unknown>),
              lineageClaimId: null,
            },
          };
        }
        if (request.method === YDOC_METHOD.recordUpdate) {
          recordCount += 1;
          return recordUnderClaim(engine, request, claim);
        }
        if (request.method === YDOC_METHOD.resync) {
          claim = "winning-claim";
          emitYdocBlob(engine, request.id, winnerUpdate);
          return {
            id: request.id,
            result: {
              lineageClaimId: "winning-claim",
              headSha256: null,
              lineageOriginatedHere: false,
              recoveredPaths: ["notes/live (recovered).txt"],
              artifactAssets: [],
            },
          };
        }
        return engine.sendRequest(request);
      },
    };
    const adapter = new YdocLiveAdapter(transport);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const losingDoc = session.doc;
    const replacements: Array<{ doc: Y.Doc; recoveredPaths: string[] }> = [];
    session.onLineageReplaced((doc, recoveredPaths) => {
      replacements.push({ doc, recoveredPaths });
    });

    await session.resync();

    expect(session.doc).not.toBe(losingDoc);
    expect(session.doc.getText("plainText").toString()).toBe("winning root");
    expect(losingDoc.getText("plainText").toString()).toBe("losing root");
    expect(replacements).toEqual([
      {
        doc: session.doc,
        recoveredPaths: ["notes/live (recovered).txt"],
      },
    ]);

    await session.applyLocalTextEdit({
      root: "plainText",
      index: "winning root".length,
      insert: " fresh",
    });
    expect(recordCount).toBe(2);
    await session.close({ settle: false });
    adapter.dispose();
  });

  it("stores an image after the edits before it, under the lineage they claimed", async () => {
    const engine = seedPlaintextEngine("text");
    const asset = {
      id: "image",
      mimeType: "image/png",
      created: 3,
      ref: "assets/excalidraw/image.png",
      sha256: "a".repeat(64),
    };
    const calls: { method: string; params: unknown }[] = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        calls.push({ method: request.method, params: request.params });
        if (request.method === YDOC_METHOD.putSceneAsset) {
          return { id: request.id, result: { status: "stored", asset } };
        }
        if (request.method !== YDOC_METHOD.recordUpdate) return engine.sendRequest(request);
        const response = await engine.sendRequest({
          ...request,
          params: {
            ...(request.params as Record<string, JsonValue>),
            expectedLineageClaimId: null,
          },
        });
        return {
          ...response,
          result: {
            ...(response.result as Record<string, unknown>),
            lineageClaimId: "claimed-by-the-edit",
            lineageOriginatedHere: true,
          },
        };
      },
    };
    const adapter = new YdocLiveAdapter(transport);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const edit = session.applyLocalTextEdit({ root: "plainText", index: 4, insert: "!" });
    const put = session.putSceneAsset({
      id: "image",
      mimeType: "image/png",
      created: 3,
      bytes: new Uint8Array([1, 2, 3]),
      reservedBytes: 7,
    });
    await edit;
    expect(await put).toEqual({ status: "stored", asset });
    expect(calls.map((call) => call.method).slice(-2)).toEqual([
      YDOC_METHOD.recordUpdate,
      YDOC_METHOD.putSceneAsset,
    ]);
    expect(calls.at(-1)?.params).toMatchObject({
      expectedLineageClaimId: "claimed-by-the-edit",
      contentBase64: "AQID",
      reservedBytes: 7,
    });
    await session.close();
    adapter.dispose();
  });

  it("never replays a refused losing-lineage edit into the winner", async () => {
    const engine = seedPlaintextEngine("losing root");
    const winner = new Y.Doc();
    winner.getText("plainText").insert(0, "winning root");
    const winnerUpdate = Y.encodeStateAsUpdate(winner);
    let records = 0;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          records += 1;
          if (records > 1) throw new Error("ydoc-lineage-stale");
          const response = await engine.sendRequest(request);
          return {
            ...response,
            result: {
              ...(response.result as Record<string, unknown>),
              lineageClaimId: "losing-claim",
              lineageOriginatedHere: true,
            },
          };
        }
        if (request.method === YDOC_METHOD.resync) {
          emitYdocBlob(engine, request.id, winnerUpdate);
          return {
            id: request.id,
            result: {
              lineageClaimId: "winning-claim",
              headSha256: null,
              lineageOriginatedHere: false,
              recoveredPaths: ["notes/live (recovered).txt"],
              artifactAssets: [],
            },
          };
        }
        return engine.sendRequest(request);
      },
    };
    const adapter = new YdocLiveAdapter(transport);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(session.lineageClaimId).toBe("losing-claim");
    const losingDoc = session.doc;
    const replacements: Y.Doc[] = [];
    session.onLineageReplaced((doc) => replacements.push(doc));

    await expect(
      session.applyLocalTextEdit({
        root: "plainText",
        index: "losing root".length,
        insert: " preserved edit",
      }),
    ).rejects.toMatchObject({ code: "lineage-changed" });

    await vi.waitFor(() => expect(replacements).toHaveLength(1));
    expect(session.doc).toBe(replacements[0]);
    expect(losingDoc.getText("plainText").toString()).toBe("losing root preserved edit");
    expect(session.doc.getText("plainText").toString()).toBe("winning root");
    expect(session.lineageClaimId).toBe("winning-claim");
    expect(session.missingLocalState).toBe(false);
    expect(records).toBe(2);

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("always sends ydoc.close after an unrecoverable poisoned record chain", async () => {
    const engine = seedPlaintextEngine();
    const recordFailure = new Error("injected record refusal");
    const resyncFailure = new Error("injected resync refusal");
    const transport = new ScriptedTransport(engine);
    transport.fail(YDOC_METHOD.recordUpdate, recordFailure);
    transport.fail(YDOC_METHOD.resync, resyncFailure);
    const adapter = new YdocLiveAdapter(transport);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });

    await expect(
      session.applyLocalUpdate(
        plaintextUpdate(session.initialUpdate, (text) => {
          text.insert(0, "refused");
        }),
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining(resyncFailure.message),
      cause: recordFailure,
    });
    await expect(session.close({ settle: false })).resolves.toBeUndefined();

    expect(transport.requests.at(-1)?.method).toBe(YDOC_METHOD.close);
    expect(() =>
      session.applyLocalTextEdit({
        root: "plainText",
        index: 0,
        insert: "closed",
      }),
    ).toThrowError(/closed/i);
    adapter.dispose();
  });

  it("journals a pending record before eviction reaches the transport", async () => {
    const engine = seedPlaintextEngine();
    const methods: string[] = [];
    let releaseRecord = (): void => {
      throw new Error("The record gate was not installed.");
    };
    const recordHeld = new Promise<void>((resolve) => {
      releaseRecord = resolve;
    });
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        methods.push(request.method);
        if (request.method === YDOC_METHOD.recordUpdate) {
          await recordHeld;
          return {
            id: request.id,
            result: { seq: 1, lineageClaimId: null, lineageOriginatedHere: false },
          };
        }
        return engine.sendRequest(request);
      },
    };
    const adapter = new YdocLiveAdapter(transport);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    methods.length = 0;

    const journaled = session.applyLocalUpdate(
      plaintextUpdate(session.initialUpdate, (text) => {
        text.insert(0, "journal before eviction");
      }),
    );
    const evicted = session.evict();
    await drain();
    releaseRecord();
    await Promise.all([journaled, evicted]);

    expect(
      methods,
      "drop the record-chain drain from `evict` -> eviction reaches the transport before the queued record.",
    ).toEqual([YDOC_METHOD.recordUpdate, YDOC_METHOD.evict]);
    adapter.dispose();
  });

  async function openAgainstABlockedSettle(
    text: string,
    options?: {
      settleDebounceMs?: number;
      blocker?:
        | "file-locked"
        | "engine-store-busy"
        | "settlement-materialization-pending"
        | "markdown-reader-retryable";
      replicated?: boolean;
    },
  ) {
    const engine = seedPlaintextEngine();
    const blocked = { held: true, wait: undefined as Promise<void> | undefined };
    const refusal = new DaemonRefusalError(
      {
        code: "OVERLOADED",
        message: options?.blocker ?? "file-locked",
        retry: "afterBackoff",
      },
      new Error("daemon response"),
    );
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.settle && blocked.held) {
          if (blocked.wait) await blocked.wait;
          throw refusal;
        }
        if (options?.replicated && request.method === YDOC_METHOD.recordUpdate) {
          return recordUnderClaim(engine, request, "owner-claim", true);
        }
        const response = await engine.sendRequest(request);
        if (
          options?.replicated &&
          (request.method === YDOC_METHOD.open || request.method === YDOC_METHOD.resync)
        ) {
          return {
            ...response,
            result: {
              ...(response.result as Record<string, JsonValue>),
              lineageClaimId: "owner-claim",
              lineageOriginatedHere: true,
            },
          };
        }
        return response;
      },
    };
    const settleErrors: unknown[] = [];
    const settled: unknown[] = [];
    const scheduler = settleScheduler();
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      // Omitted deliberately when the caller wants the DEFAULT debounce: the
      // ladder's first rung is that default, which is the only place the
      // default is observable without a wall clock.
      ...(options?.settleDebounceMs !== undefined
        ? { settleDebounceMs: options.settleDebounceMs }
        : {}),
      onRemoteUpdate: () => undefined,
      onSettleError: (error) => void settleErrors.push(error),
      onSettled: (result) => {
        settled.push(result);
      },
      scheduleSettle: scheduler.schedule,
    });
    await provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (body) => {
        body.insert(0, text);
      }),
    );
    return {
      engine,
      provider,
      blocked,
      refusal,
      settleErrors,
      settled,
      scheduler,
      delays: scheduler.delays,
    };
  }

  it("retries a file-locked settle on a doubling delay until the lock releases", async () => {
    // A settle refused `file-locked` leaves the write durably pending
    // in the engine — the only missing piece is a later attempt. The provider
    // re-arms itself on a doubling delay, so the save lands when the external
    // handle releases instead of waiting for an unrelated future edit.
    const { provider, blocked, refusal, settleErrors, settled, delays, scheduler } =
      await openAgainstABlockedSettle("typed against a locked file", {
        settleDebounceMs: 100,
      });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(scheduler.armed).toHaveLength(1);
      scheduler.fire();
      await drain();
    }
    expect(settleErrors).toEqual([refusal, refusal, refusal]);
    expect(delays).toEqual([100, 100, 200, 400]);

    blocked.held = false;
    scheduler.fire();
    await drain();
    expect(settled).toHaveLength(1);
    expect(scheduler.armed).toHaveLength(0);

    await provider.close({ settle: false });
  });

  it("waits the delay an edit names, and settles within a minute of nonstop edits", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const { provider, blocked, settled, delays, scheduler } =
        await openAgainstABlockedSettle("a");
      blocked.held = false;
      const edit = (delayMs?: number) =>
        provider.applyLocalUpdate(
          plaintextUpdate(provider.initialUpdate, (body) => {
            body.insert(0, "b");
          }),
          { settleTiming: { delayMs, maxWaitMs: delayMs ? 60_000 : undefined } },
        );
      await edit(10_000);
      expect(delays).toEqual([800, 10_000]);
      for (let second = 0; second < 57; second += 3) {
        vi.advanceTimersByTime(3_000);
        await edit(10_000);
      }
      expect(delays.at(-1)).toBe(3_000);
      expect(scheduler.armed).toHaveLength(1);
      scheduler.fire();
      await drain();
      expect(settled).toHaveLength(1);

      await edit(10_000);
      expect(delays.at(-1)).toBe(10_000);
      await edit();
      expect(delays.at(-1)).toBe(800);
      await provider.settleNow();
      expect(scheduler.armed).toHaveLength(0);
      await provider.close({ settle: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a paused note's quiet period even after a minute of typing", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const { provider, delays } = await openAgainstABlockedSettle("a");
      const type = () =>
        provider.applyLocalUpdate(
          plaintextUpdate(provider.initialUpdate, (body) => body.insert(0, "b")),
          { settleTiming: { delayMs: 2_000, retryFloorMs: 2_000 } },
        );
      for (let second = 0; second <= 60; second++) {
        await type();
        expect(delays.at(-1)).toBe(2_000);
        vi.advanceTimersByTime(1_000);
      }
      await provider.close({ settle: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shortens a pending sketch save when an earlier save comes back locked", async () => {
    const { provider, blocked, scheduler, settleErrors, settled } =
      await openAgainstABlockedSettle("a");
    const edit = () =>
      provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (body) => body.insert(0, "b")),
        { settleTiming: { delayMs: 10_000 } },
      );
    const lock = Promise.withResolvers<void>();
    blocked.wait = lock.promise;
    scheduler.fire();
    await drain();
    await edit();
    expect(scheduler.armed.map((timer) => timer.ms)).toEqual([10_000]);
    lock.resolve();
    await drain();
    expect(settleErrors).toHaveLength(1);
    expect(scheduler.armed.map((timer) => timer.ms)).toEqual([800]);
    const retry = scheduler.armed[0];
    await edit();
    expect(scheduler.armed[0]).toBe(retry);
    blocked.held = false;
    scheduler.fire();
    await drain();
    expect(settled).toHaveLength(1);
    await provider.close({ settle: false });
  });

  it("retries a failed settle soon, whatever delay the edits name", async () => {
    const { provider, blocked, delays, scheduler } = await openAgainstABlockedSettle("a", {
      settleDebounceMs: 100,
    });
    const edit = (settleTiming: { delayMs: number; retryFloorMs?: number }) =>
      provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (body) => {
          body.insert(0, "b");
        }),
        { settleTiming },
      );
    await edit({ delayMs: 10_000 });
    scheduler.fire();
    await drain();
    await edit({ delayMs: 10_000 });
    scheduler.fire();
    await drain();
    expect(delays).toEqual([100, 10_000, 100, 200]);

    // A paused note's gathered typing holds its retries back.
    await edit({ delayMs: 2_000, retryFloorMs: 2_000 });
    scheduler.fire();
    await drain();
    expect(delays.slice(4)).toEqual([2_000, 2_000]);
    blocked.held = false;
    await provider.close({ settle: false });
  });

  // Native owner delivery holds the live settlement capacity while it reads or
  // applies a frame, and an owner draft's resync needs the same capacity. The
  // engine refuses the resync at once, and the slot frees without any action.
  it("waits out occupied live capacity before a settle without surfacing a settle error", async () => {
    vi.useFakeTimers();
    try {
      const engine = seedPlaintextEngine("seed");
      const capacity = { held: true };
      const refusal = new DaemonRefusalError(
        { code: "OVERLOADED", message: "live-settlement-capacity", retry: "afterBackoff" },
        new Error("daemon response"),
      );
      const transport: EngineTransport = {
        ...forwardYdocBlobEgress(engine),
        onEvent: (handler) =>
          engine.onEvent((event) =>
            handler(
              event.name === YDOC_EVENT.remoteUpdate
                ? {
                    ...event,
                    payload: {
                      sessionId: (event.payload as { sessionId: string }).sessionId,
                      resyncRequired: true,
                    },
                  }
                : event,
            ),
          ),
        async sendRequest(request) {
          if (request.method === YDOC_METHOD.resync && capacity.held) throw refusal;
          return engine.sendRequest(request);
        },
      };
      const settleErrors: unknown[] = [];
      const provider = await openEngineYdocProviderSession({
        transport,
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
        onRemoteUpdate: () => undefined,
        onSettleError: (error) => void settleErrors.push(error),
        scheduleSettle: settleScheduler().schedule,
      });
      const peer = new Y.Doc();
      Y.applyUpdate(peer, provider.initialUpdate);
      const vector = Y.encodeStateVector(peer);
      peer.getText("plainText").insert(0, "remote ");
      // The invalidation's own resync is refused, which leaves the session stale.
      engine.applyRemoteUpdate(
        provider.nativeOwner!.sessionId,
        Y.encodeStateAsUpdate(peer, vector),
      );
      await vi.advanceTimersByTimeAsync(0);
      const outcome: unknown[] = [];
      provider.settleNow().then(
        (result) => outcome.push(result),
        (error) => outcome.push(error),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      expect(outcome).toEqual([]);
      expect(settleErrors).toEqual([]);
      capacity.held = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(outcome).toEqual([expect.objectContaining({ content: "remote seed" })]);
      expect(settleErrors).toEqual([]);
      expect(provider.doc.getText("plainText").toString()).toBe("remote seed");
      peer.destroy();
      await provider.close({ settle: false });
    } finally {
      vi.useRealTimers();
    }
  });

  // An owner's engine refuses for good an edit that builds on one it lacks.
  it("sends an edit a busy engine left unsent before the edit typed after it", async () => {
    const engine = seedPlaintextEngine();
    const refusal = new DaemonRefusalError(
      { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
      new Error("daemon response"),
    );
    let busy = true;
    const sent: string[] = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          if (busy) throw refusal;
          sent.push(request.idempotencyKey ?? "");
        }
        return engine.sendRequest(request);
      },
    };
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      scheduleSettle: settleScheduler().schedule,
    });
    await expect(
      provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (text) => text.insert(0, "first ")),
        { idempotencyKey: "first" },
      ),
    ).rejects.toBe(refusal);
    busy = false;
    await provider.applyLocalUpdate(
      plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) =>
        text.insert(text.length, "second"),
      ),
      { idempotencyKey: "second" },
    );
    expect(sent).toEqual(["first", "second"]);
    await provider.close({ settle: false });
  });

  // A provider whose JOURNAL write is refused busy `refusals` times before the
  // engine accepts anything. The engine is the real loopback, so a settle can
  // only carry text the engine actually received — which makes "was it
  // resent?" a fact about content rather than a call count.
  //
  // `refusals` counts recordUpdate attempts, and one edit costs two of them:
  // the write, then `recoverCanonicalState`'s replay. So 2 is the smallest
  // number that gets past the adapter's own recovery and reaches the ladder.
  async function openAgainstABusyJournal(text: string, refusals: number, authorCapacity = false) {
    const engine = seedPlaintextEngine();
    const busy = new DaemonRefusalError(
      {
        code: authorCapacity ? "LIMIT_EXCEEDED" : "OVERLOADED",
        message: authorCapacity ? "ydoc-author-capacity" : "engine-store-busy",
        retry: "afterBackoff",
      },
      new Error("daemon response"),
    );
    let remaining = refusals;
    const methods: string[] = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        methods.push(request.method);
        if (request.method === YDOC_METHOD.recordUpdate && remaining > 0) {
          remaining -= 1;
          throw busy;
        }
        return engine.sendRequest(request);
      },
    };
    const settled: YdocSettleResult[] = [];
    const settleErrors: unknown[] = [];
    const scheduler = settleScheduler();
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      settleDebounceMs: 100,
      onRemoteUpdate: () => undefined,
      onSettleError: (error) => void settleErrors.push(error),
      onSettled: (result) => {
        settled.push(result);
      },
      scheduleSettle: scheduler.schedule,
    });
    const update = plaintextUpdate(provider.initialUpdate, (body) => {
      body.insert(0, text);
    });
    const journaled = provider.applyLocalUpdate(update);
    return { provider, busy, settled, settleErrors, scheduler, journaled, methods };
  }

  it("sends the engine the state a busy journal write left it missing", async () => {
    // The journal write happens once, at applyLocalUpdate, and
    // its promise is what every later settle awaits. A busy refusal left that
    // promise permanently rejected, so each ladder rung re-awaited the same
    // dead chain and sent nothing.
    //
    // Replaying the refused bytes is not the fix and is worse than the bug:
    // `applyLocalUpdate` records what a Yjs transaction observes, and applying
    // an update the doc already holds observes nothing — the engine would get
    // an empty delta and the settle behind it would report a save of text the
    // engine never received. The resend asks durable state what is missing.
    const { provider, settled, scheduler, journaled } = await openAgainstABusyJournal(
      "typed while the store was busy",
      2,
    );
    const durableChanges = vi.fn();
    const stopDurableChanges = provider.nativeOwner!.onDurableLocalChange(durableChanges);

    await expect(journaled).rejects.toThrow("engine-store-busy");
    expect(durableChanges).not.toHaveBeenCalled();
    expect(settled).toEqual([]);

    expect(scheduler.armed).toHaveLength(1);
    scheduler.fire();
    await drain();

    expect(settled).toHaveLength(1);
    expect(settled[0]?.content).toContain("typed while the store was busy");
    expect(durableChanges).toHaveBeenCalledTimes(1);
    stopDurableChanges();

    await provider.close({ settle: false });
  });

  it("refuses to release a session still holding text the engine never got", async () => {
    // The pre-close settle is the last chance to hand the
    // engine text a transient refusal left unsent, and the doc holding that
    // text goes away with the release. Releasing anyway produced the one
    // outcome nothing downstream can repair: the caller sees a clean
    // "released, settle failed", arms a retry that reopens and settles what
    // the lineage holds, and reports a save of a document missing the edit.
    //
    // So the teardown is refused while local state is unsent, and the close
    // ladder above retries the whole thing.
    //
    // The close ladder backs off between resends; fake timers run it without the waits.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    let closeFailure: unknown;
    try {
      const { provider, journaled } = await openAgainstABusyJournal(
        "typed and never sent",
        // The write, its recovery replay, and every resend the close attempts.
        99,
      );
      await expect(journaled).rejects.toThrow("engine-store-busy");

      const closing = provider
        .close()
        .then(() => null)
        .catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      closeFailure = await closing;
    } finally {
      vi.useRealTimers();
    }

    expect(closeFailure).not.toBeNull();
    expect(closeFailure).not.toBeInstanceOf(YdocReleasedWithSettleFailureError);
    expect(String(closeFailure)).toContain("engine-store-busy");
  });

  it("waits for an in-flight settle before releasing the session", async () => {
    // Releasing while a settle is still at the engine races the write against
    // the lease teardown: close resolves, the capture layer lifts its path
    // guard, and the settle that was still landing the artifact finishes
    // against a session that is already gone.
    const engine = seedPlaintextEngine("seed");
    let releaseSettle!: () => void;
    const settleGate = new Promise<void>((resolve) => {
      releaseSettle = resolve;
    });
    const order: string[] = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.settle) {
          await settleGate;
          order.push("settled");
        }
        if (request.method === YDOC_METHOD.close) order.push("released");
        return engine.sendRequest(request);
      },
    };
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      scheduleSettle: () => () => undefined,
    });
    // A recorded update, so the settle below finds durable state instead
    // of hitting the daemon's NoMarker guard.
    await provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (text) => {
        text.insert(0, "typed");
      }),
    );

    const settling = provider.settleNow();
    const closing = provider.close({ settle: false });
    await drain();
    expect(order).toEqual([]);

    releaseSettle();
    await settling;
    await closing;

    expect(order).toEqual(["settled", "released"]);
    expect(engine.activeSessionIds()).toHaveLength(0);
  });

  it("rejects edits while a failed provider close is incomplete, then converges on retry", async () => {
    const engine = seedPlaintextEngine();
    const firstCloseFailure = new Error("injected plain close failure");
    const settlingCloseFailure = new Error("injected settling close failure");
    const closes: Array<boolean | undefined> = [];
    let allowClose = false;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.close) {
          const settle = (request.params as { settle?: boolean }).settle;
          closes.push(settle);
          if (!allowClose) {
            throw settle === false ? firstCloseFailure : settlingCloseFailure;
          }
        }
        return engine.sendRequest(request);
      },
    };
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      scheduleSettle: () => () => undefined,
    });
    const update = plaintextUpdate(provider.initialUpdate, (text) => {
      text.insert(0, "must reject");
    });

    await expect(provider.close({ settle: false })).rejects.toBe(settlingCloseFailure);
    await expect(provider.applyLocalUpdate(update)).rejects.toThrow(
      "is closing and has not released its daemon session",
    );
    expect(engine.recordedUpdates).toHaveLength(0);

    allowClose = true;
    await expect(provider.close({ settle: false })).resolves.toBeUndefined();
    expect(closes).toEqual([false, true, false]);
    expect(engine.activeSessionIds()).toHaveLength(0);
  });

  it("resyncs once and settles again when a settle is refused for pending remote updates", async () => {
    // `ydoc-remote-updates-pending` says peers drained edits under this
    // session's lease, so this doc is behind the durable lineage. The engine
    // refuses rather than materializing content this editor never saw, and the
    // cure is to resync (which returns the drained state) and settle the
    // merged result.
    //
    // It rides INVALID_PARAMS / retry: "no", the terminal shape — so the
    // MESSAGE is the only thing that tells this transient race apart from a
    // refusal that answers the write for good, and the typed discriminator is
    // what reads it.
    //
    // Not reachable in a shipping build: the engine raises this only for a
    // marker in `Regime::Replicated`, which only dohc-engine-sync's inbound
    // apply path constructs — the sync stack is unbuilt. Injected
    // here so the classification is right before two-peer sync lands.
    const engine = seedPlaintextEngine();
    const methods: string[] = [];
    let refused = false;
    const remoteUpdatesPending = Object.assign(new Error("ydoc-remote-updates-pending"), {
      code: "wire-error",
      wireError: {
        code: "INVALID_PARAMS",
        message: "ydoc-remote-updates-pending",
        retry: "no",
      },
    });
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        methods.push(request.method);
        if (request.method === YDOC_METHOD.settle && !refused) {
          refused = true;
          throw remoteUpdatesPending;
        }
        return engine.sendRequest(request);
      },
    };
    const adapter = new YdocLiveAdapter(transport);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    // A recorded update, so the settles below find durable state instead
    // of hitting the daemon's NoMarker guard.
    await session.applyLocalTextEdit({ root: "plainText", index: 0, insert: "typed" });

    await expect(session.settle()).resolves.toMatchObject({
      materialized: true,
    });
    // The resync sits between the two settles. Reordered or missing, the
    // second settle projects the same state the first was refused for.
    expect(methods.filter((method) => method !== YDOC_METHOD.open)).toEqual([
      YDOC_METHOD.recordUpdate,
      YDOC_METHOD.settle,
      YDOC_METHOD.resync,
      YDOC_METHOD.settle,
    ]);
  });

  it("detects a per-session event sequence gap and marks the session stale", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const source = new Y.Doc();
    Y.applyUpdate(source, session.initialUpdate);
    const text = source.getText("plainText");
    const beforeFirst = Y.encodeStateVector(source);
    text.insert(0, "A");
    const first = Y.encodeStateAsUpdate(source, beforeFirst);
    const beforeSecond = Y.encodeStateVector(source);
    text.insert(1, "B");
    const second = Y.encodeStateAsUpdate(source, beforeSecond);
    const resyncErrors: YdocResyncNeededError[] = [];
    session.onResyncNeeded((error) => resyncErrors.push(error));

    engine.applyRemoteUpdate(session.sessionId, first);
    engine.applyRemoteUpdate(session.sessionId, second, { seq: 3 });

    expect(resyncErrors).toHaveLength(1);
    expect(resyncErrors[0]?.reason).toBe("event-sequence-gap");
    expect(session.doc.getText("plainText").toString()).toBe("A");

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(engine.requests.map((request) => request.method)).toContain(YDOC_METHOD.resync);
    expect(session.doc.getText("plainText").toString()).toBe("AB");
    await expect(
      session.applyLocalTextEdit({ root: "plainText", index: 2, insert: "C" }),
    ).resolves.toBeDefined();

    await session.close({ settle: true });
    adapter.dispose();
  });

  it("round-trips the full provider lifecycle through typed R03 requests, responses, and events", async () => {
    const engine = seedPlaintextEngine("seed");
    const remoteUpdates: Array<{ update: Uint8Array; head?: YdocDeliveredHead }> = [];
    const provider = await openEngineYdocProviderSession({
      transport: engine,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: (update, head) => remoteUpdates.push({ update, ...(head ? { head } : {}) }),
      scheduleSettle: () => () => undefined,
    });
    const update = plaintextUpdate(provider.initialUpdate, (text) => {
      text.insert(text.length, " local");
    });

    provider.applyLocalUpdate(update);
    const settled = await provider.settleNow({ summary: "manual settle" });
    engine.applyRemoteUpdate(
      engine.activeSessionIds()[0]!,
      plaintextUpdate(provider.initialUpdate, (text) => {
        text.insert(0, "remote: ");
      }),
    );
    // `settle: true` (not `false`): the remote update left the projection
    // past the manual settle's `last_settled_sha`, and a local-only close
    // refuses a prune the artifact does not already cover (durable.rs
    // close_session). `settle: true` runs the ladder's normal pre-close
    // settle first, which is what covers it.
    await provider.close({ settle: true });

    expect(settled?.content).toBe("seed local");
    expect(settled?.projection).toEqual({
      contentKind: "plaintext",
      sourceStateVectorSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      destructive: false,
    });
    expect(provider.doc.getText("plainText").toString()).toBe("remote: seed local");
    const receipts = remoteUpdates.filter((delivery) => delivery.head !== undefined);
    expect(remoteUpdates.length - receipts.length).toBe(1);
    expect(receipts[0]).toEqual({
      update: new Uint8Array([0, 0]),
      head: { sha256: settled!.sha256, committed: true },
    });
    expect(
      receipts.every((delivery) => delivery.head?.committed && delivery.update.byteLength === 2),
    ).toBe(true);
    expect(engine.activeSessionIds()).toHaveLength(0);

    expect(engine.requests.map((request) => request.method)).toEqual([
      YDOC_METHOD.open,
      // The captured seed ("seed") journals through a real recordUpdate
      // (`ydoc_open_state_on_store` returns `seedContent` for a
      // head-present open with no lineage yet, and the adapter records it),
      // ahead of the manual local edit's own recordUpdate.
      YDOC_METHOD.recordUpdate,
      YDOC_METHOD.recordUpdate,
      YDOC_METHOD.settle,
      YDOC_METHOD.settle,
      YDOC_METHOD.close,
    ]);
    expect(engine.responses.map((response) => response.id)).toEqual(
      engine.requests.map((request) => request.id),
    );
    expect(engine.requests[0]).toMatchObject({
      id: 1,
      method: YDOC_METHOD.open,
      workspace: WORKSPACE,
      params: { versionId: VERSION, path: PATH, contentKind: "plaintext" },
    });
    expect(engine.requests[1]).toMatchObject({
      idempotencyKey: "session-1:1",
      params: {
        sessionId: "session-1",
        updateBase64: expect.stringMatching(/^[A-Za-z0-9+/]+={0,2}$/),
      },
    });
    expect(engine.requests[2]).toMatchObject({
      idempotencyKey: "session-1:2",
      params: {
        sessionId: "session-1",
        updateBase64: expect.stringMatching(/^[A-Za-z0-9+/]+={0,2}$/),
      },
    });
    expect(engine.requests[3]?.params).toEqual({
      sessionId: "session-1",
      summary: "manual settle",
    });
    expect(engine.requests[4]?.params).toEqual({
      sessionId: "session-1",
      summary: "session close",
    });
    expect(engine.requests[5]?.params).toEqual({
      sessionId: "session-1",
      settle: false,
    });
    expect(engine.events[0]).toMatchObject({
      seq: 1,
      sessionGeneration: 1,
      name: YDOC_EVENT.remoteUpdate,
      payload: {
        sessionId: "session-1",
        updateBase64: expect.stringMatching(/^[A-Za-z0-9+/]+={0,2}$/),
      },
    });
  });
});

describe("the ydoc.open deadline", () => {
  // The seam EngineClient owns for a deadlined request: arm a timer at
  // `request.deadlineMs`, and reject with EngineRequestDeadlineError when it
  // fires (engineClient.ts, `sendRequest`, pinned there by "times out only the
  // expired request and ignores its late reply"). A daemon fake that answers
  // instantly would certify the translation below without ever reaching it, so
  // this one answers nothing at all.
  function silentDaemon(): EngineTransport & { armed: number[] } {
    const armed: number[] = [];
    return {
      armed,
      sendRequest(request) {
        const deadlineMs = request.deadlineMs;
        if (deadlineMs === undefined || deadlineMs === null) {
          return new Promise<never>(() => undefined);
        }
        armed.push(deadlineMs);
        return new Promise<never>((_resolve, reject) => {
          setTimeout(() => {
            reject(new EngineRequestDeadlineError(request.id, request.method, deadlineMs));
          }, deadlineMs);
        });
      },
      onEvent: () => () => undefined,
    };
  }

  it("refuses at the bound when the daemon never answers, naming the limit and the wait", async () => {
    // What is pinned here is that the open ends at the bound, and not one tick
    // before it.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    try {
      const transport = silentDaemon();
      const adapter = new YdocLiveAdapter(transport);
      const opening = adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
      });
      const settled = vi.fn();
      void opening.then(settled, settled);

      await vi.advanceTimersByTimeAsync(YDOC_OPEN_DEADLINE_MS - 1);
      expect(transport.armed).toEqual([YDOC_OPEN_DEADLINE_MS]);
      expect(settled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      const error: unknown = await opening.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(YdocOpenTimedOutError);
      const timedOut = error as YdocOpenTimedOutError;
      expect(timedOut.limitMs).toBe(YDOC_OPEN_DEADLINE_MS);
      expect(timedOut.waitedMs).toBe(YDOC_OPEN_DEADLINE_MS);
      expect(timedOut.path).toBe(PATH);
      expect(timedOut.message).toContain(
        `The ydoc.open deadlineMs limit of ${YDOC_OPEN_DEADLINE_MS}ms was reached`,
      );
      expect(timedOut.message).toContain(`the caller waited ${YDOC_OPEN_DEADLINE_MS}ms`);
      expect(timedOut.cause).toBeInstanceOf(EngineRequestDeadlineError);
      adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resurrects an evicted lineage, and prunes a closed one", async () => {
    // The loopback keeps the CRDT rows outside the session, as the daemon
    // does: the daemon keeps the lineage across an eviction and resurrects
    // it. A loopback that lost the document with the evicted session would
    // certify a convergence that never happens. Mirrors
    // `an_uncoverable_dirty_session_evicts_and_the_reopen_resurrects_it`
    // in crates/dohc-workspace-engine/tests/rpc_ydoc.rs.
    const engine = seedPlaintextEngine("on disk");
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      sendRequest: (request) => engine.sendRequest(request),
    };
    const open = async () =>
      await openEngineYdocProviderSession({
        transport,
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
        onRemoteUpdate: () => undefined,
        scheduleSettle: () => () => undefined,
      });

    const first = await open();
    await first.applyLocalUpdate(
      plaintextUpdate(first.initialUpdate, (text) => {
        text.insert(0, "typed and never settled: ");
      }),
    );
    await first.evict();

    const resurrected = await open();
    expect(
      resurrected.lineage,
      "delete the lineage in `evict` too -> this open seeds 'on disk' instead of resurrecting the edited document, and the desktop's #665 convergence test would pass against a fake that can lose the document.",
    ).toBe("existing");
    expect(resurrected.doc.getText("plainText").toString()).toBe(
      "typed and never settled: on disk",
    );

    // The other half, and the reason evict is a separate verb: a local-only
    // close prunes those rows, so the next open reseeds from the file.
    await resurrected.close({ settle: false });
    const reseeded = await open();
    expect(reseeded.lineage).toBe("absent");
    expect(reseeded.doc.getText("plainText").toString()).toBe("on disk");
    await reseeded.close({ settle: false });
  });

  // The daemon refuses a local-only close that would discard a lineage the
  // artifact never received (durable.rs close_session), and the loopback
  // matches it. Driven at the raw adapter layer, not through
  // `openEngineYdocProviderSession`'s ladder, which retries a refused
  // settle:false close as settle:true and would hide this.
  it("refuses a local-only close over content the artifact never received", async () => {
    const engine = seedPlaintextEngine("on disk");
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });

    await session.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "typed, never settled: ",
    });

    const refusal = await session.close({ settle: false }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(
      isYdocUnsettledCloseRefusal(refusal),
      "prune unconditionally instead of refusing -> this resolves instead of rejecting, and the reopen below would find the lineage pruned even though nothing ever settled or captured its content.",
    ).toBe(true);

    // The refusal did not silently prune: the lease stayed reserved and the
    // lineage is intact, so a settling close over the same session covers it
    // and succeeds.
    await session.close({ settle: true });
    adapter.dispose();
  });

  // The daemon's `ydoc_docs` row is keyed by (workspace, version, objectId)
  // (durable.rs), not by path. A path-keyed lineage would let a reused path
  // inherit a stranger's edits and lose a renamed object's, which is what
  // the two probes below pin.
  it("keys the lineage by object identity, so a rename resurrects it and a reused path does not", async () => {
    const OLD_PATH = "notes/original.md";
    const NEW_PATH = "notes/renamed.md";
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: OLD_PATH,
      content: "original content",
      contentKind: "plaintext",
      objectId: "object-original",
    });
    const adapter = new YdocLiveAdapter(engine);

    const first = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: OLD_PATH,
      contentKind: "plaintext",
    });
    await first.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "typed, never settled: ",
    });
    await first.evict();

    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: OLD_PATH,
      content: "a completely different file",
      contentKind: "plaintext",
      objectId: "object-new",
    });
    const reusedPath = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: OLD_PATH,
      contentKind: "plaintext",
    });
    expect(reusedPath.lineage).toBe("absent");
    expect(reusedPath.doc.getText("plainText").toString()).toBe("a completely different file");
    // The captured head already covers this recorded seed, so a non-settling
    // close can prune the local-only lineage without materializing anything.
    await reusedPath.close({ settle: false });

    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: NEW_PATH,
      content: "original content",
      contentKind: "plaintext",
      objectId: "object-original",
    });
    const renamed = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: NEW_PATH,
      contentKind: "plaintext",
    });
    expect(renamed.lineage).toBe("existing");
    expect(renamed.doc.getText("plainText").toString()).toBe(
      "typed, never settled: original content",
    );
    await renamed.close({ settle: true });
    adapter.dispose();
  });

  // `capturedFileFor` does not scan by object id alone. The daemon's
  // `captured_head_sha` proof query is scoped by (workspace_id, version_id,
  // object_id) (durable.rs). Object ids are only unique within that scope,
  // so a fixture reusing one across scopes must never let one scope's row
  // cover another's close.
  it("captured-head coverage is scoped by workspace and version, not object id alone", async () => {
    const OTHER_VERSION = "version-2";
    const engine = new YdocLoopbackEngine();
    const adapter = new YdocLiveAdapter(engine);

    // No file seeded in this scope at all — the session's object id is
    // plain-derived from its own path, and nothing in `files` matches it
    // yet.
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(session.lineage).toBe("absent");
    await session.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "same object id, wrong scope: ",
    });

    // A different version's fixture reuses the same (derived) object id
    // string, with content matching this session's content — a plausible
    // fixture collision the daemon's DocKey always keeps apart. This is
    // the only `files` entry with this object id, in either scope.
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: OTHER_VERSION,
      path: PATH,
      content: "same object id, wrong scope: ",
      contentKind: "plaintext",
      objectId: session.objectId,
    });

    await expect(session.close({ settle: false })).rejects.toThrow(/ydoc-unsettled-close/);
    adapter.dispose();
  });

  it("object-alias-collision is scoped to the target workspace, not global", async () => {
    const OTHER_WORKSPACE = "workspace-handle-other";
    const engine = new YdocLoopbackEngine();
    const adapter = new YdocLiveAdapter(engine);

    // Learn the id this workspace's path would derive, side-effect-free
    // (no edit, so evicting leaves no lineage behind).
    const probe = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const derivedId = probe.objectId;
    await probe.evict();

    engine.seedFile({
      workspace: OTHER_WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content: "unrelated workspace's file",
      contentKind: "plaintext",
      objectId: derivedId,
    });

    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(session.objectId).toBe(derivedId);
    expect(session.lineage).toBe("absent");
    await session.close({ settle: false });
    adapter.dispose();
  });
});

describe("no-edit settle skip", () => {
  it("a seed-only session settles and closes without materializing", async () => {
    const materialize = vi.fn();
    const engine = new YdocLoopbackEngine({ materialize });
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content: "seeded body",
      contentKind: "plaintext",
    });
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const settled = await session.settle();
    // The engine answers with the file's own bytes — the artifact already
    // holds this settlement.
    expect(settled.content).toBe("seeded body");
    expect(settled.materialized).toBe(true);
    await session.close();
    adapter.dispose();
    expect(materialize).not.toHaveBeenCalled();
  });

  it("one edit after the seed still materializes on close", async () => {
    const materialize = vi.fn();
    const engine = new YdocLoopbackEngine({ materialize });
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content: "seeded body",
      contentKind: "plaintext",
    });
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    await session.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "edited ",
    });
    await session.close();
    adapter.dispose();
    expect(materialize).toHaveBeenCalledWith({
      path: PATH,
      content: "edited seeded body",
    });
  });
});

it("notifies durable owner observers only after commit and preserves lost-response recovery", async () => {
  const engine = seedPlaintextEngine();
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let loseResponse = true;
  const transport: EngineTransport = {
    ...forwardYdocBlobEgress(engine),
    onEvent: (handler) => engine.onEvent(handler),
    async sendRequest(request) {
      if (request.method === YDOC_METHOD.recordUpdate && loseResponse) {
        entered();
        await blocked;
        await engine.sendRequest(request);
        loseResponse = false;
        throw new Error("committed response lost");
      }
      return engine.sendRequest(request);
    },
  };
  const adapter = new YdocLiveAdapter(transport);
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  const changed = vi.fn(() => {
    expect(engine.sessionText(session.sessionId)).toBe("durable");
  });
  const stop = session.onDurableLocalChange(changed);
  try {
    const recorded = session.applyLocalTextEdit({ root: "plainText", index: 0, insert: "durable" });
    await started;
    expect(changed).not.toHaveBeenCalled();
    release();
    await recorded;
    expect(changed).toHaveBeenCalledTimes(1);
    expect(engine.recordedUpdates).toHaveLength(1);
    stop();
    stop();
    await session.applyLocalTextEdit({ root: "plainText", index: 7, insert: "!" });
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await session.close();
    adapter.dispose();
  }
});

describe("immutable original-record recovery", () => {
  it("keeps a committed record pending until its keyed retry dedupes", async () => {
    for (const wireError of [
      { code: "CANCELLED", retry: "no", message: "answer lost after commit" },
      { code: "INTERNAL", retry: "no", message: "answer lost after commit" },
      { code: "INTERNAL", retry: "afterBackoff", message: "response-wire-limit-exceeded" },
    ] as const) {
      const engine = seedPlaintextEngine("abc");
      const resyncEntered = Promise.withResolvers<void>();
      const releaseResync = Promise.withResolvers<void>();
      const attempts: Request[] = [];
      const refused = vi.fn();
      let fail = false;
      const adapter = new YdocLiveAdapter({
        ...forwardYdocBlobEgress(engine),
        onEvent: (handler) => engine.onEvent(handler),
        async sendRequest(request) {
          if (request.method === YDOC_METHOD.resync) {
            resyncEntered.resolve();
            await releaseResync.promise;
          }
          if (request.method === YDOC_METHOD.recordUpdate) {
            attempts.push(structuredClone(request));
            const response = await engine.sendRequest(request);
            if (fail) {
              fail = false;
              throw new DaemonRefusalError(wireError, undefined);
            }
            return response;
          }
          return engine.sendRequest(request);
        },
      });
      const session = await adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        pendingEdits: refusalsInto(refused),
      });
      const before = engine.recordedUpdates.length;
      attempts.length = 0;
      fail = true;
      try {
        const editing = session.applyLocalTextEdit(
          { root: "plainText", index: 3, insert: "d" },
          { idempotencyKey: "uncertain-original" },
        );
        await resyncEntered.promise;
        expect(session.missingLocalState).toBe(true);
        expect(session.doc.getText("plainText").toString()).toBe("abcd");
        expect(refused).not.toHaveBeenCalled();
        releaseResync.resolve();
        await editing;
        expect(attempts).toHaveLength(2);
        expect(attempts[1]?.idempotencyKey).toBe(attempts[0]?.idempotencyKey);
        expect(attempts[1]?.params).toEqual(attempts[0]?.params);
        expect(engine.recordedUpdates.length - before).toBe(1);
        expect(session.missingLocalState).toBe(false);
        expect(refused).not.toHaveBeenCalled();
        await expect(session.settle()).resolves.toMatchObject({ content: "abcd" });
      } finally {
        releaseResync.resolve();
        await session.evict();
        adapter.dispose();
      }
    }
  });

  it("removes each definitive refusal and saves later typing", async () => {
    for (const { code, message } of [
      { code: "LIMIT_EXCEEDED" as const, message: "update-too-large" },
      { code: "INVALID_PARAMS" as const, message: "content-kind-mismatch" },
      { code: "INVALID_PARAMS" as const, message: "future-update-refusal" },
    ]) {
      const engine = seedPlaintextEngine("abc");
      const refusal = new DaemonRefusalError({ code, message, retry: "no" }, undefined);
      let refuse = false;
      const refused = vi.fn();
      const replacing = vi.fn();
      const scheduler = settleScheduler();
      const provider = await openEngineYdocProviderSession({
        transport: {
          ...forwardYdocBlobEgress(engine),
          onEvent: (handler) => engine.onEvent(handler),
          async sendRequest(request) {
            if (refuse && request.method === YDOC_METHOD.recordUpdate) {
              refuse = false;
              throw refusal;
            }
            return engine.sendRequest(request);
          },
        },
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        onRemoteUpdate() {},
        pendingEdits: refusalsInto(refused),
        onLineageReplaced: replacing,
        scheduleSettle: scheduler.schedule,
      });
      const oldDoc = provider.doc;
      refuse = true;
      const first = provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (text) => text.insert(3, " refused")),
        { idempotencyKey: "refused-original" },
      );
      const dependent = provider.applyLocalUpdate(
        plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) =>
          text.insert(text.length, " dependent"),
        ),
        { idempotencyKey: "dependent-original" },
      );
      await expect(first).rejects.toBe(refusal);
      await expect(dependent).rejects.toBe(refusal);
      expect(refused).toHaveBeenCalledWith("refused-original", refusal);
      expect(refused).toHaveBeenCalledWith("dependent-original", refusal);
      expect(refused).toHaveBeenCalledTimes(2);
      expect(replacing).toHaveBeenCalledWith(provider.doc, [], undefined);
      expect(refused.mock.invocationCallOrder[0]).toBeLessThan(
        replacing.mock.invocationCallOrder[0]!,
      );
      expect(provider.doc).not.toBe(oldDoc);
      expect(provider.doc.getText("plainText").toString()).toBe("abc");
      await provider.applyLocalUpdate(
        plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) => text.insert(3, " later")),
      );
      await expect(provider.settleNow()).resolves.toMatchObject({ content: "abc later" });
      expect(
        engine.requests.filter((request) => request.method === YDOC_METHOD.resync),
      ).toHaveLength(0);
      await provider.close({ settle: false });
    }
  });

  it("retries a lost acknowledgement with the same bytes, ID and author snapshot", async () => {
    const engine = seedPlaintextEngine("abc");
    const attempts: Request[] = [];
    let loseAck = false;
    const adapter = new YdocLiveAdapter({
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate && loseAck) {
          attempts.push(structuredClone(request));
          const response = await engine.sendRequest(request);
          if (attempts.length === 1) throw new Error("acknowledgement lost");
          return response;
        }
        return engine.sendRequest(request);
      },
    });
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
    });
    const before = engine.recordedUpdates.length;
    const attribution = {
      actorKind: "automation" as const,
      onBehalfOf: "alice",
      depth: 2,
      run: { claimId: "run-a", automationName: "Original name" },
    };
    loseAck = true;
    const deleting = session.applyLocalTextEdit(
      { root: "plainText", index: 0, deleteLength: 1 },
      { actorOriginId: "automation-a", attribution },
    );
    attribution.onBehalfOf = "bob";
    attribution.depth = 9;
    attribution.run.automationName = "Renamed";
    await deleting;
    expect(attempts).toHaveLength(2);
    expect(attempts[1]?.params).toEqual(attempts[0]?.params);
    expect(attempts[1]?.idempotencyKey).toBe(attempts[0]?.idempotencyKey);
    expect(attempts[0]?.params).toMatchObject({
      actorOriginId: "automation-a",
      attribution: { onBehalfOf: "alice", depth: 2, run: { automationName: "Original name" } },
    });
    expect(engine.recordedUpdates.length - before).toBe(1);
    expect(session.missingLocalState).toBe(false);
    await session.close();
    adapter.dispose();
  });
});

describe("a keyed write the busy engine refused", () => {
  const busy = (): DaemonRefusalError =>
    new DaemonRefusalError(
      { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
      undefined,
    );

  it("is dropped when no send recorded it, and is never sent again", async () => {
    const engine = seedPlaintextEngine("abc");
    const keys: string[] = [];
    let busyAnswers = 0;
    const refused = vi.fn();
    const pendingEdits = refusalsInto(refused);
    const provider = await openEngineYdocProviderSession({
      transport: {
        ...forwardYdocBlobEgress(engine),
        onEvent: (handler) => engine.onEvent(handler),
        async sendRequest(request) {
          if (request.method === YDOC_METHOD.recordUpdate) {
            keys.push(request.idempotencyKey ?? "");
            if (busyAnswers > 0) {
              busyAnswers -= 1;
              throw busy();
            }
          }
          return engine.sendRequest(request);
        },
      },
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      onRemoteUpdate() {},
      pendingEdits,
      scheduleSettle: settleScheduler().schedule,
    });
    const before = engine.recordedUpdates.length;
    keys.length = 0;
    busyAnswers = 2;
    const agentUpdate = plaintextUpdate(provider.initialUpdate, (text) => text.insert(3, " agent"));
    await expect(
      provider.applyLocalUpdate(agentUpdate, {
        pendingEdit: pendingEdits.admit(agentUpdate, { idempotencyKey: "claim/1/0" }, true),
      }),
    ).rejects.toBeInstanceOf(YdocUpdateNotRecordedError);
    expect(refused).toHaveBeenCalledWith("claim/1/0", expect.any(YdocUpdateNotRecordedError));
    expect(provider.doc.getText("plainText").toString()).toBe("abc");
    await provider.applyLocalUpdate(agentUpdate, {
      pendingEdit: pendingEdits.admit(agentUpdate, { idempotencyKey: "claim/1/1" }, true),
    });
    await expect(provider.settleNow()).resolves.toMatchObject({ content: "abc agent" });
    await provider.close({ settle: false });
    expect(keys).toEqual(["claim/1/0", "claim/1/0", "claim/1/1"]);
    expect(engine.recordedUpdates.length - before).toBe(1);
  });
});

describe("off-main-thread default richdoc seed builder", () => {
  const LARGE_NOTE =
    "# Large Note\n\n" +
    Array.from(
      { length: 500 },
      (_, i) => `Paragraph ${i} keeps the document well past the worker offload threshold.`,
    ).join("\n\n") +
    "\n";

  it("offloads large notes without setting requireExactSeed, and keeps small notes synchronous", async () => {
    expect(LARGE_NOTE.length).toBeGreaterThanOrEqual(DEFAULT_RICHDOC_WORKER_SEED_MIN_CHARS);
    const engine = new YdocLoopbackEngine();
    const openParams: Array<Record<string, unknown>> = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      sendRequest(request) {
        if (request.method === YDOC_METHOD.open) {
          openParams.push(request.params as Record<string, unknown>);
        }
        return engine.sendRequest(request);
      },
    };
    const builder = vi.fn(
      async (markdown: string, clients: Parameters<typeof buildRichdocSeed>[1]) =>
        buildRichdocSeed(markdown, clients),
    );
    const disposeBuilder = registerDefaultRichdocSeedBuilder(builder);
    try {
      // Refuses a second live registration while one is active.
      expect(() => registerDefaultRichdocSeedBuilder(async () => new Uint8Array())).toThrow(
        /already registered/,
      );

      const adapter = new YdocLiveAdapter(transport);
      try {
        engine.seedFile({
          workspace: WORKSPACE,
          versionId: VERSION,
          path: "small.md",
          content: "# Small\n\nUnder threshold.\n",
          contentKind: "richdoc",
        });
        const small = await adapter.openSession({
          workspace: WORKSPACE,
          versionId: VERSION,
          path: "small.md",
          contentKind: "richdoc",
        });
        expect(builder).not.toHaveBeenCalled();
        expect(openParams.at(-1)?.requireExactSeed).toBeUndefined();
        await small.close({ settle: false });

        engine.seedFile({
          workspace: WORKSPACE,
          versionId: VERSION,
          path: "large.md",
          content: LARGE_NOTE,
          contentKind: "richdoc",
        });
        const large = await adapter.openSession({
          workspace: WORKSPACE,
          versionId: VERSION,
          path: "large.md",
          contentKind: "richdoc",
        });
        expect(builder).toHaveBeenCalledTimes(1);
        expect(openParams.at(-1)?.requireExactSeed).toBeUndefined();
        expect(ydocProjection.yDocToMarkdown(large.doc)).toBe(LARGE_NOTE);
        await large.close({ settle: false });
      } finally {
        adapter.dispose();
      }
    } finally {
      disposeBuilder();
    }
  });

  it("maps typed worker seed errors, releases the session lease, and rejects interleaved remote invalidation", async () => {
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "unfit.md",
      content: LARGE_NOTE,
      contentKind: "richdoc",
    });

    // 1. note-does-not-fit error maps to YdocAdapterError("note-does-not-fit") and releases lease.
    let disposeBuilder = registerDefaultRichdocSeedBuilder(async () => ({
      seedError: "note-does-not-fit",
      message: "note-does-not-fit",
    }));
    const adapter = new YdocLiveAdapter(engine);
    try {
      await expect(
        adapter.openSession({
          workspace: WORKSPACE,
          versionId: VERSION,
          path: "unfit.md",
          contentKind: "richdoc",
        }),
      ).rejects.toMatchObject({ name: "YdocAdapterError", code: "note-does-not-fit" });
      disposeBuilder();

      // Lease was released: a subsequent open succeeds.
      disposeBuilder = registerDefaultRichdocSeedBuilder(async () => {
        throw new Error("worker timed out");
      });
      await expect(
        adapter.openSession({
          workspace: WORKSPACE,
          versionId: VERSION,
          path: "unfit.md",
          contentKind: "richdoc",
        }),
      ).rejects.toThrow("worker timed out");
      disposeBuilder();

      // 2. Async interleaving: remote invalidation arriving while worker seed runs stops seed application.
      let releaseSeed!: (update: Uint8Array) => void;
      const seedStarted = new Promise<void>((resolve) => {
        disposeBuilder = registerDefaultRichdocSeedBuilder(async (markdown, clients) => {
          resolve();
          return await new Promise<Uint8Array>((done) => {
            releaseSeed = () => done(buildRichdocSeed(markdown, clients));
          });
        });
      });

      const opening = adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: "unfit.md",
        contentKind: "richdoc",
      });
      await seedStarted;
      // Deliver a resyncRequired event on the active open session before the seed returns.
      const sessionId = [...engine.activeSessionIds()][0]!;
      engine.emitEvent({
        name: YDOC_EVENT.remoteUpdate,
        seq: 1,
        sessionGeneration: 1,
        payload: { sessionId, resyncRequired: true },
      });
      releaseSeed(new Uint8Array());
      await expect(opening).rejects.toBeInstanceOf(YdocResyncNeededError);
      expect(engine.activeSessionIds()).toEqual([]);
    } finally {
      disposeBuilder();
      adapter.dispose();
    }
  });
});
