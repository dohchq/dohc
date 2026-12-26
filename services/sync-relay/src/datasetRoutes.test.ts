import {
  parseAppExternalDeclaration,
  sortAppExternalOperations,
} from "@dohc/security-contract/app-external";
import type { SafeOutboundRequest } from "@dohc/service-http";
import { sealWorkspaceSecret, workspaceSecretKeyring } from "./workspaceSecretCrypto";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { createAppAuth } from "@dohc/workspace-auth/appAuth";
import { DEV_POSTGRES_URL } from "@dohc/workspace-auth/devPostgres";
import { postgresAvailable } from "../../../packages/workspace-auth/src/postgres.test-helper";
import type { EmailMessage } from "@dohc/workspace-auth/smtp";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { type DatasetDefinition } from "@dohc/security-contract/dataset";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { type AppPublicationLimits } from "@dohc/security-contract/app-publication";
import {
  fixture,
  limits,
  pushFile,
  definition,
  id,
  schemaSql,
  operationSource,
  revision,
} from "./datasetTestFixture";
import { createSyncRelayHandler } from "./server";
import { streamsRequestBody } from "./relayRoutes";
import { hashLinkBearer } from "./linkSecurity";
import { createDatasetJournal } from "@dohc/app-backend-runtime/journal";
import { encodeRecoveryManifest } from "@dohc/app-backend-runtime/recovery";
import {
  checkAttachRules,
  checkStagingRules,
} from "../../../packages/app-backend-runtime/src/dataset-staging.test-helper";
import type { AppRuntimeLauncher } from "@dohc/app-backend-runtime";

import { serveFetchHandler } from "@dohc/service-http";
import { guardRelayResponses } from "./relayResponseStanding";
import { hasRelayWriteObservers } from "./relayWriteChanges";
import { readPublicationFeed, readPublicationFeedFile } from "./storage/publicationFeed";
import {
  APP_BACKEND_PROFILE_HEADER,
  APP_OPERATION_HEADER,
} from "@dohc/security-contract/app-backend";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("treats a dataset JSON read that reaches its deadline as temporarily busy", async () => {
  const f = await httpFixture();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const elapsed = AbortSignal.abort(new DOMException("Timed out", "TimeoutError"));
  const clock = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms) => (ms === 30_000 ? elapsed : timeout(ms)));
  try {
    for (const request of [
      () => f.invoke(),
      () => f.http(`${f.path}/replica/page`, {}),
      () => f.http(`${f.path}/replica/blob`, {}),
    ]) {
      const result = await request();
      expect(result.status).toBe(503);
      expect(await result.json()).toMatchObject({ code: "server_busy" });
    }
  } finally {
    clock.mockRestore();
  }
});

it("logs unexpected Collection copy failures and reports an internal error", async () => {
  const f = await httpFixture();
  const capture = vi.spyOn(f.host, "replicaCapture").mockImplementationOnce(() => {
    throw new Error("copy test failure");
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = await f.http(`${f.path}/replica/capture`);
    expect(result.status).toBe(500);
    expect(await result.json()).toMatchObject({ code: "internal_error" });
    expect(log).toHaveBeenCalledWith("[sync-relay] unhandled error", expect.any(String));
  } finally {
    log.mockRestore();
    capture.mockRestore();
  }
});

it("distinguishes malformed Collection copy inputs from a changed copy", async () => {
  const f = await httpFixture();
  expect((await f.activate()).status).toBe(200);
  const path = `${f.path}/replica`;
  const { head, checkpoint } = await (await f.http(`${path}/capture`)).json();
  const page = (after: unknown) => f.http(`${path}/page`, { through: head, after, limit: 1 });
  const blob = (record: unknown) => f.http(`${path}/blob`, { record, offset: 0, length: 1 });
  const stale = { ...head, digest: "0".repeat(64) };
  expect((await page(stale)).status).toBe(409);
  expect((await page(null)).status).toBe(400);
  expect((await blob(null)).status).toBe(400);
  expect((await blob({ cursor: stale })).status).toBe(400);
  expect((await blob({ ...checkpoint, definitionJson: "{" })).status).toBe(400);
  expect((await page(head)).status).toBe(200);
});

it("reports a conflict when exporting a Collection before it is set up", async () => {
  const f = await httpFixture();
  expect((await f.http(`${f.path}/export`)).status).toBe(409);
  expect((await f.activate()).status).toBe(200);
  const ready = await f.http(`${f.path}/export`);
  expect(ready.status).toBe(200);
  await ready.body!.cancel();
});

it("transfers a recovery archive over 21 MiB through the production HTTP adapter", async () => {
  const source = await httpFixture(),
    target = await httpFixture();
  expect((await source.activate()).status).toBe(200);
  const owner = { kind: "named" as const, workspaceId: "w", userId: "owner" };
  const scope = { workspaceId: "w", datasetId: id(1) };
  for (let index = 0; index < 6; index++) {
    const bytes = Buffer.alloc(4 * 1024 * 1024, 0x61 + index);
    bytes.write("%PDF-");
    const uploaded = await source.host
      .ownerUpload(owner, {
        ...scope,
        revision: 1,
        revisionSha256: revision.revisionSha256,
        idempotencyKey: `large-file-${index}`,
        name: "receipt.pdf",
        contentType: "application/pdf",
        byteLength: bytes.byteLength,
      })
      .write([bytes]);
    await source.host.invoke(owner, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: id(5),
      input: { name: `Large ${index}`, fileId: uploaded.file.fileId },
      idempotencyKey: `large-record-${index}`,
    });
  }
  const journal = createDatasetJournal({
    db: source.storage.db,
    transaction: (run) => source.storage.tx(run),
  });
  const cursor = journal.head(scope, () => {}).cursor;
  journal.fence({ expected: cursor, authorize() {} });
  const archive = await source.host.exportRecovery(owner, scope);
  const server = serveFetchHandler({
    handler: guardRelayResponses(target.storage, target.handler),
    maxBodyBytes: () => 21 * 1024 * 1024,
    streamBody: streamsRequestBody,
    oversized: () => new Response(null, { status: 413 }),
    failure: () => new Response(null, { status: 500 }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing server address");
    const iterator = archive.stream()[Symbol.asyncIterator]();
    let transferred = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await iterator.next();
        if (next.done) controller.close();
        else {
          transferred += next.value.byteLength;
          controller.enqueue(next.value);
        }
      },
      async cancel() {
        await iterator.return?.(undefined);
      },
    });
    const manifestSha256 = createHash("sha256")
      .update(
        encodeRecoveryManifest(archive.manifest, {
          maxTotalBytes: source.storage.options.workspaceQuotaBytes,
        }),
      )
      .digest("hex");
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      duplex: "half",
      body,
      headers: {
        authorization: "Bearer owner",
        "content-type": "application/octet-stream",
        "x-dohc-dataset-manifest-sha256": manifestSha256,
        "x-dohc-dataset-source-cursor": JSON.stringify(cursor),
      },
    };
    const response = await fetch(
      `http://127.0.0.1:${address.port}/sync/w/datasets/${id(1)}/imports/large-transfer`,
      init,
    );
    expect(transferred).toBeGreaterThan(21 * 1024 * 1024);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      sourceCursor: cursor,
      targetCursor: { revision: cursor.revision + 1 },
    });
    expect(await (await target.invoke()).json()).toMatchObject({
      result: expect.arrayContaining([
        expect.objectContaining({ name: "Large 0", receipt: expect.any(String) }),
      ]),
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await archive.dispose();
  }
}, 60_000);
it("serves a bulk result and journal blob only for an approved owner operation", async () => {
  const f = await httpFixture();
  const operationSource = `globalThis.operations = { read(ctx, input) { ctx.db.execute('INSERT INTO requests(id,name) VALUES(?,?)',[ctx.requestId,'Bulk']); return input.value.repeat(6); } };`;
  const revision = describeDatasetRevision({
    definition: {
      ...definition,
      operations: definition.operations.map((op) =>
        op.name === "read"
          ? { ...op, kind: "action", readOnly: false, access: "owner", profile: "bulk" }
          : op,
      ),
    },
    revision: 1,
    schemaSql,
    operationSource,
  });
  expect(
    (await f.http(`${f.path}/activate`, { revision, schemaSql, operationSource })).status,
  ).toBe(200);
  const body = {
    revision: 1,
    revisionSha256: revision.revisionSha256,
    operationId: id(6),
    input: { value: "x".repeat(400_000) },
    idempotencyKey: "bulk",
  };
  const { head: after } = await (await f.http(`${f.path}/replica/capture`)).json();
  const success = await f.http(`${f.path}/invoke`, body);
  expect(success.status).toBe(200);
  expect(success.headers.get(APP_BACKEND_PROFILE_HEADER)).toBe("bulk");
  expect(await success.json()).toEqual({
    result: "x".repeat(2_400_000),
    revision: 1,
    replayed: false,
  });
  const standard = await f.http(`${f.path}/invoke`, { ...body, operationId: id(5) });
  expect(standard.status).toBe(413);
  expect(await standard.json()).toMatchObject({
    error: expect.stringMatching(/131072 bytes.*400\d+ bytes/),
  });
  const helper = await f.http(`${f.path}/invoke`, body, { authorization: "Bearer helper" });
  expect([404, 413]).toContain(helper.status);
  expect(helper.headers.get(APP_BACKEND_PROFILE_HEADER)).toBeNull();
  const { head: through } = await (await f.http(`${f.path}/replica/capture`)).json();
  const page = await f.http(`${f.path}/replica/page`, { through, after, limit: 32 });
  expect(page.status).toBe(200);
  const {
    records: [record],
  } = await page.json();
  const blob = await f.http(`${f.path}/replica/blob`, {
    record,
    offset: 0,
    length: record.byteLength,
  });
  expect(blob.status).toBe(200);
  expect((await blob.arrayBuffer()).byteLength).toBe(record.byteLength);
});

