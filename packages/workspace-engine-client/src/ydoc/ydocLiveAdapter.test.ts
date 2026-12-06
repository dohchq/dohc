import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import * as ydocProjection from "@dohc/ydoc-projection";
import commonmark from "../../../ydoc-projection/src/fixtures/commonmark-edit-meaning.json";
import * as Y from "yjs";
import { EXCALIDRAW_SCENE_ROOTS } from "@dohc/workspace-contracts/live-documents";
import { EngineRequestDeadlineError, EngineRequestError } from "../daemon/engineClient";
import {
  DaemonRefusalError,
  isYdocUnsettledCloseRefusal,
  YdocUpdateNotRecordedError,
} from "../live/daemonLiveAdapter";
import type { JsonValue, Request, Response } from "../protocol";
import {
  ENGINE_DELIVERED_ORIGIN,
  IllFormedUtf16EditError,
  RemoteYdocApplyError,
  YDOC_OPEN_DEADLINE_MS,
  YdocOpenTimedOutError,
  YdocResyncNeededError,
  YdocSessionQuarantinedError,
  YdocLiveAdapter,
  YdocOwnerDraftPendingError,
  buildRichdocSeed,
  type EngineTransport,
  type SeedClients,
  type YdocAdapterSession,
  type YdocDeliveredHead,
} from "./ydocLiveAdapter";
import { seedClientId } from "@dohc/live-session-contract/seed-client";
import { YdocLoopbackEngine } from "../testing/ydocLoopbackEngine";
import { isWellFormedUtf16 } from "./utf16Ledger";
import {
  openEngineYdocProviderSession,
  YdocReleasedWithSettleFailureError,
} from "./ydocProviderSession";
import { YDOC_EVENT, YDOC_METHOD, type YdocSettleResult } from "./ydocWireContract";

const WORKSPACE = "workspace-handle-1";
const VERSION = "version-1";
const PATH = "notes/live.txt";

it.each(["journal", "owner-outbox"])(
  "reports the actual acknowledgement lane through the provider (%s)",
  async (lane) => {
    const engine = seedPlaintextEngine("seed"),
      acknowledged = vi.fn();
    const provider = await openEngineYdocProviderSession({
      transport: {
        ...forwardYdocBlobEgress(engine),
        onEvent: (handler) => engine.onEvent(handler),
        async sendRequest(request) {
          if (lane === "journal") return engine.sendRequest(request);
          // An owner-outbox answer needs a claimed lineage; the loopback engine has none.
          const params = request.params as { expectedLineageClaimId?: string | null };
          const response = await engine.sendRequest(
            params?.expectedLineageClaimId === "lineage"
              ? { ...request, params: { ...params, expectedLineageClaimId: null } }
              : request,
          );
          if (!response.result || typeof response.result !== "object") return response;
          const claimed = {
            ...response.result,
            lineageClaimId: "lineage",
            lineageOriginatedHere: true,
          };
          if (request.method !== YDOC_METHOD.recordUpdate) return { ...response, result: claimed };
          const { seq: _seq, ...owner } = claimed as typeof claimed & { seq?: number };
          return {
            ...response,
            result: {
              ...owner,
              ownerDraft: {
                outboxId: "outbox",
                sequence: 1,
                deliveryId: "delivery",
                updateDigest: "a".repeat(64),
                pendingBytes: 10,
                state: "active",
              },
            },
          };
        },
      },
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => {},
      onLocalUpdateAcknowledged: acknowledged,
      scheduleSettle: () => () => {},
    });
    try {
      await provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (text) => text.insert(0, "edit ")),
        { idempotencyKey: "edit-key", armSettle: false },
      );
      expect(acknowledged).toHaveBeenCalledExactlyOnceWith("edit-key", lane);
    } finally {
      await provider.evict();
    }
  },
);

describe("server automation draft declarations", () => {
  it.each([false, true])(
    "retains the explicit server declaration option (%s)",
    async (trustedAutomationDraft) => {
      const engine = seedPlaintextEngine("seed");
      const provider = await openEngineYdocProviderSession({
        transport: engine,
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
        onRemoteUpdate: () => undefined,
        scheduleSettle: () => () => undefined,
        ...(trustedAutomationDraft ? { trustedAutomationDraft: true } : {}),
      });
      await provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (text) => text.insert(0, "automation ")),
        {
          actorOriginId: "collection:Tasks#mark",
          attribution: { actorKind: "automation", depth: 1, onBehalfOf: "presser" },
          armSettle: false,
        },
      );
      const params = engine.requests
        .filter((request) => request.method === YDOC_METHOD.recordUpdate)
        .at(-1)!.params as { trustedAutomationDraft?: boolean };
      expect(params.trustedAutomationDraft).toBe(trustedAutomationDraft ? true : undefined);
      await provider.evict();
    },
  );
});

describe("a settle delay named by an update", () => {
  it("arms that update's settle with its own delay", async () => {
    const engine = seedPlaintextEngine("seed");
    const scheduler = settleScheduler();
    const provider = await openEngineYdocProviderSession({
      transport: engine,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      scheduleSettle: scheduler.schedule,
      settleDebounceMs: 800,
    });
    await provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (text) => text.insert(0, "a")),
    );
    await provider.applyLocalUpdate(
      plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) => text.insert(0, "b")),
      { settleDelayMs: 2_000 },
    );
    expect(scheduler.delays).toEqual([800, 2_000]);
    expect(scheduler.armed).toHaveLength(1);
    // A remote change between the paused note's updates keeps its delay.
    engine.applyRemoteUpdate(
      engine.activeSessionIds()[0]!,
      plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) => text.insert(0, "remote ")),
    );
    expect(scheduler.delays).toEqual([800, 2_000, 2_000]);
    expect(scheduler.armed).toHaveLength(1);
    await provider.evict();
  });
});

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

  it("still settles and verifies every explicit save", async () => {
    const onSettled = vi.fn();
    const { engine, provider } = await fixture(onSettled);
    await provider.settleNow();
    await provider.settleNow();
    await provider.close();
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
      2,
    );
    expect(onSettled).toHaveBeenCalledTimes(2);
  });

  it.each([1, 2])("keeps settling-close refusal handling after %i refusals", async (refusals) => {
    const engine = seedPlaintextEngine("seed");
    const closeFlags: boolean[] = [];
    const refusal = new DaemonRefusalError(
      {
        code: "OVERLOADED",
        message: "engine-store-busy",
        retry: "afterBackoff",
      },
      new Error("close refused"),
    );
    const onSettled = vi.fn();
    const provider = await openEngineYdocProviderSession({
      transport: {
        ...forwardYdocBlobEgress(engine),
        onEvent: (handler) => engine.onEvent(handler),
        async sendRequest(request) {
          if (request.method === YDOC_METHOD.close) {
            closeFlags.push((request.params as { settle: boolean }).settle);
            if (closeFlags.length <= refusals) throw refusal;
          }
          if (request.method === YDOC_METHOD.recordUpdate)
            return recordUnderClaim(engine, request, "owner-claim", true);
          const response = await engine.sendRequest(request);
          if (request.method === YDOC_METHOD.open || request.method === YDOC_METHOD.resync) {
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
      },
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      scheduleSettle: () => () => undefined,
      onSettled,
    });
    await provider.settleNow();
    expect(provider.lineageClaimId).toBe("owner-claim");
    engine.markSessionReplicated(provider.nativeOwner!.sessionId);
    if (refusals === 2) {
      await expect(provider.close()).rejects.toBe(refusal);
      expect(engine.activeSessionIds()).toHaveLength(1);
    }
    await expect(provider.close()).resolves.toBeUndefined();
    expect(closeFlags).toEqual(refusals === 1 ? [false, true] : [false, true, false]);
    expect(onSettled).toHaveBeenCalledOnce();
    expect(engine.activeSessionIds()).toHaveLength(0);
  });

  it.each(["conflict-stale-target", "persist-failed", "blocked target"])(
    "releases and reports a claimed lineage's %s at close",
    async (failure) => {
      const engine = seedPlaintextEngine("seed");
      let failSettle = false;
      const refusal = new DaemonRefusalError(
        {
          code: failure === "persist-failed" ? "INTERNAL" : "INVALID_PARAMS",
          message: failure,
          retry: "no",
        },
        new Error("settle refused"),
      );
      const onSettled = vi.fn();
      const onSettleStart = vi.fn();
      const onSettleError = vi.fn();
      const closes: boolean[] = [];
      const provider = await openEngineYdocProviderSession({
        transport: {
          ...forwardYdocBlobEgress(engine),
          onEvent: (handler) => engine.onEvent(handler),
          async sendRequest(request) {
            if (request.method === YDOC_METHOD.close) {
              const settle = (request.params as { settle: boolean }).settle;
              closes.push(settle);
              if (settle && failSettle && failure !== "blocked target") throw refusal;
            }
            if (request.method === YDOC_METHOD.settle && failSettle && failure !== "blocked target")
              throw refusal;
            if (request.method === YDOC_METHOD.recordUpdate)
              return recordUnderClaim(engine, request, "owner-claim", true);
            const response = await engine.sendRequest(request);
            if (request.method === YDOC_METHOD.settle && failSettle) {
              return {
                ...response,
                result: { ...(response.result as Record<string, JsonValue>), materialized: false },
              };
            }
            if (request.method === YDOC_METHOD.open || request.method === YDOC_METHOD.resync) {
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
        },
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
        onRemoteUpdate: () => undefined,
        scheduleSettle: () => () => undefined,
        onSettled,
        onSettleStart,
        onSettleError,
      });
      await provider.settleNow();
      expect(provider.lineageClaimId).toBe("owner-claim");
      engine.markSessionReplicated(provider.nativeOwner!.sessionId);
      failSettle = true;
      const error = await provider.close().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(YdocReleasedWithSettleFailureError);
      expect(engine.activeSessionIds()).toHaveLength(0);
      expect(closes).toEqual([false]);
      expect(onSettled).toHaveBeenCalledOnce();
      expect(onSettleError).toHaveBeenCalledOnce();
      const [cause, token] = onSettleError.mock.calls[0]!;
      expect(error).toMatchObject({ cause });
      expect(token).toBeGreaterThan(1);
      expect(onSettleStart.mock.calls.at(-1)).toEqual([token]);
      if (failure !== "blocked target") expect(cause).toBe(refusal);
      else expect(String(cause)).toContain("blocked target");
    },
  );

  it.each(["local", "remote", "deletion"])("settles again after a %s edit", async (kind) => {
    const { engine, provider } = await fixture();
    await provider.settleNow();
    const update = plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) => {
      if (kind === "deletion") text.delete(0, 1);
      else text.insert(0, "later ");
    });
    if (kind === "remote") engine.applyRemoteUpdate(engine.activeSessionIds()[0]!, update);
    else await provider.applyLocalUpdate(update);
    await provider.close();
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
      2,
    );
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

  it("retries verification that refused the settled artifact", async () => {
    const onSettled = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const { engine, provider } = await fixture(onSettled);
    await provider.settleNow();
    await provider.close();
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
      2,
    );
    expect(onSettled).toHaveBeenCalledTimes(2);
  });

  it("retries a settle whose target was not materialized", async () => {
    const onSettled = vi.fn((result: YdocSettleResult) => {
      if (onSettled.mock.calls.length === 1) result.materialized = false;
    });
    const { engine, provider } = await fixture(onSettled);
    await provider.settleNow();
    await provider.close();
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
      2,
    );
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

  it("retries a failed callback before close", async () => {
    const onSettled = vi
      .fn()
      .mockRejectedValueOnce(new Error("cannot verify"))
      .mockResolvedValue(undefined);
    const { provider } = await fixture(onSettled);
    await expect(provider.settleNow()).rejects.toThrow("cannot verify");
    await provider.close();
    expect(onSettled).toHaveBeenCalledTimes(2);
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

it.each([
  ["answers", false],
  ["fails after the engine let go", true],
] as const)(
  "leaves live editing between the owner's edits when the pause %s, and shows the note once the engine no longer edits it live",
  async (_name, failsAfter) => {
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
    let live = true;
    const draft = () => ({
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
    });
    const recorded: string[] = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          recorded.push((request.params as { updateBase64: string }).updateBase64);
          const response = await recordUnderClaim(engine, request, claim);
          if (!live) return response;
          return {
            ...response,
            result: {
              lineageClaimId: claim,
              lineageOriginatedHere: false,
              ownerDraft: {
                outboxId: "outbox",
                sequence: recorded.length,
                deliveryId: "delivery",
                updateDigest: "b".repeat(64),
                pendingBytes: 10,
                state: "active",
              },
            },
          };
        }
        const response = await engine.sendRequest(request);
        if (request.method !== YDOC_METHOD.open && request.method !== YDOC_METHOD.resync)
          return response;
        return {
          ...response,
          result: {
            ...(response.result as Record<string, JsonValue>),
            lineageClaimId: claim,
            ...(live ? { ownerDraft: draft() } : {}),
          },
        };
      },
    };
    const replacements: Y.Doc[] = [];
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path,
      contentKind: "richdoc",
      onRemoteUpdate: () => undefined,
      scheduleSettle: settleScheduler().schedule,
      onLineageReplaced: (doc) => replacements.push(doc),
    });
    await provider.applyLocalUpdate(
      richdocUpdate(Y.encodeStateAsUpdate(provider.doc), "sent before the pause"),
    );

    // The engine refuses to pause: the editor stays live, and its waiting edit is sent.
    const refusal = new Error("owner-stop-conflict");
    await expect(provider.leaveLiveEditing!(async () => Promise.reject(refusal))).rejects.toBe(
      refusal,
    );
    await provider.applyLocalUpdate(
      richdocUpdate(Y.encodeStateAsUpdate(provider.doc), "sent after a refused pause"),
    );
    expect(recorded).toHaveLength(2);
    expect(replacements).toEqual([]);

    // An edit typed while the pause waits for the edits before it joins what it is given.
    let unsent: Uint8Array | undefined;
    const acknowledged = Y.encodeStateAsUpdate(provider.doc);
    const lost = new Error("conflict-stale-target");
    const left = provider.leaveLiveEditing!(async (edits) => {
      unsent = edits;
      live = false;
      if (failsAfter) throw lost;
      return "paused";
    });
    const typed = provider
      .applyLocalUpdate(richdocUpdate(Y.encodeStateAsUpdate(provider.doc), "typed while pausing"))
      .catch((error: unknown) => error);
    await (failsAfter ? expect(left).rejects.toBe(lost) : expect(left).resolves.toBe("paused"));
    const given = new Y.Doc();
    Y.applyUpdate(given, acknowledged);
    Y.applyUpdate(given, unsent!);
    expect(ydocProjection.yDocToMarkdown(given)).toContain("typed while pausing");
    await expect(typed).resolves.toBeInstanceOf(Error);
    await vi.waitFor(() => expect(replacements).toHaveLength(1));
    // It never reaches the engine, and the editor shows the note.
    expect(recorded).toHaveLength(2);
    expect(ydocProjection.yDocToMarkdown(provider.doc)).not.toContain("typed while pausing");
    expect(ydocProjection.yDocToMarkdown(provider.doc)).toContain("sent after a refused pause");
    await provider.applyLocalUpdate(
      richdocUpdate(Y.encodeStateAsUpdate(provider.doc), "typed in the note"),
    );
    expect(recorded).toHaveLength(3);
    await provider.evict();
  },
);

it("forwards settlement requests only to their open native session", async () => {
  const engine = seedPlaintextEngine("seed"),
    adapter = new YdocLiveAdapter(engine);
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  const wanted = vi.fn(),
    changed = vi.fn();
  session.onSettlementWanted(wanted);
  session.onDurableLocalChange(changed);
  engine.emitEvent({
    name: YDOC_EVENT.remoteUpdate,
    seq: 100,
    sessionGeneration: 1,
    payload: { sessionId: "another-session", settlementWanted: true },
  });
  engine.emitEvent({
    name: YDOC_EVENT.remoteUpdate,
    seq: 101,
    sessionGeneration: 1,
    payload: { sessionId: session.sessionId, settlementWanted: true },
  });
  expect(wanted).toHaveBeenCalledOnce();
  expect(changed).not.toHaveBeenCalled();
  expect(engine.requests.filter((request) => request.method === YDOC_METHOD.resync)).toHaveLength(
    0,
  );
  await session.evict();
  adapter.dispose();
});

it("wakes the owner after a held consent settle and keeps its native session usable", async () => {
  const engine = new YdocLoopbackEngine();
  engine.seedFile({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: "held.md",
    content: "# Note",
    contentKind: "richdoc",
  });
  const attempts: Array<{ sessionId: string; allowLossySourceSha256?: string }> = [];
  const held = new DaemonRefusalError(
    { code: "CONFLICT", message: "markdown-write-held", retry: "no" },
    undefined,
  );
  const provider = await openEngineYdocProviderSession({
    transport: {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.settle) {
          attempts.push(request.params as { sessionId: string; allowLossySourceSha256?: string });
          if (attempts.length === 1) throw held;
        }
        return engine.sendRequest(request);
      },
    },
    workspace: WORKSPACE,
    versionId: VERSION,
    path: "held.md",
    contentKind: "richdoc",
    onRemoteUpdate() {},
    scheduleSettle: () => () => {},
  });
  const owner = provider.nativeOwner!;
  const wanted = vi.fn(),
    changed = vi.fn();
  owner.onSettlementWanted(wanted);
  owner.onDurableLocalChange(changed);
  await provider.applyLocalUpdate(
    richdocUpdate(Y.encodeStateAsUpdate(provider.doc), "Accepted edit"),
    { armSettle: false },
  );
  await expect(provider.settleNow({ allowLossySourceSha256: "a".repeat(64) })).rejects.toBe(held);
  expect(wanted).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledOnce();
  expect(engine.activeSessionIds()).toContain(owner.sessionId);
  expect(ydocProjection.yDocToMarkdown(provider.doc)).toContain("Accepted edit");

  await provider.settleNow();
  expect(attempts).toEqual([
    { sessionId: owner.sessionId, allowLossySourceSha256: "a".repeat(64) },
    { sessionId: owner.sessionId },
  ]);
  expect(wanted).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledOnce();
  await provider.evict();
});

it.each([false, true])(
  "only requests owner settlement for a consented hold after resync=%s",
  async (afterResync) => {
    const engine = seedPlaintextEngine("seed");
    const held = new DaemonRefusalError(
      { code: "CONFLICT", message: "markdown-write-held", retry: "no" },
      undefined,
    );
    const pending = new DaemonRefusalError(
      { code: "INVALID_PARAMS", message: "ydoc-remote-updates-pending", retry: "no" },
      undefined,
    );
    let attempt = 0;
    const adapter = new YdocLiveAdapter({
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.settle) {
          if (afterResync && attempt++ % 2 === 0) throw pending;
          throw held;
        }
        return engine.sendRequest(request);
      },
    });
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const wanted = vi.fn();
    session.onSettlementWanted(wanted);
    await expect(session.settle()).rejects.toBe(held);
    expect(wanted).not.toHaveBeenCalled();
    await expect(session.settle({ allowLossySourceSha256: "a".repeat(64) })).rejects.toBe(held);
    expect(wanted).toHaveBeenCalledOnce();
    await session.evict();
    adapter.dispose();
  },
);

it.each([213, 270, 556, 572, 575, 587, 619])(
  "retains CommonMark %i source and an edited paragraph through client reopen and reconnect",
  async (number) => {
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
  },
);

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

it.each(["old-source", "converted"])(
  "delivers a witness clear and authoritative head to an open %s peer without losing its tail",
  async (peerHead) => {
    const source = "# Note\n\n1. Run this:\n\n       pnpm install\n\n2. Done\n\nEditable.";
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const convertedHead = sha("converted file");
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "note.md",
      content: source,
      contentKind: "richdoc",
    });
    const heads = vi.fn();
    const provider = await openEngineYdocProviderSession({
      transport: {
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
          const response = await engine.sendRequest(request);
          if (request.method !== YDOC_METHOD.open && request.method !== YDOC_METHOD.resync)
            return response;
          return {
            ...response,
            result: {
              ...(response.result as Record<string, JsonValue>),
              headSha256:
                request.method === YDOC_METHOD.resync || peerHead === "converted"
                  ? convertedHead
                  : sha(source),
            },
          };
        },
      },
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "note.md",
      contentKind: "richdoc",
      onRemoteUpdate(_update, head) {
        if (head) heads(head.sha256);
      },
      scheduleSettle: () => () => {},
    });
    const witnessKeys = [
      "dohcMarkdownSource",
      "dohcMarkdownSourceSha256",
      "dohcMarkdownSourceProjectionSha256",
      "dohcMarkdownSourceReader",
    ];
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(provider.doc));
    let before = Y.encodeStateVector(peer);
    const meta = peer.getMap("meta");
    meta.set(witnessKeys[0]!, source);
    meta.set(witnessKeys[1]!, sha(source));
    meta.set(witnessKeys[2]!, sha(ydocProjection.yDocToMarkdown(peer)));
    meta.set(witnessKeys[3]!, "reader-build");
    await provider.applyLocalUpdate(Y.encodeStateAsUpdate(peer, before), { armSettle: false });
    before = Y.encodeStateVector(peer);
    await provider.applyLocalUpdate(
      richdocUpdate(Y.encodeStateAsUpdate(provider.doc), "private unsettled tail"),
      { armSettle: false },
    );
    const records = engine.requests.filter(
      (request) => request.method === YDOC_METHOD.recordUpdate,
    ).length;
    for (const key of witnessKeys) meta.delete(key);

    engine.applyRemoteUpdate(provider.nativeOwner!.sessionId, Y.encodeStateAsUpdate(peer, before));
    await vi.waitFor(() => expect(heads).toHaveBeenCalledWith(convertedHead));

    for (const key of witnessKeys) expect(provider.doc.getMap("meta").has(key)).toBe(false);
    expect(ydocProjection.yDocToMarkdown(provider.doc)).toContain("private unsettled tail");
    expect(provider.headSha256).toBe(convertedHead);
    expect(
      engine.requests.filter((request) => request.method === YDOC_METHOD.recordUpdate),
    ).toHaveLength(records);
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.settle)).toHaveLength(
      0,
    );
    peer.destroy();
    await provider.evict();
  },
);

