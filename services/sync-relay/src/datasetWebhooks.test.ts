import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { recordDatasetApprover } from "@dohc/app-backend-runtime/journal";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { accountDeletionIdentity } from "@dohc/workspace-auth/accountDeletion";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";
import { createRelayDatasetHost, type RelayDatasetHost } from "./datasetHost";
import { limits, owner, pushFile } from "./datasetTestFixture";
import {
  drainIncomingWebhooksForWorkspace,
  type IncomingWebhookDrainAdapter,
} from "./incomingWebhookDrain";
import { initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { workspaceUsageBytes } from "./storage/workspaces";
import {
  closeTestStorages,
  createShare,
  jsonBody,
  request,
  testHandler,
  testStorage,
} from "./testing";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DATASET = id(1),
  TABLE = id(2),
  NAME = id(4),
  HOOK = id(5),
  READ = id(6),
  EDIT = id(7);
const scope = { workspaceId: "w", datasetId: DATASET };
const schemaSql = "CREATE TABLE orders(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL);";
const operationSource = `globalThis.operations={
  hook(ctx,input){if(typeof input.name!=='string')ctx.refuse('no_name','Send a name.');ctx.db.execute('INSERT INTO orders VALUES(?,?)',[ctx.requestId,input.name]);return {caller:ctx.caller};},
  read(ctx){return ctx.db.query('SELECT name FROM orders ORDER BY name');},
  edit(ctx,input){ctx.db.execute('UPDATE orders SET name=? WHERE id=?',[input.name,input.id]);return true;}
};`;
function definitionFor(
  hookAccess: "webhook" | "helper",
  path = "Orders",
  tableName = "Orders",
): DatasetDefinition {
  return {
    formatVersion: 1,
    datasetId: DATASET,
    name: "Orders",
    schemaPath: `${path}/schema.sql`,
    operationsPath: `${path}/operations.js`,
    tables: [
      {
        tableId: TABLE,
        name: tableName,
        sqlName: "orders",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(3),
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          {
            fieldId: NAME,
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: HOOK,
        name: "hook",
        label: "Hook",
        tableId: TABLE,
        kind: "action",
        access: hookAccess,
        readOnly: false,
        fieldIds: [NAME],
      },
      {
        operationId: READ,
        name: "read",
        label: "Read",
        tableId: TABLE,
        kind: "read",
        access: "helper",
        readOnly: true,
        fieldIds: [NAME],
      },
      {
        operationId: EDIT,
        name: "edit",
        label: "Edit",
        tableId: TABLE,
        kind: "edit",
        access: "helper",
        readOnly: false,
        fieldIds: [NAME],
      },
    ],
  };
}
const revision = describeDatasetRevision({
  definition: definitionFor("webhook"),
  revision: 1,
  schemaSql,
  operationSource,
});

const resolveDesktopSession: ResolveAccountSession = async (req) => {
  const match = /^Bearer user:([^ ]+)$/u.exec(req.headers.get("authorization") ?? "");
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: `desktop:${match[1]!}`,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "desktop",
  };
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await closeTestStorages();
});

const SECRET = "dataset-hook-secret-0123456789";
const FENCE_KEY = "dataset-webhooks-fence-key-with-32-bytes";
const hmac = (text: string) => createHmac("sha256", SECRET).update(text).digest("hex");
const unusedAdapter = new Proxy({} as IncomingWebhookDrainAdapter, {
  get() {
    throw new Error("A Dataset delivery never writes files.");
  },
});