async function httpFixture(
  maxParticipantsPerGrant?: number,
  publications = true,
  hostLimits: AppPublicationLimits = limits,
  appDefinition = definition,
  handlerOptions: Partial<Parameters<typeof createSyncRelayHandler>[0]> = {},
  runtime?: { launch: AppRuntimeLauncher },
  artifacts = { schemaSql, operationSource },
) {
  const revision = describeDatasetRevision({
    definition: appDefinition,
    revision: 1,
    ...artifacts,
  });
  const f = fixture(),
    directory = await mkdtemp(join(tmpdir(), "relay-dataset-routes-"));
  pushFile(f.storage, "dataset-file", null, {
    path: "data/dataset.json",
    text: JSON.stringify({ datasetId: id(1) }),
  });
  let now = 10;
  const host = await f.storage.createDatasetHost({
    publicEditRelease: undefined,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits: hostLimits,
    maxParticipantsPerGrant,
    nowMs: () => now,
    runtime,
    onShutdownError(error) {
      throw error;
    },
  });
  cleanups.push(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  });
  const linkKey = "dataset-http-test-key",
    token = "T".repeat(43);
  f.storage.mintLinkSession({
    session: {
      sessionId: "dataset-http",
      capabilityHash: hashLinkBearer(token, linkKey),
      grantId: "g",
      generation: 1,
      mintedAtMs: 2,
      expiresAtMs: 1000,
    },
  });
  const handler = createSyncRelayHandler({
    storage: f.storage,
    datasetHost: host,
    ...(publications ? { appPublicationLimits: hostLimits } : {}),
    linkKey,
    nowMs: () => 10,
    resolveActor(request, workspaceId) {
      const credential = request.headers.get("authorization");
      if (
        credential !== "Bearer owner" &&
        credential !== "Bearer helper" &&
        credential !== "Bearer stranger"
      )
        throw new UnauthorizedError();
      return { workspaceId, userId: credential.slice(7) };
    },
    ...handlerOptions,
  });
  const http = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    handler(
      new Request(`https://relay/sync/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer owner", "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const publicHeaders = {
    authorization: `LinkCapability ${token}`,
    "x-dohc-link-profile-secret": "P".repeat(43),
  };
  const path = `w/datasets/${id(1)}`;
  const activate = () =>
    http(`${path}/activate`, { revision, ...artifacts, capacityBytes: 1024 * 1024 });
  const invoke = (operationId = id(6), headers = {}) =>
    http(
      `${path}/invoke`,
      {
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationId,
        input: {},
        idempotencyKey: "read",
      },
      headers,
    );
  function publish(sourceRevision?: string, signIn = false) {
    const previous = f.storage.readAppPublication({
      workspaceId: "w",
      publicationId: f.publicationId,
      ownerUserId: "owner",
      limits,
    });
    const capability = resolveAppDatasetCapability(
      {
        kind: "dataset",
        datasetId: id(1),
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationIds: [id(5), id(6), id(8)],
      },
      revision,
    );
    const candidate = {
      ...previous.candidate,
      // Another source is another app, not a newer version of this one.
      ...(sourceRevision ? { sourceRevision, appRoot: `${previous.candidate.appRoot}/other` } : {}),
      files: previous.candidate.files.filter((file) => file.path === "bundle.js"),
      capabilities: [capability],
      ...(signIn ? { signIn: true as const } : {}),
    };
    const digest = (domain: string, value: unknown) =>
      createHash("sha256")
        .update(JSON.stringify([domain, value]))
        .digest("hex");
    candidate.bundleDigest = digest("dohc-app-bundle-v1", candidate.files);
    candidate.buildDigest = digest("dohc-app-build-v1", {
      sourceDigest: candidate.sourceDigest,
      dependencyLockDigest: candidate.dependencyLockDigest,
      compiler: candidate.compilerIdentity,
      bundleDigest: candidate.bundleDigest,
    });
    return f.storage.publishAppPublication({
      workspaceId: "w",
      ownerUserId: "owner",
      shareId: "s",
      grantId: "g",
      generation: 1,
      candidate,
      blobs: [],
      limits,
      nowMs: 10,
    }).publicationId;
  }
  return {
    ...f,
    host,
    handler,
    http,
    path,
    activate,
    invoke,
    publish,
    publicHeaders,
    /** Stored blob paths, excluding partial writes. */
    async blobs() {
      const root = join(directory, "blobs");
      const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
      return entries
        .filter((entry) => entry.isFile() && !entry.name.endsWith(".part"))
        .map((entry) => join(entry.parentPath, entry.name));
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

it("exposes bounded owner history and denies helpers, strangers, and malformed cursors", async () => {
  const f = await httpFixture();
  await f.activate();
  const result = await f.http(`${f.path}/invoke`, {
    revision: 1,
    revisionSha256: revision.revisionSha256,
    operationId: id(5),
    input: { name: "Private name" },
    idempotencyKey: "private-retry",
  });
  expect(result.status).toBe(200);
  const response = await f.http(`${f.path}/history?limit=1`);
  expect(response.status).toBe(200);
  const page = await response.json();
  expect(page.entries).toHaveLength(1);
  expect(page.entries[0].operation).toBe("submit");
  expect(JSON.stringify(page)).not.toMatch(/private-retry|Private name|idempotencyKey|resultJson/);
  expect(
    (await f.http(`${f.path}/history`, undefined, { authorization: "Bearer helper" })).status,
  ).toBe(404);
  expect(
    (await f.http(`${f.path}/history`, undefined, { authorization: "Bearer stranger" })).status,
  ).toBe(404);
  expect((await f.http(`${f.path}/history?beforeRevision=0`)).status).toBe(400);
  expect((await f.http(`${f.path}/history?limit=101`)).status).toBe(400);
  expect((await f.http(`${f.path}/history?after=x`)).status).toBe(400);
});

it("takes the owner's agent on a change it makes, and refuses an agent for anyone else", async () => {
  const f = await httpFixture();
  await f.activate();
  const change = (key: string, agent: unknown) => ({
    revision: 1,
    revisionSha256: revision.revisionSha256,
    operationId: id(5),
    input: { name: "By an agent" },
    idempotencyKey: key,
    agent,
  });
  expect(
    (await f.http(`${f.path}/invoke`, change("agent", { depth: 1, agentId: "a" }))).status,
  ).toBe(200);
  for (const agent of [{ depth: -1 }, { depth: 1.5 }, { depth: 1, extra: true }, "a"])
    expect((await f.http(`${f.path}/invoke`, change("bad", agent))).status).toBe(400);
  expect(
    (
      await f.http(`${f.path}/invoke`, change("helper", { depth: 1 }), {
        authorization: "Bearer helper",
      })
    ).status,
  ).toBe(404);
});

it("runs an action that needs a yes only when the owner's dohc sends one", async () => {
  let clientKind: "desktop" | "browser" = "desktop";
  const operations = definition.operations.map((operation) =>
    operation.operationId === id(5)
      ? {
          ...operation,
          kind: "action" as const,
          access: "owner" as const,
          needsApproval: true as const,
        }
      : operation,
  );
  const rules = { ...definition, operations };
  const f = await httpFixture(undefined, false, limits, rules, {
    resolveAccountSession: async () => ({
      ...{ userId: "owner", sessionId: "session", expiresAtMs: Number.MAX_SAFE_INTEGER },
      clientKind,
    }),
  });
  await f.activate();
  const { revisionSha256 } = describeDatasetRevision({
    ...{ definition: rules, revision: 1, schemaSql, operationSource },
  });
  const send = async (more: object = {}, headers = {}) => {
    const response = await f.http(
      `${f.path}/invoke`,
      {
        ...{ revision: 1, revisionSha256, operationId: id(5), input: { name: "Ada" } },
        ...{ idempotencyKey: "once", ...more },
      },
      headers,
    );
    return [response.status, JSON.stringify(await response.json())] as const;
  };
  expect((await send())[1]).toContain("needs_approval");
  expect((await send({ approved: false }))[0]).toBe(400);
  expect((await send({ approved: true }, { authorization: "Bearer helper" }))[0]).toBe(404);
  clientKind = "browser";
  expect((await send({ approved: true }))[1]).toContain("Approve this action in dohc.");
  expect((await (await f.http(`${f.path}/history`)).json()).entries).toEqual([]);
  clientKind = "desktop";
  expect((await send({ approved: true }))[0]).toBe(200);
});

it("runs a shared app's outside calls on the server with the secret its owner approved", async () => {
  const sent: SafeOutboundRequest[] = [];
  let clientKind: "browser" | "desktop" = "browser";
  const f = await httpFixture(undefined, true, limits, definition, {
    resolveAccountSession: async (request) => ({
      userId: request.headers.get("authorization")!.slice(7),
      sessionId: "session",
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      clientKind,
    }),
    appExternalTransport: {
      resolve: async (rawUrl) => {
        const url = new URL(rawUrl);
        return {
          href: url.href,
          url,
          canonicalHost: url.hostname,
          address: "93.184.216.34",
          family: 4,
        };
      },
      read: async (request) => {
        sent.push(request);
        return {
          status: 200,
          contentType: "application/json",
          contentEncoding: null,
          body: Buffer.from('{"events":3}'),
        };
      },
    },
  });
  const keyring = workspaceSecretKeyring({ linkKey: "dataset-http-test-key" })!;
  const saveSecret = (value: string, mode: "create" | "replace", nowMs: number) =>
    f.storage.upsertWorkspaceSecret({
      workspaceId: "w",
      ownerUserId: "owner",
      name: "POSTHOG_KEY",
      mode,
      usage: "http-header",
      allowedHosts: ["us.posthog.com"],
      keyId: keyring.activeId,
      seal: (generation) =>
        sealWorkspaceSecret({
          keyring,
          keyId: keyring.activeId,
          workspaceId: "w",
          ownerUserId: "owner",
          name: "POSTHOG_KEY",
          usage: "http-header",
          allowedHosts: ["us.posthog.com"],
          generation,
          plaintext: value,
        }),
      nowMs,
    });
  const external = sortAppExternalOperations(
    parseAppExternalDeclaration({
      count: {
        method: "GET",
        url: "https://us.posthog.com/api/events/",
        secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
        access: "viewers",
      },
      erase: {
        method: "POST",
        url: "https://us.posthog.com/api/erase/",
        secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
      },
    }),
  );
  const { candidate: previous } = f.storage.readAppPublication({
    workspaceId: "w",
    publicationId: f.publicationId,
    ownerUserId: "owner",
    limits,
  });
  const share = () =>
    f.http("w/app-publications", {
      shareId: "s",
      grantId: "g",
      expectedGrantGeneration: 1,
      expectedCurrentPublicationId: f.publicationId,
      candidate: { ...previous, sourceRevision: "e".repeat(64), capabilities: [], external },
    });
  // Only the desktop app shares it, and sharing names a secret the server must hold.
  expect(await (await share()).json()).toMatchObject({
    error:
      "This app calls outside services with a workspace secret. Publish it in the dohc window: open the app’s widget menu and choose Publish app.",
  });
  clientKind = "desktop";
  expect(await (await share()).json()).toMatchObject({ error: /Add secret POSTHOG_KEY/ });
  expect(saveSecret("phx_first", "create", 10).ok).toBe(true);
  const { publicationId } = (await (await share()).json()) as { publicationId: string };
  const call = (operation: string, headers: Record<string, string>, authorityRevision = 1) =>
    f.http(
      headers.authorization?.startsWith("Bearer")
        ? `w/app-publications/${publicationId}/backend/external`
        : `link/app-publications/${publicationId}/backend/external`,
      { authorityRevision, operation, input: {} },
      headers,
    );
  const owner = { authorization: "Bearer owner" };
  // Anyone with the link runs a call open to viewers, with the secret added on the server.
  const viewed = await call("count", f.publicHeaders);
  expect(viewed.status).toBe(200);
  expect(await viewed.json()).toEqual({ status: 200, data: { events: 3 } });
  expect(sent[0]).toMatchObject({
    method: "GET",
    headers: { Authorization: "Bearer phx_first" },
  });
  expect(sent[0]!.destination.url.href).toBe("https://us.posthog.com/api/events/");
  // A call kept for its owner runs only for the owner, and a stale app runs nothing.
  const kept = await call("erase", f.publicHeaders);
  expect(kept.status).toBe(409);
  expect(await kept.json()).toMatchObject({ code: "external_not_approved" });
  expect((await call("erase", owner)).status).toBe(200);
  expect(await (await call("count", f.publicHeaders, 2)).json()).toMatchObject({
    code: "external_input",
  });
  // A new value for the same secret keeps working; a secret made again under its name waits for the owner.
  expect(saveSecret("phx_second", "replace", 20).ok).toBe(true);
  expect((await call("count", f.publicHeaders)).status).toBe(200);
  expect(sent.at(-1)!.headers).toMatchObject({ Authorization: "Bearer phx_second" });
  f.storage.deleteWorkspaceSecret("w", "owner", "POSTHOG_KEY");
  expect(saveSecret("phx_other", "create", 30).ok).toBe(true);
  const visitor = await (await call("count", f.publicHeaders)).json();
  expect(visitor).toEqual({
    code: "external_unavailable",
    message: "This app's outside service isn't available right now.",
  });
  expect((await (await call("count", owner)).json()).message).toMatch(/replaced after you shared/);
  expect(sent).toHaveLength(3);
  const lifecycle = (action: string, expectedAuthorityRevision: number) =>
    f.http(`w/app-publications/${publicationId}/${action}`, { expectedAuthorityRevision });
  expect((await lifecycle("withdraw", 1)).status).toBe(200);
  clientKind = "browser";
  expect(await (await lifecycle("reactivate", 2)).json()).toMatchObject({
    error:
      "This app calls outside services with a workspace secret. Publish it in the dohc window: open the app’s widget menu and choose Publish app.",
  });
  clientKind = "desktop";
  expect((await lifecycle("reactivate", 2)).status).toBe(200);
  expect((await call("count", f.publicHeaders, 3)).status).toBe(200);
});

it("runs the outside calls of an app approved on the owner's computer, for the owner alone, until it is withdrawn", async () => {
  const sent: SafeOutboundRequest[] = [];
  let clientKind: "browser" | "desktop" = "browser";
  const f = await httpFixture(undefined, false, limits, definition, {
    resolveAccountSession: async (request) => ({
      userId: request.headers.get("authorization")!.slice(7),
      sessionId: "session",
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      clientKind,
    }),
    appExternalTransport: {
      resolve: async (rawUrl) => {
        const url = new URL(rawUrl);
        return {
          href: url.href,
          url,
          canonicalHost: url.hostname,
          address: "93.184.216.34",
          family: 4,
        };
      },
      read: async (request) => {
        sent.push(request);
        return {
          status: 200,
          contentType: "application/json",
          contentEncoding: null,
          body: Buffer.from('{"events":3}'),
        };
      },
    },
  });
  const keyring = workspaceSecretKeyring({ linkKey: "dataset-http-test-key" })!;
  const secret = {
    workspaceId: "w",
    ownerUserId: "owner",
    name: "POSTHOG_KEY",
    usage: "http-header" as const,
    allowedHosts: ["us.posthog.com"],
  };
  f.storage.upsertWorkspaceSecret({
    ...secret,
    mode: "create",
    keyId: keyring.activeId,
    seal: (generation) =>
      sealWorkspaceSecret({
        ...secret,
        keyring,
        keyId: keyring.activeId,
        generation,
        plaintext: "phx_local",
      }),
    nowMs: 10,
  });
  const { candidate: published } = f.storage.readAppPublication({
    workspaceId: "w",
    publicationId: f.publicationId,
    ownerUserId: "owner",
    limits,
  });
  const candidate = {
    ...published,
    capabilities: [],
    external: parseAppExternalDeclaration({
      events: {
        method: "GET",
        url: "https://us.posthog.com/api/events/",
        secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
      },
    }),
  };
  expect(await (await f.http("w/local-apps", { localApp: candidate })).json()).toMatchObject({
    error:
      "This app calls outside services with a workspace secret. Approve it in the dohc window: open the app and choose App access.",
  });
  clientKind = "desktop";
  const approved = await f.http("w/local-apps", { localApp: candidate });
  expect(approved.status).toBe(200);
  const { publicationId, authorityRevision } = (await approved.json()) as {
    publicationId: string;
    authorityRevision: number;
  };
  const call = (as: string) =>
    f.http(
      `w/app-publications/${publicationId}/backend/external`,
      { authorityRevision, operation: "events", input: {} },
      { authorization: `Bearer ${as}` },
    );
  expect(await (await call("owner")).json()).toEqual({ status: 200, data: { events: 3 } });
  expect(sent[0]!.headers).toMatchObject({ Authorization: "Bearer phx_local" });
  for (const as of ["helper", "stranger"]) expect((await call(as)).status).toBe(404);
  expect((await f.http("w/local-apps", { publicationId, enabled: false })).status).toBe(200);
  expect((await call("owner")).status).toBe(404);
  expect(sent).toHaveLength(1);
});

it("runs an app on the owner's computer as that app, within its approval, for the owner alone", async () => {
  const f = await httpFixture();
  await f.activate();
  const { candidate: published } = f.storage.readAppPublication({
    workspaceId: "w",
    publicationId: f.publicationId,
    ownerUserId: "owner",
    limits,
  });
  const capability = resolveAppDatasetCapability(
    {
      kind: "dataset",
      datasetId: id(1),
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationIds: [id(5), id(6)],
    },
    revision,
  );
  const candidate = { ...published, capabilities: [capability] };
  const appId = createHash("sha256")
    .update(JSON.stringify(["dohc-local-dataset-app-v1", "w", candidate]))
    .digest("hex");
  const register = (as = "owner") =>
    f.http(`${f.path}/binding`, { localApp: candidate }, { authorization: `Bearer ${as}` });
  const call = (operation: string, as = "owner", authorityRevision = 1) =>
    f.http(
      `w/app-publications/${appId}/backend/invoke`,
      { authorityRevision, operation, input: { name: "Local" }, idempotencyKey: operation },
      { authorization: `Bearer ${as}` },
    );
  // Not yet approved on the server.
  expect((await call("submit")).status).toBe(404);
  for (const as of ["helper", "stranger"]) expect((await register(as)).status).toBe(404);
  const registered = await register();
  expect(registered.status).toBe(200);
  expect(await registered.json()).toEqual({ publicationId: appId, authorityRevision: 1 });
  expect(await (await call("submit")).json()).toMatchObject({ result: { accepted: true } });
  // The server says a read is one even when the app didn't.
  expect((await call("read")).headers.get(APP_OPERATION_HEADER)).toBe("read");
  // The owner's computer names the agent driving it; a published app can't.
  const byAgent = (path: string) =>
    f.http(path, {
      authorityRevision: 1,
      operation: "submit",
      input: { name: "Agent" },
      idempotencyKey: "agent",
      agent: { depth: 1 },
    });
  expect((await byAgent(`w/app-publications/${appId}/backend/invoke`)).status).toBe(200);
  expect((await byAgent(`w/app-publications/${f.publish()}/backend/invoke`)).status).toBe(400);
  // Outside its approval, at a stale approval, or for anyone else, the app reaches nothing.
  expect((await call("receipt")).status).toBe(404);
  expect((await call("submit", "owner", 2)).status).toBe(404);
  for (const as of ["helper", "stranger"]) expect((await call("read", as)).status).toBe(404);
  // Approving the same app again, as another of the owner's computers does, keeps its approval current.
  expect(await (await register()).json()).toEqual({ publicationId: appId, authorityRevision: 1 });
  expect((await call("read")).status).toBe(200);
  // Another Collection's approval is refused.
  expect(
    (
      await f.http(`${f.path}/binding`, {
        localApp: { ...candidate, capabilities: [{ ...capability, datasetId: id(9) }] },
      })
    ).status,
  ).toBe(400);
  expect((await f.http(`${f.path}/binding`, { publicationId: appId, enabled: false })).status).toBe(
    200,
  );
  expect((await call("read")).status).toBe(404);
  // Approved again after its withdrawal, it runs again.
  const again = (await (await register()).json()) as { authorityRevision: number };
  expect((await call("read", "owner", again.authorityRevision)).status).toBe(200);
  // A change sent under the approval it withdrew does not run under the new one.
  expect((await call("read", "owner", 1)).status).toBe(404);
});

it("saves many records in one owner request over a single save's size, and takes none from anyone else", async () => {
  const f = await httpFixture();
  await f.activate();
  const rows = Array.from({ length: 40 }, (_, index) => ({
    input: { name: `${index} ${"x".repeat(5_000)}` },
    idempotencyKey: `row-${index}`,
  }));
  const batch = {
    revision: 1,
    revisionSha256: revision.revisionSha256,
    operationId: id(5),
    rows,
  };
  const saved = await f.http(`${f.path}/invoke-many`, {
    ...batch,
    agent: { depth: 1, agentId: "a" },
  });
  expect(saved.status).toBe(200);
  expect((await saved.json()).rows).toEqual(
    rows.map((_, index) => ({
      kind: "saved",
      result: { accepted: true },
      revision: index + 1,
      replayed: false,
    })),
  );
  const again = await (await f.http(`${f.path}/invoke-many`, batch)).json();
  expect(again.rows.every((row: { replayed: boolean }) => row.replayed)).toBe(true);
  for (const bad of [
    { ...batch, rows: "all" },
    { ...batch, rows: [] },
    { ...batch, rows: [{ ...rows[0], caller: { kind: "owner" } }] },
    { ...batch, rows: [rows[0], rows[0]] },
  ])
    expect((await f.http(`${f.path}/invoke-many`, bad)).status).toBe(400);
  const fresh = { ...batch, rows: [{ input: { name: "New" }, idempotencyKey: "new" }] };
  expect(
    (await f.http(`${f.path}/invoke-many`, fresh, { authorization: "Bearer helper" })).status,
  ).toBe(404);
  const { head } = await (await f.http(`${f.path}/replica/capture`)).json();
  expect(head.revision).toBe(rows.length);
});

it("returns the journal after the owner's kept copy with a change, and to no one else", async () => {
  const f = await httpFixture();
  await f.activate();
  const { head: after } = await (await f.http(`${f.path}/replica/capture`)).json();
  const change = {
    revision: 1,
    revisionSha256: revision.revisionSha256,
    operationId: id(5),
    input: { name: "Friend" },
    idempotencyKey: "journal-change",
  };
  const copyAt = (cursor: unknown) => ({ "x-dohc-copy-after": JSON.stringify(cursor) });
  const answer = await (await f.http(`${f.path}/invoke`, change, copyAt(after))).json();
  expect(answer).toMatchObject({
    result: { accepted: true },
    replayed: false,
    catchUp: { records: [{ kind: "event", cursor: { revision: after.revision + 1 } }] },
  });
  const [record] = answer.catchUp.records;
  expect(answer.catchUp.head).toEqual(record.cursor);
  const blob = await f.http(`${f.path}/replica/blob`, {
    record,
    offset: 0,
    length: record.byteLength,
  });
  expect(Buffer.from(answer.catchUp.changesets[0], "base64")).toEqual(
    Buffer.from(await blob.arrayBuffer()),
  );
  // A helper with a grant reads, but never the journal, which holds every change.
  f.storage.tx(() =>
    f.storage.db
      .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
    VALUES('journal-helper','s','user','helper',NULL,'view',1,'active',1,NULL,NULL)`)
      .run(),
  );
  await f.http(`${f.path}/grants`, {
    grantId: "journal-helper",
    grant: {
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationIds: [id(6)],
      discover: true,
    },
  });
  const helped = await f.http(
    `${f.path}/invoke`,
    { ...change, operationId: id(6), input: {}, idempotencyKey: "helper-read" },
    {
      authorization: "Bearer helper",
      "x-dohc-dataset-grant": "journal-helper",
      ...copyAt(after),
    },
  );
  expect(helped.status).toBe(200);
  expect(await helped.json()).not.toHaveProperty("catchUp");
  expect(
    (
      await f.http(
        `${f.path}/invoke`,
        { ...change, idempotencyKey: "other-collection" },
        copyAt({ ...after, datasetId: id(9) }),
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await f.http(
        `${f.path}/invoke`,
        { ...change, idempotencyKey: "not-json" },
        { "x-dohc-copy-after": "{" },
      )
    ).status,
  ).toBe(400);
});