it("delivers a confirmed absent head after resync and suppresses a delayed head after eviction", async () => {
  const engine = seedPlaintextEngine("seed");
  const resyncStarted = Promise.withResolvers<void>();
  const finishResync = Promise.withResolvers<void>();
  let delay = false;
  const heads = vi.fn();
  const provider = await openEngineYdocProviderSession({
    transport: {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        const response = await engine.sendRequest(request);
        if (request.method !== YDOC_METHOD.resync) return response;
        if (delay) {
          resyncStarted.resolve();
          await finishResync.promise;
        }
        return {
          ...response,
          result: { ...(response.result as Record<string, JsonValue>), headSha256: null },
        };
      },
    },
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
    onRemoteUpdate(_update, head) {
      if (head) heads(head.sha256);
    },
    scheduleSettle: () => () => {},
  });
  const owner = provider.nativeOwner!;
  engine.emitEvent({
    name: YDOC_EVENT.remoteUpdate,
    seq: 100,
    sessionGeneration: 1,
    payload: { sessionId: owner.sessionId, resyncRequired: true },
  });
  await owner.resyncIfNeeded();
  expect(heads).toHaveBeenCalledExactlyOnceWith(null);
  expect(provider.headSha256).toBeNull();

  delay = true;
  engine.emitEvent({
    name: YDOC_EVENT.remoteUpdate,
    seq: 101,
    sessionGeneration: 1,
    payload: { sessionId: owner.sessionId, resyncRequired: true },
  });
  await resyncStarted.promise;
  await provider.evict();
  finishResync.resolve();
  await drain();
  expect(heads).toHaveBeenCalledOnce();
});

it.each(["recover", "close", "close-during-retry", "terminal", "wrong-code"] as const)(
  "handles a refused invalidation resync: %s",
  async (mode) => {
    const engine = seedPlaintextEngine("seed"),
      scheduler = settleScheduler();
    const transient = mode === "recover" || mode === "close" || mode === "close-during-retry";
    const refusal = new DaemonRefusalError(
      {
        code: transient ? "OVERLOADED" : "INVALID_PARAMS",
        message: mode === "terminal" ? "owner-outbox-parent-mismatch" : "live-settlement-capacity",
        retry: transient ? "afterBackoff" : "no",
      },
      new Error("daemon response"),
    );
    let resyncs = 0;
    let releaseRetry!: () => void;
    const heldRetry = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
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
        if (request.method === YDOC_METHOD.resync) {
          if (++resyncs === 1) throw refusal;
          if (mode === "close-during-retry") await heldRetry;
        }
        return engine.sendRequest(request);
      },
    };
    const errors: unknown[] = [];
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate() {},
      onSessionError: (error) => errors.push(error),
      scheduleSettle: scheduler.schedule,
    });
    const peer = new Y.Doc();
    Y.applyUpdate(peer, provider.initialUpdate);
    const vector = Y.encodeStateVector(peer);
    peer.getText("plainText").insert(0, "remote ");
    engine.applyRemoteUpdate(provider.nativeOwner!.sessionId, Y.encodeStateAsUpdate(peer, vector));
    await drain();
    expect(errors).toEqual([refusal]);
    expect(resyncs).toBe(1);
    expect(provider.doc.getText("plainText").toString()).toBe("seed");
    if (!transient) {
      expect(scheduler.armed).toHaveLength(0);
      await provider.evict();
    } else {
      expect(scheduler.armed).toHaveLength(1);
      if (mode === "close") {
        await provider.evict();
        expect(scheduler.armed).toHaveLength(0);
        expect(resyncs).toBe(1);
      } else if (mode === "close-during-retry") {
        scheduler.fire();
        await drain();
        expect(resyncs).toBe(2);
        const closing = provider.close({ settle: false });
        await drain();
        expect(engine.activeSessionIds()).toHaveLength(1);
        releaseRetry();
        await closing;
        expect(engine.activeSessionIds()).toHaveLength(0);
      } else {
        scheduler.fire();
        await drain();
        expect(resyncs).toBe(2);
        expect(provider.doc.getText("plainText").toString()).toBe("remote seed");
        await provider.applyLocalUpdate(
          plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) => text.insert(11, " local")),
        );
        expect(engine.sessionText(provider.nativeOwner!.sessionId)).toBe("remote seed local");
        await provider.close();
      }
    }
    peer.destroy();
  },
);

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

it("resyncs an invalidation queued as the previous state finishes applying", async () => {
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
  const peer = new Y.Doc();
  Y.applyUpdate(peer, session.initialUpdate);
  const firstVector = Y.encodeStateVector(peer);
  peer.getText("plainText").insert(0, "first ");
  const firstUpdate = Y.encodeStateAsUpdate(peer, firstVector),
    secondVector = Y.encodeStateVector(peer);
  peer.getText("plainText").insert(0, "second ");
  const secondUpdate = Y.encodeStateAsUpdate(peer, secondVector);
  let queued = false;
  session.onRemoteUpdate(() => {
    if (!queued) {
      queued = true;
      queueMicrotask(() => engine.applyRemoteUpdate(session.sessionId, secondUpdate));
    }
  });
  engine.applyRemoteUpdate(session.sessionId, firstUpdate);
  await drain();
  expect(engine.sessionText(session.sessionId)).toBe("second first seed");
  expect(session.doc.getText("plainText").toString()).toBe("second first seed");
  await session.applyLocalTextEdit({ root: "plainText", index: 17, insert: " local" });
  peer.destroy();
  await session.close();
  adapter.dispose();
});

it("shares one pending native resync between concurrent callers", async () => {
  const engine = seedPlaintextEngine("seed");
  let release!: () => void,
    resyncs = 0;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const adapter = new YdocLiveAdapter({
    ...forwardYdocBlobEgress(engine),
    onEvent: (handler) => engine.onEvent(handler),
    async sendRequest(request) {
      if (request.method === YDOC_METHOD.resync) {
        resyncs++;
        await held;
      }
      return engine.sendRequest(request);
    },
  });
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  const first = session.resync(),
    second = session.resync();
  await drain();
  expect(resyncs).toBe(1);
  release();
  expect(await first).toEqual(await second);
  await session.resync();
  expect(resyncs).toBe(2);
  await session.close();
  adapter.dispose();
});

// The daemon asks an open editor to resync after every pull that parked an
// edit for it, so a person can be typing at that moment.
const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

function recordDeliveries(session: {
  doc: Y.Doc;
  headSha256: string | null | undefined;
  onRemoteUpdate: YdocAdapterSession["onRemoteUpdate"];
}) {
  const deliveries: Array<{
    text: string;
    bytes: number;
    head?: YdocDeliveredHead;
    sessionHead: string | null | undefined;
  }> = [];
  session.onRemoteUpdate((update, head) =>
    deliveries.push({
      text: session.doc.getText("plainText").toString(),
      bytes: update.byteLength,
      head,
      sessionHead: session.headSha256,
    }),
  );
  return deliveries;
}

it("installs a resync's state and head in one delivery, even when the state adds nothing", async () => {
  const engine = seedPlaintextEngine("seed");
  const adapter = new YdocLiveAdapter(resyncRequestTransport(engine, async () => undefined));
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  const deliveries = recordDeliveries(session);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, session.initialUpdate);
  const vector = Y.encodeStateVector(peer);
  peer.getText("plainText").insert(0, "remote ");
  engine.applyRemoteUpdate(session.sessionId, Y.encodeStateAsUpdate(peer, vector));
  await drain();
  expect(deliveries).toEqual([
    {
      text: "remote seed",
      bytes: expect.any(Number),
      head: { sha256: sha256Hex("seed") },
      sessionHead: sha256Hex("seed"),
    },
  ]);

  await session.resync();
  expect(deliveries[1]).toEqual({
    text: "remote seed",
    bytes: 2,
    head: { sha256: sha256Hex("seed") },
    sessionHead: sha256Hex("seed"),
  });
  peer.destroy();
  await session.close();
  adapter.dispose();
});

// Holds a settle while `control.hold` is set. Each resync then reads the head
// of the file the last settle wrote, as the daemon does; the loopback's file
// does not move on a settle.
function settlingTransport(engine: YdocLoopbackEngine) {
  const control: { hold: Promise<void> | null } = { hold: null };
  const base = resyncRequestTransport(engine, async () => undefined);
  let written: string | null = null;
  const transport: EngineTransport = {
    ...base,
    async sendRequest(request) {
      if (request.method === YDOC_METHOD.settle && control.hold) await control.hold;
      const response = await base.sendRequest(request);
      if (request.method === YDOC_METHOD.settle)
        written = (response.result as { sha256: string }).sha256;
      if (request.method !== YDOC_METHOD.resync || written === null) return response;
      return {
        ...response,
        result: { ...(response.result as Record<string, JsonValue>), headSha256: written },
      };
    },
  };
  return { transport, control };
}

it("sends its settle's head as a committed receipt, and confirms it with a fresh pair when state landed during the settle", async () => {
  const engine = seedPlaintextEngine("seed");
  const { transport, control } = settlingTransport(engine);
  const adapter = new YdocLiveAdapter(transport);
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  const deliveries = recordDeliveries(session);
  await session.applyLocalTextEdit({ root: "plainText", index: 4, insert: " one" });
  const first = await session.settle();
  expect(deliveries).toEqual([
    {
      text: "seed one",
      bytes: 2,
      head: { sha256: first.sha256, committed: true },
      sessionHead: first.sha256,
    },
  ]);

  await session.applyLocalTextEdit({ root: "plainText", index: 8, insert: " two" });
  const release = Promise.withResolvers<void>();
  control.hold = release.promise;
  const settled = session.settle();
  await drain();
  engine.emitEvent({
    name: YDOC_EVENT.remoteUpdate,
    seq: 100,
    sessionGeneration: 1,
    payload: { sessionId: session.sessionId, resyncRequired: true },
  });
  await drain();
  // That state changed nothing, but its head is unknown while the settle
  // runs, and the delivery says so.
  expect(deliveries.slice(1)).toEqual([
    { text: "seed one two", bytes: 2, head: {}, sessionHead: undefined },
  ]);
  const resyncs = engine.requests.filter((request) => request.method === YDOC_METHOD.resync).length;
  release.resolve();
  const second = await settled;
  await drain();
  expect(engine.requests.filter((request) => request.method === YDOC_METHOD.resync)).toHaveLength(
    resyncs + 1,
  );
  expect(deliveries.slice(2)).toEqual([
    {
      text: "seed one two",
      bytes: 2,
      head: { sha256: second.sha256, committed: true },
      sessionHead: second.sha256,
    },
  ]);
  await session.close();
  adapter.dispose();
});

it("does not confirm a settle whose paired read shows another source", async () => {
  const engine = seedPlaintextEngine("seed");
  const { transport, control } = settlingTransport(engine);
  const adapter = new YdocLiveAdapter(transport);
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  const deliveries = recordDeliveries(session);
  await session.applyLocalTextEdit({ root: "plainText", index: 4, insert: " one" });
  const release = Promise.withResolvers<void>();
  control.hold = release.promise;
  const settled = session.settle();
  await drain();
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(session.doc));
  const vector = Y.encodeStateVector(peer);
  peer.getMap("meta").set("dohcMarkdownSourceSha256", "b".repeat(64));
  engine.applyRemoteUpdate(session.sessionId, Y.encodeStateAsUpdate(peer, vector));
  await drain();
  expect(deliveries.every((delivery) => delivery.head?.sha256 === undefined)).toBe(true);
  release.resolve();
  const result = await settled;
  await drain();
  expect(deliveries.at(-1)?.head).toEqual({ sha256: result.sha256 });
  expect(deliveries.some((delivery) => delivery.head?.committed)).toBe(false);
  peer.destroy();
  await session.close();
  adapter.dispose();
});

it("tells the provider the head is unknown for a restore that lands while a save is in flight", async () => {
  const engine = seedPlaintextEngine("seed");
  const { transport, control } = settlingTransport(engine);
  const deliveries: Array<{ text: string; head?: YdocDeliveredHead }> = [];
  const provider = await openEngineYdocProviderSession({
    transport,
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
    onRemoteUpdate: (_update, head) =>
      deliveries.push({
        text: provider.doc.getText("plainText").toString(),
        ...(head ? { head } : {}),
      }),
    scheduleSettle: () => () => undefined,
  });
  await provider.applyLocalUpdate(
    plaintextUpdate(provider.initialUpdate, (text) => text.insert(4, " one")),
    { armSettle: false },
  );
  const release = Promise.withResolvers<void>();
  control.hold = release.promise;
  const settled = provider.settleNow();
  await drain();
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(provider.doc));
  const vector = Y.encodeStateVector(peer);
  peer.getText("plainText").insert(0, "restored ");
  engine.applyRemoteUpdate(provider.nativeOwner!.sessionId, Y.encodeStateAsUpdate(peer, vector));
  await drain();
  expect(deliveries).toEqual([{ text: "restored seed one", head: {} }]);
  release.resolve();
  const result = await settled;
  await drain();
  expect(deliveries.at(-1)).toEqual({
    text: "restored seed one",
    head: { sha256: result!.sha256, committed: true },
  });
  peer.destroy();
  await provider.close({ settle: true });
});

it("pairs a head only with the last pass of a resync that a new source overtook", async () => {
  const engine = seedPlaintextEngine("seed");
  let diskHead = sha256Hex("seed");
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = true;
  const adapter = new YdocLiveAdapter({
    ...forwardYdocBlobEgress(engine),
    onEvent: (handler) => engine.onEvent(handler),
    async sendRequest(request) {
      const response = await engine.sendRequest(request);
      if (request.method !== YDOC_METHOD.resync) return response;
      const read = {
        ...response,
        result: { ...(response.result as Record<string, JsonValue>), headSha256: diskHead },
      };
      if (hold) {
        held.resolve();
        await release.promise;
      }
      return read;
    },
  });
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  const deliveries = recordDeliveries(session);
  const resynced = session.resync();
  await held.promise;

  const peer = new Y.Doc();
  Y.applyUpdate(peer, session.initialUpdate);
  const vector = Y.encodeStateVector(peer);
  peer.getMap("meta").set("dohcMarkdownSourceSha256", "b".repeat(64));
  diskHead = "b".repeat(64);
  engine.applyRemoteUpdate(session.sessionId, Y.encodeStateAsUpdate(peer, vector));
  await drain();
  const landed = deliveries.length;
  expect(deliveries.at(-1)?.head).toBeUndefined();
  hold = false;
  release.resolve();
  await resynced;
  await drain();

  const after = deliveries.slice(landed);
  expect(after.some((delivery) => delivery.head?.sha256 === sha256Hex("seed"))).toBe(false);
  expect(after.at(-1)).toMatchObject({
    bytes: 2,
    head: { sha256: "b".repeat(64) },
    sessionHead: "b".repeat(64),
  });
  expect(engine.requests.filter((request) => request.method === YDOC_METHOD.resync)).toHaveLength(
    2,
  );
  peer.destroy();
  await session.close();
  adapter.dispose();
});

it("leaves the head unknown after a delta that changes the source, until a resync pairs them", async () => {
  const engine = seedPlaintextEngine("seed");
  const adapter = new YdocLiveAdapter({
    ...forwardYdocBlobEgress(engine),
    onEvent: (handler) => engine.onEvent(handler),
    sendRequest: (request) => engine.sendRequest(request),
  });
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  const deliveries = recordDeliveries(session);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, session.initialUpdate);
  const remote = (change: () => void) => {
    const vector = Y.encodeStateVector(peer);
    change();
    engine.applyRemoteUpdate(session.sessionId, Y.encodeStateAsUpdate(peer, vector));
  };
  remote(() => peer.getText("plainText").insert(0, "typed "));
  await drain();
  expect(deliveries).toEqual([
    { text: "typed seed", bytes: expect.any(Number), sessionHead: sha256Hex("seed") },
  ]);
  expect(engine.requests.filter((request) => request.method === YDOC_METHOD.resync)).toHaveLength(
    0,
  );

  remote(() => peer.getMap("meta").set("dohcMarkdownSourceSha256", "b".repeat(64)));
  expect(deliveries[1]?.head).toBeUndefined();
  expect(session.headSha256).toBeUndefined();
  await drain();
  expect(engine.requests.filter((request) => request.method === YDOC_METHOD.resync)).toHaveLength(
    1,
  );
  expect(deliveries.at(-1)).toMatchObject({ bytes: 2, head: { sha256: sha256Hex("seed") } });
  expect(session.headSha256).toBe(sha256Hex("seed"));
  peer.destroy();
  await session.close();
  adapter.dispose();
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

it("journals what a person types while a resync is pending, without failing the session", async () => {
  const engine = seedPlaintextEngine("seed");
  let release!: () => void,
    resyncs = 0;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const localEditErrors: unknown[] = [],
    sessionErrors: unknown[] = [];
  const provider = await openEngineYdocProviderSession({
    transport: resyncRequestTransport(engine, async () => {
      resyncs++;
      await held;
    }),
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
    onRemoteUpdate() {},
    scheduleSettle: settleScheduler().schedule,
    onLocalEditError: (error) => localEditErrors.push(error),
    onSessionError: (error) => sessionErrors.push(error),
  });
  const sessionId = provider.nativeOwner!.sessionId;
  const peer = new Y.Doc();
  Y.applyUpdate(peer, provider.initialUpdate);
  const vector = Y.encodeStateVector(peer);
  peer.getText("plainText").insert(0, "remote ");
  engine.applyRemoteUpdate(sessionId, Y.encodeStateAsUpdate(peer, vector));
  await drain();
  expect(resyncs).toBe(1);

  const first = provider.applyLocalUpdate(
    plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) => text.insert(4, " one")),
  );
  const second = provider.applyLocalUpdate(
    plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) => text.insert(8, " two")),
  );
  await Promise.all([first, second]);
  expect(engine.sessionText(sessionId)).toBe("remote seed one two");

  release();
  await drain();
  expect(provider.doc.getText("plainText").toString()).toBe("remote seed one two");
  await expect(provider.settleNow()).resolves.toMatchObject({ materialized: true });
  expect(localEditErrors).toEqual([]);
  expect(sessionErrors).toEqual([]);
  peer.destroy();
  await provider.close();
});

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