async function setup() {
  let clock = 1_760_000_000_000;
  const storage = (await testStorage()) as StorageContext;
  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  initializeAccountDeletion(storage, FENCE_KEY);
  pushFile(storage, "orders-dataset", null, {
    path: "Orders/dataset.json",
    text: JSON.stringify({ datasetId: DATASET }),
  });
  const directory = await mkdtemp(join(tmpdir(), "relay-dataset-webhooks-"));
  const host: RelayDatasetHost = await createRelayDatasetHost({
    publicEditRelease: undefined,
    storage,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    nowMs: () => clock,
    onShutdownError(error) {
      throw error;
    },
  });
  cleanups.push(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  });
  await host.activate(owner, {
    ...scope,
    revision,
    schemaSql,
    operationSource,
    capacityBytes: 1024 * 1024,
  });
  const handler = testHandler(storage, {
    nowMs: () => clock,
    relayPublicOrigin: "https://sync.example.com",
    resolvePhoneCapableAccountSession: resolveDesktopSession,
    automationServer: { label: "dohc server" },
    datasetHost: host,
  });
  const generation = () =>
    storage.readAutomationHost({
      workspaceId: "w",
      ownerUserId: "owner",
      server: { label: "dohc server" },
      nowMs: clock,
    }).host!.generation;
  async function create(body: Record<string, unknown> = {}) {
    const response = await handler(
      request("owner", "/sync/w/webhooks", {
        ...jsonBody({ name: "Orders hook", collectionPath: "Orders", action: "hook", ...body }),
        method: "POST",
      }),
    );
    return {
      status: response.status,
      body: (await response.json()) as {
        token: string;
        error?: string;
        webhook: { webhookId: string; dataset?: unknown; paused: boolean };
      },
    };
  }
  async function created(body: Record<string, unknown> = {}) {
    const result = await create(body);
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    return result.body;
  }
  const post = (token: string, body: string, headers: Record<string, string> = {}) =>
    handler(
      new Request(`https://sync.example.com/sync/hooks/${token}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      }),
    );
  const patch = (webhookId: string, body: Record<string, unknown>) =>
    handler(
      request("owner", `/sync/w/webhooks/${webhookId}`, { ...jsonBody(body), method: "PATCH" }),
    );
  const onWritten = vi.fn();
  const drain = (
    deliver: typeof host.webhooks.deliver = (claimed, lease, signal) =>
      host.webhooks.deliver(claimed, lease, signal),
  ) =>
    drainIncomingWebhooksForWorkspace({
      storage,
      workspaceId: "w",
      ownerUserId: "owner",
      adapter: unusedAdapter,
      currentGeneration: generation,
      nowMs: () => clock,
      hold: () => () => undefined,
      onWritten,
      onError: (_context, error) => {
        throw error;
      },
      deliverDataset: (claimed, lease) => deliver(claimed, lease, new AbortController().signal),
    });
  const rulesOf = (approved: { revision: number; revisionSha256: string }) => ({
    revision: approved.revision,
    revisionSha256: approved.revisionSha256,
  });
  const names = async () =>
    (
      (
        await host.invoke(owner, {
          ...scope,
          ...rulesOf(host.approvedArtifacts(owner, scope).revision),
          operationId: READ,
          input: {},
          idempotencyKey: `read-${clock++}`,
        })
      ).result as Array<{ name: string }>
    ).map((row) => row.name);
  const delivery = (deliveryId: string) =>
    storage.db
      .prepare(
        "SELECT state, error, payload_blob, storage_bytes FROM sync_relay_webhook_deliveries WHERE delivery_id=?",
      )
      .get(deliveryId) as {
      state: string;
      error: string | null;
      payload_blob: unknown;
      storage_bytes: number;
    };
  const webhookRow = (webhookId: string) =>
    storage.db
      .prepare(
        "SELECT paused, pause_reason, dataset_target_json FROM sync_relay_incoming_webhooks WHERE webhook_id=?",
      )
      .get(webhookId) as {
      paused: number;
      pause_reason: string | null;
      dataset_target_json: string;
    };
  const notices = () =>
    storage.db
      .prepare("SELECT title, body FROM sync_relay_notices ORDER BY change_seq")
      .all() as Array<{ title: string; body: string }>;
  const fence = (fenced = true) =>
    storage.db
      .prepare(
        fenced
          ? "INSERT INTO sync_relay_account_deletions VALUES(?, 'fenced', NULL)"
          : "DELETE FROM sync_relay_account_deletions WHERE account_hash=?",
      )
      .run(accountDeletionIdentity(FENCE_KEY, "owner"));
  return {
    storage,
    host,
    handler,
    fence,
    usage: () => workspaceUsageBytes(storage, "w"),
    create,
    created,
    post,
    patch,
    drain,
    names,
    delivery,
    webhookRow,
    notices,
    onWritten,
    advance(ms: number) {
      clock += ms;
    },
  };
}

it("runs a signed Dataset action once as the webhook, and settles the delivery inside the commit", async () => {
  const f = await setup();
  const { token, webhook } = await f.created({
    signing: { scheme: "hmac-sha256", secret: SECRET },
    eventTypes: ["order.paid"],
  });
  expect(webhook.dataset).toEqual({ datasetId: DATASET, action: "hook" });

  const paid = JSON.stringify({ type: "order.paid", name: "Ada" });
  expect((await f.post(token, paid)).status).toBe(401);
  const refunded = JSON.stringify({ type: "order.refunded", name: "Bob" });
  expect(
    await (await f.post(token, refunded, { "x-webhook-signature": hmac(refunded) })).json(),
  ).toMatchObject({ ignored: true });
  const accepted = await f.post(token, paid, { "x-webhook-signature": hmac(paid) });
  expect(accepted.status).toBe(202);
  const { deliveryId } = (await accepted.json()) as { deliveryId: string };
  expect(f.delivery(deliveryId).storage_bytes).toBeGreaterThan(0);

  // The drain crashes right after the commit: the delivery is already settled, so nothing runs twice.
  await expect(
    f.drain(async (...args) => {
      await f.host.webhooks.deliver(...args);
      throw new Error("The server stopped after the commit.");
    }),
  ).rejects.toThrow("stopped after the commit");
  expect(f.delivery(deliveryId)).toEqual({
    state: "settled",
    error: null,
    payload_blob: null,
    storage_bytes: 0,
  });
  expect(await f.drain()).toEqual({ settled: 0, progressed: false });
  expect(await f.names()).toEqual(["Ada"]);
  const history = f.host.history(owner, scope).entries;
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({
    actor: { kind: "webhook", webhookId: webhook.webhookId },
  });
});

it("refuses a copied or retargeted webhook caller, and rechecks a pause or delete inside the commit", async () => {
  const f = await setup();
  const forged = { kind: "named" as const, workspaceId: "w", userId: "x" };
  const resolve = f.host.webhooks.resolve.bind(f.host.webhooks);
  const calls: object[] = [];
  vi.spyOn(f.host.webhooks, "resolve").mockImplementation((auth, ...rest) => {
    const resolved = resolve(auth, ...rest);
    if (resolved) calls.push(auth);
    return resolved;
  });
  const { token, webhook } = await f.created();
  expect((await f.post(token, JSON.stringify({ name: "Ada" }))).status).toBe(202);
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  const sealed = calls[0]!;
  // The sealed caller is gone once its delivery ran, and a copy or look-alike was never it.
  expect(resolve(sealed, "w", DATASET, "data")).toBeNull();
  expect(resolve({ ...sealed }, "w", DATASET, "data")).toBeNull();
  expect(resolve(forged, "w", DATASET, "data")).toBeNull();
  expect(Object.isFrozen(sealed)).toBe(true);
  await expect(
    f.host.invoke(
      { ...(sealed as typeof forged) },
      {
        ...scope,
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationId: HOOK,
        input: { name: "Copied" },
        idempotencyKey: "copied",
      },
    ),
  ).rejects.toThrow();

  // While a delivery runs, its caller reaches only its own workspace, Dataset, and data access.
  let retargeted: unknown[] = [];
  vi.mocked(f.host.webhooks.resolve).mockImplementation((auth, ...rest) => {
    const resolved = resolve(auth, ...rest);
    if (resolved && retargeted.length === 0)
      retargeted = [
        ["other", DATASET, "data"],
        ["w", id(99), "data"],
        ["w", DATASET, "app"],
      ].map(([workspaceId, datasetId, access]) => {
        try {
          return resolve(auth, workspaceId!, datasetId, access!);
        } catch (error) {
          return (error as Error).message;
        }
      });
    return resolved;
  });
  expect((await f.post(token, JSON.stringify({ name: "Bob" }))).status).toBe(202);
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  expect(retargeted).toHaveLength(3);
  for (const result of retargeted) expect(result).toEqual(expect.stringMatching(/not found/iu));

  // A pause, an owner fence, or a delete that lands inside the commit, after admission, rolls the action back.
  vi.mocked(f.host.webhooks.resolve).mockImplementation(resolve);
  const settle = f.host.webhooks.settle.bind(f.host.webhooks);
  const changes = [
    () =>
      f.storage.db
        .prepare("UPDATE sync_relay_incoming_webhooks SET paused=1 WHERE webhook_id=?")
        .run(webhook.webhookId),
    () => f.fence(),
    () =>
      f.storage.db
        .prepare("DELETE FROM sync_relay_incoming_webhooks WHERE webhook_id=?")
        .run(webhook.webhookId),
  ];
  for (const change of changes) {
    const posted = await f.post(token, JSON.stringify({ name: "Late" }));
    expect(posted.status).toBe(202);
    const { deliveryId } = (await posted.json()) as { deliveryId: string };
    let landed = false;
    vi.spyOn(f.host.webhooks, "settle").mockImplementation((auth) => {
      const run = settle(auth);
      return (
        run &&
        (() => {
          run();
          change();
          landed = true;
        })
      );
    });
    await f.drain();
    expect(landed).toBe(true);
    expect(f.delivery(deliveryId).state).not.toBe("settled");
    expect(await f.names()).toEqual(["Ada", "Bob"]);
    expect(f.host.history(owner, scope).entries).toHaveLength(2);
    vi.mocked(f.host.webhooks.settle).mockRestore();
    f.storage.db
      .prepare("UPDATE sync_relay_incoming_webhooks SET paused=0 WHERE webhook_id=?")
      .run(webhook.webhookId);
    f.fence(false);
  }
});

it("creates Dataset webhooks on shared Collections, and keeps every share guard on document webhooks", async () => {
  const f = await setup();
  await createShare(f.handler, "owner", "w", {
    recipientUserId: "viewer",
    paths: ["Orders"],
    access: "edit",
  });
  const dataset = await f.created();
  expect((await f.create({ collectionPath: "Inbox", action: undefined })).status).toBe(201);
  const inbox = (await f.create({ name: "Inbox hook", collectionPath: "Inbox", action: undefined }))
    .body.webhook.webhookId;
  await createShare(f.handler, "owner", "w", {
    recipientUserId: "helper",
    paths: ["Inbox", "Orders"],
    access: "view",
  });
  expect(f.webhookRow(inbox).paused).toBe(1);
  expect(f.webhookRow(dataset.webhook.webhookId).paused).toBe(0);
  expect((await f.post(dataset.token, JSON.stringify({ name: "Shared" }))).status).toBe(202);
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  expect(await f.names()).toEqual(["Shared"]);
  const shared = await f.create({ collectionPath: "Inbox", action: undefined });
  expect(shared.status).toBe(409);
});

it("refuses a Dataset webhook for a missing folder, a non-webhook action, a website form, or bad bodies", async () => {
  const f = await setup();
  expect((await f.create({ collectionPath: "Elsewhere" })).status).toBe(404);
  const helperOnly = await f.create({ action: "edit" });
  expect(helperOnly.status).toBe(400);
  expect(helperOnly.body.error).toContain('"access" to "webhook"');
  const form = await f.create({ form: { fields: ["name"] } });
  expect(form.status).toBe(400);
  expect(form.body.error).toContain("website form");

  const { token } = await f.created();
  expect((await f.post(token, "name=Ada", { "content-type": "text/plain" })).status).toBe(415);
  const huge = await f.post(token, JSON.stringify({ name: "x".repeat(70_000) }));
  expect(huge.status).toBe(413);
  expect(((await huge.json()) as { error: string }).error).toMatch(/65536 bytes.*70/su);

  // A body that isn't JSON, or one the action refuses, fails at once. Anyone with the address
  // can send those, so the owner gets one Notice a day for them, not one each.
  expect((await f.post(token, "{name:")).status).toBe(202);
  expect((await f.post(token, JSON.stringify({ title: "No name" }))).status).toBe(202);
  expect(await f.drain()).toEqual({ settled: 0, progressed: true });
  const failed = f.storage.db
    .prepare("SELECT state, error FROM sync_relay_webhook_deliveries ORDER BY error")
    .all();
  expect(failed).toEqual([
    { state: "failed", error: expect.stringContaining("Send a name.") },
    { state: "failed", error: "The body isn't JSON." },
  ]);
  expect(f.notices()).toEqual([
    {
      title: 'Incoming webhook "Orders hook" failed to deliver',
      body: expect.stringContaining("Later refusals today get no Notice."),
    },
  ]);
});

it("pauses at the next delivery after an archive or delete, with one Notice and freed bodies", async () => {
  const f = await setup();
  const { token, webhook } = await f.created();
  const first = await f.post(token, JSON.stringify({ name: "Waiting" }));
  const second = await f.post(token, JSON.stringify({ name: "Also waiting" }));
  const ids = await Promise.all(
    [first, second].map(
      async (response) => ((await response.json()) as { deliveryId: string }).deliveryId,
    ),
  );
  f.host.archiveDataset(owner, scope);
  expect(await f.drain()).toEqual({ settled: 0, progressed: true });
  expect(f.webhookRow(webhook.webhookId)).toMatchObject({
    paused: 1,
    pause_reason: expect.stringContaining("archived"),
  });
  for (const id of ids)
    expect(f.delivery(id)).toMatchObject({ state: "paused", payload_blob: null, storage_bytes: 0 });
  expect(f.notices()).toEqual([
    { title: 'Incoming webhook "Orders hook" paused', body: expect.stringContaining("archived") },
  ]);

  f.host.restoreDataset(owner, scope);
  expect((await f.patch(webhook.webhookId, { paused: false })).status).toBe(200);
  expect((await f.post(token, JSON.stringify({ name: "Back" }))).status).toBe(202);
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  expect(await f.names()).toEqual(["Back"]);

  expect((await f.post(token, JSON.stringify({ name: "Gone" }))).status).toBe(202);
  f.host.archiveDataset(owner, scope);
  const preview = f.host.deletePreview(owner, scope);
  await f.host.deleteDataset(owner, {
    ...scope,
    expected: preview.cursor,
    reviewToken: preview.reviewToken,
    acknowledge: true,
  });
  expect(await f.drain()).toEqual({ settled: 0, progressed: true });
  expect(f.webhookRow(webhook.webhookId)).toMatchObject({
    paused: 1,
    pause_reason: expect.stringContaining("deleted"),
  });
  expect(f.notices()).toHaveLength(2);
});

it("keeps running across a compatible rules change, and pauses when the action stops being a webhook's", async () => {
  const f = await setup();
  const { token, webhook } = await f.created();
  const migrate = async (definition: DatasetDefinition, next: number) => {
    const candidate = describeDatasetRevision({
      definition,
      revision: next,
      schemaSql,
      operationSource,
    });
    const preview = await f.host.prepareMigration(owner, {
      workspaceId: "w",
      revision: candidate,
      schemaSql,
      operationSource,
      expected: f.host.approvedArtifacts(owner, scope).cursor,
      migrationSql: "SELECT 1;",
    });
    await f.host.approveMigration(owner, {
      ...scope,
      candidateId: preview.candidateId,
      checkpointSha256: preview.checkpointSha256,
    });
  };
  await migrate(definitionFor("webhook", "Orders/revision-2", "Paid orders"), 2);
  expect(f.webhookRow(webhook.webhookId).paused).toBe(0);
  expect((await f.post(token, JSON.stringify({ name: "Renamed" }))).status).toBe(202);
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  expect(await f.names()).toEqual(["Renamed"]);

  await migrate(definitionFor("helper", "Orders/revision-3"), 3);
  for (let attempt = 0; attempt < 2; attempt++)
    expect((await f.post(token, JSON.stringify({ name: "Refused" }))).status).toBe(404);
  expect(f.webhookRow(webhook.webhookId)).toMatchObject({
    paused: 1,
    pause_reason: expect.stringContaining('no longer offers "hook"'),
  });
  expect(f.notices()).toEqual([
    {
      title: 'Incoming webhook "Orders hook" paused',
      body: expect.stringContaining('no longer offers "hook"'),
    },
  ]);
  const resumed = await f.patch(webhook.webhookId, { paused: false });
  expect(resumed.status).toBe(409);
  expect(((await resumed.json()) as { error: string }).error).toContain('no longer offers "hook"');
});

it("pauses at ingress once its Collection is archived, and resumes only after a restore", async () => {
  const f = await setup();
  const { token, webhook } = await f.created();
  f.host.archiveDataset(owner, scope);
  // The sender gets 404 like any paused webhook, so it keeps the event and retries later.
  for (let attempt = 0; attempt < 2; attempt++)
    expect((await f.post(token, JSON.stringify({ name: "Late" }))).status).toBe(404);
  expect(f.webhookRow(webhook.webhookId)).toMatchObject({
    paused: 1,
    pause_reason: expect.stringContaining("archived"),
  });
  expect(f.notices()).toEqual([
    { title: 'Incoming webhook "Orders hook" paused', body: expect.stringContaining("archived") },
  ]);
  const early = await f.patch(webhook.webhookId, { paused: false });
  expect(early.status).toBe(409);
  expect(((await early.json()) as { error: string }).error).toContain("archived");

  f.host.restoreDataset(owner, scope);
  expect((await f.patch(webhook.webhookId, { paused: false })).status).toBe(200);
  expect((await f.post(token, JSON.stringify({ name: "Back" }))).status).toBe(202);
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  expect(await f.names()).toEqual(["Back"]);
  expect((await f.create({ name: "Second hook" })).status).toBe(201);
  f.host.archiveDataset(owner, scope);
  expect((await f.create({ name: "Third hook" })).status).toBe(409);
});

it("checks a broken target only after the rate limit, and only when resuming", async () => {
  const f = await setup();
  const { token, webhook } = await f.created();
  for (let post = 0; post < 30; post++)
    expect((await f.post(token, JSON.stringify({ name: `Order ${post}` }))).status).toBe(202);
  f.host.archiveDataset(owner, scope);
  // A flood answers 429 before any target check, so it does no work and pauses nothing.
  expect((await f.post(token, JSON.stringify({ name: "Flood" }))).status).toBe(429);
  expect(f.webhookRow(webhook.webhookId)).toMatchObject({ paused: 0 });
  // Renaming an active webhook isn't a resume, so it doesn't answer with the target's problem.
  expect((await f.patch(webhook.webhookId, { name: "Orders hook, renamed" })).status).toBe(200);
  expect(f.notices()).toEqual([]);
});

it("leaves a pause or fence that lands after the claim to the drain, with no Notice", async () => {
  const f = await setup();
  const { token, webhook } = await f.created();
  // This body isn't JSON, and the Collection gets archived: either would end the delivery if checked first.
  expect((await f.post(token, "{name:")).status).toBe(202);
  await f.drain(async (...args) => {
    expect((await f.patch(webhook.webhookId, { paused: true })).status).toBe(200);
    f.host.archiveDataset(owner, scope);
    return f.host.webhooks.deliver(...args);
  });
  expect(f.webhookRow(webhook.webhookId)).toMatchObject({
    paused: 1,
    pause_reason: "Paused by workspace owner.",
  });
  expect(f.storage.db.prepare("SELECT state FROM sync_relay_webhook_deliveries").all()).toEqual([
    { state: "paused" },
  ]);
  f.host.restoreDataset(owner, scope);
  expect((await f.patch(webhook.webhookId, { paused: false })).status).toBe(200);

  const { deliveryId } = (await (await f.post(token, "{name:")).json()) as { deliveryId: string };
  await f.drain(async (...args) => {
    f.fence();
    return f.host.webhooks.deliver(...args);
  });
  expect(f.delivery(deliveryId).state).toBe("accepted");
  expect(f.notices()).toEqual([]);
});

it("posts no Notice when the delivery changed before the drain could settle it", async () => {
  const f = await setup();
  const { token } = await f.created();
  const { deliveryId } = (await (await f.post(token, "{name:")).json()) as { deliveryId: string };
  await f.drain(async (...args) => {
    const outcome = await f.host.webhooks.deliver(...args);
    // Another drain settled it first.
    f.storage.db
      .prepare("UPDATE sync_relay_webhook_deliveries SET state='settled' WHERE delivery_id=?")
      .run(deliveryId);
    return outcome;
  });
  expect(f.delivery(deliveryId).state).toBe("settled");
  expect(f.notices()).toEqual([]);
});

it("settles a delivery whose action already committed under its key", async () => {
  const f = await setup();
  const { token } = await f.created();
  const { deliveryId } = (await (await f.post(token, JSON.stringify({ name: "Ada" }))).json()) as {
    deliveryId: string;
  };
  const waiting = f.storage.db
    .prepare(
      "SELECT payload_blob, payload_bytes, storage_bytes FROM sync_relay_webhook_deliveries WHERE delivery_id=?",
    )
    .get(deliveryId)!;
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  // As if the commit's settle were lost: the delivery waits again with its body.
  f.storage.db
    .prepare(
      `UPDATE sync_relay_webhook_deliveries
          SET state='pending', payload_blob=?, payload_bytes=?, storage_bytes=?, accepted_by=NULL,
              accepted_generation=NULL, accepted_lease_id=NULL, settled_at_ms=NULL
        WHERE delivery_id=?`,
    )
    .run(waiting.payload_blob, waiting.payload_bytes, waiting.storage_bytes, deliveryId);
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  expect(f.delivery(deliveryId)).toMatchObject({
    state: "settled",
    payload_blob: null,
    storage_bytes: 0,
  });
  expect(await f.drain()).toEqual({ settled: 0, progressed: false });
  expect(await f.names()).toEqual(["Ada"]);
  expect(f.host.history(owner, scope).entries).toHaveLength(1);
});

it("stops, rather than retries, when its delivery's lease is lost inside the commit", async () => {
  const f = await setup();
  const { token } = await f.created();
  const posted = await f.post(token, JSON.stringify({ name: "Ada" }));
  const { deliveryId } = (await posted.json()) as { deliveryId: string };
  const settle = f.host.webhooks.settle.bind(f.host.webhooks);
  vi.spyOn(f.host.webhooks, "settle").mockImplementation((auth) => {
    const run = settle(auth);
    return (
      run &&
      (() => {
        f.storage.db
          .prepare(
            "UPDATE sync_relay_webhook_deliveries SET accepted_lease_id='taken' WHERE delivery_id=?",
          )
          .run(deliveryId);
        run();
      })
    );
  });
  // The test drain throws on any error that would take the retry path.
  expect(await f.drain()).toEqual({ settled: 0, progressed: true });
  expect(f.delivery(deliveryId).state).toBe("accepted");
  expect(await f.names()).toEqual([]);
});

it("keeps a Dataset webhook's bytes exact across a rename, and needs a server that hosts Collections", async () => {
  const f = await setup();
  const { webhook } = await f.created();
  const row = () =>
    Number(
      f.storage.db
        .prepare("SELECT storage_bytes FROM sync_relay_incoming_webhooks WHERE webhook_id=?")
        .get(webhook.webhookId)!.storage_bytes,
    );
  const [bytes, usage] = [row(), f.usage()];
  expect((await f.patch(webhook.webhookId, { name: "Orders hook, renamed" })).status).toBe(200);
  expect(row()).toBe(bytes + ", renamed".length);
  expect(f.usage()).toBe(usage + ", renamed".length);

  const withoutCollections = testHandler(f.storage, {
    relayPublicOrigin: "https://sync.example.com",
    resolvePhoneCapableAccountSession: resolveDesktopSession,
    automationServer: { label: "dohc server" },
  });
  const refused = await withoutCollections(
    request("owner", "/sync/w/webhooks", {
      ...jsonBody({ name: "Orders hook", collectionPath: "Orders", action: "hook" }),
      method: "POST",
    }),
  );
  expect(refused.status).toBe(503);
});

it("never offers a webhook action to members or as a folder default", async () => {
  const f = await setup();
  const page = f.host.permissions(owner, scope);
  expect(page.rules.actions.map((action) => action.name)).toEqual(["read", "edit"]);
  expect(() =>
    f.host.setWorkspaceDefaults(owner, {
      ...scope,
      defaults: {
        revision: 1,
        revisionSha256: revision.revisionSha256,
        view: [],
        comment: [],
        edit: [HOOK],
      },
    }),
  ).toThrow("Choose actions this Collection offers to members.");
});

it("keeps a Collection action webhook alive when the owner evolves the schema, and pauses on Admin changes until confirmed", async () => {
  const f = await setup();
  const { token, webhook } = await f.created();
  const evolvedSchema =
    "CREATE TABLE orders(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL, note TEXT);";
  const evolvedSource = `globalThis.operations={
  hook(ctx,input){if(typeof input.name!=='string')ctx.refuse('no_name','Send a name.');ctx.db.execute('INSERT INTO orders(id,name,note) VALUES(?,?,?)',[ctx.requestId,input.name,input.note??null]);return {caller:ctx.caller};},
  read(ctx){return ctx.db.query('SELECT name FROM orders ORDER BY name');},
  edit(ctx,input){ctx.db.execute('UPDATE orders SET name=? WHERE id=?',[input.name,input.id]);return true;}
};`;
  const evolvedDef = definitionFor("webhook", "Orders/revision-2");
  evolvedDef.tables[0]!.fields.push({
    fieldId: id(9),
    name: "Note",
    sqlColumn: "note",
    type: "text",
    required: false,
    unique: false,
  });
  const rev2 = describeDatasetRevision({
    definition: evolvedDef,
    revision: 2,
    schemaSql: evolvedSchema,
    operationSource: evolvedSource,
  });
  const preview = await f.host.prepareMigration(owner, {
    workspaceId: "w",
    revision: rev2,
    schemaSql: evolvedSchema,
    operationSource: evolvedSource,
    expected: f.host.approvedArtifacts(owner, scope).cursor,
    migrationSql: "ALTER TABLE orders ADD COLUMN note TEXT;",
  });
  await f.host.approveMigration(owner, {
    ...scope,
    candidateId: preview.candidateId,
    checkpointSha256: preview.checkpointSha256,
  });

  // Owner-approved evolution keeps the existing webhook URL live and delivering.
  expect(f.webhookRow(webhook.webhookId).paused).toBe(0);
  expect((await f.post(token, JSON.stringify({ name: "After column", note: "ok" }))).status).toBe(
    202,
  );
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  expect(await f.names()).toEqual(["After column"]);

  // Simulate an Admin-approved rules change: webhook must pause until the Owner confirms and resumes.
  const rev3Def = definitionFor("webhook", "Orders/revision-3");
  rev3Def.tables[0]!.fields.push({
    fieldId: id(9),
    name: "Note",
    sqlColumn: "note",
    type: "text",
    required: false,
    unique: false,
  });
  const rev3Source = evolvedSource.replace("Send a name.", "Name required.");
  const rev3 = describeDatasetRevision({
    definition: rev3Def,
    revision: 3,
    schemaSql: evolvedSchema,
    operationSource: rev3Source,
  });
  const preview3 = await f.host.prepareMigration(owner, {
    workspaceId: "w",
    revision: rev3,
    schemaSql: evolvedSchema,
    operationSource: rev3Source,
    expected: f.host.approvedArtifacts(owner, scope).cursor,
    migrationSql: "SELECT 1;",
  });
  await f.host.approveMigration(owner, {
    ...scope,
    candidateId: preview3.candidateId,
    checkpointSha256: preview3.checkpointSha256,
  });
  recordDatasetApprover(f.storage.db, scope, rev3.revisionSha256, {
    userId: "admin-1",
    role: "admin",
    approvedAtMs: Date.now(),
  });

  expect((await f.post(token, JSON.stringify({ name: "Blocked admin" }))).status).toBe(404);
  expect(f.webhookRow(webhook.webhookId)).toMatchObject({
    paused: 1,
    pause_reason: expect.stringContaining("An Admin changed this Collection's rules"),
  });
  // Owner resuming re-pins dataset_target_json to rev 3 atomically and preserves the exact same webhook URL.
  expect((await f.patch(webhook.webhookId, { paused: false })).status).toBe(200);
  const pinnedAfterResume = JSON.parse(
    String(
      f.storage.db
        .prepare("SELECT dataset_target_json FROM sync_relay_incoming_webhooks WHERE webhook_id=?")
        .get(webhook.webhookId)!.dataset_target_json,
    ),
  ) as { revision: number; revisionSha256: string };
  expect(pinnedAfterResume).toMatchObject({
    revision: 3,
    revisionSha256: rev3.revisionSha256,
  });
  expect((await f.post(token, JSON.stringify({ name: "After resume" }))).status).toBe(202);
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  expect(await f.names()).toEqual(["After column", "After resume"]);

  // A subsequent harmless Admin display rename (rev 3 -> rev 4, same schema & operations) stays active because target was re-pinned to rev 3.
  const rev4Def = definitionFor("webhook", "Orders/revision-4", "Renamed by admin");
  rev4Def.tables[0]!.fields.push({
    fieldId: id(9),
    name: "Note",
    sqlColumn: "note",
    type: "text",
    required: false,
    unique: false,
  });
  const rev4 = describeDatasetRevision({
    definition: rev4Def,
    revision: 4,
    schemaSql: evolvedSchema,
    operationSource: rev3Source,
  });
  const preview4 = await f.host.prepareMigration(owner, {
    workspaceId: "w",
    revision: rev4,
    schemaSql: evolvedSchema,
    operationSource: rev3Source,
    expected: f.host.approvedArtifacts(owner, scope).cursor,
    migrationSql: "SELECT 1;",
  });
  await f.host.approveMigration(owner, {
    ...scope,
    candidateId: preview4.candidateId,
    checkpointSha256: preview4.checkpointSha256,
  });
  recordDatasetApprover(f.storage.db, scope, rev4.revisionSha256, {
    userId: "admin-1",
    role: "admin",
    approvedAtMs: Date.now(),
  });
  expect((await f.post(token, JSON.stringify({ name: "After admin rename" }))).status).toBe(202);
  expect(await f.drain()).toEqual({ settled: 1, progressed: true });
  expect(await f.names()).toEqual(["After admin rename", "After column", "After resume"]);
});