it("creates and manages one dataset through authenticated routes and the public app broker", async () => {
  const f = await httpFixture();
  expect((await f.activate()).status).toBe(200);
  expect((await (await f.http("w/datasets")).json()).datasets[0].name).toBe("Requests");
  expect((await f.http(f.path)).status).toBe(200);
  const publicationId = f.publish(),
    publicPath = `link/app-publications/${publicationId}/backend/invoke`;
  const listing = await (await f.http("w/app-publications")).json();
  const listed = listing.publications.find(
    (row: { publicationId: string }) => row.publicationId === publicationId,
  );
  expect(listed).toMatchObject({
    datasetCapabilities: [
      { kind: "dataset", datasetId: id(1), operationIds: [id(5), id(6), id(8)] },
    ],
    collectionCapability: null,
  });
  expect(JSON.stringify(listed)).not.toContain(operationSource);
  const body = {
    authorityRevision: 1,
    operation: "submit",
    input: { name: "Friend" },
    idempotencyKey: "submission",
  };
  expect((await f.http(publicPath, body, f.publicHeaders)).status).toBe(404);
  expect((await f.http(`${f.path}/binding`, { publicationId, enabled: true })).status).toBe(200);
  const first = await f.http(publicPath, body, f.publicHeaders);
  expect(first.status).toBe(200);
  // From the approved operation, so the app's widget knows this change was its own.
  expect(first.headers.get(APP_OPERATION_HEADER)).toBe("write");
  expect(await first.json()).toMatchObject({ result: { accepted: true }, revision: 1 });
  expect(await (await f.http(publicPath, body, f.publicHeaders)).json()).toMatchObject({
    replayed: true,
    revision: 1,
  });
  expect(await (await f.invoke()).json()).toMatchObject({ result: [{ name: "Friend" }] });
  expect((await f.http(publicPath, { ...body, operation: "read" }, f.publicHeaders)).status).toBe(
    404,
  );
  const refusal = await f.http(
    publicPath,
    { ...body, input: {}, idempotencyKey: "missing" },
    f.publicHeaders,
  );
  expect(refusal.status).toBe(409);
  expect(await refusal.json()).toEqual({ code: "missing_name", message: "A name is required." });
  expect((await f.http(`${f.path}/binding`, { publicationId, enabled: false })).status).toBe(200);
  expect((await f.http(publicPath, body, f.publicHeaders)).status).toBe(404);
});

it("shows a Collection's trace, with a link app's refusal, to its owner alone and without its values", async () => {
  const f = await httpFixture();
  await f.activate();
  const publicationId = f.publish(),
    publicPath = `link/app-publications/${publicationId}/backend/invoke`;
  await f.http(`${f.path}/binding`, { publicationId, enabled: true });
  const body = { authorityRevision: 1, operation: "submit", idempotencyKey: "submission" };
  expect(
    (await f.http(publicPath, { ...body, input: { name: "Friend" } }, f.publicHeaders)).status,
  ).toBe(200);
  expect(
    (await f.http(publicPath, { ...body, input: {}, idempotencyKey: "missing" }, f.publicHeaders))
      .status,
  ).toBe(409);
  const thrown = await f.http(
    publicPath,
    { ...body, input: { name: "boom" }, idempotencyKey: "boom" },
    f.publicHeaders,
  );
  // A link visitor gets the relay's plain failure, never what the operation threw.
  expect(thrown.status).toBe(503);
  expect(await thrown.text()).not.toMatch(/TypeError|x is undefined/);
  const response = await f.http(`${f.path}/trace?limit=3`);
  expect(response.status).toBe(200);
  const trace = await response.json();
  expect(trace).toMatchObject({
    limit: 3,
    entries: [
      { operation: "submit", status: "error", diagnostic: "TypeError: x is undefined" },
      { operation: "submit", callerKind: "link", status: "refused", refusalCode: "missing_name" },
      { operation: "submit", callerKind: "link", status: "ok", refusalCode: null },
    ],
  });
  expect(trace.entries[1]).not.toHaveProperty("diagnostic");
  expect(JSON.stringify(trace)).not.toMatch(/Friend|submission/);
  f.storage.tx(() =>
    f.storage.db
      .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
    VALUES('owner-grant','s','user','owner',NULL,'view',1,'active',1,NULL,NULL)`)
      .run(),
  );
  for (const headers of <Record<string, string>[]>[
    { authorization: "Bearer helper" },
    { authorization: "Bearer stranger" },
    { "x-dohc-dataset-grant": "owner-grant" },
    f.publicHeaders,
  ])
    expect((await f.http(`${f.path}/trace`, undefined, headers)).status).toBe(404);
  for (const query of ["limit=0", "limit=201", "after=x", "limit=1&limit=2"])
    expect((await f.http(`${f.path}/trace?${query}`)).status).toBe(400);
  expect((await f.http(`${f.path}/trace`, {})).status).toBe(405);
});

it("archives and restores a dataset with its rows, app bindings, and retry receipts intact", async () => {
  const f = await httpFixture();
  await f.activate();
  const publicationId = f.publish(),
    secondPublicationId = f.publish("a".repeat(64));
  for (const app of [publicationId, secondPublicationId])
    expect((await f.http(`${f.path}/binding`, { publicationId: app, enabled: true })).status).toBe(
      200,
    );
  const publicPath = `link/app-publications/${publicationId}/backend/invoke`;
  const submission = {
    authorityRevision: 1,
    operation: "submit",
    input: { name: "Retained" },
    idempotencyKey: "retained-submission",
  };
  expect((await f.http(publicPath, submission, f.publicHeaders)).status).toBe(200);
  const page = await (await f.http(`${f.path}/lifecycle?limit=1`)).json();
  expect(page).toMatchObject({
    archived: false,
    generation: 0,
    apps: [{ appId: [publicationId, secondPublicationId].sort()[0] }],
  });
  expect(page.nextCursor).toBe(page.apps[0].appId);
  const next = await (await f.http(`${f.path}/lifecycle?limit=1&after=${page.nextCursor}`)).json();
  expect(next.apps.map((app: { appId: string }) => app.appId)).toEqual([
    [publicationId, secondPublicationId].sort()[1],
  ]);
  expect(next.nextCursor).toBeNull();

  const archived = await f.http(`${f.path}/archive`, {});
  expect(archived.status).toBe(200);
  expect(await archived.json()).toMatchObject({ archived: true, generation: 1 });
  const usage = f.storage.db
    .prepare("SELECT storage_bytes FROM sync_relay_dataset_usage")
    .get()!.storage_bytes;
  expect(await (await f.http(`${f.path}/archive`, {})).json()).toMatchObject({
    archived: true,
    generation: 1,
  });
  expect(
    f.storage.db.prepare("SELECT storage_bytes FROM sync_relay_dataset_usage").get()!.storage_bytes,
  ).toBe(usage);
  expect(await (await f.http("w/datasets")).json()).toEqual({ datasets: [], nextCursor: null });
  expect(await (await f.http("w/datasets?includeArchived=true")).json()).toMatchObject({
    datasets: [{ datasetId: id(1), archived: true }],
  });
  expect((await f.http(f.path)).status).toBe(409);
  expect(await (await f.http(`${f.path}?includeArchived=true`)).json()).toMatchObject({
    datasetId: id(1),
    archived: true,
    operations: [],
  });
  expect((await f.invoke()).status).toBe(409);
  expect(
    (await f.http(publicPath, { ...submission, idempotencyKey: "while-archived" }, f.publicHeaders))
      .status,
  ).toBe(409);

  expect(await (await f.http(`${f.path}/restore`, {})).json()).toEqual({
    archived: false,
    generation: 2,
  });
  expect(await (await f.http(`${f.path}/restore`, {})).json()).toEqual({
    archived: false,
    generation: 2,
  });
  expect(await (await f.http(publicPath, submission, f.publicHeaders)).json()).toMatchObject({
    replayed: true,
    revision: 1,
  });
  expect(await (await f.invoke()).json()).toMatchObject({ result: [{ name: "Retained" }] });
  expect(await (await f.http(`${f.path}/lifecycle`)).json()).toMatchObject({
    archived: false,
    generation: 2,
    apps: expect.arrayContaining([
      { appId: publicationId, binding: expect.any(Object) },
      { appId: secondPublicationId, binding: expect.any(Object) },
    ]),
  });
  f.storage.tx(() =>
    f.storage.db
      .prepare("DELETE FROM sync_relay_dataset_usage WHERE workspace_id='w' AND dataset_id=?")
      .run(id(1)),
  );
  expect(f.storage.db.prepare("SELECT count(*) AS n FROM dohc_dataset_lifecycle").get()!.n).toBe(0);
});

it("restricts lifecycle management and archived discovery to owners and rejects malformed requests", async () => {
  const f = await httpFixture();
  await f.activate();
  f.storage.tx(() =>
    f.storage.db
      .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
    VALUES('helper-grant','s','user','helper',NULL,'view',1,'active',1,NULL,NULL)`)
      .run(),
  );
  const helper = { authorization: "Bearer helper", "x-dohc-dataset-grant": "helper-grant" };
  expect(
    (
      await f.http(`${f.path}/grants`, {
        grantId: "helper-grant",
        grant: {
          revision: 1,
          revisionSha256: revision.revisionSha256,
          operationIds: [id(6)],
          discover: true,
        },
      })
    ).status,
  ).toBe(200);
  for (const headers of [helper, { authorization: "Bearer stranger" }]) {
    expect((await f.http(`${f.path}/lifecycle`, undefined, headers)).status).toBe(404);
    for (const action of ["archive", "restore"])
      expect((await f.http(`${f.path}/${action}`, {}, headers)).status).toBe(404);
    expect((await f.http("w/datasets?includeArchived=true", undefined, headers)).status).toBe(404);
    expect((await f.http(`${f.path}?includeArchived=true`, undefined, headers)).status).toBe(404);
  }
  for (const query of [
    "includeArchived=1",
    "includeArchived=",
    "includeArchived=TRUE",
    "includeArchived=true&includeArchived=false",
  ]) {
    expect((await f.http(`w/datasets?${query}`)).status).toBe(400);
    expect((await f.http(`${f.path}?${query}`)).status).toBe(400);
  }
  for (const suffix of [
    "?limit=1",
    "?after=x",
    "/lifecycle?includeArchived=true",
    "/lifecycle?limit=101",
    "/lifecycle?after=",
    "/lifecycle?limit=1&limit=2",
  ]) {
    expect((await f.http(`${f.path}${suffix}`)).status).toBe(400);
  }
  for (const action of ["archive", "restore"]) {
    expect((await f.http(`${f.path}/${action}`)).status).toBe(405);
    expect((await f.http(`${f.path}/${action}`, { userId: "owner" })).status).toBe(400);
    expect((await f.http(`${f.path}/${action}?includeArchived=true`, {})).status).toBe(400);
  }
  expect((await f.http(`${f.path}/lifecycle`, {})).status).toBe(405);
  expect((await f.http("w/datasets?includeArchived=false", undefined, helper)).status).toBe(200);
  await f.http(`${f.path}/archive`, {});
  expect(await (await f.http("w/datasets", undefined, helper)).json()).toEqual({
    datasets: [],
    nextCursor: null,
  });
});

it("mediates named native file uploads and downloads through explicitly granted attachment actions", async () => {
  let signedOut = false;
  let ownerSignedOut = false;
  const f = await httpFixture(undefined, true, limits, definition, {
    resolveActor(request, workspaceId) {
      const credential = request.headers.get("authorization");
      if (
        (credential === "Bearer owner" && !ownerSignedOut) ||
        (credential === "Bearer helper" && !signedOut)
      )
        return { workspaceId, userId: credential.slice(7) };
      throw new UnauthorizedError();
    },
  });
  const nativeDefinition = structuredClone(definition);
  nativeDefinition.datasetId = id(20);
  nativeDefinition.operations[0]!.fieldIds.push(id(7));
  nativeDefinition.operations[1]!.fieldIds.push(id(7));
  const nativeSource = operationSource.replace(
    "return ctx.db.query('SELECT * FROM requests ORDER BY id');",
    `return {rows:ctx.db.query('SELECT * FROM requests ORDER BY id').map(row=>({id:row.id,values:{'${id(7)}':row.receipt}}))};`,
  );
  const nativeRevision = describeDatasetRevision({
    definition: nativeDefinition,
    revision: 1,
    schemaSql,
    operationSource: nativeSource,
  });
  const ownerPath = `w/datasets/${id(20)}`,
    namedPath = `shares/s/datasets/${id(20)}`,
    headers = { authorization: "Bearer helper" };
  expect(
    (
      await f.http(`${ownerPath}/activate`, {
        revision: nativeRevision,
        schemaSql,
        operationSource: nativeSource,
      })
    ).status,
  ).toBe(200);
  f.storage.tx(() =>
    f.storage.db
      .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
    VALUES('native-files','s','user','helper',NULL,'view',1,'active',1,NULL,NULL)`)
      .run(),
  );
  const pinned = { revision: 1, revisionSha256: nativeRevision.revisionSha256 };
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const upload = {
    ...pinned,
    fieldId: id(7),
    name: "receipt.png",
    contentType: "image/png",
    idempotencyKey: "native-upload",
  };
  const put = (meta: object, body: UploadBody["bytes"] = bytes) =>
    sendUpload(f.handler, `${namedPath}/upload`, { ...meta, bytes: body }, headers);
  expect((await put(upload)).status).toBe(404);
  await f.http(`${ownerPath}/grants`, {
    grantId: "native-files",
    grant: { ...pinned, operationIds: [id(5), id(6)], discover: true },
  });
  // Below Edit, a granted write still doesn't run.
  expect((await put({ ...upload, idempotencyKey: "view-upload" })).status).toBe(404);
  f.storage.tx(() =>
    f.storage.db
      .prepare(`UPDATE sync_relay_share_grants SET access='edit' WHERE grant_id='native-files'`)
      .run(),
  );
  const response = await put(
    { ...upload, byteLength: bytes.byteLength },
    new ReadableStream({
      start(controller) {
        for (const at of [0, 3, 6]) controller.enqueue(bytes.subarray(at, at + 3));
        controller.close();
      },
    }),
  );
  expect(response.status).toBe(200);
  const { file } = await response.json();
  const read = {
    ...pinned,
    fileId: file.fileId,
    read: { operationId: id(6), fieldId: id(7), input: {} },
  };
  expect((await f.http(`${namedPath}/file`, read, headers)).status).toBe(404);
  expect(
    (
      await f.http(
        `${namedPath}/invoke`,
        {
          ...pinned,
          operationId: id(5),
          input: { name: "Helper", fileId: file.fileId },
          idempotencyKey: "native-submit",
        },
        headers,
      )
    ).status,
  ).toBe(200);
  const answered = await f.http(`${namedPath}/file`, read, headers);
  expect(answered.headers.get("content-type")).toBe("application/octet-stream");
  expect(answered.headers.get("x-dohc-dataset-access")).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.parse(decodeURIComponent(answered.headers.get("x-dohc-app-file")!))).toEqual(file);
  expect(Buffer.from(await answered.arrayBuffer())).toEqual(bytes);
  // A member who signs out while a file streams gets no more of it.
  const reading = await f.http(`${namedPath}/file`, read, headers);
  expect(reading.status).toBe(200);
  signedOut = true;
  await expect(reading.arrayBuffer()).rejects.toThrow();
  signedOut = false;
  // So does the owner reading their own workspace's file.
  const owned = await f.http(`${ownerPath}/file`, { ...pinned, fileId: file.fileId });
  expect(owned.status).toBe(200);
  ownerSignedOut = true;
  await expect(owned.arrayBuffer()).rejects.toThrow();
  ownerSignedOut = false;
  expect(
    (
      await f.http(
        `${namedPath}/file`,
        { ...read, read: { ...read.read, fieldId: id(4) } },
        headers,
      )
    ).status,
  ).toBe(404);
  expect((await put({ ...upload, fieldId: id(4) })).status).toBe(404);
  // Access that ends while the bytes arrive ends the upload, and keeps nothing.
  const blobs = await f.blobs();
  const held = heldBody(bytes.subarray(0, 4));
  const pending = put(
    { ...upload, idempotencyKey: "revoked", byteLength: bytes.byteLength },
    held.bytes,
  );
  await held.reading;
  await f.http(`${ownerPath}/grants`, { grantId: "native-files", grant: null });
  held.controller().enqueue(bytes.subarray(4));
  held.controller().close();
  expect((await pending).status).toBe(404);
  expect(await f.blobs()).toEqual(blobs);
  expect((await f.http(`${namedPath}/file`, read, headers)).status).toBe(404);
});

it("lets someone invited by name ask more often than a visitor or an app, until they are removed", async () => {
  const f = await attachmentsFixture();
  await f.bind(true);
  f.storage.tx(() =>
    f.storage.db
      .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
    VALUES('invited','s','user','helper',NULL,'edit',1,'active',1,NULL,NULL)`)
      .run(),
  );
  const pinned = { revision: 1, revisionSha256: revision.revisionSha256 };
  await f.http(`${f.path}/grants`, {
    grantId: "invited",
    grant: { ...pinned, operationIds: [id(5), id(6), id(8)], discover: true },
  });
  const helper = { authorization: "Bearer helper" };
  const save = { operation: "submit", input: { name: "Friend" }, idempotencyKey: "save" };
  const app = { authorityRevision: 1, ...save };
  const named = () => f.http(`shares/s/datasets/${id(1)}`, undefined, helper);
  const answers = async (ask: () => Promise<Response>) => {
    for (let count = 0; ; count++) {
      const { status } = await ask();
      if (status !== 200) return [count, status];
    }
  };
  expect(await answers(named)).toEqual([60, 429]);
  expect(
    await answers(() =>
      f.http(f.path, undefined, { ...helper, "x-dohc-dataset-grant": "invited" }),
    ),
  ).toEqual([30, 429]);
  expect(await answers(() => f.app("invoke", app))).toEqual([30, 429]);
  expect(await answers(() => f.named("invoke", app, helper))).toEqual([30, 429]);
  // Removed, they are told nothing is there, not that they asked too often.
  f.storage.tx(() =>
    f.storage.db
      .prepare(
        "UPDATE sync_relay_share_grants SET status='revoked',revoked_at_ms=9 WHERE grant_id='invited'",
      )
      .run(),
  );
  expect((await named()).status).toBe(404);
});

