import { DiscussionActivityHub } from "./discussionActivity";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  fixture as ticketFixture,
  binding,
  retainServiceActivation,
  scope,
} from "./liveTickets.test-helper";
import { type RetirableServiceActivation } from "./storage/serviceActivationRetirement";
import {
  IDLE_RETIRE_HOLD_MS,
  type ServiceHostRetirementPreparation,
} from "./storage/serviceHostEnrollment";
import { createLiveJournalHistoryAuthority } from "./storage/liveJournalHistory";
import {
  createServiceHostEnrollmentRoutes,
  isServiceHostEnrollmentPath,
  discoverServiceHostDocuments,
} from "./serviceHostEnrollmentRoutes";
import { createServiceHostReplication } from "./serviceHostReplication";
import { authorizeServiceHostReplication, deriveServiceHostBearer } from "./serviceHostCredential";
import { stopWithoutSessionHost } from "./sessionHostStop";
import type { ServiceActivationBlock } from "./serviceActivationDriver";
import type { ServiceHistoryHeld, ServiceHostedHold } from "./serviceHostedReplication";
import { type ServiceKeptEdits } from "./storage/serviceKeptEdits";
import type { JsonValue } from "@dohc/workspace-engine-client";
import type { WorkspaceAuth } from "@dohc/workspace-auth/betterAuth";
import { createSessionActorResolver, type SessionKind } from "@dohc/workspace-auth/session";
import { type LiveRooms } from "./liveRoom";
import type { KnownRefusalWord } from "./serverLogWords";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});
const identity = { replicationEpoch: "epoch", streamIdentity: "stream" };
const noted = (actions: string[], state = "starting", reason: string | null = null) => ({
  record: expect.objectContaining({ state, reason }),
  actions,
});
const queue = (outboxId: string, of = identity) => ({
  workspaceId: scope.workspaceId,
  identity: of,
  outboxId,
});
// One page of a refused queue as the service host's engine answers it. The desktop assembles the pages.
const keptPage = (kept: ServiceKeptEdits, cursor: JsonValue | undefined): JsonValue => ({
  kind: "page",
  outboxId: kept.outboxId,
  after: cursor ?? null,
});
const key = new Uint8Array(32).fill(17),
  namespace = "service-route-test";
const serviceReplication = (storage: Parameters<typeof authorizeServiceHostReplication>[0]) =>
  createServiceHostReplication({
    activity: new DiscussionActivityHub(),
    storage,
    prefix: "dohc-service-v1.",
    hostedFeed: true,
    authorize: (input) => authorizeServiceHostReplication(storage, { key, namespace, ...input }),
  });