it("retries a failed resync when the next resync request arrives", async () => {
  const engine = seedPlaintextEngine("seed");
  let resyncs = 0;
  const adapter = new YdocLiveAdapter(
    resyncRequestTransport(engine, async () => {
      if (++resyncs === 1) throw new Error("resync failed");
    }),
  );
  const session = await adapter.openSession({
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
  });
  const errors: unknown[] = [];
  session.onSessionError((error) => errors.push(error));
  const peer = new Y.Doc();
  Y.applyUpdate(peer, session.initialUpdate);
  const remoteEdit = (text: string) => {
    const vector = Y.encodeStateVector(peer);
    peer.getText("plainText").insert(0, text);
    engine.applyRemoteUpdate(session.sessionId, Y.encodeStateAsUpdate(peer, vector));
  };
  remoteEdit("first ");
  await drain();
  expect(resyncs).toBe(1);
  expect(errors).toHaveLength(1);
  expect(session.doc.getText("plainText").toString()).toBe("seed");

  remoteEdit("second ");
  await drain();
  expect(resyncs).toBe(2);
  expect(session.doc.getText("plainText").toString()).toBe("second first seed");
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

it("forwards committed owner deltas without resync or journaling, while daemon gaps still resync", async () => {
  const original = "x".repeat(131_072);
  const engine = seedPlaintextEngine(original);
  let forward = true;
  const remote = vi.fn(),
    gaps = vi.fn();
  const provider = await openEngineYdocProviderSession({
    transport: {
      ...forwardYdocBlobEgress(engine),
      sendRequest: (request) => engine.sendRequest(request),
      onEvent: (handler) =>
        engine.onEvent((event) => {
          if (forward) handler(event);
        }),
    },
    workspace: WORKSPACE,
    versionId: VERSION,
    path: PATH,
    contentKind: "plaintext",
    largeSeed: { workspaceId: "workspace-1", maxBytes: original.length },
    onRemoteUpdate: remote,
    onResyncNeeded: gaps,
    scheduleSettle: () => () => undefined,
  });
  const owner = provider.nativeOwner!;
  const durableChanges = vi.fn();
  const stopDurableChanges = owner.onDurableLocalChange(durableChanges);
  const recordedBeforeDelivery = engine.recordedUpdates.length;
  const mirror = new Y.Doc();
  Y.applyUpdate(mirror, provider.initialUpdate);
  let deltaBytes = 0;
  try {
    for (let index = 0; index < 100; index++) {
      const before = Y.encodeStateVector(mirror);
      mirror.getText("plainText").insert(original.length + index, "!");
      const update = Y.encodeStateAsUpdate(mirror, before);
      deltaBytes += update.length;
      forward = false;
      engine.applyRemoteUpdate(owner.sessionId, update);
      await owner.applyRemoteUpdate(update);
      forward = true;
      engine.emitRemoteUpdate(owner.sessionId, update, { seq: index + 1 });
    }
    expect(provider.doc.getText("plainText").toString()).toBe(original + "!".repeat(100));
    expect(remote).toHaveBeenCalledTimes(100);
    expect(durableChanges).not.toHaveBeenCalled();
    stopDurableChanges();
    expect(deltaBytes).toBeLessThan(10_000);
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.resync)).toHaveLength(
      0,
    );
    expect(engine.recordedUpdates).toHaveLength(recordedBeforeDelivery);
    const update = plaintextUpdate(Y.encodeStateAsUpdate(mirror), (text) =>
      text.insert(text.length, "gap"),
    );
    engine.applyRemoteUpdate(owner.sessionId, update, { seq: 102 });
    await expect
      .poll(() => provider.doc.getText("plainText").toString())
      .toBe(original + "!".repeat(100) + "gap");
    expect(gaps).toHaveBeenCalledOnce();
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.resync)).toHaveLength(
      1,
    );
  } finally {
    await provider.close({ settle: false });
    mirror.destroy();
  }
  await expect(owner.applyRemoteUpdate(new Uint8Array([0, 0]))).rejects.toThrow("closed");
});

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

  it.each([
    ["keeps a short link", "See https://a.example now.\n", true],
    ["has only a bracket link", "Read [x](https://a.example) now.\n", false],
  ] as const)(
    "seeds a file that %s under the client the engine names for it, as the file spells it",
    async (_name, content, short) => {
      const engine = new YdocLoopbackEngine();
      engine.seedFile({ workspace: WORKSPACE, versionId: VERSION, path: PATH, content });
      let opened: { seedClientId?: number; reshapedSeedClientId?: number } = {};
      const adapter = new YdocLiveAdapter({
        ...forwardYdocBlobEgress(engine),
        onEvent: (handler) => engine.onEvent(handler),
        async sendRequest(request) {
          const response = await engine.sendRequest(request);
          if (request.method === YDOC_METHOD.open) opened = response.result as typeof opened;
          return response;
        },
      });
      const session = await adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "richdoc",
      });
      await session.close({ settle: false });
      adapter.dispose();
      const [seed] = recordedUpdates(engine, true);
      expect(opened.reshapedSeedClientId).not.toBe(opened.seedClientId);
      expect([...clientsOf(seed!)]).toEqual([
        short ? opened.reshapedSeedClientId : opened.seedClientId,
      ]);
      const note = new Y.Doc();
      Y.applyUpdate(note, seed!);
      expect(ydocProjection.yDocToMarkdown(note)).toBe(content);
      expect(note.getMap("meta").has("dohcMarkdownSource")).toBe(false);
    },
  );

  it("leaves reading a file for its seed client to an isolated seed builder", async () => {
    const content = "See https://a.example now.\n";
    const engine = new YdocLoopbackEngine();
    engine.seedFile({ workspace: WORKSPACE, versionId: VERSION, path: PATH, content });
    let opened: { seedClientId?: number; reshapedSeedClientId?: number } = {};
    const adapter = new YdocLiveAdapter({
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        const response = await engine.sendRequest(request);
        if (request.method === YDOC_METHOD.open) opened = response.result as typeof opened;
        return response;
      },
    });
    const given: SeedClients[] = [];
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "richdoc",
      buildExactRichdocSeed: async (markdown, clients) => {
        given.push(clients);
        return buildRichdocSeed(markdown, clients);
      },
    });
    await session.close({ settle: false });
    adapter.dispose();
    expect(given).toEqual([
      { seedClientId: opened.seedClientId, reshapedSeedClientId: opened.reshapedSeedClientId },
    ]);
    const [seed] = recordedUpdates(engine, true);
    expect([...clientsOf(seed!)]).toEqual([opened.reshapedSeedClientId]);
  });

  it("authors every edit after the seed under another client", async () => {
    const engine = seedPlaintextEngine("seed");
    const adapter = new YdocLiveAdapter(engine);
    const open = () =>
      adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
      });
    const session = await open();
    // A synced workspace keeps the lineage when the document closes.
    engine.markSessionReplicated(session.sessionId);
    const [seedClient] = clientsOf(recordedUpdates(engine, true)[0]!);
    const editor = new Y.Doc();
    Y.applyUpdate(editor, session.initialUpdate);
    const forwarded: Promise<unknown>[] = [];
    editor.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "session") forwarded.push(session.applyLocalUpdate(update));
    });
    const undo = new Y.UndoManager(editor.getText("plainText"), { captureTimeout: 0 });
    editor.getText("plainText").insert(4, " typed");
    undo.undo();
    await Promise.all(forwarded);
    await session.close();
    const reopened = await open();
    await reopened.applyLocalTextEdit({ root: "plainText", index: 4, insert: " again" });
    await reopened.close();
    adapter.dispose();

    const edits = recordedUpdates(engine, false);
    expect(edits.length).toBeGreaterThanOrEqual(3);
    for (const edit of edits) expect(clientsOf(edit)).not.toContain(seedClient);
    expect(recordedUpdates(engine, true)).toHaveLength(1);
  });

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

  it("names the seed client the engine names", () => {
    const fields = ["workspace", "main", "object", "richdoc", "moment", "blob"] as const;
    expect(seedClientId(fields, 2)).toBe(963_707_788);
  });

  it("seeds a new note in format 2 from an engine that writes new notes in format 2, and records an edit to it", async () => {
    const content = "# Shared\n\nText\n";
    const engine = new YdocLoopbackEngine({
      projectRichdoc: ydocProjection.yDocToMarkdown,
    });
    engine.seedFile({ workspace: WORKSPACE, versionId: VERSION, path: PATH, content });
    const adapter = new YdocLiveAdapter({
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      sendRequest: (request) => engine.sendRequest(request),
    });
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "richdoc",
    });
    const [seed] = recordedUpdates(engine, true);
    const note = new Y.Doc();
    Y.applyUpdate(note, seed!);
    expect(note.getMap("meta").get("schemaVersion")).toBe(2);
    expect(note.getText("sequence").length).toBeGreaterThan(0);
    expect(ydocProjection.yDocToMarkdown(note)).toBe(content);
    const typed = new Y.Doc();
    Y.applyUpdate(typed, Y.encodeStateAsUpdate(session.doc));
    const before = Y.encodeStateVector(typed);
    const sequence = typed.getText("sequence");
    sequence.insert(sequence.length, " more");
    await session.applyLocalUpdate(Y.encodeStateAsUpdate(typed, before));
    const [edit] = recordedUpdates(engine, false);
    expect(clientsOf(edit!)).not.toContain([...clientsOf(seed!)][0]);
    expect(engine.sessionText(engine.activeSessionIds()[0]!)).toBe("# Shared\n\nText more\n");
    await session.close();
    adapter.dispose();
  });

  it("refuses an open answer that names a format it does not know, and seeds nothing", async () => {
    const { refusal, seeds } = await openUnder("# Shared\n", 3);
    expect(String(refusal)).toMatch(/seedSchemaVersion/);
    expect(seeds).toHaveLength(0);
  });

  it("refuses seed content that comes without a seed client", async () => {
    const engine = seedPlaintextEngine("seed");
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        const response = await engine.sendRequest(request);
        if (request.method !== YDOC_METHOD.open) return response;
        const { seedClientId: _omitted, ...result } = response.result as Record<string, unknown>;
        return { id: response.id, result: result as JsonValue };
      },
    };
    const adapter = new YdocLiveAdapter(transport);
    await expect(
      adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
      }),
    ).rejects.toThrow("without a valid seed client id");
    expect(recordedUpdates(engine, true)).toEqual([]);
    adapter.dispose();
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
  it("forwards the first-generation intent and disables it for a replay generation", async () => {
    const engine = new YdocLoopbackEngine();
    const adapter = new YdocLiveAdapter(engine);
    const first = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "drawings/board.excalidraw",
      contentKind: "scene",
      seedAbsentLineage: true,
    });
    await first.close({ settle: false });
    const replacement = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "drawings/board.excalidraw",
      contentKind: "scene",
      seedAbsentLineage: false,
    });
    await replacement.close({ settle: false });
    adapter.dispose();

    const opens = engine.requests.filter((request) => request.method === YDOC_METHOD.open);
    expect(opens.map((request) => request.params)).toEqual([
      {
        versionId: VERSION,
        path: "drawings/board.excalidraw",
        contentKind: "scene",
        seedFromArtifact: true,
      },
      {
        versionId: VERSION,
        path: "drawings/board.excalidraw",
        contentKind: "scene",
        seedFromArtifact: false,
      },
    ]);
  });

  it("does not add scene seed admission to text opens", async () => {
    const engine = seedPlaintextEngine("");
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      seedAbsentLineage: true,
    });
    await session.close({ settle: false });
    adapter.dispose();
    expect(engine.requests[0]?.params).not.toHaveProperty("seedFromArtifact");
  });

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
  it("hands the completed state blob to Yjs without another byte copy", async () => {
    const engine = seedPlaintextEngine("already captured");
    let deliveredBytes: Uint8Array | undefined;
    const unsubscribe = engine.onBlob((blob) => {
      deliveredBytes = blob.bytes;
    });
    const adapter = new YdocLiveAdapter(engine);

    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      seedAbsentLineage: false,
    });

    expect(deliveredBytes).toBeDefined();
    expect(session.initialUpdate).toBe(deliveredBytes);
    await session.close({ settle: false });
    adapter.dispose();
    unsubscribe();
  });

  it("keeps scene roots as Y.Maps across initial and remote updates", async () => {
    const engine = new YdocLoopbackEngine();
    const adapter = new YdocLiveAdapter(engine);
    const first = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "drawing.excalidraw",
      contentKind: "scene",
    });
    await first.applyLocalEdit((doc) => {
      doc.getMap(EXCALIDRAW_SCENE_ROOTS.revisions).set("revision", "one");
      doc.getMap(EXCALIDRAW_SCENE_ROOTS.appState).set("gridSize", "20");
    });
    await first.evict();

    const reopened = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "drawing.excalidraw",
      contentKind: "scene",
    });
    expect(reopened.doc.get(EXCALIDRAW_SCENE_ROOTS.revisions)).toBeInstanceOf(Y.Map);
    expect(reopened.doc.getMap(EXCALIDRAW_SCENE_ROOTS.revisions).get("revision")).toBe("one");

    const remote = new Y.Doc();
    remote.getMap(EXCALIDRAW_SCENE_ROOTS.revisions);
    remote.getMap(EXCALIDRAW_SCENE_ROOTS.appState);
    remote.getMap(EXCALIDRAW_SCENE_ROOTS.assets).set("asset", "two");
    engine.applyRemoteUpdate(reopened.sessionId, Y.encodeStateAsUpdate(remote));
    expect(reopened.doc.get(EXCALIDRAW_SCENE_ROOTS.assets)).toBeInstanceOf(Y.Map);
    expect(reopened.doc.getMap(EXCALIDRAW_SCENE_ROOTS.assets).get("asset")).toBe("two");

    await reopened.evict();
    adapter.dispose();
  });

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

  it("falls back when String.isWellFormed is unavailable at runtime", () => {
    const descriptor = Object.getOwnPropertyDescriptor(String.prototype, "isWellFormed");
    try {
      Object.defineProperty(String.prototype, "isWellFormed", {
        configurable: true,
        value: undefined,
      });
      expect(isWellFormedUtf16("😀")).toBe(true);
      expect(isWellFormedUtf16("\ud800")).toBe(false);
      expect(isWellFormedUtf16("\udc00")).toBe(false);
    } finally {
      if (descriptor === undefined) {
        Reflect.deleteProperty(String.prototype, "isWellFormed");
      } else {
        Object.defineProperty(String.prototype, "isWellFormed", descriptor);
      }
    }
  });

  it("rejects direct seed updates after the loopback seeds absent lineage", async () => {
    const engine = seedPlaintextEngine("captured seed");
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const seedDoc = new Y.Doc();
    seedDoc.getText("plainText").insert(0, "second seed");

    await expect(
      Promise.resolve().then(() => session.applySeedUpdate(Y.encodeStateAsUpdate(seedDoc))),
    ).rejects.toMatchObject({
      name: "YdocAdapterError",
      code: "seed-not-permitted",
      message: "The session already has existing lineage.",
    });

    await session.close({ settle: true });
    adapter.dispose();
  });

  it("reserves an absent lineage seed before its first record resolves", async () => {
    const engine = new YdocLoopbackEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(session.lineage).toBe("absent");

    const firstSeed = new Y.Doc();
    firstSeed.getText("plainText").insert(0, "first seed");
    const secondSeed = new Y.Doc();
    secondSeed.getText("plainText").insert(0, "second seed");
    const first = session.applySeedUpdate(Y.encodeStateAsUpdate(firstSeed));
    expect(() => session.applySeedUpdate(Y.encodeStateAsUpdate(secondSeed))).toThrowError(
      expect.objectContaining({
        name: "YdocAdapterError",
        code: "seed-not-permitted",
      }),
    );
    await first;

    await session.close({ settle: true });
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

  it("rejects the R11a surrogate-split lineage before a structured transaction", async () => {
    const engine = seedPlaintextEngine();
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
      insert: "😀",
    });

    // This is the exact makeSurrogateProbe lineage asserted by
    // crates/dohc-engine-collab/tests/cross_engine.rs:264.
    expect(() =>
      session.applyLocalTextEdit({
        root: "plainText",
        index: 1,
        insert: "X",
      }),
    ).toThrow(IllFormedUtf16EditError);
    expect(session.doc.getText("plainText").toString()).toBe("😀");
    expect(engine.sessionText(session.sessionId)).toBe("😀");
    expect(engine.recordedUpdates).toHaveLength(1);

    await session.close({ settle: true });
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

  it("allows a clean delete of pre-existing U+FFFD with a clean insert", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    // Pre-existing U+FFFD via a remote-origin update — see BYPASS-1 above.
    session.doc.transact(() => {
      session.doc.getText("plainText").insert(0, "�abc");
    }, ENGINE_DELIVERED_ORIGIN);

    const result = await session.applyLocalEdit((doc) => {
      const text = doc.getText("plainText");
      text.delete(0, 1);
      text.insert(0, "x");
    });
    expect(result).toMatchObject({ seq: 1 });
    expect(session.doc.getText("plainText").toString()).toBe("xabc");
    expect(engine.recordedUpdates).toHaveLength(1);

    await session.close({ settle: true });
    adapter.dispose();
  });

  // The state before an edit is encoded only when the note already holds a
  // U+FFFD. One that arrives remotely between two local edits must count.
  it("counts a remote U+FFFD that lands between two local edits", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    await session.applyLocalTextEdit({ root: "plainText", index: 0, insert: "a" });
    session.doc.transact(() => {
      session.doc.getText("plainText").insert(1, "\uFFFD");
    }, ENGINE_DELIVERED_ORIGIN);

    await session.applyLocalTextEdit({ root: "plainText", index: 0, insert: "b" });
    expect(session.doc.getText("plainText").toString()).toBe("ba\uFFFD");
    expect(engine.recordedUpdates).toHaveLength(2);

    await session.close({ settle: true });
    adapter.dispose();
  });

  it("rejects a masked split after a remote U+FFFD lands between local edits", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    await session.applyLocalTextEdit({ root: "plainText", index: 0, insert: "a" });
    session.doc.transact(() => {
      session.doc.getText("plainText").insert(0, "\uFFFD\uFFFD😀");
    }, ENGINE_DELIVERED_ORIGIN);

    expect(() =>
      session.applyLocalEdit((doc) => {
        const text = doc.getText("plainText");
        text.delete(0, 2);
        text.insert(1, "x");
      }),
    ).toThrow(IllFormedUtf16EditError);
    expect(engine.recordedUpdates).toHaveLength(1);

    await session.close({ settle: true });
    adapter.dispose();
  });

  it("catches an opaque surrogate split with the net-new replacement backstop", async () => {
    const engine = seedPlaintextEngine();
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
      insert: "😀",
    });
    expect(() =>
      session.applyLocalEdit((doc) => {
        doc.getText("plainText").insert(1, "X");
      }),
    ).toThrow(IllFormedUtf16EditError);
    expect(session.doc.getText("plainText").toString()).toBe("�X�");
    expect(engine.recordedUpdates).toHaveLength(1);
    expect(() => session.applyLocalTextEdit({ root: "plainText", index: 0, insert: "Y" })).toThrow(
      YdocSessionQuarantinedError,
    );

    await session.close({ settle: true });
    adapter.dispose();
  });

  it("rejects ill-formed text in an undeclared map root", async () => {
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
        doc.getMap("custom").set("k", "\ud800");
      }),
    ).toThrow(IllFormedUtf16EditError);
    expect(engine.recordedUpdates).toHaveLength(0);

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("rejects edits after an ill-formed root name, even one created without an update", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });

    await session.applyLocalEdit((doc) => {
      doc.getMap("\ud800");
    });
    expect(() =>
      session.applyLocalEdit((doc) => {
        doc.getText("plainText").insert(0, "A");
      }),
    ).toThrow(IllFormedUtf16EditError);
    expect(engine.recordedUpdates).toHaveLength(0);

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("rejects a split masked behind deleted U+FFFD format markers", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    session.doc.transact(() => {
      const text = session.doc.getText("plainText");
      text.insert(0, "a😀");
      text.format(0, 1, { "�": true });
    }, ENGINE_DELIVERED_ORIGIN);

    expect(() =>
      session.applyLocalEdit((doc) => {
        const text = doc.getText("plainText");
        text.delete(0, 1);
        text.insert(1, "X");
      }),
    ).toThrow(IllFormedUtf16EditError);
    expect(engine.recordedUpdates).toHaveLength(0);

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("rejects a new U+FFFD in a map value and allows replacing one", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    session.doc.transact(() => {
      session.doc.getMap("meta").set("k", "a�");
    }, ENGINE_DELIVERED_ORIGIN);

    await session.applyLocalEdit((doc) => {
      doc.getMap("meta").set("k", "b�");
    });
    expect(() =>
      session.applyLocalEdit((doc) => {
        doc.getMap("meta").set("other", "�");
      }),
    ).toThrow(IllFormedUtf16EditError);

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("rejects ill-formed Y.Text attribute keys and values", async () => {
    const attributes = [{ ["\ud800key"]: "value" }, { key: "\udc00value" }];
    for (const attribute of attributes) {
      const engine = seedPlaintextEngine();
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
        insert: "A",
      });

      expect(() =>
        session.applyLocalEdit((doc) => {
          doc.getText("plainText").format(0, 1, attribute);
        }),
      ).toThrow(IllFormedUtf16EditError);
      expect(engine.recordedUpdates).toHaveLength(1);

      await session.close({ settle: true });
      adapter.dispose();
    }
  });

  it("rejects ill-formed Y.Text embed content", async () => {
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
        doc.getText("plainText").insertEmbed(0, { note: "\ud800" });
      }),
    ).toThrow(IllFormedUtf16EditError);
    expect(engine.recordedUpdates).toHaveLength(0);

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

  it("contains a throwing remote-update listener and continues delivery", async () => {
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
    const delivered: string[] = [];
    session.onRemoteUpdate(() => {
      throw new Error("listener failure");
    });
    session.onRemoteUpdate(() => {
      delivered.push(session.doc.getText("plainText").toString());
    });

    expect(() => engine.applyRemoteUpdate(session.sessionId, first)).not.toThrow();
    expect(() => engine.applyRemoteUpdate(session.sessionId, second)).not.toThrow();
    expect(delivered).toEqual(["A", "AB"]);

    await session.close({ settle: true });
    adapter.dispose();
  });

  it("round-trips CJK, astral emoji, and RTL text without UTF-16 drift", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const content = "漢字かな交じり文 · emoji 🧭👩🏽‍🚀 · العربية שלום";
    const update = plaintextUpdate(session.initialUpdate, (text) => {
      text.insert(0, content);
    });

    await session.applyLocalUpdate(update);
    const settled = await session.settle();

    expect(session.doc.getText("plainText").toString()).toBe(content);
    expect(engine.sessionText(session.sessionId)).toBe(content);
    expect(settled.content).toBe(content);
    expect([...(settled.content ?? "")]).toEqual([...content]);

    await session.close({ settle: false });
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

  it("learns a claim the engine made while it was idle", async () => {
    const engine = seedPlaintextEngine("idle");
    let claimed = false;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        const response = await engine.sendRequest(request);
        if (request.method !== YDOC_METHOD.resync || !claimed) return response;
        return {
          ...response,
          result: {
            ...(response.result as Record<string, JsonValue>),
            lineageClaimId: "own-claim",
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
    const openedDoc = session.doc;
    const replacements: Y.Doc[] = [];
    session.onLineageReplaced((doc) => replacements.push(doc));

    claimed = true;
    engine.emitEvent({
      name: YDOC_EVENT.remoteUpdate,
      seq: 100,
      sessionGeneration: 1,
      payload: { sessionId: session.sessionId, resyncRequired: true },
    });

    await vi.waitFor(() => expect(session.lineageClaimId).toBe("own-claim"));
    expect(session.doc).toBe(openedDoc);
    expect(replacements).toEqual([]);
    await session.close({ settle: false });
    adapter.dispose();
  });

  it("lets the provider's owner wait for the resync that brings the claim", async () => {
    const engine = seedPlaintextEngine("idle");
    let claimed = false;
    const resynced = Promise.withResolvers<void>();
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        const response = await engine.sendRequest(request);
        if (request.method !== YDOC_METHOD.resync || !claimed) return response;
        await resynced.promise;
        return {
          ...response,
          result: {
            ...(response.result as Record<string, JsonValue>),
            lineageClaimId: "own-claim",
            lineageOriginatedHere: true,
          },
        };
      },
    };
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
    });
    const owner = provider.nativeOwner!;
    await owner.resyncIfNeeded();
    expect(provider.lineageClaimId).toBeNull();

    claimed = true;
    engine.emitEvent({
      name: YDOC_EVENT.remoteUpdate,
      seq: 100,
      sessionGeneration: 1,
      payload: { sessionId: owner.sessionId, resyncRequired: true },
    });
    let learned = false;
    const waiting = owner.resyncIfNeeded().then(() => {
      learned = provider.lineageClaimId === "own-claim";
    });
    expect(provider.lineageClaimId).toBeNull();
    resynced.resolve();
    await waiting;
    expect(learned).toBe(true);
    await provider.close();
  });

  it("takes the claim its own lost record made and keeps its document", async () => {
    const engine = seedPlaintextEngine("local");
    let claimed = false;
    let loseResponse = false;
    const withClaim = (response: Response): Response =>
      claimed
        ? {
            ...response,
            result: {
              ...(response.result as Record<string, JsonValue>),
              lineageClaimId: "own-claim",
              lineageOriginatedHere: true,
            },
          }
        : response;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          const response = await recordUnderClaim(
            engine,
            request,
            claimed ? "own-claim" : null,
            claimed,
          );
          if (loseResponse) {
            loseResponse = false;
            claimed = true;
            throw new Error("daemon response lost");
          }
          return withClaim(response);
        }
        if (request.method === YDOC_METHOD.resync) {
          return withClaim(await engine.sendRequest(request));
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
    const openedDoc = session.doc;
    const replacements: Y.Doc[] = [];
    session.onLineageReplaced((doc) => replacements.push(doc));
    loseResponse = true;

    await session.applyLocalTextEdit({
      root: "plainText",
      index: "local".length,
      insert: " claimed",
    });
    await session.applyLocalTextEdit({
      root: "plainText",
      index: "local claimed".length,
      insert: " after",
    });

    expect(session.doc).toBe(openedDoc);
    expect(replacements).toEqual([]);
    expect(session.lineageClaimId).toBe("own-claim");
    await expect(session.settle()).resolves.toMatchObject({
      content: "local claimed after",
    });
    await session.close({ settle: false });
    adapter.dispose();
  });

  it("treats a claim this device did not make from its history as another lineage", async () => {
    const engine = seedPlaintextEngine("local");
    let foreign = false;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate && foreign) {
          throw new DaemonRefusalError(
            { code: "INVALID_PARAMS", message: "ydoc-lineage-stale", retry: "no" },
            undefined,
          );
        }
        if (request.method === YDOC_METHOD.resync && foreign) {
          const response = await engine.sendRequest(request);
          return {
            ...response,
            result: {
              ...(response.result as Record<string, JsonValue>),
              lineageClaimId: "relay-claim",
              lineageOriginatedHere: false,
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
    foreign = true;

    await expect(
      session.applyLocalTextEdit({
        root: "plainText",
        index: "local".length,
        insert: " kept here",
      }),
    ).rejects.toMatchObject({ code: "lineage-changed" });
    expect(session.lineageClaimId).toBeNull();
    expect(session.doc.getText("plainText").toString()).toBe("local kept here");
    await session.close({ settle: false });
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

  it("never resends missing local state across a changed lineage claim", async () => {
    const engine = seedPlaintextEngine("losing root");
    const winner = new Y.Doc();
    winner.getText("plainText").insert(0, "winning root");
    const winnerUpdate = Y.encodeStateAsUpdate(winner);
    const busy = new DaemonRefusalError(
      {
        code: "OVERLOADED",
        message: "engine-store-busy",
        retry: "afterBackoff",
      },
      new Error("daemon response"),
    );
    let winnerInstalled = false;
    let recordCount = 0;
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
              lineageClaimId: "losing-claim",
            },
          };
        }
        if (request.method === YDOC_METHOD.recordUpdate) {
          recordCount += 1;
          if (recordCount === 1) return recordUnderClaim(engine, request, "losing-claim");
          throw busy;
        }
        if (request.method === YDOC_METHOD.resync) {
          if (!winnerInstalled) {
            const response = await engine.sendRequest(request);
            return {
              ...response,
              result: {
                ...(response.result as Record<string, unknown>),
                lineageClaimId: "losing-claim",
              },
            };
          }
          emitYdocBlob(engine, request.id, winnerUpdate);
          return {
            id: request.id,
            result: {
              lineageClaimId: "winning-claim",
              headSha256: null,
              lineageOriginatedHere: false,
              recoveredPaths: [],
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
    const replacements: Y.Doc[] = [];
    session.onLineageReplaced((doc) => replacements.push(doc));

    await expect(
      session.applyLocalTextEdit({
        root: "plainText",
        index: "losing root".length,
        insert: " preserved edit",
      }),
    ).rejects.toThrow("engine-store-busy");
    expect(session.missingLocalState).toBe(true);
    winnerInstalled = true;

    await expect(session.resendMissingState()).rejects.toMatchObject({
      code: "lineage-changed",
    });
    await vi.waitFor(() => expect(replacements).toHaveLength(1));
    expect(recordCount).toBe(3);
    expect(losingDoc.getText("plainText").toString()).toBe("losing root preserved edit");
    expect(session.doc.getText("plainText").toString()).toBe("winning root");
    expect(session.missingLocalState).toBe(false);
    adapter.dispose();
  });

  it("acknowledges nothing the engine answers under a claim the editor never held", async () => {
    const engine = seedPlaintextEngine("losing root");
    const winner = new Y.Doc();
    winner.getText("plainText").insert(0, "winning root");
    const winnerUpdate = Y.encodeStateAsUpdate(winner);
    const handover = Promise.withResolvers<void>();
    let claim: string | null = null;
    let misanswer = false;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate && misanswer) {
          misanswer = false;
          claim = "foreign-claim";
          const response = await recordUnderClaim(engine, request, null);
          return {
            ...response,
            result: { ...(response.result as Record<string, JsonValue>), lineageClaimId: claim },
          };
        }
        if (request.method === YDOC_METHOD.recordUpdate)
          return recordUnderClaim(engine, request, claim);
        if (request.method === YDOC_METHOD.resync && claim !== null) {
          await handover.promise;
          emitYdocBlob(engine, request.id, winnerUpdate);
          return {
            id: request.id,
            result: {
              headSha256: null,
              lineageClaimId: claim,
              lineageOriginatedHere: false,
              recoveredPaths: [],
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
    const acknowledged: string[] = [];
    session.onLocalUpdateAcknowledged((id) => acknowledged.push(id));
    const replacements: Y.Doc[] = [];
    session.onLineageReplaced((doc) => replacements.push(doc));
    misanswer = true;

    await expect(
      session.applyLocalTextEdit({
        root: "plainText",
        index: "losing root".length,
        insert: " edit",
      }),
    ).rejects.toMatchObject({ code: "lineage-changed" });

    expect(acknowledged).toEqual([]);
    expect(session.missingLocalState).toBe(true);
    expect(session.lineageClaimId).toBeNull();
    expect(session.doc).toBe(losingDoc);
    expect(losingDoc.getText("plainText").toString()).toBe("losing root edit");
    expect(replacements).toEqual([]);

    let typed: unknown;
    try {
      void session.applyLocalTextEdit({ root: "plainText", index: 0, insert: "more " });
    } catch (error) {
      typed = error;
    }
    expect(typed).toMatchObject({ code: "lineage-changed" });

    handover.resolve();
    await vi.waitFor(() => expect(replacements).toHaveLength(1));
    expect(session.doc.getText("plainText").toString()).toBe("winning root");
    expect(losingDoc.getText("plainText").toString()).toBe("more losing root edit");
    expect(session.lineageClaimId).toBe("foreign-claim");
    expect(session.missingLocalState).toBe(false);
    expect(acknowledged).toEqual([]);

    await session.applyLocalTextEdit({
      root: "plainText",
      index: "winning root".length,
      insert: " fresh",
    });
    expect(session.doc.getText("plainText").toString()).toBe("winning root fresh");
    expect(acknowledged).toHaveLength(1);
    await session.evict();
    adapter.dispose();
  });

  it("retries its own edit under the claim the engine made from this history", async () => {
    const engine = seedPlaintextEngine("idle");
    let claim: string | null = null;
    const sent: Array<{ key: Request["idempotencyKey"]; expected: JsonValue | undefined }> = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          sent.push({
            key: request.idempotencyKey,
            expected: (request.params as Record<string, JsonValue>).expectedLineageClaimId,
          });
          return recordUnderClaim(engine, request, claim, claim !== null);
        }
        const response = await engine.sendRequest(request);
        if (request.method !== YDOC_METHOD.resync) return response;
        return {
          ...response,
          result: {
            ...(response.result as Record<string, JsonValue>),
            lineageClaimId: claim,
            lineageOriginatedHere: claim !== null,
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
    const openedDoc = session.doc;
    const replacements: Y.Doc[] = [];
    session.onLineageReplaced((doc) => replacements.push(doc));
    sent.length = 0;
    claim = "own-claim";

    await session.applyLocalTextEdit({ root: "plainText", index: "idle".length, insert: " edit" });

    // The engine refused the unclaimed expectation; the resync proved the
    // claim came from this history, so the same request went again under it.
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({ key: sent[1]!.key, expected: null });
    expect(sent[1]!.expected).toBe("own-claim");
    expect(session.lineageClaimId).toBe("own-claim");
    expect(session.doc).toBe(openedDoc);
    expect(replacements).toEqual([]);
    await expect(session.settle()).resolves.toMatchObject({ content: "idle edit" });
    await session.close({ settle: false });
    adapter.dispose();
  });

  it("sends no queued edit of a lineage that changed, then records on the winner", async () => {
    const engine = seedPlaintextEngine("losing root");
    const winner = new Y.Doc();
    winner.getText("plainText").insert(0, "winning root");
    const winnerUpdate = Y.encodeStateAsUpdate(winner);
    const firstEdit = Promise.withResolvers<void>();
    let claim: string | null = null;
    const records: Uint8Array[] = [];
    let resyncs = 0;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          records.push(
            Buffer.from((request.params as { updateBase64: string }).updateBase64, "base64"),
          );
          if (records.length === 2) {
            await firstEdit.promise;
            claim = "winning-claim";
          }
          return recordUnderClaim(engine, request, claim);
        }
        if (request.method === YDOC_METHOD.resync) {
          resyncs += 1;
          if (claim === null) return engine.sendRequest(request);
          emitYdocBlob(engine, request.id, winnerUpdate);
          return {
            id: request.id,
            result: {
              headSha256: null,
              lineageClaimId: claim,
              lineageOriginatedHere: false,
              recoveredPaths: [],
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
    const replacements: Y.Doc[] = [];
    session.onLineageReplaced((doc) => replacements.push(doc));
    const edits = [" one", " two", " three"].map((insert) =>
      session.applyLocalTextEdit({
        root: "plainText",
        index: losingDoc.getText("plainText").length,
        insert,
      }),
    );
    await drain();
    expect(records).toHaveLength(2);

    firstEdit.resolve();
    for (const edit of edits) await expect(edit).rejects.toMatchObject({ code: "lineage-changed" });
    await vi.waitFor(() => expect(replacements).toHaveLength(1));

    expect(records).toHaveLength(2);
    expect(resyncs).toBe(2);
    expect(losingDoc.getText("plainText").toString()).toBe("losing root one two three");
    expect(session.doc.getText("plainText").toString()).toBe("winning root");
    expect(session.missingLocalState).toBe(false);

    await session.applyLocalTextEdit({
      root: "plainText",
      index: "winning root".length,
      insert: " fresh",
    });
    expect(records).toHaveLength(3);
    const settled = new Y.Doc();
    Y.applyUpdate(settled, winnerUpdate);
    Y.applyUpdate(settled, records[2]!);
    expect(settled.store.pendingStructs).toBeNull();
    expect(settled.getText("plainText").toString()).toBe("winning root fresh");
    await session.close({ settle: false });
    adapter.dispose();
  });

  it("keeps a provider recording and settling after an edit meets a replaced history", async () => {
    const engine = seedPlaintextEngine("base");
    const handover = Promise.withResolvers<void>();
    let claim: string | null = null;
    let restoredResyncs = 0;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate)
          return recordUnderClaim(engine, request, claim);
        // Recovery's resync finds the new claim; the handover's waits.
        if (request.method === YDOC_METHOD.resync && claim !== null && ++restoredResyncs > 1)
          await handover.promise;
        const response = await engine.sendRequest(request);
        if (request.method !== YDOC_METHOD.resync) return response;
        return {
          ...response,
          result: {
            ...(response.result as Record<string, JsonValue>),
            lineageClaimId: claim,
            lineageOriginatedHere: false,
          },
        };
      },
    };
    const replacements: Y.Doc[] = [];
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate() {},
      onLineageReplaced: (doc) => replacements.push(doc),
      scheduleSettle: settleScheduler().schedule,
    });
    const losingDoc = provider.doc;
    claim = "restored-claim";
    await expect(
      provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (text) => text.insert(4, " refused")),
      ),
    ).rejects.toMatchObject({ code: "lineage-changed" });
    expect(() =>
      provider.applyLocalUpdate(
        plaintextUpdate(Y.encodeStateAsUpdate(losingDoc), (text) => text.insert(0, "more ")),
      ),
    ).toThrow(expect.objectContaining({ code: "lineage-changed" }));

    const resynced = provider.resync!();
    handover.resolve();
    await resynced;
    expect(replacements).toEqual([provider.doc]);
    expect(losingDoc.getText("plainText").toString()).toBe("more base refused");
    expect(provider.doc.getText("plainText").toString()).toBe("base");

    await provider.applyLocalUpdate(
      plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) => text.insert(4, " fresh")),
    );
    await provider.nativeOwner!.flush();
    await expect(provider.settleNow()).resolves.toMatchObject({ content: "base fresh" });
    await provider.close({ settle: false });
  });

  it("still quarantines a record whose outcome stays unknown", async () => {
    const engine = seedPlaintextEngine("seed");
    let failing = false;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (failing && request.method === YDOC_METHOD.recordUpdate)
          throw new Error("record answer lost");
        if (failing && request.method === YDOC_METHOD.resync) throw new Error("resync answer lost");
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
    failing = true;

    await expect(
      session.applyLocalTextEdit({ root: "plainText", index: 0, insert: "lost " }),
    ).rejects.toThrow("resync answer lost");
    expect(() =>
      session.applyLocalTextEdit({ root: "plainText", index: 0, insert: "next " }),
    ).toThrow(YdocSessionQuarantinedError);
    await session.close({ settle: false });
    adapter.dispose();
  });

  it("always sends ydoc.close after an unrecoverable poisoned record chain", async () => {
    const engine = seedPlaintextEngine();
    const recordFailure = new Error("injected record refusal");
    const resyncFailure = new Error("injected resync refusal");
    const methods: string[] = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        methods.push(request.method);
        if (request.method === YDOC_METHOD.recordUpdate) throw recordFailure;
        if (request.method === YDOC_METHOD.resync) throw resyncFailure;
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

    expect(methods.at(-1)).toBe(YDOC_METHOD.close);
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

  it("preserves reconnect classification when record recovery also loses transport", async () => {
    const engine = seedPlaintextEngine();
    const recordFailure = Object.assign(new Error("record transport restarted"), {
      code: "transport-error",
    });
    const resyncFailure = Object.assign(new Error("resync transport restarted"), {
      code: "transport-error",
    });
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) throw recordFailure;
        if (request.method === YDOC_METHOD.resync) throw resyncFailure;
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

    await expect(
      session.applyLocalUpdate(
        plaintextUpdate(session.initialUpdate, (text) => {
          text.insert(0, "survives restart");
        }),
      ),
    ).rejects.toBe(resyncFailure);

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("preserves an original reconnect refusal when recovery fails generically", async () => {
    const engine = seedPlaintextEngine();
    const recordFailure = new DaemonRefusalError(
      {
        code: "INTERNAL",
        message: "workspace binding expired",
        retry: "afterReconnect",
      },
      new Error("daemon response"),
    );
    const resyncFailure = new Error("resync refusal");
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) throw recordFailure;
        if (request.method === YDOC_METHOD.resync) throw resyncFailure;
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

    await expect(
      session.applyLocalUpdate(
        plaintextUpdate(session.initialUpdate, (text) => {
          text.insert(0, "survives reconnect");
        }),
      ),
    ).rejects.toBe(recordFailure);

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("reports a DEBOUNCED settle failure to onSettleError, not only to onSessionError", async () => {
    // The debounced settle is the only path that writes the user's edits to
    // their file. The desktop wires onSessionError to a reconnect handler
    // which returns early for anything that is not a reconnect error, so a
    // settle failure reported there alone is dropped with no log and no UI,
    // and the doc keeps reading "Saved" over a file that never received a
    // byte.
    const engine = seedPlaintextEngine();
    const settleFailure = new Error("injected settle refusal");
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.settle) throw settleFailure;
        return engine.sendRequest(request);
      },
    };
    const settleErrors: unknown[] = [];
    const settleStarts: number[] = [];
    const settled: unknown[] = [];
    // Capture the debounced callback so the test drives the real debounced
    // path (the one that swallowed the failure) rather than settleNow.
    const scheduler = settleScheduler();
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      settleDebounceMs: 100,
      onRemoteUpdate: () => undefined,
      onSettleStart: () => settleStarts.push(settleStarts.length),
      onSettleError: (error) => void settleErrors.push(error),
      onSettled: (result) => {
        settled.push(result);
      },
      scheduleSettle: scheduler.schedule,
    });

    const update = plaintextUpdate(provider.initialUpdate, (text) => {
      text.insert(0, "typed but never saved");
    });
    await provider.applyLocalUpdate(update);

    expect(scheduler.armed).toHaveLength(1);
    scheduler.fire();
    // The debounced settle rejects internally. Drain to quiescence, not until
    // the error lands: the retry decision happens a microtask after
    // onSettleError, so stopping at the error made the last assertion below
    // pass whether or not the provider re-armed.
    await drain();

    expect(settleErrors[0]).toBe(settleFailure);
    expect(settleStarts).toHaveLength(1);
    expect(settled).toEqual([]);
    // An ordinary settle failure is not retried: a refusal that trying again
    // cannot help (stale target, invalid input) would only repeat itself.
    expect(scheduler.armed).toHaveLength(0);

    await provider.close({ settle: false });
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
    const blocked = { held: true };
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

  it("retries materialization pending until the prior settlement finishes", async () => {
    const { provider, blocked, refusal, settleErrors, settled, scheduler } =
      await openAgainstABlockedSettle("typed after a pending settlement", {
        blocker: "settlement-materialization-pending",
      });
    scheduler.fire();
    await drain();
    expect(settleErrors).toEqual([refusal]);
    expect(settled).toEqual([]);
    expect(scheduler.armed).toHaveLength(1);
    blocked.held = false;
    scheduler.fire();
    await drain();
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      content: expect.stringContaining("typed after a pending settlement"),
    });
    await provider.close({ settle: false });
  });

  it("saves after reader recovery without another edit", async () => {
    const { provider, blocked, refusal, settleErrors, settled, scheduler } =
      await openAgainstABlockedSettle("typed while the reader restarted", {
        blocker: "markdown-reader-retryable",
      });
    scheduler.fire();
    await drain();
    expect(settleErrors).toEqual([refusal]);
    expect(settled).toEqual([]);
    expect(scheduler.armed).toHaveLength(1);
    blocked.held = false;
    scheduler.fire();
    await drain();
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      content: expect.stringContaining("typed while the reader restarted"),
    });
    expect(scheduler.armed).toHaveLength(0);
    await provider.close({ settle: false });
  });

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

  it("waits out store catch-up without surfacing a settle error", async () => {
    vi.useFakeTimers();
    try {
      const { provider, blocked, settleErrors, settled, scheduler } =
        await openAgainstABlockedSettle("typed while the store was busy", {
          settleDebounceMs: 100,
          blocker: "engine-store-busy",
        });
      scheduler.fire();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settleErrors).toEqual([]);
      expect(settled).toEqual([]);
      blocked.held = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toHaveLength(1);
      expect(settleErrors).toEqual([]);
      expect(scheduler.armed).toHaveLength(0);
      await provider.close({ settle: false });
    } finally {
      vi.useRealTimers();
    }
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

  // An owner draft's journal write and its recovery resync need the same
  // capacity. A settle that replays edits left unsent can meet it mid-replay.
  it("waits out occupied live capacity while a settle replays unsent edits, and sends each edit once", async () => {
    vi.useFakeTimers();
    try {
      const engine = seedPlaintextEngine();
      const refusal = new DaemonRefusalError(
        { code: "OVERLOADED", message: "live-settlement-capacity", retry: "afterBackoff" },
        new Error("daemon response"),
      );
      let refuse = (_key: string) => true;
      const sent: string[] = [];
      const transport: EngineTransport = {
        ...forwardYdocBlobEgress(engine),
        onEvent: (handler) => engine.onEvent(handler),
        async sendRequest(request) {
          if (request.method === YDOC_METHOD.recordUpdate) {
            sent.push(request.idempotencyKey ?? "");
            if (refuse(request.idempotencyKey ?? "")) throw refusal;
          }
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
      await expect(
        provider.applyLocalUpdate(
          plaintextUpdate(provider.initialUpdate, (text) => text.insert(0, "first ")),
          { idempotencyKey: "first" },
        ),
      ).rejects.toBe(refusal);
      await expect(
        provider.applyLocalUpdate(
          plaintextUpdate(Y.encodeStateAsUpdate(provider.doc), (text) =>
            text.insert(text.length, "second"),
          ),
          { idempotencyKey: "second" },
        ),
      ).rejects.toBe(refusal);
      let refused = false;
      refuse = (key) => key === "second" && !refused && (refused = true);
      sent.length = 0;
      const outcome: unknown[] = [];
      provider.settleNow().then(
        (result) => outcome.push(result),
        (error) => outcome.push(error),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toEqual([]);
      expect(settleErrors).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(outcome).toEqual([expect.objectContaining({ content: "first second" })]);
      expect(settleErrors).toEqual([]);
      expect(sent).toEqual(["first", "second", "second"]);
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

  it("surfaces a persistent store refusal when its total budget expires", async () => {
    vi.useFakeTimers();
    try {
      const busy = await openAgainstABlockedSettle("typed while the store was busy", {
        settleDebounceMs: 4000,
        blocker: "engine-store-busy",
      });
      busy.scheduler.fire();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(busy.settleErrors).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(busy.settleErrors).toEqual([busy.refusal]);
      expect(busy.settled).toEqual([]);
      expect(busy.delays).toEqual([4000, 1000]);
      expect(busy.scheduler.armed).toHaveLength(1);
      await busy.provider.close({ settle: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a busy debounced settle before giving close its one budget", async () => {
    vi.useFakeTimers();
    const fixture = await openAgainstABlockedSettle("preserved during busy teardown", {
      blocker: "engine-store-busy",
    });
    try {
      fixture.engine.markSessionReplicated(fixture.provider.nativeOwner!.sessionId);
      fixture.scheduler.fire();
      await vi.advanceTimersByTimeAsync(100);
      let finished = false;
      const closing = fixture.provider.close().then(
        () => {
          finished = true;
          return undefined;
        },
        (error) => {
          finished = true;
          return error;
        },
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(finished).toBe(true);
      expect(await closing).toBeInstanceOf(YdocReleasedWithSettleFailureError);
      expect(fixture.engine.activeSessionIds()).toHaveLength(0);
      fixture.blocked.held = false;
      const reopened = await openEngineYdocProviderSession({
        transport: {
          ...forwardYdocBlobEgress(fixture.engine),
          onEvent: (handler) => fixture.engine.onEvent(handler),
          sendRequest: (request) => fixture.engine.sendRequest(request),
        },
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
        onRemoteUpdate: () => undefined,
        scheduleSettle: () => () => undefined,
      });
      expect(reopened.doc.getText("plainText").toString()).toContain(
        "preserved during busy teardown",
      );
      await reopened.close({ settle: false });
    } finally {
      fixture.blocked.held = false;
      await vi.runAllTimersAsync();
      await fixture.provider.close({ settle: false });
      vi.useRealTimers();
    }
  });

  it("waits out catch-up on the verified replicated-lineage close path", async () => {
    vi.useFakeTimers();
    const fixture = await openAgainstABlockedSettle("replicated close", {
      blocker: "engine-store-busy",
      replicated: true,
    });
    try {
      fixture.blocked.held = false;
      await fixture.provider.settleNow();
      fixture.engine.markSessionReplicated(fixture.provider.nativeOwner!.sessionId);
      expect(fixture.provider.lineageClaimId).toBe("owner-claim");
      fixture.blocked.held = true;
      let finished = false;
      const closing = fixture.provider.close().then(
        () => {
          finished = true;
          return undefined;
        },
        (error) => {
          finished = true;
          return error;
        },
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(finished).toBe(false);
      fixture.blocked.held = false;
      await vi.advanceTimersByTimeAsync(1000);
      expect(await closing).toBeUndefined();
      expect(fixture.settleErrors).toEqual([]);
      expect(fixture.settled).toHaveLength(1);
      expect(fixture.engine.activeSessionIds()).toHaveLength(0);
    } finally {
      fixture.blocked.held = false;
      await vi.runAllTimersAsync();
      await fixture.provider.close({ settle: false });
      vi.useRealTimers();
    }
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

  it("surfaces a persistent record capacity refusal through the settle error observer", async () => {
    const { provider, busy, settled, settleErrors, scheduler, journaled } =
      await openAgainstABusyJournal("typed while authors were full", 3, true);
    await expect(journaled).rejects.toBe(busy);
    expect(settleErrors).toEqual([]);
    scheduler.fire();
    await drain();
    expect(settleErrors).toEqual([busy]);
    expect(settled).toEqual([]);
    expect(provider.doc.getText("plainText").toString()).toContain("typed while authors were full");
    expect(scheduler.armed).toHaveLength(1);
    scheduler.fire();
    await drain();
    expect(settled).toHaveLength(1);
    expect(settled[0]?.content).toContain("typed while authors were full");
    await provider.close({ settle: false });
  });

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

  it("keeps resending while the store stays busy, and never settles without the text", async () => {
    // The poisoned-chain regression, and the ordering guard with it: no settle
    // may commit while the engine is still missing the text.
    // Three refusals: the write, its recovery replay, and the settle's first
    // resend. The settle waits out the busy store and resends.
    vi.useFakeTimers();
    try {
      const { provider, settled, settleErrors, scheduler, methods } = await openAgainstABusyJournal(
        "typed against a stubborn store",
        3,
      );
      const writes = () => methods.filter((method) => method === YDOC_METHOD.recordUpdate).length;

      expect(scheduler.armed).toHaveLength(1);
      scheduler.fire();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes()).toBe(3);
      expect(settled).toEqual([]);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(writes()).toBe(4);
      expect(settled).toHaveLength(1);
      expect(settled[0]?.content).toContain("typed against a stubborn store");
      expect(settleErrors).toEqual([]);

      await provider.close({ settle: false });
    } finally {
      vi.useRealTimers();
    }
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
    const { provider, journaled } = await openAgainstABusyJournal(
      "typed and never sent",
      // The write, its recovery replay, and every resend the close attempts.
      99,
    );
    await expect(journaled).rejects.toThrow("engine-store-busy");

    const closeFailure = await provider
      .close()
      .then(() => null)
      .catch((error: unknown) => error);

    expect(closeFailure).not.toBeNull();
    expect(closeFailure).not.toBeInstanceOf(YdocReleasedWithSettleFailureError);
    expect(String(closeFailure)).toContain("engine-store-busy");
  });

  it("releases once the resend lands, so a close is not blocked for good", async () => {
    const { provider, journaled } = await openAgainstABusyJournal("typed and eventually sent", 2);
    await expect(journaled).rejects.toThrow("engine-store-busy");

    await provider.close();
  });

  it("refuses a settle:false release too, which is the path a vacate takes", async () => {
    // A busy journal is absorbed (no rebind), the user's close leaves the
    // entry failing-close with a retry armed, and a rename or version switch
    // inside that window calls `settleAndCloseLiveYDocSessions`, which
    // closes a failing-close entry with `settle: false`.
    //
    // `settle: false` runs no settle, so the guard cannot hang off the
    // pre-close settle's failure: the session would release, the canonical
    // doc would be discarded, and the edit would be gone. `settle: false`
    // declines the artifact, never the user's text.
    const { provider, journaled } = await openAgainstABusyJournal("typed and never sent", 99);
    await expect(journaled).rejects.toThrow("engine-store-busy");

    const outcome = await provider
      .close({ settle: false })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(outcome).not.toBeNull();
    expect(String(outcome)).toContain("engine-store-busy");
  });

  it("releases a terminal pre-close failure instead of wedging on it", async () => {
    // The narrowness guard for the refusal above. Only a TRANSIENT failure is
    // worth holding the session for, because only that class is retried. A
    // terminal one cannot be waited out, so refusing the teardown would strand
    // the entry forever holding a daemon lease nobody can release — worse than
    // reporting the loss.
    //
    const engine = seedPlaintextEngine();
    const busy = new DaemonRefusalError(
      {
        code: "OVERLOADED",
        message: "engine-store-busy",
        retry: "afterBackoff",
      },
      new Error("daemon response"),
    );
    const terminal = new DaemonRefusalError(
      { code: "INVALID_PARAMS", message: "conflict-stale-target", retry: "no" },
      new Error("daemon response"),
    );
    // The journal is refused busy (leaving state unsent); every later record
    // is refused terminally, so the close's resend cannot be waited out.
    let records = 0;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          records += 1;
          throw records <= 2 ? busy : terminal;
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
      onSettleError: () => undefined,
      scheduleSettle: () => () => undefined,
    });
    await provider
      .applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (body) => {
          body.insert(0, "typed against a terminal engine");
        }),
      )
      .catch(() => undefined);

    const outcome = await provider
      .close()
      .then(() => null)
      .catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(YdocReleasedWithSettleFailureError);
  });

  it("refuses to evict a session the engine is still behind", async () => {
    // An evict declines the ARTIFACT and the prune. It does
    // not decline the user's text — and a transiently refused `recordUpdate`
    // leaves that text in this doc alone, with the durable lineage behind it.
    // Dropping the session there loses the edit permanently, which is the one
    // thing an evict is supposed to make impossible.
    //
    // `close` already refuses in exactly this state. So does this now: hand
    // the engine what it is missing first, and refuse while the debt is one a
    // retry can still pay.
    //
    const { provider, journaled } = await openAgainstABusyJournal("typed and never sent", 99);
    await expect(journaled).rejects.toThrow("engine-store-busy");

    const outcome = await provider
      .evict()
      .then(() => null)
      .catch((error: unknown) => error);

    expect(outcome).not.toBeNull();
    expect(String(outcome)).toContain("engine-store-busy");
    expect(provider.doc.getText("plainText").toString()).toContain("typed and never sent");
  });

  it.each([
    { code: "OVERLOADED" as const, message: "engine-store-busy" },
    { code: "LIMIT_EXCEEDED" as const, message: "ydoc-author-capacity" },
  ])("evicts once resend clears $message debt", async ({ code, message }) => {
    const engine = seedPlaintextEngine();
    const busy = new DaemonRefusalError(
      {
        code,
        message,
        retry: "afterBackoff",
      },
      new Error("daemon response"),
    );
    // Busy until the contention clears, so the debt is still outstanding when
    // the evict runs — a fixed refusal count cannot stage that, because the
    // provider's own ladder may already have paid it.
    let contended = true;
    const methods: string[] = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate && contended) throw busy;
        methods.push(request.method);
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
      onSettleError: () => undefined,
      scheduleSettle: () => () => undefined,
    });
    await provider
      .applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (body) => {
          body.insert(0, "typed and finally sent");
        }),
      )
      .catch(() => undefined);
    methods.length = 0;
    contended = false;

    await provider.evict();

    expect(methods).toEqual([YDOC_METHOD.resync, YDOC_METHOD.recordUpdate, YDOC_METHOD.evict]);
  });

  it.each([
    ["evict", "saved"],
    ["evict", "refused"],
    ["evict", "unavailable"],
    ["close", "saved"],
    ["close", "refused"],
    ["close", "unavailable"],
  ] as const)("handles unsent state before terminal %s: %s", async (release, recovery) => {
    const engine = seedPlaintextEngine();
    const busy = new DaemonRefusalError(
      {
        code: "OVERLOADED",
        message: "engine-store-busy",
        retry: "afterBackoff",
      },
      new Error("daemon response"),
    );
    const terminal = new DaemonRefusalError(
      { code: "INVALID_PARAMS", message: "conflict-stale-target", retry: "no" },
      new Error("daemon response"),
    );
    let records = 0;
    const evictions: string[] = [];
    let beginHandoff!: () => void;
    let completeHandoff!: () => void;
    const handoffStarted = new Promise<void>((resolve) => {
      beginHandoff = resolve;
    });
    const handoffCompleted = new Promise<void>((resolve) => {
      completeHandoff = resolve;
    });
    const preserveUnsentState = vi.fn(async (doc: Y.Doc) => {
      evictions.push(doc.getText("plainText").toString());
      beginHandoff();
      if (recovery === "refused") throw new Error("draft storage refused");
      await handoffCompleted;
    });
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          records += 1;
          throw records <= 2 ? busy : terminal;
        }
        if (request.method === YDOC_METHOD.evict || request.method === YDOC_METHOD.close)
          evictions.push(release);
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
      onSettleError: () => undefined,
      preserveUnsentState: recovery === "unavailable" ? undefined : preserveUnsentState,
      scheduleSettle: () => () => undefined,
    });
    await provider
      .applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (body) => {
          body.insert(0, "typed against a terminal engine");
        }),
      )
      .catch(() => undefined);

    const completeText = provider.doc.getText("plainText").toString();
    expect(completeText).toContain("typed against a terminal engine");
    const releaseProvider = () =>
      release === "close" ? provider.close({ settle: false }) : provider.evict();
    if (recovery === "saved") {
      const releasing = releaseProvider();
      const outcome = releasing.catch((error: unknown) => error);
      expect(await Promise.race([handoffStarted.then(() => true), outcome.then(() => false)])).toBe(
        true,
      );
      expect(evictions).toEqual([completeText]);
      completeHandoff();
      if (release === "close")
        expect(await outcome).toBeInstanceOf(YdocReleasedWithSettleFailureError);
      else expect(await outcome).toBeUndefined();
      expect(evictions).toEqual([completeText, release]);
    } else if (recovery === "refused") {
      await expect(releaseProvider()).rejects.toThrow("draft storage refused");
      expect(evictions).not.toContain(release);
    } else {
      if (release === "close")
        await expect(releaseProvider()).rejects.toBeInstanceOf(YdocReleasedWithSettleFailureError);
      else await expect(releaseProvider()).resolves.toBeUndefined();
      expect(evictions).toEqual([release]);
    }
  });

  it("releases an orphan that is holding nothing of the user's", async () => {
    // The wedge guard the fold could have introduced: a doc that never took a
    // local edit owes no debt, so nothing may hold up its teardown. Orphans
    // are closed exactly this way (`settle: false, settleOnRefusal: false`).
    const engine = seedPlaintextEngine();
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      sendRequest: (request) => engine.sendRequest(request),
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
    await provider.close({ settle: false, settleOnRefusal: false });
  });

  it("keeps the session alive through a busy journal write", async () => {
    // A busy refusal must not quarantine the session. Otherwise the first
    // contention kills the document for good and every resend above is
    // refused by a dead session. Quarantine is for a session whose canonical
    // state is unknowable; a busy engine refused cleanly and changed nothing.
    const { provider, settled, scheduler, journaled } = await openAgainstABusyJournal(
      "typed before the session died",
      2,
    );
    await expect(journaled).rejects.toThrow("engine-store-busy");

    const second = plaintextUpdate(provider.initialUpdate, (body) => {
      body.insert(0, "typed after the refusal ");
    });
    await provider.applyLocalUpdate(second);

    scheduler.fire();
    await drain();
    expect(settled).toHaveLength(1);
    expect(settled[0]?.content).toContain("typed before the session died");
    expect(settled[0]?.content).toContain("typed after the refusal");

    await provider.close({ settle: false });
  });

  it("resets the ladder once a settle reaches disk, so the next lock starts over", async () => {
    const { provider, blocked, settled, delays, scheduler } = await openAgainstABlockedSettle(
      "typed against a locked file",
      {
        settleDebounceMs: 100,
      },
    );

    scheduler.fire();
    await drain();
    scheduler.fire();
    await drain();
    expect(delays).toEqual([100, 100, 200]);

    blocked.held = false;
    scheduler.fire();
    await drain();
    expect(settled).toHaveLength(1);

    blocked.held = true;
    await provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (body) => {
        body.insert(0, "typed again");
      }),
    );
    scheduler.fire();
    await drain();
    expect(delays).toEqual([100, 100, 200, 100, 100]);

    await provider.close({ settle: false });
  });

  it("caps the ladder so a long-held lock still retries on a bounded delay", async () => {
    const { provider, delays, scheduler } = await openAgainstABlockedSettle(
      "typed against a long-held lock",
      { settleDebounceMs: 4000 },
    );

    for (let attempt = 0; attempt < 4; attempt += 1) {
      scheduler.fire();
      await drain();
    }
    expect(delays).toEqual([4000, 4000, 8000, 10_000, 10_000]);

    await provider.close({ settle: false });
  });

  it("retries no sooner than the delay the latest edit named", async () => {
    const { provider, delays, scheduler } = await openAgainstABlockedSettle(
      "typed against a locked file",
      { settleDebounceMs: 800 },
    );
    await provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (body) => {
        body.insert(0, "typed while paused");
      }),
      { settleDelayMs: 2_000 },
    );
    scheduler.fire();
    await drain();
    expect(delays).toEqual([800, 2_000, 2_000]);

    await provider.close({ settle: false });
  });

  it("starts the ladder at the DEFAULT debounce when the caller sets none", async () => {
    const { provider, delays, scheduler } = await openAgainstABlockedSettle(
      "typed with the default debounce",
    );

    scheduler.fire();
    await drain();
    expect(delays).toEqual([800, 800]);

    await provider.close({ settle: false });
  });

  it("lets an edit made during the backoff own the timer instead of adding one", async () => {
    const { provider, delays, scheduler } = await openAgainstABlockedSettle(
      "typed against a locked file",
      { settleDebounceMs: 100 },
    );

    scheduler.fire();
    void provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (body) => {
        body.insert(0, "typed during the backoff");
      }),
    );
    await drain();

    expect(scheduler.armed).toHaveLength(1);
    expect(delays).toEqual([100, 100]);

    await provider.close({ settle: false });
  });

  it("an explicit flush that hits the lock arms the retry too", async () => {
    // settleNow rejects to its caller — a delete or merge must fail loudly —
    // but the write it left pending is the same one, so the background retry
    // is armed as well.
    const { provider, blocked, refusal, settled, scheduler } = await openAgainstABlockedSettle(
      "flushed against a locked file",
      {
        settleDebounceMs: 100,
      },
    );

    await expect(provider.settleNow()).rejects.toBe(refusal);
    await drain();
    // The debounced settle the edit armed was superseded by the explicit
    // flush, so the one armed timer is the flush's own retry.
    expect(scheduler.armed.map((entry) => entry.ms)).toEqual([100]);

    blocked.held = false;
    scheduler.fire();
    await drain();
    expect(settled).toHaveLength(1);

    await provider.close({ settle: false });
  });

  it("debounces on its own timers when the caller supplies no scheduler", async () => {
    // Every other provider test in this file replaces the settle scheduler, so
    // this is the one place the provider's own setTimeout/clearTimeout runs. A
    // debounce that never fires never writes the file; a cancel that never
    // clears wakes a released session and reports a failure against a document
    // the user already closed. The clock is driven, not waited on.
    vi.useFakeTimers();
    try {
      const engine = seedPlaintextEngine();
      const settled: unknown[] = [];
      const sessionErrors: unknown[] = [];
      const provider = await openEngineYdocProviderSession({
        transport: engine,
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
        settleDebounceMs: 50,
        onRemoteUpdate: () => undefined,
        onSessionError: (error) => sessionErrors.push(error),
        onSettled: (result) => {
          settled.push(result);
        },
      });

      await provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (text) => {
          text.insert(0, "debounced onto the provider's own timer");
        }),
      );
      await vi.advanceTimersByTimeAsync(49);
      expect(settled).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveLength(1);

      // A second edit arms another timer. `close` runs its cancel before its
      // first await, so the arm and the cancel land in the same tick.
      const pending = provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (text) => {
          text.insert(0, "armed then cancelled");
        }),
      );
      await provider.close({ settle: false });
      await pending.catch(() => undefined);
      const settlesAtClose = engine.requests.filter(
        (request) => request.method === YDOC_METHOD.settle,
      ).length;
      await vi.advanceTimersByTimeAsync(500);

      expect(
        engine.requests.filter((request) => request.method === YDOC_METHOD.settle),
      ).toHaveLength(settlesAtClose);
      expect(sessionErrors).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms a settle when the engine delivers a remote update", async () => {
    // An engine-delivered update is content this editor has not written to the
    // artifact yet. Without arming a settle it sits in the session until some
    // unrelated later edit happens to flush it.
    const engine = seedPlaintextEngine("seed");
    const remoteUpdates: Uint8Array[] = [];
    const scheduler = settleScheduler();
    const provider = await openEngineYdocProviderSession({
      transport: engine,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      settleDebounceMs: 100,
      onRemoteUpdate: (update) => remoteUpdates.push(update),
      scheduleSettle: scheduler.schedule,
    });

    expect(scheduler.armed).toHaveLength(0);
    engine.applyRemoteUpdate(
      engine.activeSessionIds()[0]!,
      plaintextUpdate(provider.initialUpdate, (text) => {
        text.insert(0, "remote: ");
      }),
    );

    expect(remoteUpdates).toHaveLength(1);
    expect(scheduler.armed.map((entry) => entry.ms)).toEqual([100]);

    await provider.close({ settle: false });
  });

  it("treats an onSettled failure as a settle failure", async () => {
    // onSettled is what lands the .md. When it throws, the bytes never reached
    // the file — a caller told the settle succeeded would show "Saved" over a
    // stale artifact.
    const engine = seedPlaintextEngine("seed");
    const landingFailure = new Error("injected artifact write failure");
    const settleErrors: unknown[] = [];
    const provider = await openEngineYdocProviderSession({
      transport: engine,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      onSettleError: (error) => void settleErrors.push(error),
      onSettled: () => {
        throw landingFailure;
      },
      scheduleSettle: () => () => undefined,
    });
    // A recorded update, so the settle below finds durable state to
    // project instead of hitting the daemon's NoMarker guard.
    provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (text) => {
        text.insert(0, "typed");
      }),
    );

    await expect(provider.settleNow()).rejects.toBe(landingFailure);
    expect(settleErrors).toEqual([landingFailure]);

    await provider.close({ settle: false });
  });

  it("aborts a settle after a SYNCHRONOUS local edit failure", async () => {
    // An ill-formed edit throws out of applyLocalUpdate without ever attaching
    // to the journal chain, so the chain the settle awaits resolves clean.
    // Settling anyway would write an artifact missing the edit the user just
    // made, and report success for it.
    const engine = seedPlaintextEngine();
    const settleErrors: unknown[] = [];
    const provider = await openEngineYdocProviderSession({
      transport: engine,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      onSettleError: (error) => void settleErrors.push(error),
      scheduleSettle: () => () => undefined,
    });

    expect(() =>
      provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (text) => {
          text.insert(0, "\ud800");
        }),
      ),
    ).toThrow(IllFormedUtf16EditError);

    await expect(provider.settleNow()).rejects.toBeInstanceOf(IllFormedUtf16EditError);
    expect(settleErrors[0]).toBeInstanceOf(IllFormedUtf16EditError);
    expect(engine.requests.map((request) => request.method)).not.toContain(YDOC_METHOD.settle);

    await provider.close({ settle: false });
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

  it("rejects a local update that arrives after the session released", async () => {
    const engine = seedPlaintextEngine();
    const provider = await openEngineYdocProviderSession({
      transport: engine,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      scheduleSettle: () => () => undefined,
    });

    await provider.close({ settle: false });
    await expect(
      provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (text) => {
          text.insert(0, "typed after teardown");
        }),
      ),
    ).rejects.toThrow("closed");

    expect(engine.recordedUpdates).toHaveLength(0);
    expect(engine.requests.map((request) => request.method)).toEqual([
      YDOC_METHOD.open,
      YDOC_METHOD.close,
    ]);
  });

  it("keeps an already queued settle ahead of a flush requested after the first completes", async () => {
    const engine = seedPlaintextEngine();
    const completed: number[] = [];
    const provider = await openEngineYdocProviderSession({
      transport: engine,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      onSettled: (_result, token) => {
        completed.push(token);
      },
      scheduleSettle: () => () => undefined,
    });
    try {
      await provider.applyLocalUpdate(
        plaintextUpdate(provider.initialUpdate, (text) => text.insert(0, "typed")),
      );
      const first = provider.settleNow();
      const second = provider.settleNow();
      await first;
      const third = provider.settleNow();
      await Promise.all([second, third]);
      expect(completed).toEqual([1, 2, 3]);
    } finally {
      await provider.close({ settle: false });
    }
  });

  it("announces a settle at the JOURNAL BARRIER, not when it finally runs", async () => {
    // onSettleStart fires at the journal barrier, not inside the settle
    // chain. Inside the chain, a settle queued behind an in-flight one
    // announces itself only once the first finishes. A caller snapshotting
    // edit progress on that hook then captures a counter that has already
    // advanced past what the settle will carry, and the later success
    // over-claims those keystrokes. Firing at the barrier makes the snapshot
    // conservative instead.
    const engine = seedPlaintextEngine();
    let releaseFirstSettle!: () => void;
    const firstSettleGate = new Promise<void>((resolve) => {
      releaseFirstSettle = resolve;
    });
    let settles = 0;
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.settle) {
          settles += 1;
          if (settles === 1) await firstSettleGate;
        }
        return engine.sendRequest(request);
      },
    };
    const events: string[] = [];
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      onSettleStart: () => events.push("settling"),
      onSettled: () => {
        events.push("settled");
      },
      scheduleSettle: () => () => undefined,
    });
    // A recorded update, so both settles below find durable state instead
    // of hitting the daemon's NoMarker guard.
    await provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (text) => {
        text.insert(0, "typed");
      }),
    );

    const first = provider.settleNow();
    const second = provider.settleNow();
    await drain();

    expect(events.filter((event) => event === "settling")).toHaveLength(2);
    expect(events).not.toContain("settled");

    releaseFirstSettle();
    await first;
    await second;
    expect(events.filter((event) => event === "settled")).toHaveLength(2);

    await provider.close({ settle: false });
  });

  it("reports a JOURNAL failure to onSettleError too — the edit never reached the engine", async () => {
    // runSettle aborts on a journal failure before the settle chain, so the
    // failure must reach onSettleError as well as onSessionError, which is a
    // reconnect-only sink. A recordUpdate that failed is worse than a settle
    // that failed: the edit is not even in the engine.
    const engine = seedPlaintextEngine();
    const recordFailure = new Error("injected record failure");
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) throw recordFailure;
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
      scheduleSettle: () => () => undefined,
    });

    const update = plaintextUpdate(provider.initialUpdate, (text) => {
      text.insert(0, "never journaled");
    });
    await provider.applyLocalUpdate(update).catch(() => undefined);
    await provider.settleNow().catch(() => undefined);

    expect(settleErrors.length).toBeGreaterThan(0);
    expect(
      settleErrors.some(
        (error) =>
          error === recordFailure || (error instanceof Error && error.cause === recordFailure),
      ),
    ).toBe(true);
    await provider.close({ settle: false }).catch(() => undefined);
  });

  it("surfaces an unrecoverable journal update and still closes the provider", async () => {
    const engine = seedPlaintextEngine();
    const recordFailure = new Error("injected record failure");
    const methods: string[] = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        methods.push(request.method);
        if (request.method === YDOC_METHOD.recordUpdate) throw recordFailure;
        return engine.sendRequest(request);
      },
    };
    const localErrors: unknown[] = [];
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      onLocalEditError: (error) => localErrors.push(error),
      scheduleSettle: () => () => undefined,
    });
    const update = plaintextUpdate(provider.initialUpdate, (text) => {
      text.insert(0, "local");
    });

    const journalFailure = await provider.applyLocalUpdate(update).catch((error: unknown) => error);
    expect(journalFailure).toMatchObject({
      message: expect.stringContaining(recordFailure.message),
      cause: recordFailure,
    });
    await expect(provider.settleNow()).rejects.toBe(journalFailure);
    expect(localErrors).toEqual([journalFailure]);
    expect(engine.requests.map((request) => request.method)).not.toContain(YDOC_METHOD.settle);
    await expect(provider.close({ settle: false })).rejects.toMatchObject({
      name: "YdocReleasedWithSettleFailureError",
    });
    expect(methods.at(-1)).toBe(YDOC_METHOD.close);
  });

  it("retries a provider release with settle true after an unsettled close refusal", async () => {
    const engine = seedPlaintextEngine();
    const unsettledClose = new Error("injected unsettled close");
    const closes: Array<boolean | undefined> = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.close) {
          const settle = (request.params as { settle?: boolean }).settle;
          closes.push(settle);
          if (settle === false) throw unsettledClose;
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
    // A recorded update, so the escalated settling close below finds
    // durable state instead of hitting the daemon's NoMarker guard.
    await provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (text) => {
        text.insert(0, "typed");
      }),
    );

    await expect(provider.close({ settle: false })).resolves.toBeUndefined();
    expect(closes).toEqual([false, true]);
    expect(engine.activeSessionIds()).toHaveLength(0);
  });

  it("never escalates to a settling close when the caller forbids it", async () => {
    const engine = seedPlaintextEngine();
    const unsettledClose = new Error("injected unsettled close");
    const closes: Array<boolean | undefined> = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.close) {
          const settle = (request.params as { settle?: boolean }).settle;
          closes.push(settle);
          if (settle === false) throw unsettledClose;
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

    await expect(provider.close({ settle: false, settleOnRefusal: false })).rejects.toBe(
      unsettledClose,
    );
    expect(closes).toEqual([false]);
  });

  it("marks a close whose settle failed but whose release succeeded as RELEASED", async () => {
    const engine = seedPlaintextEngine("settled base");
    const settleFailure = new Error("injected settle refusal");
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.settle) throw settleFailure;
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

    // The distinction is load-bearing for the capture layer's live-session
    // guard: a released-but-unsettled close must lift the path guard (nothing
    // holds the lease), while a failed release must retain it.
    const rejection = await provider.close().catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(YdocReleasedWithSettleFailureError);
    expect((rejection as YdocReleasedWithSettleFailureError).cause).toBe(settleFailure);
    expect(engine.activeSessionIds()).toHaveLength(0);
  });

  it("escalates a transient richdoc release to a settling close, like plaintext", async () => {
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content: "",
      contentKind: "richdoc",
    });
    const transientClose = new Error("injected transient close failure");
    const closes: Array<boolean | undefined> = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.close) {
          const settle = (request.params as { settle?: boolean }).settle;
          closes.push(settle);
          if (closes.length === 1) throw transientClose;
        }
        return engine.sendRequest(request);
      },
    };
    const provider = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "richdoc",
      onRemoteUpdate: () => undefined,
      scheduleSettle: () => () => undefined,
    });
    // A recorded update, so the escalated settling close below finds
    // durable state instead of hitting the daemon's NoMarker guard.
    await provider.applyLocalUpdate(richdocUpdate(provider.initialUpdate, "typed"));

    await expect(provider.close({ settle: false })).resolves.toBeUndefined();
    // Richdoc settles through the full-fidelity projection: the retry
    // escalates to a settling close so pending edits are preserved.
    expect(closes).toEqual([false, true]);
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
    await expect(provider.applyLocalUpdate(update)).rejects.toBe(settlingCloseFailure);
    expect(engine.recordedUpdates).toHaveLength(0);

    allowClose = true;
    await expect(provider.close({ settle: false })).resolves.toBeUndefined();
    expect(closes).toEqual([false, true, false]);
    expect(engine.activeSessionIds()).toHaveLength(0);
  });

  it("treats typed ydoc-session-not-found close refusal as an already-complete release", async () => {
    const engine = seedPlaintextEngine();
    const closes: Array<boolean | undefined> = [];
    const notFound = Object.assign(new Error("ydoc-session-not-found"), {
      code: "wire-error",
      wireError: {
        code: "INVALID_PARAMS",
        message: "ydoc-session-not-found",
        retry: "no",
      },
    });
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.close) {
          closes.push((request.params as { settle?: boolean }).settle);
          await engine.sendRequest(request);
          throw notFound;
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

    await expect(provider.close({ settle: false })).resolves.toBeUndefined();
    expect(closes).toEqual([false]);
    expect(engine.activeSessionIds()).toHaveLength(0);
    await expect(provider.close({ settle: false })).resolves.toBeUndefined();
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

  it("resyncs again when a remote event arrives during the resync window", async () => {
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
    const beforeThird = Y.encodeStateVector(source);
    text.insert(2, "C");
    const third = Y.encodeStateAsUpdate(source, beforeThird);

    engine.applyRemoteUpdate(session.sessionId, first);
    // seq gap -> stale; the resync request is in flight after this call.
    engine.applyRemoteUpdate(session.sessionId, second, { seq: 3 });
    // An event landing inside the resync window: its update cannot be ordered
    // against the in-flight state, so the session must resync once more
    // instead of silently resetting the baseline past it.
    engine.applyRemoteUpdate(session.sessionId, third, { seq: 4 });

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const resyncCalls = engine.requests.filter((request) => request.method === YDOC_METHOD.resync);
    expect(resyncCalls).toHaveLength(2);
    expect(session.doc.getText("plainText").toString()).toBe("ABC");

    await session.close({ settle: true });
    adapter.dispose();
  });

  it("surfaces remote event decode errors without throwing into dispatch", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const resyncErrors: YdocResyncNeededError[] = [];
    session.onResyncNeeded((error) => resyncErrors.push(error));

    expect(() =>
      engine.emitEvent({
        seq: 1,
        sessionGeneration: 1,
        name: YDOC_EVENT.remoteUpdate,
        payload: {
          sessionId: session.sessionId,
          updateBase64: "not-base64",
        },
      }),
    ).not.toThrow();
    expect(resyncErrors[0]?.reason).toBe("event-decode-failed");

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("rejects a structurally malformed loopback record update atomically", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });

    await expect(
      engine.sendRequest({
        id: 999,
        method: YDOC_METHOD.recordUpdate,
        workspace: WORKSPACE,
        idempotencyKey: `${session.sessionId}:malformed`,
        params: {
          sessionId: session.sessionId,
          updateBase64: "/w==",
        },
      }),
    ).rejects.toThrow();
    expect(engine.recordedUpdates).toHaveLength(0);
    expect(engine.sessionText(session.sessionId)).toBe("");

    await session.close({ settle: false });
    adapter.dispose();
  });

  it("uses independent record and event sequences for loopback sessions", async () => {
    const engine = seedPlaintextEngine();
    const adapter = new YdocLiveAdapter(engine);
    const firstSession = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    const secondSession = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });

    const firstRecord = await firstSession.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "A",
    });
    const secondRecord = await secondSession.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "B",
    });
    const firstRemote = plaintextUpdate(firstSession.initialUpdate, (text) => {
      text.insert(0, "1");
    });
    const secondRemote = plaintextUpdate(secondSession.initialUpdate, (text) => {
      text.insert(0, "2");
    });
    engine.emitRemoteUpdate(firstSession.sessionId, firstRemote);
    engine.emitRemoteUpdate(secondSession.sessionId, secondRemote);

    expect(firstRecord).toMatchObject({ seq: 1 });
    expect(secondRecord).toMatchObject({ seq: 1 });
    expect(engine.events.map((event) => event.seq)).toEqual([1, 1]);

    await firstSession.close({ settle: true });
    await secondSession.close({ settle: true });
    adapter.dispose();
  });

  it("opens a captured seed that contains a valid replacement character", async () => {
    const engine = seedPlaintextEngine("before \uFFFD after");
    const adapter = new YdocLiveAdapter(engine);

    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });

    expect(session.doc.getText("plainText").toString()).toBe("before \uFFFD after");
    await session.close({ settle: true });
    adapter.dispose();
  });

  it("still rejects a captured seed that contains a lone surrogate", async () => {
    const engine = seedPlaintextEngine("bad \ud800 seed");
    const adapter = new YdocLiveAdapter(engine);

    await expect(
      adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
      }),
    ).rejects.toBeInstanceOf(IllFormedUtf16EditError);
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

  it("keeps request ids unique across sessions sharing one adapter", async () => {
    const engine = new YdocLoopbackEngine();
    for (const path of ["a.txt", "b.txt"]) {
      engine.seedFile({
        workspace: WORKSPACE,
        versionId: VERSION,
        path,
        content: "",
        contentKind: "plaintext",
      });
    }
    const adapter = new YdocLiveAdapter(engine);
    const sessionA = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "a.txt",
      contentKind: "plaintext",
    });
    const sessionB = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: "b.txt",
      contentKind: "plaintext",
    });

    const ids = engine.requests.map((request) => request.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(sessionA.sessionId).not.toBe(sessionB.sessionId);

    await sessionA.close({ settle: false });
    await sessionB.close({ settle: false });
    adapter.dispose();
  });

  it.each([false, true])(
    "releases a failed seed without a settling close when exact is %s",
    async (exact) => {
      // A seed apply can fail after the daemon committed it (request timeout on
      // an applied update): close settle:false then refuses UnsettledClose. The
      // cleanup must fall back to a settling close so the daemon entry releases
      // instead of wedging until workspace close.
      const engine = seedPlaintextEngine("seeded body");
      const seedFailure = new Error("injected seed timeout");
      const refusal = new Error("unsettled-close");
      const closes: Array<boolean | undefined> = [];
      let evicted = false;
      const transport: EngineTransport = {
        ...forwardYdocBlobEgress(engine),
        onEvent: (handler) => engine.onEvent(handler),
        async sendRequest(request) {
          if (request.method === YDOC_METHOD.open) {
            const response = await engine.sendRequest(request);
            return {
              id: response.id,
              result: {
                ...(response.result as Record<string, unknown>),
                lineage: "absent",
                seedContent: "seeded body",
                ...(exact ? { contentKind: "richdoc" } : {}),
              },
            };
          }
          if (request.method === YDOC_METHOD.recordUpdate) throw seedFailure;
          if (request.method === YDOC_METHOD.evict) evicted = true;
          if (request.method === YDOC_METHOD.close) {
            const params = request.params as { settle?: boolean };
            closes.push(params.settle);
            if (params.settle === false) throw refusal;
            return { id: request.id, result: null };
          }
          return engine.sendRequest(request);
        },
      };
      const adapter = new YdocLiveAdapter(transport);
      await expect(
        adapter.openSession({
          workspace: WORKSPACE,
          versionId: VERSION,
          path: PATH,
          contentKind: exact ? "richdoc" : "plaintext",
          ...(exact
            ? {
                buildExactRichdocSeed: async (markdown, clients) => {
                  const doc = ydocProjection.markdownToYDoc(markdown, {
                    clientID: clients.seedClientId!,
                  });
                  try {
                    return Y.encodeStateAsUpdate(doc);
                  } finally {
                    doc.destroy();
                  }
                },
              }
            : {}),
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining(seedFailure.message),
        cause: seedFailure,
      });
      expect(closes).toEqual(exact ? [false] : [false, true]);
      expect(evicted).toBe(exact);
      adapter.dispose();
    },
  );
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

  it("carries the measured bound on ydoc.open, and on no other request", async () => {
    const requests: Request[] = [];
    const engine = seedPlaintextEngine("hello");
    const recording: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      async sendRequest(request) {
        requests.push(request);
        return await engine.sendRequest(request);
      },
      onEvent: (handler) => engine.onEvent(handler),
    };
    const adapter = new YdocLiveAdapter(recording);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    await session.applyLocalTextEdit({
      root: "plainText",
      index: 5,
      insert: "!",
    });
    await session.close({ settle: true });
    adapter.dispose();

    const deadlines = new Map(
      requests.map((request) => [request.method, request.deadlineMs ?? null]),
    );
    expect(deadlines.get(YDOC_METHOD.open)).toBe(YDOC_OPEN_DEADLINE_MS);
    expect(deadlines.get(YDOC_METHOD.recordUpdate)).toBeNull();
    expect(deadlines.get(YDOC_METHOD.close)).toBeNull();
  });

  it("refuses at the bound when the daemon never answers, naming the limit and the wait", async () => {
    // What the bound's SIZE has to clear is measured in
    // ydocOpenMeasurement.e2e.test.ts. What is pinned here is that the open
    // ends at whatever that bound is, and not one tick before it.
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

  it("answers the daemon's own DEADLINE_EXCEEDED the same way", async () => {
    // The number is on the wire, so the daemon's supervisor holds it too and
    // can be the side that reports it (supervisor.rs adopts `deadline_ms`).
    // Its refusal arrives as a wire error, which no ladder above retries and
    // `isEngineWorkspaceOpenRefusedError` did not recognise — so the same
    // expiry, reported by the other clock, put the writable plain editor over
    // a document the daemon may still hold.
    const adapter = new YdocLiveAdapter({
      sendRequest: (request) =>
        Promise.reject(
          new EngineRequestError(request.id, {
            code: "DEADLINE_EXCEEDED",
            message: "request deadline elapsed",
            retry: "afterBackoff",
          }),
        ),
      onEvent: () => () => undefined,
    });
    const error: unknown = await adapter
      .openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
      })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(YdocOpenTimedOutError);
    expect((error as YdocOpenTimedOutError).limitMs).toBe(YDOC_OPEN_DEADLINE_MS);
    expect((error as YdocOpenTimedOutError).cause).toBeInstanceOf(EngineRequestError);
    adapter.dispose();
  });

  it("leaves a transport failure that is not this deadline exactly as it was", async () => {
    // The translation is keyed on the deadline error's IDENTITY, not on the
    // code every dropped socket also carries: a daemon that died mid-open is
    // still a reconnect to the ladder above, and calling it a timeout would
    // stop the rebind that recovers it.
    const dropped = { code: "transport-error", message: "socket closed" };
    const adapter = new YdocLiveAdapter({
      sendRequest: () => Promise.reject(dropped),
      onEvent: () => () => undefined,
    });
    await expect(
      adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
        contentKind: "plaintext",
      }),
    ).rejects.toBe(dropped);
    adapter.dispose();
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

  it("resurrects a remote update after eviction", async () => {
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
    engine.applyRemoteUpdate(
      engine.activeSessionIds()[0]!,
      plaintextUpdate(first.initialUpdate, (text) => {
        text.insert(0, "remote: ");
      }),
    );
    await first.evict();

    const reopened = await open();
    expect(reopened.lineage).toBe("existing");
    expect(reopened.doc.getText("plainText").toString()).toBe("remote: on disk");
    await reopened.close({ settle: false });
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

  // A replicated lineage's close compacts and keeps the CRDT rows
  // regardless of settle state (durable.rs close_session), the opposite of
  // the local-only guard the test above pins.
  it("keeps a replicated lineage across a settle:false close instead of pruning it", async () => {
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
      insert: "typed and unsettled: ",
    });
    engine.markSessionReplicated(session.sessionId);

    await expect(session.close({ settle: false })).resolves.toBeUndefined();

    const reopened = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(reopened.lineage).toBe("existing");
    expect(reopened.doc.getText("plainText").toString()).toBe("typed and unsettled: on disk");
    await reopened.close({ settle: true });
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

  // Both the daemon's absent-head open and its capture ingestion resolve an
  // unrecorded path to the same derived object id (actor.rs, store.rs).
  // `seedFile`'s default must match the id `open()` already derives for a
  // path capture has not ingested yet.
  it("a capture that seeds a path after it was already opened finds the same object identity", async () => {
    const engine = new YdocLoopbackEngine();
    const adapter = new YdocLiveAdapter(engine);

    // Opened before capture ever ingests this path: no `files` row yet, so
    // the object id is derived (the absent-head open path).
    const first = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(first.lineage).toBe("absent");
    await first.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "typed before capture ever saw this file: ",
    });
    await first.evict();

    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content: "captured now",
      contentKind: "plaintext",
    });

    const reopened = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(reopened.lineage).toBe("existing");
    expect(reopened.doc.getText("plainText").toString()).toBe(
      "typed before capture ever saw this file: ",
    );
    await reopened.close({ settle: true });
    adapter.dispose();
  });

  // Promoting an un-journaled session throws, and promoting a journaled one
  // preserves the content already there. Every server-side content source (a
  // captured seed, a resurrection, a local edit, a remote update) journals a
  // lineage before markSessionReplicated can run, so a session with no
  // lineage entry never carries content. The client has no path that mutates
  // a session's doc without a recordUpdate journaling it first, so this test
  // does not stage unjournaled live state: production cannot produce it.
  it("markSessionReplicated requires a journaled lineage, and preserves live content once one exists", async () => {
    // No `seedFile` call: this path has no captured head at all, so
    // opening it derives an empty doc with no auto-seed recordUpdate
    //  — the clean "nothing journaled yet" case this contract
    // needs.
    const engine = new YdocLoopbackEngine();
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });

    expect(() => engine.markSessionReplicated(session.sessionId)).toThrow(
      /markSessionReplicated requires a journaled lineage/,
    );

    await session.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "typed content",
    });
    engine.markSessionReplicated(session.sessionId);
    await expect(session.close({ settle: false })).resolves.toBeUndefined();

    const reopened = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(reopened.lineage).toBe("existing");
    expect(reopened.doc.getText("plainText").toString()).toBe("typed content");
    await reopened.close({ settle: true });
    adapter.dispose();
  });

  // A captured head covers the local-only close guard exactly as a settle
  // does (durable.rs's `captured_head_sha`, the disk -> engine direction).
  // It is covered by the same `files` row `open()` already reads as the disk
  // state.
  it("a captured head covers the close guard the same way a settle does", async () => {
    const engine = seedPlaintextEngine("captured text");
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });

    // Two recorded edits that net back to exactly the captured file's
    // bytes: never settled, but capture already put this content on the
    // artifact. The insert-then-revert is what proves the guard reads the
    // current projection, not merely "no update ever happened".
    await session.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "X",
    });
    await session.applyLocalEdit((doc) => {
      doc.getText("plainText").delete(0, 1);
    });
    expect(session.doc.getText("plainText").toString()).toBe("captured text");

    await expect(session.close({ settle: false })).resolves.toBeUndefined();
    adapter.dispose();
  });

  // Drives a wire `ydoc.close` with the `settle` flag omitted entirely
  // through the loopback, so that a default of `?? false` fails here. Driven
  // at the raw adapter layer: `YdocAdapterSession.close()` with no options
  // omits the `settle` key from the wire params outright.
  it("close() with the settle flag omitted follows the daemon's implicit-settle default", async () => {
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
      insert: "typed, closed with no settle flag at all: ",
    });

    await expect(session.close()).resolves.toBeUndefined();

    const reopened = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    // The implicit settle pruned the old lineage. Reopening resumes nothing;
    // the open seeds a new lineage from the captured file.
    expect(reopened.lineage).toBe("absent");
    await reopened.close({ settle: false });
    adapter.dispose();
  });

  // A captured head covers a close only when its object id is the session's
  // own. Otherwise a path rebound to a different object, whose markdown
  // coincidentally matches this session's unsettled content, would cover a
  // close that belongs to the old object. The daemon's `captured_head_sha`
  // query filters by object id and would refuse it (durable.rs:1278-1310).
  it("a captured head only covers the same object's close guard, not a rebound one", async () => {
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content: "shared text",
      contentKind: "plaintext",
      objectId: "object-old",
    });
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(session.lineage).toBe("absent");

    // Two edits that net back to exactly the seeded object's own bytes, so
    // the lineage exists (an update was recorded) but nothing settled it.
    await session.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "X",
    });
    await session.applyLocalEdit((doc) => {
      doc.getText("plainText").delete(0, 1);
    });
    expect(session.doc.getText("plainText").toString()).toBe("shared text");

    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content: "shared text",
      contentKind: "plaintext",
      objectId: "object-new",
    });

    await expect(session.close({ settle: false })).rejects.toThrow(/ydoc-unsettled-close/);
    adapter.dispose();
  });

  // `seedFile`'s default objectId must not re-derive the plain id when that
  // exact id already has a live alias somewhere else: an object renamed away
  // from this path and still referenced at its new one. Mirrors
  // `resolve_capture_object`'s disambiguation branch
  // (crates/dohc-engine-domain/src/store/capture_write.rs).
  it("a recaptured path does not graft onto a renamed object's still-live lineage", async () => {
    const PATH1 = "notes/original.md";
    const PATH2 = "notes/renamed.md";
    const engine = new YdocLoopbackEngine();
    const adapter = new YdocLiveAdapter(engine);

    // Object A originates at PATH1 via an ordinary absent-head open — no
    // capture has ingested it yet, so its object id is derived from PATH1.
    const first = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH1,
      contentKind: "plaintext",
    });
    await first.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "A's edit, never settled: ",
    });
    await first.evict();
    const aObjectId = first.objectId;

    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH2,
      content: "A, now at its new path",
      contentKind: "plaintext",
      objectId: aObjectId,
    });

    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH1,
      content: "a completely unrelated new file",
      contentKind: "plaintext",
    });

    const recaptured = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH1,
      contentKind: "plaintext",
    });
    expect(recaptured.objectId).not.toBe(aObjectId);
    expect(recaptured.lineage).toBe("absent");
    expect(recaptured.doc.getText("plainText").toString()).toBe("a completely unrelated new file");
    // The captured head covers the newly recorded seed, so a non-settling
    // close can prune it without materializing anything.
    await recaptured.close({ settle: false });

    // A's own lineage, at its new path, is untouched.
    const reopenedA = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH2,
      contentKind: "plaintext",
    });
    expect(reopenedA.objectId).toBe(aObjectId);
    expect(reopenedA.lineage).toBe("existing");
    expect(reopenedA.doc.getText("plainText").toString()).toBe("A's edit, never settled: ");
    await reopenedA.close({ settle: true });
    adapter.dispose();
  });

  // Resurrection uses the lineage's own stored content kind, not the
  // reopen's requested kind. `ydoc_open_state_on_store` reads the persisted
  // marker's content_kind whenever durable state exists, never the request.
  // A plaintext lineage bound as richdoc settles the empty `body` fragment
  // instead of the `plainText` content it actually holds, a silent
  // Markdown-loss shape production never allows.
  it("resurrection uses the lineage's STORED content kind, not the reopen's request", async () => {
    const engine = seedPlaintextEngine("plain text content");
    const adapter = new YdocLiveAdapter(engine);
    const first = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    await first.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "typed, never settled: ",
    });
    await first.evict();

    const reopened = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "richdoc",
    });
    expect(
      reopened.contentKind,
      "keep the REQUEST's kind on a resurrection instead of the lineage's stored kind -> this session comes up richdoc over a plaintext lineage, and its `doc.getText('plainText')` (below) is empty because the content actually lives in a fragment this reopen never reads.",
    ).toBe("plaintext");
    expect(reopened.doc.getText("plainText").toString()).toBe(
      "typed, never settled: plain text content",
    );
    const settled = await reopened.settle();
    expect(settled.content).toBe("typed, never settled: plain text content");
    await reopened.close({ settle: true });
    adapter.dispose();
  });

  // The captured-head coverage lookup does not read the session's own path.
  // The daemon's `captured_head_sha` query is scoped by (workspace, version,
  // object_id) with no path restriction, because a rename does not mint a
  // new object. A rename followed by a capture at the object's new path
  // must still cover an old session still bound to it, the same way it
  // would in production.
  it("captured-head coverage resolves by object identity, not the session's own path", async () => {
    const PATH1 = "notes/original.md";
    const PATH2 = "notes/renamed.md";
    const engine = new YdocLoopbackEngine();
    const adapter = new YdocLiveAdapter(engine);

    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH1,
      contentKind: "plaintext",
    });
    await session.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "typed, never settled: ",
    });

    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH2,
      content: "typed, never settled: ",
      contentKind: "plaintext",
      objectId: session.objectId,
    });

    await expect(session.close({ settle: false })).resolves.toBeUndefined();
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

  // `seedFile` removes an object's old row when it is re-seeded at a new
  // path. A stale row would be found first by a scan (`capturedFileFor`;
  // Map iteration is insertion order), and the scan would never reach the
  // current one. The daemon keeps one snapshot row per object; re-seeding
  // must replace, not append.
  it("re-seeding the same object at a new path retires its old row, so coverage reads the current one", async () => {
    const OBJECT_ID = "object-moved-with-new-bytes";
    const PATH_A = "notes/first.md";
    const PATH_B = "notes/second.md";
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH_A,
      content: "stale bytes at the old path",
      contentKind: "plaintext",
      objectId: OBJECT_ID,
    });
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH_A,
      contentKind: "plaintext",
    });
    expect(session.objectId).toBe(OBJECT_ID);

    await session.applyLocalEdit((doc) => {
      const text = doc.getText("plainText");
      text.delete(0, text.length);
      text.insert(0, "fresh bytes at the new path");
    });
    expect(session.doc.getText("plainText").toString()).toBe("fresh bytes at the new path");

    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH_B,
      content: "fresh bytes at the new path",
      contentKind: "plaintext",
      objectId: OBJECT_ID,
    });

    await expect(session.close({ settle: false })).resolves.toBeUndefined();
    adapter.dispose();
  });

  // The fresh no-file open branch must check for a live alias before it
  // derives a plain id. Otherwise it silently resurrects a renamed object's
  // lineage under a document that never saw it. The daemon refuses instead
  // (actor.rs ydoc_open_state_on_store, object_has_live_alias): only
  // capture's locked resolution may mint a disambiguated id for this case.
  it("opening a vacated path refuses object-alias-collision instead of resurrecting the renamed object's lineage", async () => {
    const PATH_A = "notes/original.md";
    const PATH_B = "notes/renamed.md";
    const engine = new YdocLoopbackEngine();
    const adapter = new YdocLiveAdapter(engine);

    const first = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH_A,
      contentKind: "plaintext",
    });
    await first.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "A's edit, never settled: ",
    });
    await first.evict();
    const aObjectId = first.objectId;

    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH_B,
      content: "A, now at its new path",
      contentKind: "plaintext",
      objectId: aObjectId,
    });

    await expect(
      adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH_A,
        contentKind: "plaintext",
      }),
    ).rejects.toThrow(/ydoc-object-alias-collision/);

    // A's own lineage, at its new path, is untouched.
    const reopenedA = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH_B,
      contentKind: "plaintext",
    });
    expect(reopenedA.objectId).toBe(aObjectId);
    expect(reopenedA.lineage).toBe("existing");
    expect(reopenedA.doc.getText("plainText").toString()).toBe("A's edit, never settled: ");
    await reopenedA.close({ settle: true });
    adapter.dispose();
  });

  // An explicit settle:true on an untouched absent-lineage session must not
  // project the empty doc and materialize it. The daemon's
  // `ydoc_settle_on_store` finds no marker row at all for a session that
  // never recorded a durable update, and refuses (NoMarker) rather than
  // letting an empty projection clobber whatever the artifact holds.
  it("an explicit settle:true close on an untouched absent-lineage session refuses instead of materializing an empty projection", async () => {
    const materialized: Array<{ path: string; content: string }> = [];
    const engine = new YdocLoopbackEngine({
      materialize: (input) => materialized.push(input),
    });
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(session.lineage).toBe("absent");

    await expect(session.close({ settle: true })).rejects.toThrow();
    expect(materialized).toHaveLength(0);

    await session.close({ settle: false });
    adapter.dispose();
  });

  // A direct settle over a freshly opened captured file, with no local edits
  // at all, must not hit the NoMarker guard above.
  // `ydoc_open_state_on_store` (actor.rs) never embeds a seed in
  // `initial_update`: `seed_content` carries it separately, and the client
  // applies and records it through a real `ydoc.recordUpdate`
  // (`YdocLiveAdapter.openSession`), which is what clears
  // `firstUpdatePending`.
  it("a head-present open with no lineage yet journals its seed through recordUpdate, so an untouched settle succeeds", async () => {
    const materialized: Array<{ path: string; content: string }> = [];
    const engine = new YdocLoopbackEngine({
      materialize: (input) => materialized.push(input),
    });
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content: "captured content",
      contentKind: "plaintext",
    });
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(session.lineage).toBe("absent");
    expect(session.doc.getText("plainText").toString()).toBe("captured content");

    await expect(session.close({ settle: true })).resolves.toBeUndefined();
    // The settle succeeds — and since the session's only update is the
    // declared seed of the untouched captured file, it succeeds without
    // rewriting the artifact.
    expect(materialized).toEqual([]);
    adapter.dispose();
  });

  // `resolve_capture_object`'s first step, `alias_object_id`, reuses a
  // path's own current alias before derivation or disambiguation ever run.
  // A routine re-capture of the same path (content changed, no rename) must
  // keep the object identity its current row already holds, including an
  // explicit id, or the evicted lineage behind it becomes unreachable.
  it("re-seeding a path with no explicit id reuses its own current entry's id, not a fresh derivation", async () => {
    const engine = new YdocLoopbackEngine();
    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content: "original content",
      contentKind: "plaintext",
      objectId: "object-explicit-id",
    });
    const adapter = new YdocLiveAdapter(engine);
    const first = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(first.objectId).toBe("object-explicit-id");
    await first.applyLocalTextEdit({
      root: "plainText",
      index: 0,
      insert: "typed, never settled: ",
    });
    await first.evict();

    engine.seedFile({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      content: "updated content",
      contentKind: "plaintext",
    });

    const reopened = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
    });
    expect(reopened.objectId).toBe("object-explicit-id");
    expect(reopened.lineage).toBe("existing");
    expect(reopened.doc.getText("plainText").toString()).toBe(
      "typed, never settled: original content",
    );
    await reopened.close({ settle: true });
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

  it("evicts without settling, closing, or handing the text over again", async () => {
    // Evict does not settle or CLOSE. When nothing is owed,
    // `resendMissingState` is a no-op, so the provider hands over no text again
    // and sends only `ydoc.evict`.
    const engine = seedPlaintextEngine("on disk");
    const methods: string[] = [];
    const transport: EngineTransport = {
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request: Request) {
        methods.push(request.method);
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
    });
    await provider.applyLocalUpdate(
      plaintextUpdate(provider.initialUpdate, (text) => {
        text.insert(0, "typed and never settled");
      }),
    );
    methods.length = 0;

    await provider.evict();
    await expect(provider.applyLocalUpdate(new Uint8Array())).rejects.toThrow("closed");

    expect(
      methods,
      "route `evict` through the close ladder -> ydoc.settle and ydoc.close appear here, and the refusal the evict escapes comes back.",
    ).toEqual([YDOC_METHOD.evict]);
    const reopened = await openEngineYdocProviderSession({
      transport,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
    });
    await reopened.close({ settle: false });
  });
});