it("streams the owner's Collection files both ways, refusing a body past its declared length and erroring a damaged file's stream", async () => {
  const f = await httpFixture();
  await f.activate();
  const meta = {
    revision: 1,
    revisionSha256: revision.revisionSha256,
    idempotencyKey: "owner-upload",
    name: "receipt.png",
    contentType: "image/png",
  };
  const held = heldBody(png.subarray(0, 4));
  const pending = sendUpload(f.handler, `${f.path}/upload`, {
    ...meta,
    bytes: held.bytes,
    byteLength: png.byteLength,
  });
  await held.reading;
  held.controller().enqueue(png.subarray(4));
  held.controller().close();
  const uploaded = await pending;
  expect(uploaded.status).toBe(200);
  const { file } = await uploaded.json();
  const [stored] = await f.blobs();
  expect(await readFile(stored!)).toEqual(png);
  const read = { revision: 1, revisionSha256: revision.revisionSha256, fileId: file.fileId };
  const answered = await f.http(`${f.path}/file`, read);
  expect(JSON.parse(decodeURIComponent(answered.headers.get("x-dohc-app-file")!))).toEqual(file);
  expect(Buffer.from(await answered.arrayBuffer())).toEqual(png);
  // A body that runs past its declared length is refused once it does.
  const long = heldBody(png);
  const refused = sendUpload(f.handler, `${f.path}/upload`, {
    ...meta,
    idempotencyKey: "long",
    bytes: long.bytes,
    byteLength: 8,
  });
  expect((await refused).status).toBe(413);
  expect(await f.blobs()).toEqual([stored]);
  await writeFile(stored!, Buffer.from(png).fill(0, 8));
  const damaged = await f.http(`${f.path}/file`, read);
  expect(damaged.status).toBe(200);
  await expect(damaged.body!.getReader().read()).rejects.toThrow();
});