async function fixture(options: { rooms?: Pick<LiveRooms, "saveFirst"> } = {}) {
  const f = await ticketFixture();
  cleanup.push(f.close);
  f.storage.claimWorkspaceIdentity({
    workspaceId: scope.workspaceId,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  f.raw
    .prepare(
      "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,relay_seq) VALUES (?,'owner',0,'moment.append','{}',1,1)",
    )
    .run(scope.workspaceId);
  f.raw
    .prepare("INSERT INTO sync_relay_current_files VALUES (?,'main',?,?,'text',1)")
    .run(scope.workspaceId, binding.currentPath, "b".repeat(64));
  const history = createLiveJournalHistoryAuthority({ namespace, reconciled: true });
  const blocked = new Map<string, ServiceActivationBlock>(),
    pending = new Set<string>(),
    prepared: RetirableServiceActivation[] = [];
  const host = {
    ready: vi.fn(() => false),
    reconcile: vi.fn(),
    unavailable: false,
    holdReason: vi.fn(
      (_document: { objectId: string }): ServiceHostedHold["reason"] | undefined => undefined,
    ),
    failing: vi.fn(
      (_document: { objectId: string }): { word: KnownRefusalWord; since: number } | undefined =>
        undefined,
    ),
    blocked: vi.fn((document: { objectId: string }) => blocked.get(document.objectId)),
    historyHeld: vi.fn(
      (_document: { objectId: string }): ServiceHistoryHeld | undefined => undefined,
    ),
    unblock: vi.fn((document: { objectId: string }) => blocked.delete(document.objectId)),
    diverged: vi.fn(
      (_row: { workspaceId: string; replicationEpoch: string; streamIdentity: string }) => false,
    ),
    keptEdits: {
      page: vi.fn(async (kept: ServiceKeptEdits, cursor: JsonValue | undefined) =>
        keptPage(kept, cursor),
      ),
      // The host grants in the document's turn after rechecking its caller and the refusal.
      retry: vi.fn(
        async (
          kept: ServiceKeptEdits,
          guard: () => void,
        ): Promise<"granted" | "changed" | "unavailable"> => {
          guard();
          return f.storage.markServiceKeptEditsRetrying(kept) ? "granted" : "changed";
        },
      ),
      copied: vi.fn(async (_kept: ServiceKeptEdits) => {}),
    },
    // The documents whose native edits the host has not delivered yet. Stop fences only once none is pending.
    // Otherwise it prepares the activation Stop retires, as `prepared` records, unless `running` is false.
    pending,
    prepared,
    running: true,
    async stop<T>(
      document: { workspaceId: string; objectId: string },
      fence: (preparation?: ServiceHostRetirementPreparation) => T,
    ): Promise<T | "waiting"> {
      if (pending.has(document.objectId)) return "waiting";
      if (!host.running)
        return stopWithoutSessionHost(
          document,
          { code: "host-not-loaded", sessionHost: "starting" },
          fence,
        );
      const candidate = f.storage.retirableServiceActivation(document);
      if (candidate) prepared.push(candidate);
      return fence(candidate ? { ...candidate, assertCurrent() {} } : undefined);
    },
    block(objectId: string, why: ServiceActivationBlock = "refused") {
      blocked.set(objectId, why);
    },
  };
  let actor = { workspaceId: scope.workspaceId, userId: "owner-1" };
  const resolveActor = vi.fn(async () => actor);
  const handle = createServiceHostEnrollmentRoutes({
    storage: f.storage,
    history,
    host,
    resolveActor,
    ...(options.rooms ? { rooms: () => options.rooms } : {}),
  });
  const input = {
    workspaceId: scope.workspaceId,
    ownerUserId: "owner-1",
    shareId: scope.shareId,
    path: binding.currentPath,
    nowMs: 10,
    guard() {},
  };
  const request = (
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
    suffix = "",
  ) =>
    new Request(`https://relay.test/sync/${scope.workspaceId}/live-host${suffix}`, {
      method,
      headers: {
        authorization: "Bearer account-token",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const seed = (path: string, objectId: string, contentKind = "text") => {
    f.raw
      .prepare("INSERT INTO sync_relay_current_files VALUES (?,'main',?,?,?,1)")
      .run(scope.workspaceId, path, "b".repeat(64), contentKind);
    f.raw
      .prepare(`INSERT INTO sync_relay_object_moments(workspace_id,object_id,relay_seq,moment_id,version_id,path,blob_sha256,content_kind,byte_length,recorded_at_ms)
      VALUES (?,?,1,?,'main',?,?,?,1,1)`)
      .run(scope.workspaceId, objectId, `moment-${objectId}`, path, "b".repeat(64), contentKind);
  };
  const release = (objectId: string) =>
    f.storage.releaseServiceHostEnrollment({ workspaceId: scope.workspaceId, objectId, nowMs: 20 });
  return {
    ...f,
    history,
    host,
    resolveActor,
    handle,
    input,
    request,
    seed,
    release,
    setActor(value: typeof actor) {
      actor = value;
    },
  };
}

it("refuses the owner's phone session on every live-host route, and serves the owner's computer", async () => {
  const f = await fixture();
  // The production resolver over the owner's own sign-in, as a phone and as a computer.
  const routes = (clientKind: SessionKind) =>
    createServiceHostEnrollmentRoutes({
      storage: f.storage,
      history: f.history,
      host: f.host,
      resolveActor: createSessionActorResolver({
        api: {
          getSession: async () => ({
            user: { id: "owner-1" },
            session: {
              id: `${clientKind}-session`,
              userId: "owner-1",
              expiresAt: 8e12,
              clientKind,
            },
          }),
        },
      } as unknown as WorkspaceAuth),
    });
  const phone = routes("phone");
  const requests = () => [
    f.request(),
    f.request("GET", undefined, {}, "?refusals=1"),
    f.request("POST", { shareId: scope.shareId, path: binding.currentPath }),
    f.request("DELETE", { objectId: binding.objectId }),
    f.request("POST", { outboxId: "outbox" }, {}, "/kept-edits"),
  ];
  for (const request of requests())
    expect((await phone(request)).status, `${request.method} ${request.url}`).toBe(401);
  expect((await routes("desktop")(f.request())).status).toBe(200);
});

it("requires bearer owner authority, rejects ambient credentials and rejects unknown parameters", async () => {
  const f = await fixture();
  for (const headers of [
    { authorization: "" },
    { cookie: "session=browser" },
    { authorization: "Basic x" },
  ] as Record<string, string>[]) {
    expect((await f.handle(f.request("GET", undefined, headers))).status).toBe(404);
  }
  expect(f.resolveActor).not.toHaveBeenCalled();
  f.setActor({ workspaceId: scope.workspaceId, userId: "other" });
  expect((await f.handle(f.request())).status).toBe(404);
  f.setActor({ workspaceId: "other", userId: "owner-1" });
  expect((await f.handle(f.request())).status).toBe(404);
  f.setActor({ workspaceId: scope.workspaceId, userId: "owner-1" });
  expect((await f.handle(f.request("GET", undefined, {}, "?unknown=1"))).status).toBe(404);
  expect(
    (
      await f.handle(
        f.request("POST", { shareId: scope.shareId, path: binding.currentPath, root: "/etc" }),
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await f.handle(
        f.request("DELETE", { path: binding.currentPath, workspaceId: scope.workspaceId }),
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await f.handle(
        f.request("POST", { shareId: scope.shareId }, { "content-type": "text/plain" }),
      )
    ).status,
  ).toBe(400);
  expect(f.storage.listServiceHostEnrollments()).toEqual([]);
});

it("lets only the workspace's owner see, read, try again and confirm a copy of edits the server kept, admitting and publishing none of them", async () => {
  const f = await fixture();
  let refusals = 0;
  const refuse = () => {
    f.storage.recordServiceKeptEdits({
      identity,
      outboxId: "outbox-1",
      binding,
      reason: "invalid-update",
      headDeliveryId: "delivery-1",
      refusalKey: `refusal-${++refusals}`,
      nowMs: 5,
    });
    return f.storage.readServiceKeptEdits(queue("outbox-1"))!.generation;
  };
  const first = refuse();
  const kept = {
    objectId: binding.objectId,
    path: binding.currentPath,
    outboxId: "outbox-1",
    reason: "invalid-update",
    store: expect.stringMatching(/^[0-9a-f]{32}$/),
  };
  const list = async () =>
    ((await (await f.handle(f.request())).json()) as { keptEdits?: unknown }).keptEdits;
  // A copy names the checkpoint it read: none here, as for a queue with no accepted state.
  const act = (
    action: string,
    generation: number,
    outboxId = "outbox-1",
    extra: Record<string, unknown> = {},
  ) =>
    f.handle(
      f.request(
        "POST",
        {
          action,
          outboxId,
          generation,
          ...(action === "copied" ? { checkpointDigest: null } : {}),
          ...extra,
        },
        {},
        "/kept-edits",
      ),
    );
  expect(await list()).toEqual([{ ...kept, generation: first, recovery: "paused" }]);
  for (const actor of [
    { workspaceId: scope.workspaceId, userId: "recipient" },
    { workspaceId: "other-workspace", userId: "owner-1" },
  ]) {
    f.setActor(actor);
    expect((await f.handle(f.request())).status).toBe(404);
    for (const action of ["page", "retry", "copied"])
      expect((await act(action, first)).status).toBe(404);
  }
  f.setActor({ workspaceId: scope.workspaceId, userId: "owner-1" });
  expect(f.host.keptEdits.page).not.toHaveBeenCalled();
  expect(f.host.keptEdits.retry).not.toHaveBeenCalled();
  expect(f.storage.readServiceKeptEdits(queue("outbox-1"))).toMatchObject({
    retrying: false,
    copied: false,
  });
  for (const response of [
    ...(await Promise.all(
      ["page", "retry", "copied"].map((action) => act(action, first, "outbox-unknown")),
    )),
    await act("page", first + 1),
  ]) {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "kept-edits-changed" });
  }
  expect(
    (await f.handle(f.request("POST", { action: "page", outboxId: "outbox-1" }, {}, "/kept-edits")))
      .status,
  ).toBe(400);
  for (const cursor of ["x", [], { snapshot: "s" }, null])
    expect((await act("page", first, "outbox-1", { cursor })).status).toBe(400);
  expect(
    (
      await act("retry", first, "outbox-1", {
        cursor: { snapshot: "s", part: "base", sequence: 0, offset: 0 },
      })
    ).status,
  ).toBe(400);
  const count = (table: string) =>
    Number(f.raw.prepare(`SELECT count(*) AS count FROM ${table}`).get()!.count);
  const before = [count("sync_relay_live_update_journal"), count("sync_relay_log")];
  const cursor = { snapshot: "s", part: "update", sequence: 2, offset: 0 };
  expect(await (await act("page", first)).json()).toEqual({
    ok: true,
    page: { kind: "page", outboxId: "outbox-1", after: null },
  });
  expect(await (await act("page", first, "outbox-1", { cursor })).json()).toEqual({
    ok: true,
    page: { kind: "page", outboxId: "outbox-1", after: cursor },
  });
  expect([count("sync_relay_live_update_journal"), count("sync_relay_log")]).toEqual(before);
  expect(f.host.keptEdits.retry).not.toHaveBeenCalled();
  expect(await (await act("retry", first)).json()).toEqual({ ok: true });
  expect(await list()).toEqual([{ ...kept, generation: first, recovery: "retrying" }]);
  expect((await act("retry", first)).status).toBe(409);
  expect(f.host.keptEdits.retry).toHaveBeenCalledTimes(1);
  // That Try again delivers, so the queue is forgotten; new edits are then refused again.
  // The copy read at the first refusal does not cover the second.
  f.storage.forgetServiceKeptEdits(queue("outbox-1"));
  const second = refuse();
  const held = () =>
    f.storage.serviceKeptEditsHeld(
      { workspaceId: scope.workspaceId, objectId: binding.objectId },
      identity,
    );
  expect((await act("copied", first)).status).toBe(409);
  expect(held()).toBe(true);
  for (const shape of [
    { action: "copied", outboxId: "outbox-1", generation: second },
    { action: "copied", outboxId: "outbox-1", generation: second, checkpointDigest: "x" },
    { action: "retry", outboxId: "outbox-1", generation: second, checkpointDigest: null },
  ]) {
    expect((await f.handle(f.request("POST", shape, {}, "/kept-edits"))).status).toBe(400);
  }
  expect(held()).toBe(true);
  f.storage.observeServiceKeptEditsCheckpoint(queue("outbox-1"), "b".repeat(64));
  expect(
    await (await act("copied", second, "outbox-1", { checkpointDigest: "a".repeat(64) })).json(),
  ).toEqual({ ok: true });
  expect(await list()).toEqual([{ ...kept, generation: second, recovery: "paused" }]);
  expect(held()).toBe(true);
  expect(
    await (await act("copied", second, "outbox-1", { checkpointDigest: "b".repeat(64) })).json(),
  ).toEqual({ ok: true });
  expect(await list()).toEqual([{ ...kept, generation: second, recovery: "copied" }]);
  expect(held()).toBe(false);
  f.host.keptEdits.retry.mockResolvedValueOnce("unavailable");
  expect((await act("retry", second)).status).toBe(409);
  f.host.keptEdits.retry.mockResolvedValueOnce("changed");
  expect((await act("retry", second)).status).toBe(409);
  expect(await list()).toEqual([{ ...kept, generation: second, recovery: "copied" }]);
  const third = refuse();
  f.host.keptEdits.page.mockImplementationOnce(async (row, after) => {
    refuse();
    return keptPage(row, after);
  });
  const raced = await act("page", third);
  expect(raced.status).toBe(409);
  expect(await raced.json()).toMatchObject({ code: "kept-edits-changed" });
  f.storage.forgetServiceKeptEdits(queue("outbox-1"));
  expect(await list()).toBeUndefined();
});

function deferredBody(method: string, url: string, headers: Record<string, string>) {
  let start!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    pull() {
      start();
    },
  });
  const request = new Request(url, {
    method,
    headers,
    body: stream,
    duplex: "half",
  } as RequestInit);
  return {
    request,
    started,
    finish(body: Uint8Array) {
      controller.enqueue(body);
      controller.close();
    },
  };
}
it("rechecks ownership after an enrollment request body finishes", async () => {
  const f = await fixture();
  const pending = deferredBody("POST", f.request().url, {
    authorization: "Bearer account-token",
    "content-type": "application/json",
  });
  const result = f.handle(pending.request);
  await pending.started;
  await vi.waitFor(() => expect(f.resolveActor).toHaveBeenCalled());
  f.raw
    .prepare("UPDATE sync_relay_workspaces SET owner_user_id='other' WHERE workspace_id=?")
    .run(scope.workspaceId);
  pending.finish(new TextEncoder().encode(JSON.stringify({ shareId: scope.shareId })));
  expect((await result).status).toBe(404);
  expect(f.storage.listServiceHostEnrollments()).toEqual([]);
});

it("service replication refuses foreign workspaces and account administration", async () => {
  const f = await fixture(),
    bearer = deriveServiceHostBearer(
      f.storage.ensureOwnedLiveDocument({ intent: "share", ...f.input }),
      { key, namespace },
    );
  const handler = serviceReplication(f.storage);
  for (const path of [
    "/sync/workspaces",
    "/sync/foreign/hosted/bootstrap",
    `/sync/${scope.workspaceId}/epoch`,
    `/sync/${scope.workspaceId}/live-host`,
    `/sync/${scope.workspaceId}/hosted/live-host`,
  ]) {
    expect(
      (
        await handler(
          new Request(`https://relay.test${path}`, {
            method: "POST",
            headers: { authorization: `Bearer ${bearer}` },
          }),
        )
      ).status,
    ).toBe(404);
  }
  const response = await handler(
    new Request(`https://relay.test/sync/${scope.workspaceId}/hosted/bootstrap`, {
      headers: { authorization: `Bearer ${bearer}` },
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
});

it.each(["blob", "log"] as const)(
  "a service token revoked during the %s body cannot mutate storage",
  async (kind) => {
    const f = await fixture(),
      bearer = deriveServiceHostBearer(
        f.storage.ensureOwnedLiveDocument({ intent: "share", ...f.input }),
        { key, namespace },
      );
    const handler = serviceReplication(f.storage);
    const bytes = new TextEncoder().encode("unpublished"),
      digest = createHash("sha256").update(bytes).digest("hex");
    const pending = deferredBody(
      kind === "blob" ? "PUT" : "POST",
      `https://relay.test/sync/${scope.workspaceId}/hosted/${kind === "blob" ? `blobs/${digest}` : "log"}`,
      {
        authorization: `Bearer ${bearer}`,
        "content-type": kind === "blob" ? "application/octet-stream" : "application/json",
      },
    );
    const result = handler(pending.request);
    await pending.started;
    f.storage.setServiceHostEnrollmentEnabled({ ...f.input, enabled: false });
    f.release(binding.objectId);
    pending.finish(
      kind === "blob"
        ? bytes
        : new TextEncoder().encode(
            JSON.stringify({
              replicationEpoch: "epoch",
              streamIdentity: "stream",
              originId: "service-host:native",
              ops: [
                {
                  originSeq: 0,
                  opKind: "moment.append",
                  recordedAtMs: 10,
                  payload: { operation: "write" },
                },
              ],
            }),
          ),
    );
    expect((await result).status).toBe(404);
    expect(f.storage.getBlob(scope.workspaceId, digest)).toBeNull();
    expect(
      f.storage.fetchLogCoordinate({
        workspaceId: scope.workspaceId,
        originId: "service-host:native",
        originSeq: 0,
      }),
    ).toBeNull();
  },
);

it("retires an owner document, lists it separately, and resumes its retained identity without a supplied share", async () => {
  const f = await fixture(),
    first = f.storage.ensureOwnedLiveDocument({ intent: "share", ...f.input });
  const bearer = deriveServiceHostBearer(first, { key, namespace });
  const stop = await f.handle(
    f.request("DELETE", {
      path: first.path,
      retire: true,
      restoreFenceGeneration: binding.restoreFenceGeneration,
    }),
  );
  expect(await stop.json()).toEqual({
    ok: true,
    path: first.path,
    objectId: first.objectId,
    status: "retired",
    acceptedCursor: 0,
    changed: true,
    ...noted(["resume"], "off", "stopped"),
  });
  expect(await (await f.handle(f.request())).json()).toEqual({
    ok: true,
    diverged: false,
    documents: [],
  });
  discoverServiceHostDocuments(f.storage);
  expect(f.storage.listServiceHostEnrollments()).toEqual([]);
  expect(await (await f.handle(f.request("GET", undefined, {}, "?retired=1"))).json()).toEqual({
    ok: true,
    documents: [
      {
        path: first.path,
        objectId: first.objectId,
        status: "retired",
        stopped: true,
        ...noted(["resume"], "off", "stopped"),
      },
    ],
    nextCursor: null,
  });
  // Stopped but undrained: the host's credential still reads the empty scope, and its release ends it.
  const replication = serviceReplication(f.storage);
  const bootstrap = () =>
    replication(
      new Request(`https://relay.test/sync/${scope.workspaceId}/hosted/bootstrap`, {
        headers: { authorization: `Bearer ${bearer}` },
      }),
    );
  expect(await (await bootstrap()).json()).toMatchObject({ hasContent: false });
  f.release(first.objectId);
  expect((await bootstrap()).status).toBe(404);
  expect((await f.handle(f.request("POST", { path: first.path }))).status).toBe(202);
  expect(f.storage.listServiceHostEnrollments()[0]).toMatchObject({
    objectId: first.objectId,
    shareId: first.shareId,
    retired: false,
    enabled: true,
  });
  expect((await f.handle(f.request("POST", { path: "docs/missing.md" }))).status).toBe(404);
  expect((await f.handle(f.request("GET", undefined, {}, "?retired=1&retired=1"))).status).toBe(
    404,
  );
});

// Proves: once a retirement finishes, its owner reads F on the retired row and the note's journal
// through F, a page at a time. Before then, for another lineage or generation, or for anyone else,
// there is no journal to read.
it("serves a finished retirement's F and journal to the workspace owner alone", async () => {
  const f = await fixture(),
    enrolled = f.storage.ensureOwnedLiveDocument({ intent: "share", ...f.input });
  retainServiceActivation(f.raw, namespace, true);
  const stop = await f.handle(
    f.request("DELETE", {
      path: binding.currentPath,
      retire: true,
      restoreFenceGeneration: binding.restoreFenceGeneration,
    }),
  );
  expect(await stop.json()).toMatchObject({ status: "retired", acceptedCursor: 0 });
  const query = (values: Record<string, string>) =>
    `/journal?${new URLSearchParams({
      objectId: enrolled.objectId,
      lineageClaimId: binding.lineageClaimId,
      restoreFenceGeneration: String(binding.restoreFenceGeneration),
      after: "0",
      ...values,
    })}`;
  const journal = (values: Record<string, string> = {}) =>
    f.handle(f.request("GET", undefined, {}, query(values)));
  // The relay sends these routes only the paths this matcher accepts.
  expect(
    isServiceHostEnrollmentPath(new URL(f.request("GET", undefined, {}, query({})).url).pathname),
  ).toBe(true);
  const retired = async () =>
    (
      (await (await f.handle(f.request("GET", undefined, {}, "?retired=1"))).json()) as {
        documents: object[];
      }
    ).documents;
  // Still retiring: the host has not published its last output.
  expect(await retired()).toEqual([
    {
      path: enrolled.path,
      objectId: enrolled.objectId,
      status: "retired",
      stopped: true,
      ...noted(["resume"], "off", "stopped"),
    },
  ]);
  const waiting = await journal();
  expect(waiting.status).toBe(409);
  expect(await waiting.json()).toEqual({ ok: false, code: "retirement-not-found" });
  f.raw
    .prepare(
      "UPDATE sync_relay_service_activations SET state_bytes=NULL,retired_at_ms=retire_requested_at_ms,retired_boundary_json='{}'",
    )
    .run();
  expect(await retired()).toEqual([
    {
      path: enrolled.path,
      objectId: enrolled.objectId,
      status: "retired",
      stopped: true,
      acceptedCursor: 0,
      ...noted(["resume"], "off", "stopped"),
    },
  ]);
  expect(await (await journal()).json()).toEqual({
    ok: true,
    acceptedCursor: 0,
    rows: [],
    nextAfter: null,
  });
  for (const values of <Record<string, string>[]>[
    { restoreFenceGeneration: String(binding.restoreFenceGeneration + 1) },
    { lineageClaimId: "c".repeat(64) },
    { objectId: "object-2" },
  ])
    expect((await journal(values)).status).toBe(409);
  for (const values of <Record<string, string>[]>[
    { after: "-1" },
    { after: "01" },
    { lineageClaimId: "C".repeat(64) },
  ])
    expect((await journal(values)).status).toBe(400);
  expect((await f.handle(f.request("GET", undefined, {}, `${query({})}&after=0`))).status).toBe(
    404,
  );
  f.setActor({ workspaceId: scope.workspaceId, userId: "editor-1" });
  expect((await journal()).status).toBe(404);
});

async function idleNote(options: { rooms?: Pick<LiveRooms, "saveFirst"> } = {}) {
  const f = await fixture(options),
    enrolled = f.storage.ensureOwnedLiveDocument({ intent: "share", ...f.input });
  f.host.reconcile.mockImplementation(() => {
    f.release(enrolled.objectId);
  });
  const retire = () => f.handle(f.request("DELETE", { objectId: enrolled.objectId, idle: true }));
  const undo = () => f.handle(f.request("DELETE", { objectId: enrolled.objectId, idle: false }));
  return { f, enrolled, retire, undo };
}

it("retires an idle note an Edit share keeps live without a Stop, keeps its grant, and hosts it at the same share once the hold ends", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const { f, enrolled, retire } = await idleNote();
  const grant = f.storage.getShareGrant(scope.grantId);
  expect(await (await retire()).json()).toEqual({ ok: true, status: "retired" });
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, enrolled.path)).toMatchObject({
    retired: true,
    enabled: false,
    ownerStop: null,
    note: expect.objectContaining({ state: "off", reason: "access-ended" }),
  });
  expect(f.storage.getShareGrant(scope.grantId)).toEqual(grant);
  discoverServiceHostDocuments(f.storage);
  vi.advanceTimersByTime(IDLE_RETIRE_HOLD_MS - 1);
  discoverServiceHostDocuments(f.storage);
  expect(f.storage.listServiceHostEnrollments()).toEqual([]);
  vi.advanceTimersByTime(1);
  discoverServiceHostDocuments(f.storage);
  expect(f.storage.listServiceHostEnrollments()).toEqual([
    expect.objectContaining({
      objectId: enrolled.objectId,
      path: enrolled.path,
      shareId: scope.shareId,
      enabled: true,
      retired: false,
    }),
  ]);
});

it("refuses an idle retire or its undo from anyone but the workspace's owner, and a request with other fields", async () => {
  const { f, enrolled, retire, undo } = await idleNote();
  f.setActor({ workspaceId: scope.workspaceId, userId: "editor-1" });
  expect((await retire()).status).toBe(404);
  expect((await undo()).status).toBe(404);
  f.setActor({ workspaceId: scope.workspaceId, userId: "owner-1" });
  for (const body of [
    { objectId: enrolled.objectId, idle: "yes" },
    { objectId: enrolled.objectId, idle: true, path: enrolled.path },
    { idle: true },
    { idle: false },
    { objectId: "", idle: true },
    { objectId: "", idle: false },
  ])
    expect((await f.handle(f.request("DELETE", body))).status).toBe(400);
  expect(f.storage.listServiceHostEnrollments()).toEqual([
    expect.objectContaining({ objectId: enrolled.objectId, enabled: true }),
  ]);
});