describe("no-edit settle skip", () => {
  it.each([false, true])(
    "a rejected source projection preserves seed behavior and cleanup (record fails: %s)",
    async (failRecord) => {
      const source = "```js\ncode\n```\n";
      const seedDocs: Y.Doc[] = [];
      const importMarkdown = ydocProjection.markdownToYDoc;
      const importer = vi.spyOn(ydocProjection, "markdownToYDoc").mockImplementation((markdown) => {
        const doc = importMarkdown(markdown);
        seedDocs.push(doc);
        return doc;
      });
      const engine = new YdocLoopbackEngine();
      engine.seedFile({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: "code.md",
        content: source,
        contentKind: "richdoc",
      });
      const recordFailure = new Error("seed recording failed");
      const sendRequest = engine.sendRequest.bind(engine);
      const transport = vi.spyOn(engine, "sendRequest").mockImplementation(async (request) => {
        if (failRecord && request.method === YDOC_METHOD.recordUpdate) {
          throw recordFailure;
        }
        return sendRequest(request);
      });
      const adapter = new YdocLiveAdapter(engine);
      const projector = vi.spyOn(ydocProjection, "yDocToMarkdown").mockImplementationOnce(() => {
        throw new Error("source projection failed");
      });
      try {
        const opening = adapter.openSession({
          workspace: WORKSPACE,
          versionId: VERSION,
          path: "code.md",
          contentKind: "richdoc",
        });
        if (failRecord) {
          await expect(opening).rejects.toThrow("seed recording failed");
        } else {
          const session = await opening;
          try {
            expect(ydocProjection.yDocToMarkdown(session.doc)).toBe(source);
            expect(session.doc.getMap("meta").has("dohcMarkdownSource")).toBe(false);
            expect(engine.recordedUpdates).toHaveLength(1);
          } finally {
            await session.close();
          }
        }
        expect(seedDocs).toHaveLength(1);
        expect(projector).toHaveBeenNthCalledWith(1, seedDocs[0]);
        expect(seedDocs[0]!.isDestroyed).toBe(true);
      } finally {
        adapter.dispose();
        importer.mockRestore();
        projector.mockRestore();
        transport.mockRestore();
        for (const doc of seedDocs) doc.destroy();
      }
    },
  );

  it.each([
    {
      name: "heading",
      source: "# Shared\n\nStarting together.\n\n",
      canonical: "# Shared\n\nStarting together.\n",
    },
    {
      name: "backtick-bearing code language",
      source: "~~~lang`tick\ncode\n~~~\n\nStarting together.\n\n",
      canonical: "~~~lang`tick\ncode\n~~~\n\nStarting together.\n",
    },
  ])(
    "the first richdoc seed carries its exact captured Markdown across the wire ($name)",
    async ({ source, canonical }) => {
      const engine = new YdocLoopbackEngine();
      engine.seedFile({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: "shared.md",
        content: source,
        contentKind: "richdoc",
      });
      const adapter = new YdocLiveAdapter(engine);
      const session = await adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: "shared.md",
        contentKind: "richdoc",
      });
      const records = engine.requests.filter(
        (request) => request.method === YDOC_METHOD.recordUpdate,
      );
      expect(records).toHaveLength(1);
      const seed = records[0]!.params as { seed: boolean; updateBase64: string };
      expect(seed.seed).toBe(true);
      const receiver = new Y.Doc();
      Y.applyUpdate(receiver, Buffer.from(seed.updateBase64, "base64"));
      try {
        expect(ydocProjection.yDocToMarkdown(receiver)).toBe(canonical);
        const meta = receiver.getMap("meta");
        expect(meta.get("dohcMarkdownSource")).toBe(source);
        expect(meta.get("dohcMarkdownSourceSha256")).toBe(
          createHash("sha256").update(source).digest("hex"),
        );
        expect(meta.get("dohcMarkdownSourceProjectionSha256")).toBe(
          createHash("sha256").update(canonical).digest("hex"),
        );

        const sequence = receiver.getText("sequence");
        sequence.insert(sequence.length - 1, " Both desktops see this edit.", {});
        expect(ydocProjection.yDocToMarkdown(receiver)).toBe(
          `${canonical.trimEnd()} Both desktops see this edit.\n`,
        );
        expect(meta.get("dohcMarkdownSourceProjectionSha256")).not.toBe(
          createHash("sha256").update(ydocProjection.yDocToMarkdown(receiver)).digest("hex"),
        );
      } finally {
        receiver.destroy();
        await session.close();
        adapter.dispose();
      }
    },
  );

  it("declares the seed on exactly the update built from seedContent", async () => {
    const engine = seedPlaintextEngine("seeded body");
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
      insert: "edit ",
    });
    await session.close();
    adapter.dispose();

    const records = engine.requests.filter(
      (request) => request.method === YDOC_METHOD.recordUpdate,
    );
    expect(records).toHaveLength(2);
    expect(records[0]?.params).toMatchObject({ seed: true });
    expect(records[1]?.params).not.toHaveProperty("seed");
  });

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

  it("a replayed prior state never declares a seed and still materializes", async () => {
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
    // The capture rebind path: a replacement generation opens with
    // `seedAbsentLineage: false` and re-establishes the renderer's canonical
    // doc — file content plus unsettled prior edits — as its first update.
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      contentKind: "plaintext",
      seedAbsentLineage: false,
    });
    const canonical = new Y.Doc();
    canonical.getMap("frontmatter");
    canonical.getMap("meta");
    canonical.getXmlFragment("body");
    canonical.getText("plainText").insert(0, "prior edit seeded body");
    await session.applyLocalUpdate(Y.encodeStateAsUpdate(canonical));
    await session.close();
    adapter.dispose();

    const records = engine.requests.filter(
      (request) => request.method === YDOC_METHOD.recordUpdate,
    );
    expect(records).toHaveLength(1);
    // The replayed state is not a seed: declaring it would let the engine
    // skip the settle write and prune the prior edits unlanded.
    expect(records[0]?.params).not.toHaveProperty("seed");
    expect(materialize).toHaveBeenCalledWith({
      path: PATH,
      content: "prior edit seeded body",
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
  it.each([
    { code: "CANCELLED", retry: "no", message: "answer lost after commit" },
    { code: "INTERNAL", retry: "no", message: "answer lost after commit" },
    { code: "INTERNAL", retry: "afterBackoff", message: "response-wire-limit-exceeded" },
  ] as const)(
    "keeps a committed $code / $message record pending until its keyed retry dedupes",
    async (wireError) => {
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
      });
      session.onLocalUpdateRefused(refused);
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
    },
  );

  it("retires a refused client's causal tail and records an independent keyed client", async () => {
    const engine = seedPlaintextEngine("abc");
    const refusal = new DaemonRefusalError(
      { code: "INVALID_PARAMS", message: "future-refusal", retry: "no" },
      undefined,
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const refused = vi.fn();
    const adapter = new YdocLiveAdapter({
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.idempotencyKey === "refused") {
          entered.resolve();
          await release.promise;
          throw refusal;
        }
        return engine.sendRequest(request);
      },
    });
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
    });
    session.onLocalUpdateRefused(refused);
    const client = new Y.Doc();
    Y.applyUpdate(client, session.initialUpdate);
    const firstVector = Y.encodeStateVector(client);
    client.getText("plainText").insert(3, " refused");
    const first = session.applyLocalUpdate(Y.encodeStateAsUpdate(client, firstVector), {
      idempotencyKey: "refused",
    });
    await entered.promise;
    const secondVector = Y.encodeStateVector(client);
    client.getText("plainText").insert(client.getText("plainText").length, " dependent");
    const dependent = session.applyLocalUpdate(Y.encodeStateAsUpdate(client, secondVector), {
      idempotencyKey: "dependent",
    });
    const independent = session.applyLocalUpdate(
      plaintextUpdate(session.initialUpdate, (text) => text.insert(3, " independent")),
      { idempotencyKey: "independent", actorOriginId: "other-agent" },
    );
    release.resolve();
    await expect(first).rejects.toBe(refusal);
    await expect(dependent).rejects.toBe(refusal);
    await independent;
    expect(refused.mock.calls.map(([id]) => id)).toEqual(["refused", "dependent"]);
    expect(session.missingLocalState).toBe(false);
    await expect(session.settle()).resolves.toMatchObject({ content: "abc independent" });
    client.destroy();
    await session.evict();
    adapter.dispose();
  });

  it("reestablishes a neutral base and replays originals without arming settlement or scanning the full document", async () => {
    const engine = seedPlaintextEngine("abc");
    const scheduler = settleScheduler();
    const provider = await openEngineYdocProviderSession({
      transport: engine,
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
      seedAbsentLineage: false,
      scheduleSettle: scheduler.schedule,
      onRemoteUpdate() {},
    });
    const source = new Y.Doc();
    source.getText("plainText").insert(0, "abc");
    const baseline = Y.encodeStateAsUpdate(source);
    await provider.reestablishAcknowledgedState!(baseline);
    const before = Y.encodeStateVector(source);
    source.getText("plainText").delete(0, 1);
    const original = Y.encodeStateAsUpdate(source, before);
    const scan = vi.spyOn(provider.doc.getText("plainText"), "toDelta");
    try {
      await provider.replayLocalUpdate!(original, {
        idempotencyKey: "deletion-original",
        actorOriginId: "alice-agent",
      });
      expect(scan).not.toHaveBeenCalled();
      expect(scheduler.armed).toHaveLength(0);
      const recorded = engine.requests.filter(
        (request) => request.method === YDOC_METHOD.recordUpdate,
      );
      expect(recorded[0]?.params).toMatchObject({ seed: true });
      expect(recorded[1]).toMatchObject({
        idempotencyKey: "deletion-original",
        params: {
          actorOriginId: "alice-agent",
          updateBase64: Buffer.from(original).toString("base64"),
        },
      });
      await expect(provider.settleNow()).resolves.toMatchObject({ content: "bc" });
    } finally {
      scan.mockRestore();
      source.destroy();
      await provider.close({ settle: false });
    }
  });

  it.each(["recovery", "resend"] as const)(
    "restores an acknowledged base as a neutral seed before originals during %s",
    async (mode) => {
      const engine = seedPlaintextEngine("abc");
      let fail = false;
      const attempts: Request[] = [];
      const busy = new DaemonRefusalError(
        { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
        undefined,
      );
      const adapter = new YdocLiveAdapter({
        ...forwardYdocBlobEgress(engine),
        onEvent: (handler) => engine.onEvent(handler),
        async sendRequest(request) {
          if (request.method === YDOC_METHOD.recordUpdate) {
            attempts.push(structuredClone(request));
            if (fail) {
              if (mode === "recovery") fail = false;
              throw mode === "resend" ? busy : new Error("lost native state");
            }
          }
          return engine.sendRequest(request);
        },
      });
      const session = await adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
      });
      await session.applyLocalTextEdit({ root: "plainText", index: 0, deleteLength: 1 });
      engine.discardSessionState(session.sessionId);
      attempts.length = 0;
      fail = true;
      const edit = session.applyLocalTextEdit(
        { root: "plainText", index: 2, insert: "d" },
        {
          idempotencyKey: "bob-original",
          actorOriginId: "bob-agent",
          attribution: { actorKind: "agent", onBehalfOf: "bob", depth: 1 },
        },
      );
      if (mode === "resend") {
        await expect(edit).rejects.toBe(busy);
        fail = false;
        attempts.length = 0;
        await session.resendMissingState();
      } else await edit;
      const delivered = mode === "resend" ? attempts : attempts.slice(1);
      expect(delivered).toHaveLength(2);
      expect(delivered[0]?.params).toMatchObject({ seed: true });
      expect(delivered[0]?.params).not.toHaveProperty("actorOriginId");
      expect(delivered[0]?.params).not.toHaveProperty("attribution");
      expect(delivered[1]).toMatchObject({
        idempotencyKey: "bob-original",
        params: { actorOriginId: "bob-agent", attribution: { onBehalfOf: "bob" } },
      });
      const base = new Y.Doc();
      Y.applyUpdate(
        base,
        Buffer.from((delivered[0]?.params as { updateBase64: string }).updateBase64, "base64"),
      );
      expect(base.getText("plainText").toString()).toBe("bc");
      expect(session.missingLocalState).toBe(false);
      await expect(session.settle()).resolves.toMatchObject({ content: "bcd" });
      base.destroy();
      await session.close({ settle: false });
      adapter.dispose();
    },
  );

  it("refuses an incomplete existing lineage before resending an attributed original", async () => {
    const engine = seedPlaintextEngine("abc");
    const adapter = new YdocLiveAdapter(engine);
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
    });
    session.lineage = "existing";
    engine.discardSessionState(session.sessionId);
    const request = vi.spyOn(adapter, "request");
    request.mockRejectedValueOnce(new Error("record interrupted"));
    await expect(
      session.applyLocalTextEdit(
        { root: "plainText", index: 3, insert: "d" },
        { actorOriginId: "bob-agent" },
      ),
    ).rejects.toMatchObject({ code: "acknowledged-state-missing" });
    expect(
      request.mock.calls.filter(([, method]) => method === YDOC_METHOD.recordUpdate),
    ).toHaveLength(1);
    expect(engine.sessionText(session.sessionId)).toBe("");
    expect(session.doc.getText("plainText").toString()).toBe("abcd");
    await session.evict();
    adapter.dispose();
  });

  it.each([
    { code: "LIMIT_EXCEEDED" as const, message: "update-too-large" },
    { code: "INVALID_PARAMS" as const, message: "content-kind-mismatch" },
    { code: "INVALID_PARAMS" as const, message: "future-update-refusal" },
    { code: "SHARE_READ_ONLY" as const, message: "share-read-only" },
  ])("removes a definitive $message refusal and saves later typing", async ({ code, message }) => {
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
      onLocalUpdateRefused: refused,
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
    expect(engine.requests.filter((request) => request.method === YDOC_METHOD.resync)).toHaveLength(
      0,
    );
    await provider.close({ settle: false });
  });

  it("does not pull a later queued original ahead of its own send during resend", async () => {
    const engine = seedPlaintextEngine("abc");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const methods: string[] = [];
    let holdFirst = false;
    const adapter = new YdocLiveAdapter({
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        methods.push(request.method);
        if (request.method === YDOC_METHOD.recordUpdate && holdFirst) {
          holdFirst = false;
          entered.resolve();
          await release.promise;
        }
        return engine.sendRequest(request);
      },
    });
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
    });
    methods.length = 0;
    holdFirst = true;
    const first = session.applyLocalTextEdit({ root: "plainText", index: 3, insert: "d" });
    await entered.promise;
    const resend = session.resendMissingState();
    const later = session.applyLocalTextEdit({ root: "plainText", index: 4, insert: "e" });
    release.resolve();
    await Promise.all([first, resend, later]);
    expect(methods.filter((method) => method === YDOC_METHOD.recordUpdate)).toHaveLength(2);
    expect(methods).not.toContain(YDOC_METHOD.resync);
    expect(session.doc.getText("plainText").toString()).toBe("abcde");
    await session.close();
    adapter.dispose();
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

  it("still saves an independent edit when an edit left unsent ahead of it is refused for good", async () => {
    const engine = seedPlaintextEngine("abc");
    let aliceKey: Request["idempotencyKey"];
    let busy = false;
    const adapter = new YdocLiveAdapter({
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          if (busy) {
            aliceKey ??= request.idempotencyKey;
            throw new DaemonRefusalError(
              { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
              undefined,
            );
          }
          if (request.idempotencyKey === aliceKey) {
            throw new DaemonRefusalError(
              { code: "FORBIDDEN", message: "author-refused", retry: "no" },
              undefined,
            );
          }
        }
        return engine.sendRequest(request);
      },
    });
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
    });
    const refused: string[] = [];
    session.onLocalUpdateRefused((id) => refused.push(id));
    busy = true;
    await expect(
      session.applyLocalTextEdit(
        { root: "plainText", index: 0, deleteLength: 1 },
        { actorOriginId: "alice-agent" },
      ),
    ).rejects.toBeInstanceOf(DaemonRefusalError);
    busy = false;
    await expect(
      session.applyLocalTextEdit(
        { root: "plainText", index: 2, insert: "d" },
        { actorOriginId: "bob-agent" },
      ),
    ).resolves.toBeDefined();
    expect(refused).toEqual([aliceKey]);
    expect(session.missingLocalState).toBe(false);
    await expect(session.settle()).resolves.toMatchObject({ content: "abcd" });
    await session.close();
    adapter.dispose();
  });

  it("replays mixed pending authors separately, including an original deletion-only record", async () => {
    const engine = seedPlaintextEngine("abc");
    let busy = false;
    const accepted: Request[] = [];
    const refused: Request[] = [];
    const adapter = new YdocLiveAdapter({
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          if (busy) {
            refused.push(structuredClone(request));
            throw new DaemonRefusalError(
              { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
              undefined,
            );
          }
          accepted.push(structuredClone(request));
        }
        return engine.sendRequest(request);
      },
    });
    const session = await adapter.openSession({
      workspace: WORKSPACE,
      versionId: VERSION,
      path: PATH,
    });
    accepted.length = 0;
    busy = true;
    const first = session.applyLocalTextEdit(
      { root: "plainText", index: 0, deleteLength: 1 },
      {
        actorOriginId: "alice-agent",
        attribution: { actorKind: "agent", onBehalfOf: "alice", depth: 1 },
      },
    );
    const second = session.applyLocalTextEdit(
      { root: "plainText", index: 2, insert: "d" },
      {
        actorOriginId: "bob-agent",
        attribution: { actorKind: "agent", onBehalfOf: "bob", depth: 3 },
      },
    );
    await expect(first).rejects.toBeInstanceOf(DaemonRefusalError);
    await expect(second).rejects.toBeInstanceOf(DaemonRefusalError);
    busy = false;
    await session.resendMissingState();
    // Bob's edit waits behind Alice's, so only Alice's was ever refused.
    expect(new Set(refused.map((request) => request.idempotencyKey))).toEqual(
      new Set([refused[0]?.idempotencyKey]),
    );
    expect(accepted).toHaveLength(2);
    expect(accepted[0]?.params).toEqual(refused[0]?.params);
    expect(accepted[0]?.idempotencyKey).toBe(refused[0]?.idempotencyKey);
    expect(accepted[1]?.params).toMatchObject({
      actorOriginId: "bob-agent",
      attribution: { actorKind: "agent", onBehalfOf: "bob", depth: 3 },
    });
    const deletion = Y.decodeUpdate(
      Buffer.from((accepted[0]?.params as { updateBase64: string }).updateBase64, "base64"),
    );
    expect(deletion.structs).toHaveLength(0);
    expect(deletion.ds.clients.size).toBeGreaterThan(0);
    await expect(session.settle()).resolves.toMatchObject({ content: "bcd" });
    await session.close({ settle: false });
    adapter.dispose();
  });

  it.each(["author", "bytes", "run name", "run claim"])(
    "refuses changed %s reuse even when the local document already holds the update",
    async (change) => {
      const engine = seedPlaintextEngine();
      const adapter = new YdocLiveAdapter(engine);
      const session = await adapter.openSession({
        workspace: WORKSPACE,
        versionId: VERSION,
        path: PATH,
      });
      const source = new Y.Doc();
      const update = (() => {
        source.getText("plainText").insert(0, "a");
        return Y.encodeStateAsUpdate(source);
      })();
      const options = {
        idempotencyKey: "fixed-id",
        actorOriginId: "automation-a",
        attribution: {
          actorKind: "automation" as const,
          onBehalfOf: "alice",
          depth: 2,
          run: { claimId: "run-a", automationName: "Original name" },
        },
      };
      await session.applyLocalUpdate(update, options);
      const before = engine.recordedUpdates.length;
      await session.applyLocalUpdate(update, options);
      expect(engine.recordedUpdates).toHaveLength(before);
      const changed = structuredClone(options);
      if (change === "author") changed.actorOriginId = "automation-b";
      if (change === "run name") changed.attribution.run.automationName = "New name";
      if (change === "run claim") changed.attribution.run.claimId = "run-b";
      if (change === "bytes") source.getText("plainText").insert(1, "b");
      await expect(
        session.applyLocalUpdate(
          change === "bytes" ? Y.encodeStateAsUpdate(source) : update,
          changed,
        ),
      ).rejects.toThrow("idempotency-key-reuse-mismatch");
      expect(engine.recordedUpdates).toHaveLength(before);
      await session.evict();
      adapter.dispose();
      source.destroy();
    },
  );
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
      onLocalUpdateRefused: refused,
      scheduleSettle: settleScheduler().schedule,
    });
    const before = engine.recordedUpdates.length;
    keys.length = 0;
    busyAnswers = 2;
    const agentUpdate = plaintextUpdate(provider.initialUpdate, (text) => text.insert(3, " agent"));
    await expect(
      provider.applyLocalUpdate(agentUpdate, {
        idempotencyKey: "claim/1/0",
        dropWhenUnrecorded: true,
      }),
    ).rejects.toBeInstanceOf(YdocUpdateNotRecordedError);
    expect(refused).toHaveBeenCalledWith("claim/1/0", expect.any(YdocUpdateNotRecordedError));
    expect(provider.doc.getText("plainText").toString()).toBe("abc");
    await provider.applyLocalUpdate(agentUpdate, {
      idempotencyKey: "claim/1/1",
      dropWhenUnrecorded: true,
    });
    await expect(provider.settleNow()).resolves.toMatchObject({ content: "abc agent" });
    await provider.close({ settle: false });
    expect(keys).toEqual(["claim/1/0", "claim/1/0", "claim/1/1"]);
    expect(engine.recordedUpdates.length - before).toBe(1);
  });

  it("is kept when an earlier send went unanswered, and its resend dedupes", async () => {
    const engine = seedPlaintextEngine("abc");
    const keys: string[] = [];
    let answer: "lost" | "busy" | "engine" = "engine";
    const refused = vi.fn();
    const adapter = new YdocLiveAdapter({
      ...forwardYdocBlobEgress(engine),
      onEvent: (handler) => engine.onEvent(handler),
      async sendRequest(request) {
        if (request.method === YDOC_METHOD.recordUpdate) {
          keys.push(request.idempotencyKey ?? "");
          if (answer === "busy") throw busy();
          const response = await engine.sendRequest(request);
          if (answer === "lost") {
            answer = "busy";
            throw new DaemonRefusalError(
              { code: "INTERNAL", retry: "no", message: "answer lost after commit" },
              undefined,
            );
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
    });
    session.onLocalUpdateRefused(refused);
    const before = engine.recordedUpdates.length;
    keys.length = 0;
    answer = "lost";
    try {
      await expect(
        session.applyLocalTextEdit(
          { root: "plainText", index: 3, insert: "d" },
          { idempotencyKey: "claim/1/0", dropWhenUnrecorded: true },
        ),
      ).rejects.toThrow("engine-store-busy");
      expect(refused).not.toHaveBeenCalled();
      expect(session.missingLocalState).toBe(true);
      answer = "engine";
      await session.resendMissingState();
      expect(session.missingLocalState).toBe(false);
      expect(keys).toEqual(["claim/1/0", "claim/1/0", "claim/1/0"]);
      expect(engine.recordedUpdates.length - before).toBe(1);
      await expect(session.settle()).resolves.toMatchObject({ content: "abcd" });
    } finally {
      await session.evict();
      adapter.dispose();
    }
  });
});