it("rejects ambient credentials and forged request authority before changing data", async () => {
  const f = await httpFixture();
  await f.activate();
  const credentialCases: Record<string, string>[] = [
    { cookie: "ambient" },
    { authorization: "" },
    f.publicHeaders,
    { authorization: "Bearer stranger" },
  ];
  for (const headers of credentialCases) {
    expect([401, 404]).toContain((await f.http(f.path, undefined, headers)).status);
  }
  expect(
    (
      await f.http(`${f.path}/invoke`, {
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationId: id(5),
        input: { name: "bad" },
        idempotencyKey: "bad",
        userId: "owner",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await f.http(`${f.path}/activate`, {
        revision: { ...revision, datasetId: id(9) },
        schemaSql,
        operationSource,
      })
    ).status,
  ).toBe(400);
  expect((await f.http(`${f.path}?workspaceId=other`)).status).toBe(400);
  expect((await f.http("w/datasets?limit=1&limit=2")).status).toBe(400);
  const stale = await f.http(`${f.path}/invoke`, {
    revision: 2,
    revisionSha256: revision.revisionSha256,
    operationId: id(6),
    input: {},
    idempotencyKey: "stale",
  });
  expect(stale.status).toBe(409);
  expect(await (await f.invoke()).json()).toMatchObject({ result: [] });
});

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const upload: Record<string, unknown> = {
  authorityRevision: 1,
  idempotencyKey: "receipt-upload",
  name: "receipt.png",
  contentType: "image/png",
};
type UploadBody = { bytes?: Uint8Array | ReadableStream<Uint8Array>; byteLength?: number };
/** Sends `bytes` (default: a small PNG) as an upload's body and the rest as its metadata. */
function sendUpload(
  handler: (request: Request) => Promise<Response>,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const { bytes = png, ...meta } = body as UploadBody;
  const byteLength = bytes instanceof Uint8Array ? bytes.byteLength : undefined;
  return handler(
    new Request(`https://relay/sync/${path}`, {
      method: "POST",
      duplex: "half",
      headers: {
        authorization: "Bearer owner",
        ...headers,
        "content-type": "application/octet-stream",
        "x-dohc-app-meta": encodeURIComponent(JSON.stringify({ byteLength, ...meta })),
      },
      body: bytes,
    } as RequestInit),
  );
}
async function attachmentsFixture(
  appDefinition = definition,
  handlerOptions: Parameters<typeof httpFixture>[4] = {},
) {
  const f = await httpFixture(undefined, true, limits, appDefinition, handlerOptions);
  await f.activate();
  const publicationId = f.publish();
  const send = (path: string, action: string, body: unknown, headers: Record<string, string>) =>
    action === "upload" ? sendUpload(f.handler, path, body, headers) : f.http(path, body, headers);
  const app = (action: string, body: unknown, headers = f.publicHeaders) =>
    send(`link/app-publications/${publicationId}/backend/${action}`, action, body, headers);
  const named = (action: string, body: unknown, headers: Record<string, string> = {}) =>
    send(`w/app-publications/${publicationId}/backend/${action}`, action, body, headers);
  const bind = (enabled: boolean) => f.http(`${f.path}/binding`, { publicationId, enabled });
  return { ...f, app, named, bind, publicationId };
}

it("uploads and atomically attaches a receipt, then discloses bytes only through the approved read operation", async () => {
  const f = await attachmentsFixture();
  expect((await f.app("upload", upload)).status).toBe(404);
  await f.bind(true);
  const uploaded = await f.app("upload", upload);
  expect(uploaded.status).toBe(200);
  const { file } = await uploaded.json();
  expect(await (await f.app("upload", upload)).json()).toMatchObject({ file, replayed: true });
  expect((await f.app("upload", { ...upload, name: "changed.png" })).status).toBe(409);
  const read = {
    authorityRevision: 1,
    operation: "receipt",
    fileId: file.fileId,
    input: { fileId: file.fileId },
  };
  expect((await f.named("file", read)).status).toBe(409);
  const submit = {
    authorityRevision: 1,
    operation: "submit",
    input: { name: "Friend", fileId: file.fileId },
    idempotencyKey: "receipt-submit",
  };
  expect((await f.app("invoke", submit)).status).toBe(200);
  const usage = f.storage.db
    .prepare("SELECT storage_bytes FROM sync_relay_dataset_usage")
    .get()!.storage_bytes;
  expect(await (await f.app("invoke", submit)).json()).toMatchObject({ replayed: true });
  expect(
    f.storage.db.prepare("SELECT storage_bytes FROM sync_relay_dataset_usage").get()!.storage_bytes,
  ).toBe(usage);
  expect((await f.app("file", read)).status).toBe(404);
  expect((await f.named("file", { ...read, operation: "read" })).status).toBe(404);
  const answered = await f.named("file", read);
  expect(JSON.parse(decodeURIComponent(answered.headers.get("x-dohc-app-file")!))).toEqual(file);
  expect(Buffer.from(await answered.arrayBuffer())).toEqual(png);
  f.storage.tx(() =>
    f.storage.db
      .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
    VALUES('file-helper','s','user','helper',NULL,'view',1,'active',1,NULL,NULL)`)
      .run(),
  );
  const helper = () =>
    f.http(`w/app-publications/${f.publicationId}/backend/file`, read, {
      authorization: "Bearer helper",
      "x-dohc-dataset-grant": "file-helper",
    });
  expect((await helper()).status).toBe(404);
  await f.http(`${f.path}/grants`, {
    grantId: "file-helper",
    grant: {
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationIds: [id(8)],
      discover: false,
    },
  });
  expect(Buffer.from(await (await helper()).arrayBuffer())).toEqual(png);
  await f.http(`${f.path}/grants`, { grantId: "file-helper", grant: null });
  expect((await helper()).status).toBe(404);
  await f.bind(false);
  expect((await f.named("file", read)).status).toBe(404);
  expect((await f.app("upload", upload)).status).toBe(404);
});

/** A body whose next chunk arrives only when the test sends it; `pulled` resolves once the relay reads. */
function heldBody(first: Uint8Array) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let pulled!: () => void;
  const reading = new Promise<void>((resolve) => (pulled = resolve));
  const bytes = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
        c.enqueue(first);
      },
      pull: () => pulled(),
    },
    { highWaterMark: 0 },
  );
  return { bytes, reading, controller: () => controller };
}

it("streams an upload in chunks and refuses a body that differs from its declared length or the cap, keeping no blob", async () => {
  const f = await attachmentsFixture();
  await f.bind(true);
  const chunks = [png.subarray(0, 3), png.subarray(3, 8), png.subarray(8)];
  const bytes = new ReadableStream<Uint8Array>({
    pull(c) {
      const next = chunks.shift();
      if (next) c.enqueue(next);
      else c.close();
    },
  });
  const uploaded = await f.app("upload", { ...upload, bytes, byteLength: png.byteLength });
  expect(uploaded.status).toBe(200);
  const { file } = await uploaded.json();
  expect(file).toMatchObject({ byteLength: png.byteLength });
  const [stored] = await f.blobs();
  expect(await readFile(stored!)).toEqual(png);
  const short = await f.app("upload", {
    ...upload,
    idempotencyKey: "short",
    byteLength: png.byteLength + 1,
  });
  expect(short.status).toBe(400);
  expect((await short.json()).error).toBe("The file ended after 11 of its 12 bytes.");
  const long = await f.app("upload", { ...upload, idempotencyKey: "long", byteLength: 9 });
  expect(long.status).toBe(413);
  expect((await long.json()).error).toMatch(/9 bytes/);
  const capped = await f.app("upload", {
    ...upload,
    idempotencyKey: "capped",
    byteLength: 100 * 1024 * 1024 + 1,
  });
  expect(capped.status).toBe(413);
  expect(await f.blobs()).toEqual([stored]);
});

it("refuses a second upload from the same caller while one streams, and ends an upload whose access ends", async () => {
  const f = await attachmentsFixture();
  await f.bind(true);
  const held = heldBody(png.subarray(0, 4));
  const first = f.named("upload", { ...upload, bytes: held.bytes, byteLength: png.byteLength });
  await held.reading;
  const again = await f.named("upload", { ...upload, idempotencyKey: "again" });
  expect(again.status).toBe(429);
  expect((await f.app("upload", { ...upload, idempotencyKey: "other" })).status).toBe(200);
  const before = await f.blobs();
  await f.bind(false);
  held.controller().enqueue(png.subarray(4));
  expect((await first).status).toBe(404);
  expect(await f.blobs()).toEqual(before);
  expect(f.storage.db.prepare("SELECT count(*) AS n FROM sync_relay_dataset_files").get()!.n).toBe(
    1,
  );
});

it("refuses an upload that would put a caller's unsubmitted files over their byte limit", async () => {
  const f = await attachmentsFixture();
  await f.bind(true);
  expect((await f.app("upload", upload)).status).toBe(200);
  f.storage.tx(() =>
    f.storage.db
      .prepare("UPDATE sync_relay_dataset_files SET metadata=json_set(metadata,'$.byteLength',?)")
      .run(256 * 1024 * 1024 - png.byteLength + 1),
  );
  const refused = await f.app("upload", { ...upload, idempotencyKey: "over" });
  expect(refused.status).toBe(413);
  expect((await refused.json()).error).toMatch(/Unsubmitted uploads.*268435456 bytes.*268435457/);
});

it("frees expired unsubmitted uploads before checking the workspace quota", async () => {
  const f = await attachmentsFixture();
  await f.bind(true);
  expect((await f.named("upload", upload)).status).toBe(200);
  const quota = f.storage.options.workspaceQuotaBytes;
  f.storage.tx(() => {
    const used = Number(
      f.storage.db
        .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='w'")
        .get()!.usage_bytes,
    );
    // The expired upload holds everything left under the quota.
    f.storage.db
      .prepare("UPDATE sync_relay_dataset_files SET storage_bytes=storage_bytes+?")
      .run(quota - used);
    f.storage.db
      .prepare(
        "UPDATE sync_relay_dataset_usage SET storage_bytes=storage_bytes+? WHERE dataset_id=(SELECT dataset_id FROM sync_relay_dataset_files)",
      )
      .run(quota - used);
    f.storage.db
      .prepare("UPDATE sync_relay_workspace_usage SET usage_bytes=? WHERE workspace_id='w'")
      .run(quota);
  });
  f.advance(86_400_001);
  expect((await f.named("upload", { ...upload, idempotencyKey: "after-expiry" })).status).toBe(200);
});

it("keeps the staging rules the desktop keeps", async () => {
  const f = await attachmentsFixture();
  await f.bind(true);
  const files = [png, Buffer.concat([png, Buffer.from([4])])];
  await checkStagingRules(
    {
      async upload(participant, idempotencyKey, file) {
        const body = { ...upload, idempotencyKey, bytes: files[file] };
        const response = await (participant === 0 ? f.named : f.app)("upload", body);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        return result;
      },
      expire: () => f.advance(86_400_001),
      crowd(count) {
        f.storage.tx(() => {
          f.storage.db
            .prepare(
              `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
              INSERT INTO sync_relay_dataset_files SELECT workspace_id,dataset_id,'!'||i,'!other','','c-'||i,metadata,0,NULL,1
              FROM (SELECT * FROM sync_relay_dataset_files WHERE attached_revision IS NULL LIMIT 1),n`,
            )
            .run(count);
          f.storage.db
            .prepare("UPDATE sync_relay_dataset_usage SET storage_bytes=storage_bytes+?")
            .run(count);
        });
      },
    },
    { pending: /Submit pending uploads/, retryKey: /retry key was already used/ },
  );
});

it("keeps the attach rule the desktop keeps", async () => {
  const f = await attachmentsFixture();
  await f.bind(true);
  // The Owner's agent drives only an app the Owner approved on their computer.
  const { candidate: published } = f.storage.readAppPublication({
    workspaceId: "w",
    publicationId: f.publicationId,
    ownerUserId: "owner",
    limits,
  });
  const capability = resolveAppDatasetCapability(
    {
      kind: "dataset",
      datasetId: id(1),
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationIds: [id(5)],
    },
    revision,
  );
  const candidate = { ...published, capabilities: [capability] };
  const bound = await f.http(`${f.path}/binding`, { localApp: candidate });
  expect(bound.status).toBe(200);
  const { publicationId: localApp } = (await bound.json()) as { publicationId: string };
  const local = (action: string, body: unknown) =>
    action === "upload"
      ? sendUpload(f.handler, `w/app-publications/${localApp}/backend/upload`, body)
      : f.http(`w/app-publications/${localApp}/backend/${action}`, body);
  const owned = { revision: 1, revisionSha256: revision.revisionSha256 };
  const ownerDoor = (action: string, body: object) =>
    action === "upload"
      ? sendUpload(f.handler, `${f.path}/upload`, { ...owned, ...body })
      : f.http(`${f.path}/invoke`, { ...owned, operationId: id(5), ...body });
  // The Owner opening their own link's app runs as that app, under the Owner's own principal.
  const doors = {
    owner: ownerDoor,
    agent: (action: string, body: object) => ownerDoor(action, { ...body, agent: { depth: 1 } }),
    app: f.named,
    other: (action: string, body: object) => f.app(action, body),
    appAgent: (action: string, body: object) =>
      local(action, action === "upload" ? body : { ...body, agent: { depth: 1 } }),
  };
  const answer = async (response: Response) => {
    const result = await response.json();
    if (!response.ok) throw new Error(`${response.status} ${result.error ?? result.message}`);
    return result;
  };
  await checkAttachRules({
    async upload(uploader, idempotencyKey) {
      const { name, contentType } = upload;
      const meta = uploader === "owner" ? {} : { authorityRevision: 1 };
      const body = { ...meta, idempotencyKey, name, contentType };
      return (await answer(await doors[uploader]("upload", body))).file.fileId;
    },
    async attach(caller, fileId, idempotencyKey) {
      const input = { name: "Attached", fileId };
      const body =
        caller === "owner" || caller === "agent"
          ? { input, idempotencyKey }
          : { authorityRevision: 1, operation: "submit", input, idempotencyKey };
      return answer(await doors[caller]("invoke", body));
    },
  });
});

it("enrolls a first-time link participant only once its upload is admitted", async () => {
  const f = await attachmentsFixture(definition, { appBackendAdmissionLimits: { maxUploads: 1 } });
  await f.bind(true);
  const held = heldBody(png.subarray(0, 4));
  const first = f.app("upload", { ...upload, bytes: held.bytes, byteLength: png.byteLength });
  await held.reading;
  const participants = () =>
    f.storage.db.prepare("SELECT count(*) AS n FROM sync_relay_dataset_participants").get()!.n;
  const second = { ...f.publicHeaders, "x-dohc-link-profile-secret": "Q".repeat(43) };
  expect((await f.app("upload", upload, second)).status).toBe(429);
  expect(participants()).toBe(1);
  // Visitors' uploads leave the owner's place free.
  expect((await f.named("upload", upload)).status).toBe(200);
  held.controller().enqueue(png.subarray(4));
  held.controller().close();
  expect((await first).status).toBe(200);
  expect((await f.app("upload", upload, second)).status).toBe(200);
  expect(participants()).toBe(2);
});

const receiptForLinks = {
  ...definition,
  operations: definition.operations.map((operation) =>
    operation.name === "receipt" ? { ...operation, access: "link" as const } : operation,
  ),
};

async function attachedReceipt() {
  const f = await attachmentsFixture(receiptForLinks);
  await f.bind(true);
  const { file } = await (await f.app("upload", upload)).json();
  const submit = {
    authorityRevision: 1,
    operation: "submit",
    input: { name: "Friend", fileId: file.fileId },
    idempotencyKey: "receipt-submit",
  };
  expect((await f.app("invoke", submit)).status).toBe(200);
  const read = {
    authorityRevision: 1,
    operation: "receipt",
    fileId: file.fileId,
    input: { fileId: file.fileId },
  };
  return { ...f, file, read, blob: (await f.blobs())[0]! };
}

it("streams a link's file read and ends it when the link is revoked", async () => {
  const f = await attachedReceipt();
  const answered = await f.app("file", f.read);
  expect(answered.headers.get("content-type")).toBe("application/octet-stream");
  expect(JSON.parse(decodeURIComponent(answered.headers.get("x-dohc-app-file")!))).toEqual(f.file);
  expect(Buffer.from(await answered.arrayBuffer())).toEqual(png);
  const open = await f.app("file", f.read);
  expect(open.status).toBe(200);
  const revoked = await f.http("shares/s/revoke", {
    grantId: "g",
    workspaceId: "w",
    expectedDependentGrantIds: [],
  });
  expect(revoked.status).toBe(200);
  await expect(open.arrayBuffer()).rejects.toThrow();
});

it("errors a damaged file's stream before its last bytes, and refuses a missing file before answering", async () => {
  const f = await attachedReceipt();
  await writeFile(f.blob, Buffer.from(png).fill(0, 8));
  const damaged = await f.named("file", f.read);
  expect(damaged.status).toBe(200);
  const reader = damaged.body!.getReader();
  await expect(reader.read()).rejects.toThrow();
  await rm(f.blob);
  const missing = await f.named("file", f.read);
  expect(missing.status).toBe(409);
  expect(missing.headers.get("x-dohc-app-file")).toBeNull();
});

const linkReadable = {
  ...definition,
  operations: definition.operations.map((operation) =>
    operation.name === "read" ? { ...operation, access: "link" as const } : operation,
  ),
};
const submitted = (n: number) => ({
  authorityRevision: 1,
  operation: "submit",
  input: { name: `Friend ${n}` },
  idempotencyKey: `submit-${n}`,
});

it("ends a signed-in person's held read once they sign out", async () => {
  let signedIn = true;
  const f = await attachmentsFixture(linkReadable, {
    resolveActor(request, workspaceId) {
      if (!signedIn || request.headers.get("authorization") !== "Bearer owner")
        throw new UnauthorizedError();
      return { workspaceId, userId: "owner" };
    },
  });
  await f.bind(true);
  expect((await f.app("invoke", submitted(0))).status).toBe(200);
  const events = (since: string, hold: number) =>
    f.http(
      `w/app-publications/${f.publicationId}/backend/events?authorityRevision=1&since=${since}&hold=${hold}`,
    );
  const [{ revision }] = (await (await events("", 0)).json()).changed;
  const held = events(`:${revision}`, 20_000);
  await vi.waitFor(() => expect(hasRelayWriteObservers(f.storage)).toBe(true));
  signedIn = false;
  const signedOutAtMs = Date.now();
  expect((await f.app("invoke", submitted(1))).status).toBe(200);
  expect((await held).status).toBe(401);
  expect(Date.now() - signedOutAtMs).toBeLessThan(2_000);
});

it("refuses change events to a link that can only write to its app's Collection", async () => {
  const f = await attachmentsFixture();
  await f.bind(true);
  expect((await f.app("invoke", submitted(1))).status).toBe(200);
  const answer = await f.http(
    `link/app-publications/${f.publicationId}/backend/events?authorityRevision=1&since=&hold=0`,
    undefined,
    f.publicHeaders,
  );
  expect(answer.status).toBe(404);
});

it("keeps staged files private to their caller and rolls attachment back with a refused operation", async () => {
  const f = await attachmentsFixture();
  await f.bind(true);
  const { file } = await (await f.app("upload", upload)).json();
  const submit = {
    authorityRevision: 1,
    operation: "submit",
    input: { name: "Other", fileId: file.fileId },
    idempotencyKey: "submit",
  };
  const second = { ...f.publicHeaders, "x-dohc-link-profile-secret": "Q".repeat(43) };
  const refused = async (answer: Promise<Response>) => {
    const response = await answer;
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("file_not_attachable");
  };
  await refused(f.app("invoke", submit, second));
  const another = await (await f.app("upload", upload, second)).json();
  expect(another.file.fileId).not.toBe(file.fileId);
  const otherApp = f.publish("a".repeat(64));
  await f.http(`${f.path}/binding`, { publicationId: otherApp, enabled: true });
  await refused(
    f.http(`link/app-publications/${otherApp}/backend/invoke`, submit, f.publicHeaders),
  );
  expect((await f.app("invoke", { ...submit, input: { fileId: file.fileId } })).status).toBe(409);
  expect(
    f.storage.db
      .prepare("SELECT attached_revision FROM sync_relay_dataset_files WHERE file_id=?")
      .get(file.fileId)!.attached_revision,
  ).toBeNull();
  const quota = f.storage.db
    .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='w'")
    .get()!.usage_bytes;
  expect((await f.app("upload", { ...upload, bytes: Buffer.from("not a png") })).status).toBe(400);
  expect(
    f.storage.db
      .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='w'")
      .get()!.usage_bytes,
  ).toBe(quota);
  f.advance(86_400_001);
  // Owner credentials remain valid after public link expiry and trigger bounded staged-file cleanup.
  expect((await f.named("upload", { ...upload, idempotencyKey: "owner-new" })).status).toBe(200);
  expect(
    f.storage.db
      .prepare("SELECT file_id FROM sync_relay_dataset_files WHERE file_id=?")
      .get(file.fileId),
  ).toBeUndefined();
  f.storage.tx(() =>
    f.storage.db.prepare("DELETE FROM sync_relay_dataset_usage WHERE workspace_id='w'").run(),
  );
  expect(f.storage.db.prepare("SELECT count(*) AS n FROM sync_relay_dataset_files").get()!.n).toBe(
    0,
  );
});

it("requires an owner and a current, acknowledged deletion review", async () => {
  const f = await httpFixture();
  await f.activate();
  const publicationId = f.publish();
  await f.http(`${f.path}/binding`, { publicationId, enabled: true });
  expect(await (await f.http(`${f.path}/deletion-status`)).json()).toEqual({ deleted: false });
  const response = await f.http(`${f.path}/delete-preview?limit=1`);
  expect(response.status).toBe(200);
  const preview = await response.json();
  expect(preview).toMatchObject({
    name: "Requests",
    irreversible: true,
    apps: [{ appId: publicationId }],
  });
  const request = { expected: preview.cursor, reviewToken: preview.reviewToken, acknowledge: true };
  for (const user of ["helper", "stranger"]) {
    expect(
      (await f.http(`${f.path}/deletion-status`, undefined, { authorization: `Bearer ${user}` }))
        .status,
    ).toBe(404);
    expect(
      (await f.http(`${f.path}/delete-preview`, undefined, { authorization: `Bearer ${user}` }))
        .status,
    ).toBe(404);
    expect(
      (await f.http(`${f.path}/delete`, request, { authorization: `Bearer ${user}` })).status,
    ).toBe(404);
  }
  expect((await f.http(`${f.path}/delete-preview?limit=101`)).status).toBe(400);
  expect((await f.http(`${f.path}/delete-preview?limit=1&limit=2`)).status).toBe(400);
  for (const invalid of [
    { ...request, acknowledge: false },
    { ...request, acknowledge: undefined },
    { ...request, reviewToken: undefined },
    { ...request, expected: { ...preview.cursor, datasetId: id(9) } },
    { ...request, force: true },
  ])
    expect((await f.http(`${f.path}/delete`, invalid)).status).toBe(400);
  await f.http(`${f.path}/invoke`, {
    revision: 1,
    revisionSha256: revision.revisionSha256,
    operationId: id(5),
    input: { name: "Latest" },
    idempotencyKey: "latest",
  });
  const stale = await f.http(`${f.path}/delete`, request);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ ok: false, code: "conflict", error: "conflict" });
  const live = await (await f.http(`${f.path}/delete-preview`)).json();
  const refused = await f.http(`${f.path}/delete`, {
    expected: live.cursor,
    reviewToken: live.reviewToken,
    acknowledge: true,
  });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    code: "conflict",
    error: "This Collection isn't archived. Archive it before you delete it permanently.",
  });
  expect((await f.http(`${f.path}/archive`, {})).status).toBe(200);
  const current = await (await f.http(`${f.path}/delete-preview`)).json();
  expect(
    await (
      await f.http(`${f.path}/delete`, {
        expected: current.cursor,
        reviewToken: current.reviewToken,
        acknowledge: true,
      })
    ).json(),
  ).toEqual({ deleted: true, datasetId: id(1) });
  expect(await (await f.http(`${f.path}/deletion-status`)).json()).toEqual({ deleted: true });
  expect((await f.http(`${f.path}/deletion-status?after=x`)).status).toBe(400);
  expect((await f.invoke()).status).not.toBe(200);
  expect((await f.activate()).status).not.toBe(200);
});

it("undoes the latest rules change through the owner route", async () => {
  const f = await httpFixture();
  expect((await f.activate()).status).toBe(200);
  const head = async () =>
    ((await (await f.http(`${f.path}/replica/capture`)).json()) as { head: unknown }).head;
  const prepare = async (body: Record<string, unknown>, authorization?: string) =>
    f.http(`${f.path}/prepare-migration`, body, authorization ? { authorization } : undefined);
  const nextSource = operationSource.replace("ORDER BY id", "ORDER BY name");
  const next = describeDatasetRevision({
    definition,
    revision: 2,
    schemaSql,
    operationSource: nextSource,
  });
  const change = await prepare({
    expected: await head(),
    revision: next,
    schemaSql,
    operationSource: nextSource,
    migrationSql: "SELECT 1;",
  });
  expect(change.status).toBe(200);
  const candidate = (await change.json()) as { candidateId: string; checkpointSha256: string };
  expect(
    (
      await f.http(`${f.path}/approve-migration`, {
        candidateId: candidate.candidateId,
        checkpointSha256: candidate.checkpointSha256,
      })
    ).status,
  ).toBe(200);
  const undo = {
    expected: await head(),
    revision: describeDatasetRevision({ definition, revision: 3, schemaSql, operationSource }),
    schemaSql,
    operationSource,
    migrationSql: "SELECT 1;",
  };
  expect((await prepare({ ...undo, restore: "yes" })).status).toBe(400);
  expect((await prepare({ ...undo, restore: true }, "Bearer helper")).status).toBe(404);
  const restored = await prepare({ ...undo, restore: true });
  expect(restored.status).toBe(200);
  expect(await restored.json()).toMatchObject({ restore: { revision: expect.any(Number) } });
});

async function multiCollectionFixture(
  firstDefinition = definition,
  workoutsRead: "owner" | "link" = "owner",
) {
  const f = await httpFixture(undefined, true, limits, firstDefinition);
  expect((await f.activate()).status).toBe(200);
  const firstRevision = describeDatasetRevision({
    definition: firstDefinition,
    revision: 1,
    schemaSql,
    operationSource,
  });

  const secondDef: DatasetDefinition = {
    formatVersion: 1,
    datasetId: id(101),
    name: "Workouts",
    schemaPath: "workouts/schema.sql",
    operationsPath: "workouts/operations.js",
    tables: [
      {
        tableId: id(102),
        name: "Workouts",
        sqlName: "workouts",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(103),
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          {
            fieldId: id(104),
            name: "Title",
            sqlColumn: "title",
            type: "text",
            required: true,
            unique: false,
          },
          {
            fieldId: id(107),
            name: "Proof",
            sqlColumn: "proof",
            type: "attachment",
            required: false,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(105),
        name: "submit",
        label: "Log",
        tableId: id(102),
        kind: "create",
        access: "link",
        readOnly: false,
        fieldIds: [id(104)],
      },
      {
        operationId: id(106),
        name: "read",
        label: "Read",
        tableId: id(102),
        kind: "read",
        access: workoutsRead,
        readOnly: true,
        fieldIds: [id(103), id(104)],
      },
      {
        operationId: id(108),
        name: "receipt",
        label: "Proof",
        tableId: id(102),
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [id(107)],
      },
    ],
  };
  const secondSchema =
    "CREATE TABLE workouts(id TEXT PRIMARY KEY NOT NULL,title TEXT NOT NULL,proof TEXT);";
  const secondSource = `globalThis.operations={submit(ctx,input){ctx.db.execute('INSERT INTO workouts VALUES(?,?,?)',[ctx.requestId,input.title,null]);return {ok:true};},read(ctx){return ctx.db.query('SELECT * FROM workouts ORDER BY id');},receipt(ctx,input){return {fileId:input.fileId};}};`;
  const secondRevision = describeDatasetRevision({
    definition: secondDef,
    revision: 1,
    schemaSql: secondSchema,
    operationSource: secondSource,
  });
  pushFile(f.storage, "dataset-file-2", null, {
    path: "workouts/dataset.json",
    text: JSON.stringify({ datasetId: id(101) }),
  });
  expect(
    (
      await f.http(`w/datasets/${id(101)}/activate`, {
        revision: secondRevision,
        schemaSql: secondSchema,
        operationSource: secondSource,
        capacityBytes: 1024 * 1024,
      })
    ).status,
  ).toBe(200);

  const basePub = f.storage.readAppPublication({
    workspaceId: "w",
    publicationId: f.publicationId,
    ownerUserId: "owner",
    limits,
  });
  const cap1 = resolveAppDatasetCapability(
    {
      kind: "dataset",
      alias: "expenses",
      datasetId: id(1),
      revision: 1,
      revisionSha256: firstRevision.revisionSha256,
      operationIds: [id(5), id(6), id(8)],
    },
    firstRevision,
  );
  const cap2 = resolveAppDatasetCapability(
    {
      kind: "dataset",
      alias: "workouts",
      datasetId: id(101),
      revision: 1,
      revisionSha256: secondRevision.revisionSha256,
      operationIds: [id(105), id(106), id(108)],
    },
    secondRevision,
  );
  const digest = (domain: string, value: unknown) =>
    createHash("sha256")
      .update(JSON.stringify([domain, value]))
      .digest("hex");
  const files = basePub.candidate.files.filter((file) => file.path === "bundle.js");
  const bundleDigest = digest("dohc-app-bundle-v1", files);
  const buildDigest = digest("dohc-app-build-v1", {
    sourceDigest: basePub.candidate.sourceDigest,
    dependencyLockDigest: basePub.candidate.dependencyLockDigest,
    compiler: basePub.candidate.compilerIdentity,
    bundleDigest,
  });
  const multiCandidate = {
    ...basePub.candidate,
    files,
    bundleDigest,
    buildDigest,
    capabilities: [cap1, cap2],
  };

  return { f, multiCandidate, basePub };
}

async function liveTwoCollectionApp(workoutsRead: "owner" | "link") {
  const { f, multiCandidate, basePub } = await multiCollectionFixture(linkReadable, workoutsRead);
  const owner = basePub.owner as { shareId: string; grantId: string; generation: number };
  const published = await f.http("w/app-publications", {
    shareId: owner.shareId,
    grantId: owner.grantId,
    expectedGrantGeneration: owner.generation,
    expectedCurrentPublicationId: basePub.publicationId,
    candidate: multiCandidate,
  });
  const app = (await published.json()) as { publicationId: string; authorityRevision: number };
  expect(
    (
      await f.http(`w/app-publications/${app.publicationId}/backend/activate`, {
        authorityRevision: app.authorityRevision,
      })
    ).status,
  ).toBe(200);
  const events = (since: string, hold = 0, caller: "link" | "owner" = "link") =>
    f.http(
      `${caller === "link" ? "link" : "w"}/app-publications/${app.publicationId}/backend/events?authorityRevision=${app.authorityRevision}&since=${since}&hold=${hold}`,
      undefined,
      caller === "link" ? f.publicHeaders : {},
    );
  const submit = async (dataset: "expenses" | "workouts", key: string) =>
    expect(
      (
        await f.http(
          `link/app-publications/${app.publicationId}/backend/invoke`,
          {
            authorityRevision: app.authorityRevision,
            dataset,
            operation: "submit",
            input: dataset === "expenses" ? { name: key } : { title: key },
            idempotencyKey: key,
          },
          f.publicHeaders,
        )
      ).status,
    ).toBe(200);
  const changed = async (answer: Promise<Response>) => {
    const response = await answer;
    expect(response.status).toBe(200);
    return (await response.json()).changed;
  };
  const parked = () => vi.waitFor(() => expect(hasRelayWriteObservers(f.storage)).toBe(true));
  return { f, app, events, submit, changed, parked };
}

it("hides a Collection the link can only write to, and ends held reads once the app is withdrawn", async () => {
  const t = await liveTwoCollectionApp("owner");
  await t.submit("expenses", "e1");
  await t.submit("workouts", "w1");
  expect(await t.changed(t.events(""))).toEqual([{ dataset: "expenses", revision: 1 }]);
  expect(await t.changed(t.events("", 0, "owner"))).toEqual([
    { dataset: "expenses", revision: 1 },
    { dataset: "workouts", revision: 1 },
  ]);
  const quiet = t.events("expenses:1,workouts:0", 1_500);
  const owned = t.events("expenses:1,workouts:1", 20_000, "owner");
  await t.parked();
  await t.submit("workouts", "w2");
  expect(await t.changed(owned)).toEqual([{ dataset: "workouts", revision: 2 }]);
  expect(await t.changed(quiet)).toEqual([]);
  const held = [t.events("expenses:1", 20_000), t.events("expenses:1,workouts:2", 20_000, "owner")];
  await t.parked();
  const withdrawnAtMs = Date.now();
  expect(
    (
      await t.f.http(`w/app-publications/${t.app.publicationId}/withdraw`, {
        expectedAuthorityRevision: t.app.authorityRevision,
      })
    ).status,
  ).toBe(200);
  for (const answer of held) expect((await answer).status).toBe(404);
  expect(Date.now() - withdrawnAtMs).toBeLessThan(2_000);
  expect(hasRelayWriteObservers(t.f.storage)).toBe(false);
});

it("supports multi-Collection local apps on the relay and enforces isolation and deletion cleanup", async () => {
  const { f, multiCandidate } = await multiCollectionFixture();

  const readWorkspaceUsage = () =>
    Number(
      f.storage.db
        .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='w'")
        .get()!.usage_bytes,
    );
  const readDatasetUsage = (datasetId: string) =>
    Number(
      f.storage.db
        .prepare(
          "SELECT storage_bytes FROM sync_relay_dataset_usage WHERE workspace_id='w' AND dataset_id=?",
        )
        .get(datasetId)!.storage_bytes,
    );
  const workspaceUsageBeforeApprove = readWorkspaceUsage();
  const dataset1UsageBeforeApprove = readDatasetUsage(id(1));
  const dataset2UsageBeforeApprove = readDatasetUsage(id(101));

  f.storage.tx(() =>
    f.storage.db
      .prepare("UPDATE dohc_dataset_journals SET active=0 WHERE workspace_id='w' AND dataset_id=?")
      .run(id(101)),
  );
  expect((await f.http("w/local-apps", { localApp: multiCandidate })).status).toBe(409);
  expect(
    f.storage.db
      .prepare("SELECT count(*) AS n FROM sync_relay_local_dataset_apps WHERE workspace_id='w'")
      .get()!.n,
  ).toBe(0);
  expect(
    f.storage.db
      .prepare(
        "SELECT count(*) AS n FROM dohc_dataset_bindings WHERE workspace_id='w' AND dataset_id IN (?,?)",
      )
      .get(id(1), id(101))!.n,
  ).toBe(0);
  expect(readWorkspaceUsage()).toBe(workspaceUsageBeforeApprove);
  expect(readDatasetUsage(id(1))).toBe(dataset1UsageBeforeApprove);
  expect(readDatasetUsage(id(101))).toBe(dataset2UsageBeforeApprove);
  f.storage.tx(() =>
    f.storage.db
      .prepare("UPDATE dohc_dataset_journals SET active=1 WHERE workspace_id='w' AND dataset_id=?")
      .run(id(101)),
  );

  const approvedRes = await f.http("w/local-apps", { localApp: multiCandidate });
  expect(approvedRes.status).toBe(200);
  const approved = (await approvedRes.json()) as {
    publicationId: string;
    authorityRevision: number;
  };
  const backendBase = `w/app-publications/${approved.publicationId}/backend`;

  f.storage.tx(() =>
    f.storage.db
      .prepare("UPDATE dohc_dataset_journals SET active=0 WHERE workspace_id='w' AND dataset_id=?")
      .run(id(101)),
  );
  expect((await f.http("w/local-apps", { localApp: multiCandidate })).status).toBe(409);
  f.storage.tx(() =>
    f.storage.db
      .prepare("UPDATE dohc_dataset_journals SET active=1 WHERE workspace_id='w' AND dataset_id=?")
      .run(id(101)),
  );
  const idempotentRes = await f.http("w/local-apps", { localApp: multiCandidate });
  expect(idempotentRes.status).toBe(200);
  expect(await idempotentRes.json()).toEqual(approved);

  expect(
    (
      await f.http(`${backendBase}/invoke`, {
        authorityRevision: approved.authorityRevision,
        operation: "read",
        input: {},
        idempotencyKey: "no-alias",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await f.http(`${backendBase}/invoke`, {
        authorityRevision: approved.authorityRevision,
        dataset: "other",
        operation: "read",
        input: {},
        idempotencyKey: "bad-alias",
      })
    ).status,
  ).toBe(404);

  const pdf = Buffer.from("%PDF-");
  const upRes = await f.handler(
    new Request(`https://relay/sync/${backendBase}/upload`, {
      method: "POST",
      headers: {
        authorization: "Bearer owner",
        "content-type": "application/octet-stream",
        "x-dohc-app-meta": encodeURIComponent(
          JSON.stringify({
            authorityRevision: approved.authorityRevision,
            dataset: "expenses",
            idempotencyKey: "up-1",
            name: "receipt.pdf",
            contentType: "application/pdf",
            byteLength: pdf.byteLength,
          }),
        ),
      },
      body: pdf,
    }),
  );
  expect(upRes.status).toBe(200);
  const uploaded = (await upRes.json()) as { file: { fileId: string } };
  expect(
    (
      await f.http(`${backendBase}/invoke`, {
        authorityRevision: approved.authorityRevision,
        dataset: "expenses",
        operation: "submit",
        input: { name: "Coffee", fileId: uploaded.file.fileId },
        idempotencyKey: "sub-1",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await f.http(`${backendBase}/invoke`, {
        authorityRevision: approved.authorityRevision,
        dataset: "workouts",
        operation: "submit",
        input: { title: "Run 5k" },
        idempotencyKey: "wrk-1",
      })
    ).status,
  ).toBe(200);
  const read = await f.http(`${backendBase}/file`, {
    authorityRevision: approved.authorityRevision,
    dataset: "expenses",
    fileId: uploaded.file.fileId,
    operation: "receipt",
    input: { fileId: uploaded.file.fileId },
  });
  expect(Buffer.from(await read.arrayBuffer())).toEqual(pdf);
  expect(
    (
      await f.http(`${backendBase}/file`, {
        authorityRevision: approved.authorityRevision,
        dataset: "workouts",
        fileId: uploaded.file.fileId,
        operation: "receipt",
        input: { fileId: uploaded.file.fileId },
      })
    ).status,
  ).toBe(404);

  expect((await f.http(`w/datasets/${id(101)}/archive`, {})).status).toBe(200);
  expect(
    (
      await f.http(`${backendBase}/invoke`, {
        authorityRevision: approved.authorityRevision,
        dataset: "expenses",
        operation: "read",
        input: {},
        idempotencyKey: "after-archive",
      })
    ).status,
  ).toBe(404);

  expect((await f.http(`w/datasets/${id(101)}/restore`, {})).status).toBe(200);
  expect(
    (
      await f.http(`${backendBase}/invoke`, {
        authorityRevision: approved.authorityRevision,
        dataset: "expenses",
        operation: "read",
        input: {},
        idempotencyKey: "after-restore",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await f.http("w/local-apps", {
        publicationId: approved.publicationId,
        enabled: false,
      })
    ).status,
  ).toBe(200);
  expect(
    f.storage.db
      .prepare("SELECT count(*) AS n FROM dohc_dataset_bindings WHERE workspace_id=? AND app_id=?")
      .get("w", approved.publicationId)!.n,
  ).toBe(0);

  const reapprovedRes = await f.http("w/local-apps", { localApp: multiCandidate });
  expect(reapprovedRes.status).toBe(200);
  const reapproved = (await reapprovedRes.json()) as {
    publicationId: string;
    authorityRevision: number;
  };
  expect(reapproved.authorityRevision).toBe(approved.authorityRevision + 1);
  expect(
    (
      await f.http(`w/datasets/${id(1)}/binding`, {
        publicationId: reapproved.publicationId,
        enabled: false,
      })
    ).status,
  ).toBe(200);
  expect(
    f.storage.db
      .prepare("SELECT count(*) AS n FROM dohc_dataset_bindings WHERE workspace_id=? AND app_id=?")
      .get("w", reapproved.publicationId)!.n,
  ).toBe(0);
  expect(
    f.storage.db
      .prepare(
        "SELECT candidate FROM sync_relay_local_dataset_apps WHERE workspace_id='w' AND app_id=?",
      )
      .get(reapproved.publicationId)!.candidate,
  ).toBe("");

  const dataset1UsageBeforeFinalApprove = readDatasetUsage(id(1));
  const dataset2UsageBeforeFinalApprove = readDatasetUsage(id(101));
  const workspaceUsageBeforeWithdrawn = readWorkspaceUsage();
  const withdrawnCandidate = { ...multiCandidate, appRoot: "apps/withdrawn-tower" };
  const withdrawnApproveRes = await f.http("w/local-apps", { localApp: withdrawnCandidate });
  expect(withdrawnApproveRes.status).toBe(200);
  const withdrawnApp = (await withdrawnApproveRes.json()) as {
    publicationId: string;
    authorityRevision: number;
  };
  expect(
    (
      await f.http("w/local-apps", {
        publicationId: withdrawnApp.publicationId,
        enabled: false,
      })
    ).status,
  ).toBe(200);
  const expectedWithdrawnRowBytes = Buffer.byteLength(withdrawnApp.publicationId) + 256;
  expect(readWorkspaceUsage()).toBe(workspaceUsageBeforeWithdrawn + expectedWithdrawnRowBytes);
  expect(
    f.storage.db
      .prepare("SELECT count(*) AS n FROM dohc_dataset_bindings WHERE workspace_id=? AND app_id=?")
      .get("w", withdrawnApp.publicationId)!.n,
  ).toBe(0);
  const finalApprovedRes = await f.http("w/local-apps", { localApp: multiCandidate });
  expect(finalApprovedRes.status).toBe(200);
  const finalApproved = (await finalApprovedRes.json()) as {
    publicationId: string;
    authorityRevision: number;
  };
  expect(finalApproved.authorityRevision).toBe(reapproved.authorityRevision + 1);
  expect((await f.http(`w/datasets/${id(101)}/archive`, {})).status).toBe(200);
  const delPreview = (await (await f.http(`w/datasets/${id(101)}/delete-preview`)).json()) as {
    cursor: unknown;
    reviewToken: string;
  };
  expect(
    (
      await f.http(`w/datasets/${id(101)}/delete`, {
        expected: delPreview.cursor,
        reviewToken: delPreview.reviewToken,
        acknowledge: true,
      })
    ).status,
  ).toBe(200);
  expect(
    f.storage.db
      .prepare(
        "SELECT 1 FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
      )
      .get("w", id(1), finalApproved.publicationId),
  ).toBeUndefined();
  expect(
    f.storage.db
      .prepare("SELECT 1 FROM sync_relay_local_dataset_apps WHERE workspace_id='w' AND app_id=?")
      .get(finalApproved.publicationId),
  ).toBeUndefined();
  expect(
    f.storage.db
      .prepare("SELECT 1 FROM sync_relay_local_dataset_apps WHERE workspace_id='w' AND app_id=?")
      .get(withdrawnApp.publicationId),
  ).toBeUndefined();
  expect(
    f.storage.db
      .prepare(
        "SELECT count(*) AS n FROM sync_relay_local_dataset_app_datasets WHERE workspace_id='w'",
      )
      .get()!.n,
  ).toBe(0);
  expect(readDatasetUsage(id(1))).toBe(dataset1UsageBeforeFinalApprove);
  const expectedLocalAppRowBytes = Buffer.byteLength(finalApproved.publicationId) + 256;
  expect(readWorkspaceUsage()).toBe(
    workspaceUsageBeforeWithdrawn - expectedLocalAppRowBytes - dataset2UsageBeforeFinalApprove,
  );
});

it("publishes, activates, invokes, withdraws, and deletes a two-Collection link app", async () => {
  const { f, multiCandidate, basePub } = await multiCollectionFixture();
  const owner = basePub.owner as { shareId: string; grantId: string; generation: number };
  const usage = () => ({
    workspace: Number(
      f.storage.db
        .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='w'")
        .get()!.usage_bytes,
    ),
    datasets: Object.fromEntries(
      f.storage.db
        .prepare(
          "SELECT dataset_id, storage_bytes FROM sync_relay_dataset_usage WHERE workspace_id='w'",
        )
        .all()
        .map((row) => [String(row.dataset_id), Number(row.storage_bytes)]),
    ),
  });
  const bindingBytes = (appId: string) =>
    Object.fromEntries(
      f.storage.db
        .prepare(
          "SELECT dataset_id, sum(length(CAST(binding_json AS BLOB)) + length(CAST(app_id AS BLOB)) + 256) AS bytes FROM dohc_dataset_bindings WHERE workspace_id='w' AND app_id=? GROUP BY dataset_id",
        )
        .all(appId)
        .map((row) => [String(row.dataset_id), Number(row.bytes)]),
    );
  const published = await f.http("w/app-publications", {
    shareId: owner.shareId,
    grantId: owner.grantId,
    expectedGrantGeneration: owner.generation,
    expectedCurrentPublicationId: basePub.publicationId,
    candidate: multiCandidate,
  });
  expect(published.status).toBe(200);
  const app = (await published.json()) as { publicationId: string; authorityRevision: number };
  let authorityRevision = app.authorityRevision;
  const invoke = (dataset: string, input: unknown, idempotencyKey: string) =>
    f.http(
      `link/app-publications/${app.publicationId}/backend/invoke`,
      { authorityRevision, dataset, operation: "submit", input, idempotencyKey },
      f.publicHeaders,
    );
  const activate = () =>
    f.http(`w/app-publications/${app.publicationId}/backend/activate`, { authorityRevision });
  expect((await invoke("expenses", { name: "Early" }, "early")).status).toBe(404);
  // The earlier version's link keeps opening it until the new version's Collections are bound.
  const openedFrom = async (publicationId: string) =>
    (
      await (
        await f.http(`link/app-publications/${publicationId}`, undefined, f.publicHeaders)
      ).json()
    ).publicationId;
  expect(await openedFrom(basePub.publicationId)).toBe(basePub.publicationId);

  const activated = await activate();
  expect(activated.status).toBe(200);
  expect(await openedFrom(basePub.publicationId)).toBe(app.publicationId);
  expect(await activated.json()).toEqual({
    publicationId: app.publicationId,
    authorityRevision,
    datasetIds: [id(1), id(101)],
  });
  expect(Object.keys(bindingBytes(app.publicationId)).sort()).toEqual([id(1), id(101)]);
  expect((await invoke("expenses", { name: "Shared" }, "expense-1")).status).toBe(200);
  expect((await invoke("workouts", { title: "Run" }, "workout-1")).status).toBe(200);
  expect((await invoke("other", { title: "Run" }, "other-1")).status).toBe(404);
  expect(
    (
      await f.http(
        `link/app-publications/${app.publicationId}/backend/events?authorityRevision=${authorityRevision}&since=&hold=0`,
        undefined,
        f.publicHeaders,
      )
    ).status,
  ).toBe(404);

  const beforeWithdraw = usage(),
    bound = bindingBytes(app.publicationId);
  const withdrawn = await f.http(`w/app-publications/${app.publicationId}/withdraw`, {
    expectedAuthorityRevision: authorityRevision,
  });
  expect(withdrawn.status).toBe(200);
  authorityRevision = ((await withdrawn.json()) as { authorityRevision: number }).authorityRevision;
  expect(bindingBytes(app.publicationId)).toEqual({});
  expect(usage()).toEqual({
    workspace: beforeWithdraw.workspace - bound[id(1)]! - bound[id(101)]!,
    datasets: {
      [id(1)]: beforeWithdraw.datasets[id(1)]! - bound[id(1)]!,
      [id(101)]: beforeWithdraw.datasets[id(101)]! - bound[id(101)]!,
    },
  });
  expect((await invoke("expenses", { name: "Late" }, "late")).status).toBe(404);

  const reactivated = await f.http(`w/app-publications/${app.publicationId}/reactivate`, {
    expectedAuthorityRevision: authorityRevision,
  });
  expect(reactivated.status).toBe(200);
  authorityRevision = ((await reactivated.json()) as { authorityRevision: number })
    .authorityRevision;
  const beforeDelete = usage();
  expect((await activate()).status).toBe(200);
  expect((await invoke("workouts", { title: "Again" }, "workout-2")).status).toBe(200);
  expect((await f.http(`w/datasets/${id(101)}/archive`, {})).status).toBe(200);
  const preview = (await (await f.http(`w/datasets/${id(101)}/delete-preview`)).json()) as {
    cursor: unknown;
    reviewToken: string;
  };
  expect(
    (
      await f.http(`w/datasets/${id(101)}/delete`, {
        expected: preview.cursor,
        reviewToken: preview.reviewToken,
        acknowledge: true,
      })
    ).status,
  ).toBe(200);
  expect(bindingBytes(app.publicationId)).toEqual({});
  // A deleted Collection stays refused, while one this server never held reads as new.
  expect((await f.http(`w/datasets/${id(101)}/artifacts`)).status).toBe(409);
  expect((await f.http(`w/datasets/${id(102)}/artifacts`)).status).toBe(404);
  expect(usage()).toEqual({
    workspace: beforeDelete.workspace - beforeDelete.datasets[id(101)]!,
    datasets: { [id(1)]: beforeDelete.datasets[id(1)]! },
  });
  expect((await invoke("expenses", { name: "Orphan" }, "orphan")).status).toBe(404);
});

it("does not commit local-app approval when the request aborts during desktop session lookup", async () => {
  let releaseSession!: () => void;
  let sessionLookedUp!: () => void;
  const lookedUp = new Promise<void>((resolve) => (sessionLookedUp = resolve));
  const f = await httpFixture(undefined, true, limits, definition, {
    resolveAccountSession: async () => {
      sessionLookedUp();
      await new Promise<void>((resolve) => (releaseSession = resolve));
      return {
        userId: "owner",
        sessionId: "desktop",
        expiresAtMs: Number.MAX_SAFE_INTEGER,
        clientKind: "desktop",
      };
    },
  });
  await f.activate();
  const { candidate: published } = f.storage.readAppPublication({
    workspaceId: "w",
    publicationId: f.publicationId,
    ownerUserId: "owner",
    limits,
  });
  const candidate = {
    ...published,
    capabilities: [],
    external: parseAppExternalDeclaration({
      events: {
        method: "GET",
        url: "https://us.posthog.com/api/events/",
        secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
      },
    }),
  };
  const abort = new AbortController();
  const pending = f.handler(
    new Request("https://relay/sync/w/local-apps", {
      method: "POST",
      headers: { authorization: "Bearer owner", "content-type": "application/json" },
      body: JSON.stringify({ localApp: candidate }),
      signal: abort.signal,
    }),
  );
  await lookedUp;
  abort.abort();
  releaseSession();
  await pending.catch(() => undefined);
  const rows = f.storage.db
    .prepare("SELECT app_id FROM sync_relay_local_dataset_apps WHERE workspace_id='w'")
    .all();
  expect(rows).toEqual([]);
});

// App sign-in runs against the dev Postgres in a throwaway schema, as workspace-auth's tests do. Without a reachable
// Postgres these tests skip, unless DOHC_REQUIRE_POSTGRES=1 makes that a failure.
const POSTGRES_URL = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;
const pgAvailable = await postgresAvailable(POSTGRES_URL);

describe.skipIf(!pgAvailable)("a share-link visitor's app sign-in", () => {
  const SHARE_WEB = "https://share.test",
    EXCHANGE_KEY = "app-sign-in-relay-exchange-key-at-least-32";
  const schema = `relay_app_sign_in_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const connect = () =>
    new Pool({ connectionString: POSTGRES_URL, options: `-c search_path=${schema}` });
  let pool: Pool;
  beforeAll(async () => {
    pool = connect();
    await pool.query(`create schema "${schema}"`);
    const migrations = new URL(
      "../../../packages/workspace-postgres/src/db/migrations/",
      import.meta.url,
    );
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort())
      await pool.query(await readFile(new URL(file, migrations), "utf8"));
  });
  afterAll(async () => {
    await pool?.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined);
    await pool?.end().catch(() => undefined);
  });

  // Each visitor keeps their own requests: submit stamps them, and read returns only theirs.
  const ruled = structuredClone(definition);
  ruled.tables[0]!.fields[2] = {
    fieldId: id(7),
    name: "Placed by",
    sqlColumn: "receipt",
    type: "text",
    required: false,
    unique: false,
  };
  ruled.operations[0] = {
    ...ruled.operations[0]!,
    rowStamp: { fieldId: id(7), value: "caller.id" },
  };
  ruled.operations[1] = {
    ...ruled.operations[1]!,
    access: "link",
    rowFilter: { fieldId: id(7), equals: "caller.id" },
  };
  const ruledArtifacts = {
    schemaSql:
      "CREATE TABLE requests(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,receipt TEXT,_record_version INTEGER NOT NULL DEFAULT 1);",
    operationSource: generateDatasetOperations(ruled),
  };

  it("signs a visitor in through share-web, and gives row rules their sign-in alone", async () => {
    const own = connect();
    const sent: EmailMessage[] = [];
    const appAuth = createAppAuth({
      pool: own,
      secret: "relay-app-sign-in-test-secret-0123456789",
      siteOrigin: SHARE_WEB,
      sendEmail: async (message) => void sent.push(message),
    });
    const f = await httpFixture(
      undefined,
      true,
      limits,
      ruled,
      {
        appAuth,
        shareWebOrigin: SHARE_WEB,
        relayExchangeKey: EXCHANGE_KEY,
        sendShareInvitationEmail: async () => {},
      },
      undefined,
      ruledArtifacts,
    );
    expect((await f.activate()).status).toBe(200);
    const publicationId = f.publish(undefined, true);
    expect((await f.http(`${f.path}/binding`, { publicationId, enabled: true })).status).toBe(200);
    const shareWeb = {
      ...f.publicHeaders,
      origin: SHARE_WEB,
      "x-dohc-relay-exchange-key": EXCHANGE_KEY,
      "x-dohc-relay-client-ip": "203.0.113.7",
    };
    const withSession = (token: string) => ({ ...shareWeb, "x-dohc-app-user-session": token });
    const step = (name: string, body: unknown, headers: Record<string, string> = shareWeb) =>
      f.http(`link/app-publications/${publicationId}/sign-in/${name}`, body, headers);
    const lastCode = () => /^\d{6}$/m.exec(sent.at(-1)!.text)![0];
    async function signIn(email: string) {
      expect(await (await step("code", { email })).json()).toEqual({ ok: true });
      const verified = await step("verify", { email, code: lastCode() });
      expect(verified.status).toBe(200);
      return (await verified.json()) as { appUserId: string; email: string; sessionToken: string };
    }
    const call = (operation: string, input: unknown, headers: Record<string, string>) =>
      f.http(
        `link/app-publications/${publicationId}/backend/invoke`,
        { authorityRevision: 1, operation, input, idempotencyKey: crypto.randomUUID() },
        headers,
      );
    const order = (name: string, headers: Record<string, string>) =>
      call("submit", { values: { [id(4)]: name } }, headers);
    const names = async (headers: Record<string, string>) =>
      (
        (await (await call("read", {}, headers)).json()).result.rows as {
          values: Record<string, string>;
        }[]
      ).map((row) => row.values[id(4)]);

    const anonymous = await order("Anonymous", f.publicHeaders);
    expect(anonymous.status).toBe(409);
    expect(await anonymous.json()).toMatchObject({ code: "sign_in_required" });
    const ada = await signIn("ada@example.test");
    // The email names no one, so a link visitor never learns the owner's address from it.
    expect(sent.at(-1)!.text).toContain("to sign in to an app. It works for");
    const bob = await signIn("bob@example.test");
    expect((await order("Ada's order", withSession(ada.sessionToken))).status).toBe(200);
    expect((await order("Bob's order", withSession(bob.sessionToken))).status).toBe(200);
    expect(await names(withSession(ada.sessionToken))).toEqual(["Ada's order"]);
    expect(await names(withSession(bob.sessionToken))).toEqual(["Bob's order"]);
    expect(await (await step("session", {}, withSession(ada.sessionToken))).json()).toEqual({
      user: { appUserId: ada.appUserId, email: "ada@example.test" },
    });

    // Only share-web, with its exchange key and no cookie, may name a session or sign anyone in.
    for (const headers of [
      { ...f.publicHeaders, "x-dohc-app-user-session": ada.sessionToken },
      { ...withSession(ada.sessionToken), "x-dohc-relay-exchange-key": "x".repeat(42) },
      { ...withSession(ada.sessionToken), origin: "https://elsewhere.test" },
      { ...withSession(ada.sessionToken), cookie: "dohc=1" },
      withSession("not-a-session"),
    ]) {
      expect((await order("Forged", headers)).status).toBe(404);
      expect((await step("session", {}, headers)).status).toBe(404);
    }
    expect((await step("code", { email: "eve@example.test" }, f.publicHeaders)).status).toBe(404);
    expect(
      (
        await step(
          "code",
          { email: "eve@example.test" },
          { ...shareWeb, "x-dohc-link-profile-secret": "short" },
        )
      ).status,
    ).toBe(404);
    expect((await step("session", {})).status).toBe(404);

    // Wrong input and wrong codes are answered, for the sign-in form to show.
    expect((await step("code", { email: "ada@example.test", name: "Ada" })).status).toBe(400);
    const wrong = await step("verify", { email: "bob@example.test", code: "000000" });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ code: "APP_SIGN_IN_CODE_WRONG" });

    // A session for another share's apps names nobody here.
    const elsewhere = { workspaceId: "w", appScopeId: "other-share", clientAddress: "203.0.113.7" };
    await appAuth.sendCode({ ...elsewhere, ownerUserId: "owner", email: "ada@example.test" });
    const other = await appAuth.verifyCode({
      ...elsewhere,
      email: "ada@example.test",
      code: lastCode(),
    });
    if (!other.ok) throw new Error(other.message);
    expect(await (await step("session", {}, withSession(other.sessionToken))).json()).toEqual({
      user: null,
    });
    expect((await order("Elsewhere", withSession(other.sessionToken))).status).toBe(409);

    // Signing out ends that session on this link, and no one else's.
    expect((await step("sign-out", {}, withSession(ada.sessionToken))).status).toBe(204);
    expect(await (await step("session", {}, withSession(ada.sessionToken))).json()).toEqual({
      user: null,
    });
    expect(await (await order("After", withSession(ada.sessionToken))).json()).toMatchObject({
      code: "sign_in_required",
    });
    expect(await names(withSession(bob.sessionToken))).toEqual(["Bob's order"]);

    // When the sign-in database fails, the visitor gets the relay's plain failure, never a signed-out answer.
    await own.end();
    expect((await order("Down", withSession(bob.sessionToken))).status).toBe(503);
    expect((await step("session", {}, withSession(bob.sessionToken))).status).toBe(503);
  });

  it("lets only the link's owner list the people signed in to its apps, and remove one", async () => {
    const own = connect();
    const sent: EmailMessage[] = [];
    const appAuth = createAppAuth({
      pool: own,
      secret: "relay-app-sign-in-test-secret-0123456789",
      siteOrigin: SHARE_WEB,
      sendEmail: async (message) => void sent.push(message),
    });
    const f = await httpFixture(
      undefined,
      true,
      limits,
      ruled,
      {
        appAuth,
        shareWebOrigin: SHARE_WEB,
        relayExchangeKey: EXCHANGE_KEY,
        sendShareInvitationEmail: async () => {},
      },
      undefined,
      ruledArtifacts,
    );
    expect((await f.activate()).status).toBe(200);
    const publicationId = f.publish(undefined, true);
    expect((await f.http(`${f.path}/binding`, { publicationId, enabled: true })).status).toBe(200);
    const shareWeb = {
      ...f.publicHeaders,
      origin: SHARE_WEB,
      "x-dohc-relay-exchange-key": EXCHANGE_KEY,
      "x-dohc-relay-client-ip": "203.0.113.7",
    };
    const step = (name: string, body: unknown, headers: Record<string, string> = shareWeb) =>
      f.http(`link/app-publications/${publicationId}/sign-in/${name}`, body, headers);
    async function signIn(email: string) {
      expect(await (await step("code", { email })).json()).toEqual({ ok: true });
      const code = /^\d{6}$/m.exec(sent.at(-1)!.text)![0];
      return (await (await step("verify", { email, code })).json()) as {
        appUserId: string;
        sessionToken: string;
      };
    }
    const session = async (token: string) =>
      (await (await step("session", {}, { ...shareWeb, "x-dohc-app-user-session": token })).json())
        .user;
    const people = (as = "owner", query = "") =>
      f.http(`w/app-users/s${query}`, undefined, { authorization: `Bearer ${as}` });
    const remove = (appUserId: string, as = "owner") =>
      f.handler(
        new Request(`https://relay/sync/w/app-users/s/${appUserId}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${as}` },
        }),
      );
    const ada = await signIn("ada@example.test");
    const bob = await signIn("bob@example.test");

    const listed = await people();
    expect(listed.headers.get("cache-control")).toBe("private, no-store");
    const { users } = (await listed.json()) as { users: { appUserId: string; email: string }[] };
    expect(users.map((user) => user.email).sort()).toEqual([
      "ada@example.test",
      "bob@example.test",
    ]);
    const page = await (await people("owner", "?limit=1")).json();
    expect(page.users).toHaveLength(1);
    expect(page.nextAppUserId).toBe(page.users[0].appUserId);

    // A workspace member or a stranger learns nothing, and another share has its own people.
    for (const as of ["helper", "stranger"]) {
      expect((await people(as)).status).toBe(404);
      expect((await remove(ada.appUserId, as)).status).toBe(404);
    }
    expect((await f.http("w/app-users/other-share")).status).toBe(404);
    for (const query of [
      "?limit=0",
      "?limit=101",
      "?limit=1&limit=2",
      "?after=1",
      "?afterAppUserId=x",
      "?afterAppUserId=",
    ])
      expect((await people("owner", query)).status, query).toBe(400);
    expect((await f.http("w/app-users/s", {})).status).toBe(405);
    expect((await f.http(`w/app-users/s/${ada.appUserId}`)).status).toBe(405);
    expect((await f.http("w/app-users/s/not-a-person")).status).toBe(404);

    // Removing a person ends their session there, and no one else's.
    expect(await (await remove(ada.appUserId)).json()).toEqual({ removed: true });
    expect(await (await remove(ada.appUserId)).json()).toEqual({ removed: false });
    expect(await session(ada.sessionToken)).toBeNull();
    expect(await session(bob.sessionToken)).toMatchObject({ appUserId: bob.appUserId });
    expect((await (await people()).json()).users).toEqual([
      expect.objectContaining({ appUserId: bob.appUserId }),
    ]);
    await own.end();
  });

  it("gives an app that doesn't sign visitors in no one's sign-in, and signs no one in through it", async () => {
    const own = connect();
    const sent: EmailMessage[] = [];
    const appAuth = createAppAuth({
      pool: own,
      secret: "relay-app-sign-in-test-secret-0123456789",
      siteOrigin: SHARE_WEB,
      sendEmail: async (message) => void sent.push(message),
    });
    const f = await httpFixture(
      undefined,
      true,
      limits,
      ruled,
      { appAuth, shareWebOrigin: SHARE_WEB, relayExchangeKey: EXCHANGE_KEY },
      undefined,
      ruledArtifacts,
    );
    expect((await f.activate()).status).toBe(200);
    const publicationId = f.publish();
    expect((await f.http(`${f.path}/binding`, { publicationId, enabled: true })).status).toBe(200);
    // A visitor signed in to the share's apps through another app.
    const scope = { workspaceId: "w", appScopeId: "s", clientAddress: "203.0.113.7" };
    await appAuth.sendCode({ ...scope, ownerUserId: "owner", email: "ada@example.test" });
    const ada = await appAuth.verifyCode({
      ...scope,
      email: "ada@example.test",
      code: /^\d{6}$/m.exec(sent.at(-1)!.text)![0],
    });
    if (!ada.ok) throw new Error(ada.message);
    const shareWeb = {
      ...f.publicHeaders,
      origin: SHARE_WEB,
      "x-dohc-relay-exchange-key": EXCHANGE_KEY,
      "x-dohc-relay-client-ip": "203.0.113.7",
    };
    const read = await f.http(
      `link/app-publications/${publicationId}/backend/invoke`,
      { authorityRevision: 1, operation: "read", input: {}, idempotencyKey: crypto.randomUUID() },
      { ...shareWeb, "x-dohc-app-user-session": ada.sessionToken },
    );
    expect(await read.json()).toMatchObject({ code: "sign_in_required" });
    for (const [step, body] of [
      ["code", { email: "eve@example.test" }],
      ["session", {}],
    ] as const) {
      const refused = await f.http(`link/app-publications/${publicationId}/sign-in/${step}`, body, {
        ...shareWeb,
        "x-dohc-app-user-session": ada.sessionToken,
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({
        code: "app_sign_in_unavailable",
        message: "This app doesn't sign people in.",
      });
    }
    expect(sent).toHaveLength(1);
    await own.end();
  });

  it("tells a link visitor when this relay can't sign anyone in, and tells no one else", async () => {
    const f = await httpFixture(
      undefined,
      true,
      limits,
      ruled,
      { shareWebOrigin: SHARE_WEB, relayExchangeKey: EXCHANGE_KEY },
      undefined,
      ruledArtifacts,
    );
    expect((await f.activate()).status).toBe(200);
    const publicationId = f.publish(undefined, true);
    expect((await f.http(`${f.path}/binding`, { publicationId, enabled: true })).status).toBe(200);
    const code = (headers: Record<string, string>) =>
      f.http(
        `link/app-publications/${publicationId}/sign-in/code`,
        { email: "ada@example.test" },
        headers,
      );
    const shareWeb = {
      ...f.publicHeaders,
      origin: SHARE_WEB,
      "x-dohc-relay-exchange-key": EXCHANGE_KEY,
      "x-dohc-relay-client-ip": "203.0.113.7",
    };
    const refused = await code(shareWeb);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      code: "app_sign_in_unavailable",
      message: "This dohc server can't sign people in to apps.",
    });
    expect((await code(f.publicHeaders)).status).toBe(404);
  });
});

describe("guarded dataset deployment activation", () => {
  const buildCandidate = (f: Awaited<ReturnType<typeof httpFixture>>, sourceRevision: string) => {
    const previous = f.storage.readAppPublication({
      workspaceId: "w",
      publicationId: f.publicationId,
      ownerUserId: "owner",
      limits,
    });
    const capability = resolveAppDatasetCapability(
      {
        kind: "dataset",
        datasetId: id(1),
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationIds: [id(5), id(6), id(8)],
      },
      revision,
    );
    const candidate = {
      ...previous.candidate,
      sourceRevision,
      files: previous.candidate.files.filter((file) => file.path === "bundle.js"),
      capabilities: [capability],
    };
    const digest = (domain: string, value: unknown) =>
      createHash("sha256")
        .update(JSON.stringify([domain, value]))
        .digest("hex");
    candidate.bundleDigest = digest("dohc-app-bundle-v1", candidate.files);
    candidate.buildDigest = digest("dohc-app-build-v1", {
      sourceDigest: candidate.sourceDigest,
      dependencyLockDigest: candidate.dependencyLockDigest,
      compiler: candidate.compilerIdentity,
      bundleDigest: candidate.bundleDigest,
    });
    return candidate;
  };

  it("keeps guarded candidates pending and inaccessible until activation commits, and leaves v1 live on binding revocation", async () => {
    const f = await httpFixture();
    expect((await f.activate()).status).toBe(200);
    // Publish and activate v1 on the link.
    const v1Resp = await f.http("w/app-publications", {
      shareId: "s",
      grantId: "g",
      expectedGrantGeneration: 1,
      expectedCurrentPublicationId: f.publicationId,
      candidate: buildCandidate(f, "1".repeat(64)),
    });
    expect(v1Resp.status).toBe(200);
    const v1 = (await v1Resp.json()) as {
      publicationId: string;
      authorityRevision: number;
      active: boolean;
    };
    expect(v1.active).toBe(true);
    expect(
      (
        await f.http(`w/app-publications/${v1.publicationId}/backend/activate`, {
          authorityRevision: v1.authorityRevision,
        })
      ).status,
    ).toBe(200);
    // Listing reports effective active dataset bindings.
    const listedV1 = (await (await f.http("w/app-publications?appRoot=app")).json()) as {
      publications: Array<{
        publicationId: string;
        active: boolean;
        datasetBindings: Array<{ datasetId: string; active: boolean }>;
      }>;
    };
    const v1Row = listedV1.publications.find((row) => row.publicationId === v1.publicationId);
    expect(v1Row).toMatchObject({
      active: true,
      datasetBindings: [{ datasetId: id(1), active: true }],
    });
    const feedBeforeV2 = readPublicationFeed(f.storage, 0, 100);

    // Guarded deploy of v2 starts pending and stays inaccessible until backend/activate commits.
    const v2Candidate = buildCandidate(f, "2".repeat(64));
    const v2Resp = await f.http("w/app-publications", {
      shareId: "s",
      grantId: "g",
      expectedGrantGeneration: 1,
      expectedCurrentPublicationId: v1.publicationId,
      requireActiveBindingsFrom: v1.publicationId,
      candidate: v2Candidate,
    });
    expect(v2Resp.status).toBe(200);
    const v2 = (await v2Resp.json()) as {
      publicationId: string;
      authorityRevision: number;
      active: boolean;
      pendingActivation?: boolean;
    };
    expect(v2.active).toBe(false);
    expect(v2.pendingActivation).toBe(true);
    // Pending v2 is 404 on link API, hidden from list, absent from publication feed, and cannot be reactivated.
    expect(
      (await f.http(`link/app-publications/${v2.publicationId}`, undefined, f.publicHeaders))
        .status,
    ).toBe(404);
    expect(
      (
        await f.http(
          `link/app-publications/${v2.publicationId}/backend/invoke`,
          {
            authorityRevision: v2.authorityRevision,
            operation: "submit",
            input: { name: "pending" },
            idempotencyKey: "pending-1",
          },
          f.publicHeaders,
        )
      ).status,
    ).toBe(404);
    const listedWhilePending = (await (await f.http("w/app-publications?appRoot=app")).json()) as {
      publications: Array<{ publicationId: string }>;
    };
    expect(
      listedWhilePending.publications.some((row) => row.publicationId === v2.publicationId),
    ).toBe(false);
    expect(readPublicationFeed(f.storage, feedBeforeV2.nextAfter, 100).items).toEqual([]);
    expect(
      (
        await f.http(`w/app-publications/${v2.publicationId}/reactivate`, {
          expectedAuthorityRevision: v2.authorityRevision,
        })
      ).status,
    ).toBe(404);

    // Revoke v1's dataset binding before v2 activates.
    expect(
      (await f.http(`${f.path}/binding`, { publicationId: v1.publicationId, enabled: false }))
        .status,
    ).toBe(200);
    const listedUnbound = (await (await f.http("w/app-publications?appRoot=app")).json()) as {
      publications: Array<{
        publicationId: string;
        datasetBindings: Array<{ datasetId: string; active: boolean }>;
      }>;
    };
    expect(
      listedUnbound.publications.find((row) => row.publicationId === v1.publicationId)
        ?.datasetBindings,
    ).toEqual([{ datasetId: id(1), active: false }]);

    // Activation fails 409 both with and without requireActiveBindingsFrom (server remembers the guard).
    expect(
      (
        await f.http(`w/app-publications/${v2.publicationId}/backend/activate`, {
          authorityRevision: v2.authorityRevision,
          requireActiveBindingsFrom: v1.publicationId,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await f.http(`w/app-publications/${v2.publicationId}/backend/activate`, {
          authorityRevision: v2.authorityRevision,
        })
      ).status,
    ).toBe(409);

    // Rejected v2 remains 404 on link API, unbound, absent from list & feed; v1 remains live.
    expect(
      (await f.http(`link/app-publications/${v2.publicationId}`, undefined, f.publicHeaders))
        .status,
    ).toBe(404);
    expect(
      (await f.http(`link/app-publications/${v1.publicationId}`, undefined, f.publicHeaders))
        .status,
    ).toBe(200);
    expect(
      f.storage.db
        .prepare("SELECT 1 FROM dohc_dataset_bindings WHERE workspace_id='w' AND app_id=?")
        .get(v2.publicationId),
    ).toBeUndefined();
    expect(readPublicationFeed(f.storage, feedBeforeV2.nextAfter, 100).items).toEqual([]);

    // A fresh guarded publish against v1 also returns 409 because v1 is unbound.
    const guardedRetry = await f.http("w/app-publications", {
      shareId: "s",
      grantId: "g",
      expectedGrantGeneration: 1,
      expectedCurrentPublicationId: v1.publicationId,
      requireActiveBindingsFrom: v1.publicationId,
      candidate: buildCandidate(f, "3".repeat(64)),
    });
    expect(guardedRetry.status).toBe(409);

    // Owner explicitly confirms the same v2 bundle (no requireActiveBindingsFrom) against v1.
    const confirmedResp = await f.http("w/app-publications", {
      shareId: "s",
      grantId: "g",
      expectedGrantGeneration: 1,
      expectedCurrentPublicationId: v1.publicationId,
      candidate: v2Candidate,
    });
    expect(confirmedResp.status).toBe(200);
    const confirmed = (await confirmedResp.json()) as {
      publicationId: string;
      authorityRevision: number;
      active: boolean;
    };
    expect(confirmed.publicationId).toBe(v2.publicationId);
    expect(confirmed.active).toBe(true);
    expect(confirmed.authorityRevision).toBe(2);
    expect(
      (
        await f.http(`w/app-publications/${confirmed.publicationId}/backend/activate`, {
          authorityRevision: confirmed.authorityRevision,
        })
      ).status,
    ).toBe(200);
    expect(
      (await f.http(`link/app-publications/${confirmed.publicationId}`, undefined, f.publicHeaders))
        .status,
    ).toBe(200);

    // Happy-path guarded deploy from v2 -> v3 commits atomically when v2's binding stays active.
    const feedBeforeV3 = readPublicationFeed(f.storage, 0, 100);
    const v3Resp = await f.http("w/app-publications", {
      shareId: "s",
      grantId: "g",
      expectedGrantGeneration: 1,
      expectedCurrentPublicationId: confirmed.publicationId,
      requireActiveBindingsFrom: confirmed.publicationId,
      candidate: buildCandidate(f, "4".repeat(64)),
    });
    expect(v3Resp.status).toBe(200);
    const v3 = (await v3Resp.json()) as {
      publicationId: string;
      authorityRevision: number;
      active: boolean;
      pendingActivation?: boolean;
    };
    expect(v3.active).toBe(false);
    expect(v3.pendingActivation).toBe(true);
    expect(
      (
        await f.http(`w/app-publications/${v3.publicationId}/backend/activate`, {
          authorityRevision: v3.authorityRevision,
          requireActiveBindingsFrom: confirmed.publicationId,
        })
      ).status,
    ).toBe(200);
    expect(
      (await f.http(`link/app-publications/${v3.publicationId}`, undefined, f.publicHeaders))
        .status,
    ).toBe(200);
    expect(
      (
        await f.http(
          `link/app-publications/${v3.publicationId}/backend/invoke`,
          {
            authorityRevision: v3.authorityRevision,
            operation: "submit",
            input: { name: "ok" },
            idempotencyKey: "ok-v3",
          },
          f.publicHeaders,
        )
      ).status,
    ).toBe(200);
    const feedAfterV3 = readPublicationFeed(f.storage, feedBeforeV3.nextAfter, 100).items;
    expect(feedAfterV3.map((item) => [item.publicationId, item.eventType])).toEqual([
      [v3.publicationId, "published"],
      [confirmed.publicationId, "withdrawn"],
    ]);
  });

  it("cancels pending activation on withdrawal and preserves successor redirects until guarded reactivation commits", async () => {
    const f = await httpFixture();
    expect((await f.activate()).status).toBe(200);
    const v1 = (await (
      await f.http("w/app-publications", {
        shareId: "s",
        grantId: "g",
        expectedGrantGeneration: 1,
        expectedCurrentPublicationId: f.publicationId,
        candidate: buildCandidate(f, "1".repeat(64)),
      })
    ).json()) as { publicationId: string; authorityRevision: number };
    expect(
      (
        await f.http(`w/app-publications/${v1.publicationId}/backend/activate`, {
          authorityRevision: v1.authorityRevision,
        })
      ).status,
    ).toBe(200);

    // Guarded v2 withdrawn before activation cancels its pending state, stays unreadable via the
    // publication feed before and after withdrawal, and never enters rollback history.
    const v2Candidate = buildCandidate(f, "2".repeat(64));
    const v2FileSha = v2Candidate.files[0]!.sha256;
    const v2 = (await (
      await f.http("w/app-publications", {
        shareId: "s",
        grantId: "g",
        expectedGrantGeneration: 1,
        expectedCurrentPublicationId: v1.publicationId,
        requireActiveBindingsFrom: v1.publicationId,
        candidate: v2Candidate,
      })
    ).json()) as { publicationId: string; authorityRevision: number };
    expect(readPublicationFeedFile(f.storage, v2.publicationId, v2FileSha)).toBeNull();
    const withdrawn = await f.http(`w/app-publications/${v2.publicationId}/withdraw`, {
      expectedAuthorityRevision: v2.authorityRevision,
    });
    expect(withdrawn.status).toBe(200);
    expect(await withdrawn.json()).toMatchObject({
      publicationId: v2.publicationId,
      active: false,
      authorityRevision: v2.authorityRevision + 1,
    });
    expect(readPublicationFeedFile(f.storage, v2.publicationId, v2FileSha)).toBeNull();
    for (const rev of [v2.authorityRevision, v2.authorityRevision + 1]) {
      expect(
        (
          await f.http(`w/app-publications/${v2.publicationId}/backend/activate`, {
            authorityRevision: rev,
            requireActiveBindingsFrom: v1.publicationId,
          })
        ).status,
      ).toBe(404);
    }

    // Activate v3 to supersede v1 so v1 forwards to v3; cancelled v2 must not appear in rollback history.
    const v3 = (await (
      await f.http("w/app-publications", {
        shareId: "s",
        grantId: "g",
        expectedGrantGeneration: 1,
        expectedCurrentPublicationId: v1.publicationId,
        candidate: buildCandidate(f, "3".repeat(64)),
      })
    ).json()) as { publicationId: string; authorityRevision: number };
    // Self-referential requireActiveBindingsFrom cannot satisfy itself on an unbound candidate.
    expect(
      (
        await f.http(`w/app-publications/${v3.publicationId}/backend/activate`, {
          authorityRevision: v3.authorityRevision,
          requireActiveBindingsFrom: v3.publicationId,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await f.http(`w/app-publications/${v3.publicationId}/backend/activate`, {
          authorityRevision: v3.authorityRevision,
        })
      ).status,
    ).toBe(200);
    const listedAfterV3 = (await (await f.http("w/app-publications?appRoot=app")).json()) as {
      publications: Array<{ publicationId: string; active: boolean; createdAtMs: number }>;
    };
    expect(listedAfterV3.publications.some((row) => row.publicationId === v2.publicationId)).toBe(
      false,
    );
    const newestInactive = listedAfterV3.publications
      .filter((row) => !row.active)
      .sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
    expect(newestInactive?.publicationId).toBe(v1.publicationId);
    const v1AfterReplace = (await (
      await f.http(`w/app-publications/${v1.publicationId}`)
    ).json()) as { authorityRevision: number };

    // Guarded reactivation of v1 keeps its successor pointer to v3 intact while pending and after a 409 failure.
    const reactivating = await f.http(`w/app-publications/${v1.publicationId}/reactivate`, {
      expectedAuthorityRevision: v1AfterReplace.authorityRevision,
      expectedCurrentPublicationId: v3.publicationId,
      requireActiveBindingsFrom: v3.publicationId,
    });
    expect(reactivating.status).toBe(200);
    const pendingV1 = (await reactivating.json()) as {
      authorityRevision: number;
      active: boolean;
      pendingActivation?: boolean;
    };
    expect(pendingV1).toMatchObject({ active: false, pendingActivation: true });
    const v1ForwardWhilePending = await f.http(
      `link/app-publications/${v1.publicationId}`,
      undefined,
      f.publicHeaders,
    );
    expect(v1ForwardWhilePending.status).toBe(200);
    expect((await v1ForwardWhilePending.json()).publicationId).toBe(v3.publicationId);

    // Revoke v3's binding so activation returns 409; v1 still forwards to v3.
    expect(
      (await f.http(`${f.path}/binding`, { publicationId: v3.publicationId, enabled: false }))
        .status,
    ).toBe(200);
    expect(
      (
        await f.http(`w/app-publications/${v1.publicationId}/backend/activate`, {
          authorityRevision: pendingV1.authorityRevision,
          requireActiveBindingsFrom: v3.publicationId,
        })
      ).status,
    ).toBe(409);
    const v1ForwardAfter409 = await f.http(
      `link/app-publications/${v1.publicationId}`,
      undefined,
      f.publicHeaders,
    );
    expect(v1ForwardAfter409.status).toBe(200);
    expect((await v1ForwardAfter409.json()).publicationId).toBe(v3.publicationId);

    // Redeploying cancelled v2 advances authorityRevision past 1 and 2 so a stale withdrawal cannot take it down.
    const redeployedV2Resp = await f.http("w/app-publications", {
      shareId: "s",
      grantId: "g",
      expectedGrantGeneration: 1,
      expectedCurrentPublicationId: v3.publicationId,
      candidate: v2Candidate,
    });
    expect(redeployedV2Resp.status).toBe(200);
    const redeployedV2 = (await redeployedV2Resp.json()) as {
      publicationId: string;
      authorityRevision: number;
      active: boolean;
    };
    expect(redeployedV2.publicationId).toBe(v2.publicationId);
    expect(redeployedV2.authorityRevision).toBe(3);
    expect(redeployedV2.active).toBe(true);
    expect(
      (
        await f.http(`w/app-publications/${redeployedV2.publicationId}/backend/activate`, {
          authorityRevision: redeployedV2.authorityRevision,
        })
      ).status,
    ).toBe(200);
    // Stale withdrawals at revision 1 (initial pending) or 2 (cancellation) must return 409 and keep v2 live.
    for (const staleRev of [1, 2]) {
      expect(
        (
          await f.http(`w/app-publications/${redeployedV2.publicationId}/withdraw`, {
            expectedAuthorityRevision: staleRev,
          })
        ).status,
      ).toBe(409);
    }
    expect(
      (
        await f.http(
          `link/app-publications/${redeployedV2.publicationId}`,
          undefined,
          f.publicHeaders,
        )
      ).status,
    ).toBe(200);

    // Guarded publish -> withdraw -> operator takedown preserves the cancellation tombstone so the
    // never-activated build stays out of the owner's publication list and publication feed.
    const v5Candidate = buildCandidate(f, "5".repeat(64));
    const v5FileSha = v5Candidate.files[0]!.sha256;
    const v5 = (await (
      await f.http("w/app-publications", {
        shareId: "s",
        grantId: "g",
        expectedGrantGeneration: 1,
        expectedCurrentPublicationId: redeployedV2.publicationId,
        requireActiveBindingsFrom: redeployedV2.publicationId,
        candidate: v5Candidate,
      })
    ).json()) as { publicationId: string; authorityRevision: number };
    expect(
      (
        await f.http(`w/app-publications/${v5.publicationId}/withdraw`, {
          expectedAuthorityRevision: v5.authorityRevision,
        })
      ).status,
    ).toBe(200);
    f.storage.disableAppPublication({
      publicationId: v5.publicationId,
      reason: "Operator takedown after cancellation",
      nowMs: 21,
    });
    expect(readPublicationFeedFile(f.storage, v5.publicationId, v5FileSha)).toBeNull();
    const listedAfterCancelledTakedown = (await (
      await f.http("w/app-publications?appRoot=app")
    ).json()) as { publications: Array<{ publicationId: string }> };
    expect(
      listedAfterCancelledTakedown.publications.some(
        (row) => row.publicationId === v5.publicationId,
      ),
    ).toBe(false);
    // Lift hold so v4 takedown check below can publish cleanly.
    f.storage.liftAppPublishingHold(v5.publicationId);

    // Taking down a never-activated pending build must still leave its files unreadable via the publication feed.
    const v4Candidate = buildCandidate(f, "4".repeat(64));
    const v4FileSha = v4Candidate.files[0]!.sha256;
    const v4 = (await (
      await f.http("w/app-publications", {
        shareId: "s",
        grantId: "g",
        expectedGrantGeneration: 1,
        expectedCurrentPublicationId: redeployedV2.publicationId,
        requireActiveBindingsFrom: redeployedV2.publicationId,
        candidate: v4Candidate,
      })
    ).json()) as { publicationId: string; authorityRevision: number };
    expect(readPublicationFeedFile(f.storage, v4.publicationId, v4FileSha)).toBeNull();
    f.storage.disableAppPublication({
      publicationId: v4.publicationId,
      reason: "Operator test takedown",
      nowMs: 20,
    });
    expect(readPublicationFeedFile(f.storage, v4.publicationId, v4FileSha)).toBeNull();
  });
});
