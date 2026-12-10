import {
  parseAppExternalDeclaration,
  sortAppExternalOperations,
} from "@dohc/security-contract/app-external";
import type { SafeOutboundRequest } from "@dohc/service-http";
import { sealWorkspaceSecret, workspaceSecretKeyring } from "./workspaceSecretCrypto";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { type DatasetDefinition } from "@dohc/security-contract/dataset";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import {
  APP_PUBLICATION_MAX_BUNDLE_BYTES,
  APP_PUBLICATION_MAX_FILES,
  APP_PUBLICATION_MAX_METADATA_BYTES,
  type AppPublicationLimits,
} from "@dohc/security-contract/app-publication";
import { fixture, limits, pushFile } from "./datasetTestFixture";
import { createSyncRelayHandler } from "./server";
import { maxRequestBodyBytes, streamsRequestBody } from "./relayRoutes";
import { hashLinkBearer } from "./linkSecurity";
import { createDatasetJournal } from "@dohc/app-backend-runtime/journal";
import { encodeRecoveryManifest } from "@dohc/app-backend-runtime/recovery";
import type { AppRuntimeLauncher } from "@dohc/app-backend-runtime";
import { DatasetChangedError } from "@dohc/app-backend-runtime/dataset-error";
import { PersistentRuntimeError } from "@dohc/app-backend-runtime/persistent";
import { spawn } from "node:child_process";
import { response } from "./datasetRoutes";

import { ClientClosedRequest, serveFetchHandler, TokenBucketLimiter } from "@dohc/service-http";
import { guardRelayResponses } from "./relayResponseStanding";
import { hasRelayWriteObservers } from "./relayWriteChanges";
import { APP_BACKEND_PROFILE_HEADER } from "@dohc/security-contract/app-backend";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

it("transfers a recovery archive over 21 MiB through the production HTTP adapter", async () => {
  const source = await httpFixture(),
    target = await httpFixture();
  expect((await source.activate()).status).toBe(200);
  const owner = { kind: "named" as const, workspaceId: "w", userId: "owner" };
  const scope = { workspaceId: "w", datasetId: id(1) };
  for (let index = 0; index < 6; index++) {
    const bytes = Buffer.alloc(4 * 1024 * 1024, 0x61 + index);
    bytes.write("%PDF-");
    const uploaded = source.host.ownerUpload(owner, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      idempotencyKey: `large-file-${index}`,
      name: "receipt.pdf",
      contentType: "application/pdf",
      bytesBase64: bytes.toString("base64"),
    });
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
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Requests",
  schemaPath: "data/schema.sql",
  operationsPath: "data/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Requests",
      sqlName: "requests",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: id(4),
          name: "Name",
          sqlColumn: "name",
          type: "text",
          required: true,
          unique: false,
        },
        {
          fieldId: id(7),
          name: "Receipt",
          sqlColumn: "receipt",
          type: "attachment",
          required: false,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: id(5),
      name: "submit",
      label: "Submit",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4)],
    },
    {
      operationId: id(6),
      name: "read",
      label: "Read",
      tableId: id(2),
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
    {
      operationId: id(8),
      name: "receipt",
      label: "Receipt",
      tableId: id(2),
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [id(7)],
    },
  ],
};
const schemaSql =
  "CREATE TABLE requests(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,receipt TEXT);";
const operationSource = `globalThis.operations={submit(ctx,input){if(input.name==='boom')throw new TypeError('x is undefined');if(input.fileId)ctx.files.attach(input.fileId);if(!input.name)ctx.refuse('missing_name','A name is required.');ctx.db.execute('INSERT INTO requests VALUES(?,?,?)',[ctx.requestId,input.name,input.fileId??null]);return {accepted:true};},read(ctx){return ctx.db.query('SELECT * FROM requests ORDER BY id');},receipt(ctx,input){const row=ctx.db.query('SELECT receipt FROM requests WHERE receipt=?',[input.fileId])[0];if(!row)ctx.refuse('missing_receipt','Receipt unavailable.');return {fileId:row.receipt};}};`;
const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });

it("returns the helper's request limit over the real HTTP adapter", async () => {
  const f = await httpFixture();
  expect((await f.activate()).status).toBe(200);
  const server = serveFetchHandler({
    handler: guardRelayResponses(f.storage, f.handler),
    maxBodyBytes: maxRequestBodyBytes,
    streamBody: streamsRequestBody,
    oversized: () => new Response(null, { status: 413 }),
    failure: () => new Response(null, { status: 500 }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing server address.");
  const response = await fetch(`http://127.0.0.1:${address.port}/sync/${f.path}/invoke`, {
    method: "POST",
    headers: { authorization: "Bearer helper", "content-type": "application/json" },
    body: JSON.stringify({ input: "x".repeat(400_000) }),
  });
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({
    error: expect.stringMatching(/131072 bytes.*\d+ bytes/),
  });
});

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
) {
  const revision = describeDatasetRevision({
    definition: appDefinition,
    revision: 1,
    schemaSql,
    operationSource,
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
    http(`${path}/activate`, { revision, schemaSql, operationSource, capacityBytes: 1024 * 1024 });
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
  function publish(sourceRevision?: string) {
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

it("sets a Collection's member defaults through the grants route and returns them with its permissions", async () => {
  const f = await httpFixture();
  await f.activate();
  const defaults = {
    view: [id(6)],
    comment: [],
    edit: [id(5), id(6)],
    revision: 1,
    revisionSha256: revision.revisionSha256,
  };
  const set = await f.http(`${f.path}/grants`, { defaults });
  expect(set.status).toBe(200);
  expect(await set.json()).toEqual({ generation: 1 });
  const page = await (await f.http(`${f.path}/permissions`)).json();
  expect(page.defaults).toEqual({ ...defaults, generation: 1 });
  expect(
    (await f.http(`${f.path}/grants`, { defaults: { ...defaults, view: [id(5)] } })).status,
  ).toBe(400);
  expect(
    (await f.http(`${f.path}/grants`, { defaults: { ...defaults, extra: true } })).status,
  ).toBe(400);
  expect(
    (await f.http(`${f.path}/grants`, { defaults }, { authorization: "Bearer helper" })).status,
  ).toBe(404);
  expect((await (await f.http(`${f.path}/grants`, { defaults })).json()).generation).toBe(2);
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

it("approves an app on the owner's computer whose candidate is up to the publication metadata bound", async () => {
  const f = await httpFixture(undefined, true, {
    maxFiles: APP_PUBLICATION_MAX_FILES,
    maxMetadataBytes: APP_PUBLICATION_MAX_METADATA_BYTES,
    maxBundleBytes: APP_PUBLICATION_MAX_BUNDLE_BYTES,
  });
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
  // A candidate of exactly `bytes` serialized bytes, padded through its compiler version.
  const sized = (bytes: number) => {
    const base = { ...published, capabilities: [capability] };
    const version = "v".repeat(
      bytes - Buffer.byteLength(JSON.stringify(base)) + published.compilerIdentity.version.length,
    );
    const candidate = { ...base, compilerIdentity: { ...base.compilerIdentity, version } };
    expect(Buffer.byteLength(JSON.stringify(candidate))).toBe(bytes);
    return candidate;
  };
  const approve = async (bytes: number) =>
    (await f.http(`${f.path}/binding`, { localApp: sized(bytes) })).status;
  const usage = () =>
    Number(
      f.storage.db
        .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='w'")
        .get()!.usage_bytes,
    );
  const before = usage();
  expect(await approve(200 * 1024)).toBe(200);
  // The server keeps the candidate, so the workspace's quota counts it.
  expect(usage() - before).toBeGreaterThanOrEqual(200 * 1024);
  expect(await approve(APP_PUBLICATION_MAX_METADATA_BYTES)).toBe(200);
  // Over the bound the candidate is refused, by its parser and then by the body limit.
  expect(await approve(APP_PUBLICATION_MAX_METADATA_BYTES + 1)).toBe(400);
  expect(await approve(APP_PUBLICATION_MAX_METADATA_BYTES + 2 * 1024)).toBe(413);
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
  expect(await (await share()).json()).toMatchObject({ error: /from the dohc desktop app/ });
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
    error: /from the dohc desktop app/,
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
    error: "Approve an app that calls outside services from the dohc desktop app.",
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

it("counts an app approved on the owner's computer toward the workspace's storage, gives its bytes back when it is withdrawn, and counts apps approved before once", async () => {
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
  const usage = () => ({
    workspace: Number(
      f.storage.db
        .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='w'")
        .get()!.usage_bytes,
    ),
    collection: Number(
      f.storage.db.prepare("SELECT storage_bytes FROM sync_relay_dataset_usage").get()!
        .storage_bytes,
    ),
  });
  const approve = () => f.http(`${f.path}/binding`, { localApp: candidate });
  const withdraw = () => f.http(`${f.path}/binding`, { publicationId: appId, enabled: false });
  const app = Buffer.byteLength(JSON.stringify(candidate));
  // The app's row stays after a withdrawal, so it counts from the first approval on.
  const row = Buffer.byteLength(appId) + 256;
  const plus = (bytes: number) => ({
    workspace: before.workspace + bytes,
    collection: before.collection + bytes,
  });
  const before = usage();
  expect((await approve()).status).toBe(200);
  const approved = usage();
  expect(approved.workspace - before.workspace).toBeGreaterThan(app + row);
  // Withdrawn, it gives back the app and its binding, and approved again, it takes them again.
  expect((await withdraw()).status).toBe(200);
  expect(usage()).toEqual(plus(row));
  expect((await approve()).status).toBe(200);
  expect(usage()).toEqual(approved);

  // A server from before apps were counted held this app without counting it. Started again,
  // it counts it once.
  const uncount = (bytes: number) => {
    f.storage.db
      .prepare("UPDATE sync_relay_dataset_usage SET storage_bytes=storage_bytes-?")
      .run(bytes);
    f.storage.db
      .prepare(
        "UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes-? WHERE workspace_id='w'",
      )
      .run(bytes);
  };
  uncount(app + row);
  f.storage.db
    .prepare("DELETE FROM sync_relay_migrations WHERE migration_id='local-dataset-app-storage-v1'")
    .run();
  const start = async () => {
    const directory = await mkdtemp(join(tmpdir(), "relay-dataset-restart-"));
    const host = await f.storage.createDatasetHost({
      publicEditRelease: undefined,
      directory,
      limits,
      onShutdownError(error) {
        throw error;
      },
    });
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  };
  await start();
  expect(usage()).toEqual(approved);
  await start();
  expect(usage()).toEqual(approved);
  expect((await withdraw()).status).toBe(200);
  expect(usage()).toEqual(plus(row));
});

it("binds an owner's app that reads the daily work summary", async () => {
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
  const candidate = { ...published, capabilities: [capability], workSummary: true };
  const registered = await f.http(`${f.path}/binding`, { localApp: candidate });
  expect(registered.status).toBe(200);
});

it("runs an app on the owner's computer on a server that publishes no apps", async () => {
  const f = await httpFixture(undefined, false);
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
  expect((await f.http(`${f.path}/binding`, { localApp: candidate })).status).toBe(200);
  const backend = (publicationId: string, action: string, body: Record<string, unknown>) =>
    f.http(`w/app-publications/${publicationId}/backend/${action}`, {
      authorityRevision: 1,
      operation: "submit",
      ...body,
    });
  expect(
    await (
      await backend(appId, "invoke", { input: { name: "Local" }, idempotencyKey: "a" })
    ).json(),
  ).toMatchObject({ result: { accepted: true } });
  // A form reads its pending response before it takes one.
  expect(await (await backend(appId, "attempt", { action: "get" })).json()).toEqual({
    attempt: null,
  });
  // A published app still reaches nothing here.
  expect(
    (await backend(f.publicationId, "invoke", { input: { name: "Shared" }, idempotencyKey: "b" }))
      .status,
  ).toBe(404);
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
it("answers a dataset read its client closed as closed, without an error line, and still logs any other failure", async () => {
  const f = await httpFixture();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const read = (handler: typeof f.handler, reason?: unknown) => {
      const closed = new AbortController();
      closed.abort(reason);
      return handler(
        new Request(`https://relay/sync/${f.path}`, {
          headers: { authorization: "Bearer owner" },
          signal: closed.signal,
        }),
      );
    };
    expect((await read(f.handler, new ClientClosedRequest())).status).toBe(499);
    expect(errors).not.toHaveBeenCalled();
    // A connection the server closed itself, as at shutdown, is not a client leaving: it logs and answers 500.
    expect((await read(f.handler)).status).toBe(500);
    expect(errors).toHaveBeenCalledWith(
      "[sync-relay] unhandled error",
      expect.stringMatching(/^AbortError( at src\/\S+)?$/),
    );
    errors.mockClear();
    const failing = createSyncRelayHandler({
      storage: f.storage,
      datasetHost: f.host,
      appPublicationLimits: limits,
      linkKey: "dataset-http-test-key",
      nowMs: () => 10,
      resolveActor() {
        throw new Error("actor lookup failed");
      },
    });
    expect((await read(failing, new ClientClosedRequest())).status).toBe(500);
    expect(errors).toHaveBeenCalledWith(
      "[sync-relay] unhandled error",
      expect.stringMatching(/^Error( at src\/\S+)?$/),
    );
  } finally {
    errors.mockRestore();
  }
});

/** Runs dataset workers as the host does, holding the first operation inside its worker until released. */
function holdFirstOperation() {
  let entered!: () => void, held: (() => void) | undefined;
  const preparing = new Promise<void>((resolve) => (entered = resolve));
  const launch: AppRuntimeLauncher = (options) => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", options.entryPath],
      {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
        windowsHide: true,
      },
    );
    child.on("error", options.onError);
    child.on("close", options.onExit);
    child.on("message", options.onMessage);
    return {
      postMessage(message) {
        const send = () => child.send(message as object);
        if ((message as { command?: { kind?: string } }).command?.kind === "prepare" && !held) {
          held = send;
          entered();
        } else send();
      },
      kill() {
        child.kill("SIGKILL");
      },
    };
  };
  return { launch, preparing, release: () => held!() };
}

it("answers a published app call its client closed while it ran or waited as closed, without an error line", async () => {
  const worker = holdFirstOperation();
  const f = await httpFixture(undefined, true, limits, definition, {}, { launch: worker.launch });
  expect((await f.activate()).status).toBe(200);
  const publicationId = f.publish();
  expect((await f.http(`${f.path}/binding`, { publicationId, enabled: true })).status).toBe(200);
  let queued!: () => void;
  const waiting = new Promise<void>((resolve) => (queued = resolve));
  const watched = createSyncRelayHandler({
    storage: f.storage,
    datasetHost: {
      ...f.host,
      invoke(...args: Parameters<typeof f.host.invoke>) {
        const result = f.host.invoke(...args);
        queued();
        return result;
      },
    },
    appPublicationLimits: limits,
    linkKey: "dataset-http-test-key",
    nowMs: () => 10,
    resolveActor() {
      throw new UnauthorizedError();
    },
  });
  const call = (handler: typeof f.handler, idempotencyKey: string, signal: AbortSignal) =>
    handler(
      new Request(`https://relay/sync/link/app-publications/${publicationId}/backend/invoke`, {
        method: "POST",
        headers: { "content-type": "application/json", ...f.publicHeaders },
        body: JSON.stringify({
          authorityRevision: 1,
          operation: "submit",
          input: { name: "Friend" },
          idempotencyKey,
        }),
        signal,
      }),
    );
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const running = new AbortController(),
      queuedBehind = new AbortController();
    const first = call(f.handler, "running", running.signal);
    await worker.preparing;
    const second = call(watched, "queued", queuedBehind.signal);
    await waiting;
    queuedBehind.abort(new ClientClosedRequest());
    expect((await second).status).toBe(499);
    running.abort(new ClientClosedRequest());
    expect((await first).status).toBe(499);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    errors.mockRestore();
  }
});

it("answers a busy Collection as busy and one that changed under a call as a conflict", async () => {
  for (const code of ["queue_full", "queue_deadline", "worker_closed"]) {
    const busy = await response(() => {
      throw new PersistentRuntimeError(code, "dohc is busy. Try again in a moment.");
    });
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({ code, message: "dohc is busy. Try again in a moment." });
  }
  const deadline = AbortSignal.timeout(0);
  await new Promise((resolve) => deadline.addEventListener("abort", resolve, { once: true }));
  await expect(
    response(() => {
      throw deadline.reason;
    }, deadline),
  ).rejects.toMatchObject({ code: "server_busy", statusCode: 503 });
  await expect(
    response(() => {
      throw deadline.reason;
    }),
  ).rejects.toBe(deadline.reason);
  const changed = response(() => {
    throw new DatasetChangedError("The Collection changed while dohc read it. Try again.");
  });
  await expect(changed).rejects.toMatchObject({
    code: "conflict",
    statusCode: 409,
    message: "The Collection changed while dohc read it. Try again.",
  });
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

it("keeps Collection traces in a second workspace when one workspace fills its trace capacity", async () => {
  const f = await httpFixture();
  f.storage.claimWorkspace({ workspaceId: "other", ownerUserId: "owner", createdAtMs: 1 });
  async function runCollection(workspaceId: string, datasetId: string) {
    const path = `${workspaceId}/datasets/${datasetId}`;
    const revision = describeDatasetRevision({
      definition: { ...definition, datasetId },
      revision: 1,
      schemaSql,
      operationSource,
    });
    const activation = await f.http(`${path}/activate`, {
      revision,
      schemaSql,
      operationSource,
      capacityBytes: 64 * 1024,
    });
    expect(activation.status).toBe(200);
    const invocation = await f.http(`${path}/invoke`, {
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: id(6),
      input: {},
      idempotencyKey: "read",
    });
    expect(invocation.status).toBe(200);
  }
  const datasets = Array.from({ length: 257 }, (_, i) => id(1000 + i));
  const first = datasets[0]!,
    last = datasets.at(-1)!;
  await runCollection("other", first);
  await runCollection("w", first);
  for (let n = 1; n < datasets.length; n += 4)
    await Promise.all(datasets.slice(n, n + 4).map((datasetId) => runCollection("w", datasetId)));

  const otherPath = `other/datasets/${first}/trace`;
  const lastPath = `w/datasets/${last}/trace`;
  const other = await f.http(otherPath);
  expect(other.status).toBe(200);
  expect(await other.json()).toMatchObject({ entries: [{ status: "ok" }] });
  expect(await (await f.http(`w/datasets/${first}/trace`)).json()).toMatchObject({
    entries: [],
  });
  await f.host.deleteWorkspaces([{ workspaceId: "other", datasetId: first }]);
  expect(await (await f.http(otherPath)).json()).toMatchObject({ entries: [] });
  expect(await (await f.http(lastPath)).json()).toMatchObject({ entries: [{ status: "ok" }] });
}, 120_000);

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
  const f = await httpFixture();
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
  const bytesBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]).toString("base64");
  const upload = {
    ...pinned,
    fieldId: id(7),
    name: "receipt.png",
    contentType: "image/png",
    bytesBase64,
    idempotencyKey: "native-upload",
  };
  expect((await f.http(`${namedPath}/upload`, upload, headers)).status).toBe(404);
  await f.http(`${ownerPath}/grants`, {
    grantId: "native-files",
    grant: { ...pinned, operationIds: [id(5), id(6)], discover: true },
  });
  const response = await f.http(`${namedPath}/upload`, upload, headers);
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
  expect(await (await f.http(`${namedPath}/file`, read, headers)).json()).toEqual({
    file,
    bytesBase64,
  });
  expect(
    (
      await f.http(
        `${namedPath}/file`,
        { ...read, read: { ...read.read, fieldId: id(4) } },
        headers,
      )
    ).status,
  ).toBe(404);
  expect((await f.http(`${namedPath}/upload`, { ...upload, fieldId: id(4) }, headers)).status).toBe(
    404,
  );
  await f.http(`${ownerPath}/grants`, { grantId: "native-files", grant: null });
  expect((await f.http(`${namedPath}/file`, read, headers)).status).toBe(404);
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

const upload = {
  authorityRevision: 1,
  idempotencyKey: "receipt-upload",
  name: "receipt.png",
  contentType: "image/png",
  bytesBase64: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]).toString("base64"),
};
async function attachmentsFixture(
  appDefinition = definition,
  handlerOptions: Parameters<typeof httpFixture>[4] = {},
) {
  const f = await httpFixture(undefined, true, limits, appDefinition, handlerOptions);
  await f.activate();
  const publicationId = f.publish();
  const app = (action: string, body: unknown, headers = f.publicHeaders) =>
    f.http(`link/app-publications/${publicationId}/backend/${action}`, body, headers);
  const named = (action: string, body: unknown) =>
    f.http(`w/app-publications/${publicationId}/backend/${action}`, body);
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
  expect(await (await f.named("file", read)).json()).toEqual({
    file,
    bytesBase64: upload.bytesBase64,
  });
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
  expect(await (await helper()).json()).toEqual({ file, bytesBase64: upload.bytesBase64 });
  await f.http(`${f.path}/grants`, { grantId: "file-helper", grant: null });
  expect((await helper()).status).toBe(404);
  await f.bind(false);
  expect((await f.named("file", read)).status).toBe(404);
  expect((await f.app("upload", upload)).status).toBe(404);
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

it("wakes a parked link app poll on a Collection change, and answers only while the link can read", async () => {
  const f = await attachmentsFixture(linkReadable);
  await f.bind(true);
  const events = (query: string, headers = f.publicHeaders) =>
    f.http(`link/app-publications/${f.publicationId}/backend/events?${query}`, undefined, headers);
  expect((await f.app("invoke", submitted(0))).status).toBe(200);
  const first = await events("authorityRevision=1&since=&hold=0");
  expect(first.status).toBe(200);
  const [{ revision: start }] = (await first.json()).changed;
  expect(await (await events(`authorityRevision=1&since=:${start}&hold=50`)).json()).toEqual({
    changed: [],
  });
  const parked = Array.from({ length: 6 }, () =>
    events(`authorityRevision=1&since=:${start}&hold=20000`),
  );
  const startedAtMs = Date.now();
  expect((await f.app("invoke", submitted(1))).status).toBe(200);
  for (const answer of await Promise.all(parked)) {
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ changed: [{ dataset: "", revision: start + 1 }] });
  }
  expect(Date.now() - startedAtMs).toBeLessThan(5_000);
  expect((await events("authorityRevision=2&since=&hold=0")).status).toBe(404);
  expect((await events("authorityRevision=1&since=&hold=0&extra=1")).status).toBe(404);
  expect((await f.app("events", {})).status).toBe(405);
  const otherApp = f.publish("a".repeat(64));
  expect(
    (
      await f.http(
        `link/app-publications/${otherApp}/backend/events?authorityRevision=1&since=&hold=0`,
        undefined,
        f.publicHeaders,
      )
    ).status,
  ).toBe(404);
  const archived = events(`authorityRevision=1&since=:${start + 1}&hold=20000`);
  await vi.waitFor(() => expect(hasRelayWriteObservers(f.storage)).toBe(true));
  expect((await f.http(`${f.path}/archive`, {})).status).toBe(200);
  expect((await archived).status).toBe(404);
  expect((await f.http(`${f.path}/restore`, {})).status).toBe(200);
  expect(hasRelayWriteObservers(f.storage)).toBe(false);
  const revoked = events(`authorityRevision=1&since=:${start + 1}&hold=20000`);
  await vi.waitFor(() => expect(hasRelayWriteObservers(f.storage)).toBe(true));
  const revokedAtMs = Date.now();
  expect(f.storage.revokeShareGrant({ shareId: "s", grantId: "g", revokedAtMs: 11 }).ok).toBe(true);
  expect((await revoked).status).toBe(404);
  expect(Date.now() - revokedAtMs).toBeLessThan(5_000);
  expect(hasRelayWriteObservers(f.storage)).toBe(false);
  expect((await events(`authorityRevision=1&since=:${start + 1}&hold=0`)).status).toBe(404);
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
  expect((await f.app("invoke", submit, second)).status).toBe(503);
  const another = await (await f.app("upload", upload, second)).json();
  expect(another.file.fileId).not.toBe(file.fileId);
  const otherApp = f.publish("a".repeat(64));
  await f.http(`${f.path}/binding`, { publicationId: otherApp, enabled: true });
  expect(
    (await f.http(`link/app-publications/${otherApp}/backend/invoke`, submit, f.publicHeaders))
      .status,
  ).toBe(503);
  expect((await f.app("invoke", { ...submit, input: { fileId: file.fileId } })).status).toBe(409);
  expect(
    f.storage.db
      .prepare("SELECT attached_revision FROM sync_relay_dataset_files WHERE file_id=?")
      .get(file.fileId)!.attached_revision,
  ).toBeNull();
  const quota = f.storage.db
    .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='w'")
    .get()!.usage_bytes;
  expect(
    (await f.app("upload", { ...upload, bytesBase64: Buffer.from("not a png").toString("base64") }))
      .status,
  ).toBe(400);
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

it("retains the first participant attempt across lost replies and clears only its captured token", async () => {
  const f = await httpFixture();
  await f.activate();
  const publicationId = f.publish();
  await f.http(`${f.path}/binding`, { publicationId, enabled: true });
  const path = `link/app-publications/${publicationId}/backend`;
  const request = (action: object, headers = f.publicHeaders) =>
    f.http(`${path}/attempt`, { authorityRevision: 1, operation: "submit", ...action }, headers);
  expect(await (await request({ action: "get" })).json()).toEqual({ attempt: null });
  const save = { action: "save", idempotencyKey: "original", input: { name: "Friend" } };
  const first = await request(save);
  expect(first.status).toBe(200);
  const saved = await first.json();
  expect(saved.attempt).toMatchObject({ idempotencyKey: "original", input: { name: "Friend" } });
  expect(
    await (
      await request({ ...save, idempotencyKey: "other-tab", input: { name: "Changed" } })
    ).json(),
  ).toEqual(saved);
  expect(await (await request({ action: "get" })).json()).toEqual(saved);
  const invoke = {
    authorityRevision: 1,
    operation: "submit",
    idempotencyKey: saved.attempt.idempotencyKey,
    input: saved.attempt.input,
  };
  expect((await f.http(`${path}/invoke`, invoke, f.publicHeaders)).status).toBe(200);
  expect(await (await f.http(`${path}/invoke`, invoke, f.publicHeaders)).json()).toMatchObject({
    revision: 1,
    replayed: true,
  });
  expect(await (await f.invoke()).json()).toMatchObject({ result: [{ name: "Friend" }] });
  expect(
    await (
      await request(
        { action: "get" },
        { ...f.publicHeaders, "x-dohc-link-profile-secret": "Q".repeat(43) },
      )
    ).json(),
  ).toEqual({ attempt: null });
  expect((await request({ action: "clear", token: "x".repeat(43) })).status).not.toBe(200);
  expect(await (await request({ action: "get" })).json()).toEqual(saved);
  expect(await (await request({ action: "clear", token: saved.attempt.token })).json()).toEqual({
    attempt: null,
  });
  const next = await (await request({ ...save, idempotencyKey: "next" })).json();
  expect(next.attempt.token).not.toBe(saved.attempt.token);
  expect((await request({ action: "clear", token: saved.attempt.token })).status).not.toBe(200);
  expect((await request({ ...save, principalKey: "other" })).status).toBe(400);
  await f.http(`${f.path}/binding`, { publicationId, enabled: false });
  expect((await request({ action: "get" })).status).toBe(404);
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

it("exposes immutable approved rule history only through the owner route", async () => {
  const f = await httpFixture();
  expect((await f.activate()).status).toBe(200);
  const path = `${f.path}/history-revision?revisionSha256=${revision.revisionSha256}`;
  const response = await f.http(path);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ revision, schemaSql, operationSource });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect((await f.http(path, undefined, { authorization: "Bearer helper" })).status).toBe(404);
  expect((await f.http(path, undefined, { authorization: "Bearer stranger" })).status).toBe(404);
  expect((await f.http(`${f.path}/history-revision?revisionSha256=invalid`)).status).toBe(400);
  expect((await f.http(`${path}&revisionSha256=${revision.revisionSha256}`)).status).toBe(400);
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
  expect((await prepare({ ...undo, restore: true }, "Bearer helper")).status).toBe(403);
  const restored = await prepare({ ...undo, restore: true });
  expect(restored.status).toBe(200);
  expect(await restored.json()).toMatchObject({ restore: { revision: expect.any(Number) } });
});

it("serves owner-only metadata History and validates its boolean query", async () => {
  const f = await httpFixture();
  expect((await f.activate()).status).toBe(200);
  await f.host.invoke(
    { kind: "named", workspaceId: "w", userId: "owner" },
    {
      workspaceId: "w",
      datasetId: id(1),
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: id(5),
      input: { name: "Private" },
      idempotencyKey: "metadata",
    },
  );
  const response = await f.http(`${f.path}/history?metadataOnly=true`);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    lineage: expect.stringMatching(/^[a-f0-9]{64}$/),
    archived: false,
    olderRecordedAtMs: expect.any(Number),
    entries: [{ revision: 1 }],
  });
  expect((await f.http(`${f.path}/history?metadataOnly=false`)).status).toBe(200);
  for (const query of ["metadataOnly=1", "metadataOnly=true&metadataOnly=false"])
    expect((await f.http(`${f.path}/history?${query}`)).status).toBe(400);
  expect(
    (
      await f.http(`${f.path}/history?metadataOnly=true`, undefined, {
        authorization: "Bearer helper",
      })
    ).status,
  ).toBe(404);
});

it("admits a Collection request only once its body has arrived", async () => {
  const f = await httpFixture();
  expect((await f.activate()).status).toBe(200);
  const publicationId = f.publish();
  expect((await f.http(`${f.path}/binding`, { publicationId, enabled: true })).status).toBe(200);
  const appPath = `link/app-publications/${publicationId}/backend/invoke`;
  const submission = {
    authorityRevision: 1,
    operation: "submit",
    input: { name: "Friend" },
    idempotencyKey: "submission",
  };
  const stall = async (path: string, headers: Record<string, string>) => {
    let sender!: ReadableStreamDefaultController<Uint8Array>;
    let reading!: () => void;
    const read = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      duplex: "half",
      headers: { authorization: "Bearer owner", "content-type": "application/json", ...headers },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          sender = controller;
          controller.enqueue(new TextEncoder().encode("{"));
        },
        pull() {
          reading();
        },
      }),
    };
    const response = f.handler(new Request(`https://relay/sync/${path}`, init));
    await read;
    return { close: () => sender.close(), response };
  };
  // Slow senders must not hold the relay's Collection copy slot, or a caller's slots.
  const cases: Array<[string, number, Record<string, string>, () => Promise<Response>]> = [
    [`${f.path}/replica/page`, 1, {}, () => f.http(`${f.path}/replica/capture`)],
    [`${f.path}/invoke`, 4, {}, () => f.invoke()],
    [appPath, 4, f.publicHeaders, () => f.http(appPath, submission, f.publicHeaders)],
  ];
  for (const [path, count, headers, admitted] of cases) {
    const stalled = await Promise.all(Array.from({ length: count }, () => stall(path, headers)));
    expect((await admitted()).status).toBe(200);
    for (const request of stalled) {
      request.close();
      expect((await request.response).status).toBe(400);
    }
  }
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

it("tells a two-Collection app which of its Collections changed, waking a held read on either", async () => {
  const t = await liveTwoCollectionApp("link");
  await t.submit("expenses", "e1");
  await t.submit("workouts", "w1");
  const both = [
    { dataset: "expenses", revision: 1 },
    { dataset: "workouts", revision: 1 },
  ];
  expect(await t.changed(t.events(""))).toEqual(both);
  expect(await t.changed(t.events("", 0, "owner"))).toEqual(both);
  expect(await t.changed(t.events("workouts:1,expenses:0"))).toEqual([both[0]]);
  expect(await t.changed(t.events("expenses:1,workouts:1,other:4", 50))).toEqual([]);
  const startedAtMs = Date.now();
  const held = [
    t.events("expenses:1,workouts:1", 20_000),
    t.events("workouts:1,expenses:1", 20_000),
    t.events("expenses:1,workouts:1", 20_000, "owner"),
  ];
  await t.parked();
  await t.submit("workouts", "w2");
  for (const answer of held)
    expect(await t.changed(answer)).toEqual([{ dataset: "workouts", revision: 2 }]);
  const next = t.events("expenses:1,workouts:2", 20_000);
  await t.parked();
  await t.submit("expenses", "e2");
  expect(await t.changed(next)).toEqual([{ dataset: "expenses", revision: 2 }]);
  expect(Date.now() - startedAtMs).toBeLessThan(5_000);
  const narrowed = t.events("expenses:2,workouts:2", 20_000);
  await t.parked();
  expect((await t.f.http(`w/datasets/${id(101)}/archive`, {})).status).toBe(200);
  await t.submit("expenses", "e3");
  expect(await t.changed(narrowed)).toEqual([{ dataset: "expenses", revision: 3 }]);
  expect(await t.changed(t.events(""))).toEqual([{ dataset: "expenses", revision: 3 }]);
  for (const since of [
    "expenses",
    "expenses:01",
    "expenses:-1",
    "Expenses:1",
    "expenses:1,expenses:2",
    "expenses:1;workouts:1",
    "expenses:9007199254740993",
    Array.from({ length: 17 }, (_, n) => `c${n}:0`).join(","),
  ])
    expect((await t.events(since)).status, since).toBe(404);
});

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

it("ends a link's held read within about a second of the only Collection it reads being archived", async () => {
  const t = await liveTwoCollectionApp("owner");
  const held = t.events("expenses:0", 20_000);
  await t.parked();
  const archivedAtMs = Date.now();
  expect((await t.f.http(`w/datasets/${id(1)}/archive`, {})).status).toBe(200);
  expect((await held).status).toBe(404);
  expect(Date.now() - archivedAtMs).toBeLessThan(2_000);
});

it("limits a signed-in person's reads of their app's Collection changes", async () => {
  const f = await httpFixture(undefined, true, limits, linkReadable, {
    appEventReadRateLimiter: new TokenBucketLimiter(2, 0.001, 8),
  });
  await f.activate();
  const publicationId = f.publish();
  await f.http(`${f.path}/binding`, { publicationId, enabled: true });
  const events = () =>
    f.http(`w/app-publications/${publicationId}/backend/events?authorityRevision=1&since=&hold=0`);
  expect((await events()).status).toBe(200);
  expect((await events()).status).toBe(200);
  expect((await events()).status).toBe(429);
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

  const upRes = await f.http(`${backendBase}/upload`, {
    authorityRevision: approved.authorityRevision,
    dataset: "expenses",
    idempotencyKey: "up-1",
    name: "receipt.pdf",
    contentType: "application/pdf",
    bytesBase64: "JVBERi0=",
  });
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
  expect(
    (
      await f.http(`${backendBase}/file`, {
        authorityRevision: approved.authorityRevision,
        dataset: "expenses",
        fileId: uploaded.file.fileId,
        operation: "receipt",
        input: { fileId: uploaded.file.fileId },
      })
    ).status,
  ).toBe(200);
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

it("publishes a two-Collection app to the workspace's members, and refuses one that creates Collection files", async () => {
  const { f, multiCandidate } = await multiCollectionFixture();
  const publish = (candidate: unknown) =>
    f.http("w/app-publications", {
      audience: "workspace",
      candidate,
      expectedCurrentPublicationId: null,
    });
  expect((await publish(multiCandidate)).status).toBe(409);
  f.storage.inviteWorkspaceMember({
    workspaceId: "w",
    actorUserId: "owner",
    workspaceName: "Team",
    email: "ana@dohc.test",
    recipientUserId: "ana",
    newMemberId: () => "ana-entry",
    newGrantId: () => "ana-grant",
    newShareId: () => "members",
    nowMs: 5,
  });
  expect((await publish(multiCandidate)).status).toBe(200);
  const creates = {
    ...multiCandidate,
    capabilities: [
      {
        kind: "collection-create",
        collectionPath: "responses",
        schemaSha256: "a".repeat(64),
        allowedFields: ["name"],
        requiredFields: ["name"],
        readFields: ["name"],
      },
    ],
  };
  const refused = await publish(creates);
  expect(refused.status).toBe(400);
  expect(await refused.text()).toMatch(/only on a link/);
});

it("tells the owner what a workspace app gives each member now, and no one else", async () => {
  const { f, multiCandidate } = await multiCollectionFixture();
  f.storage.inviteWorkspaceMember({
    workspaceId: "w",
    actorUserId: "owner",
    workspaceName: "Team",
    email: "ana@dohc.test",
    recipientUserId: "ana",
    newMemberId: () => "ana-entry",
    newGrantId: () => "ana-grant",
    newShareId: () => "members",
    nowMs: 5,
  });
  const app = (await (
    await f.http("w/app-publications", {
      audience: "workspace",
      candidate: multiCandidate,
      expectedCurrentPublicationId: null,
    })
  ).json()) as { publicationId: string; authorityRevision: number };
  const path = `w/app-publications/${app.publicationId}/readiness`;
  const readiness = async (query = "") => {
    const answer = await f.http(`${path}${query}`);
    expect(answer.status).toBe(200);
    return answer.json();
  };
  const ana = (operations: [string[], string[]], extra: object = {}) => ({
    memberId: "ana-entry",
    name: null,
    ...extra,
    collections: [
      { datasetId: id(1), access: "comment", operations: operations[0] },
      { datasetId: id(101), access: "comment", operations: operations[1] },
    ],
  });
  const states = (state: string) => [
    { datasetId: id(1), alias: "expenses", name: "Requests", state },
    { datasetId: id(101), alias: "workouts", name: "Workouts", state },
  ];

  expect(await readiness()).toMatchObject({
    state: "active",
    collections: states("unbound"),
    members: [ana([[], []], { opens: false, reason: "app-unavailable" })],
  });
  expect(
    (
      await f.http(`w/app-publications/${app.publicationId}/backend/activate`, {
        authorityRevision: app.authorityRevision,
      })
    ).status,
  ).toBe(200);
  expect(await readiness()).toMatchObject({
    collections: states("ready"),
    members: [ana([[], []], { opens: true })],
  });
  expect(
    (
      await f.http(`w/datasets/${id(1)}/grants`, {
        defaults: {
          view: [],
          comment: [id(6)],
          edit: [id(5), id(6)],
          revision: 1,
          revisionSha256: revision.revisionSha256,
        },
      })
    ).status,
  ).toBe(200);
  expect((await readiness("?memberId=ana-entry")).members).toEqual([
    ana([["read"], []], { opens: true }),
  ]);

  expect((await readiness("?memberId=nobody")).members).toEqual([]);
  expect((await f.http(`${path}?other=1`)).status).toBe(400);
  expect((await f.http(path, {})).status).toBe(405);
  expect((await f.http(path, undefined, { authorization: "Bearer helper" })).status).toBe(404);

  expect(
    (
      await f.http(`w/app-publications/${app.publicationId}/withdraw`, {
        expectedAuthorityRevision: app.authorityRevision,
      })
    ).status,
  ).toBe(200);
  expect(await readiness()).toMatchObject({
    state: "withdrawn",
    members: [ana([[], []], { opens: false, reason: "app-unavailable" })],
  });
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
  expect(usage()).toEqual({
    workspace: beforeDelete.workspace - beforeDelete.datasets[id(101)]!,
    datasets: { [id(1)]: beforeDelete.datasets[id(1)]! },
  });
  expect((await invoke("expenses", { name: "Orphan" }, "orphan")).status).toBe(404);
});

it("surfaces SQL parameter, journal change, migration preview, and worker memory limits over relay HTTP routes", async () => {
  const probe = new DatabaseSync(":memory:");
  let sqliteEnforcesHardHeap: boolean;
  try {
    sqliteEnforcesHardHeap = !probe
      .prepare("PRAGMA compile_options")
      .all()
      .some((row) => String(row.compile_options) === "DEFAULT_MEMSTATUS=0");
  } finally {
    probe.close();
  }
  const f = await httpFixture();
  const sql136 = `SELECT ${Array.from({ length: 136 }, () => "?").join("+")} AS total`;
  const operationSource = `globalThis.operations = {
    read(ctx, input) {
      if (input && input.kind === "params")
        return ctx.db.query(${JSON.stringify(sql136)}, Array.from({ length: 136 }, (_, i) => i));
      if (input && input.kind === "memory")
        return ctx.db.query("SELECT length(randomblob(285212672)) AS bytes");
      return ctx.db.query("SELECT * FROM requests ORDER BY id");
    },
    write(ctx, input) {
      if (input && input.kind === "seed") {
        ctx.db.execute("INSERT INTO requests(id,name) WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<8) SELECT 'big-'||i, printf('%1048576c','a') FROM n");
        return { seeded: true };
      }
      if (input && input.kind === "oversized_change") {
        ctx.db.execute("UPDATE requests SET name=printf('%1048576c','b') WHERE id LIKE 'big-%'");
        return { updated: true };
      }
      ctx.db.execute("INSERT INTO requests(id,name) VALUES(?,printf('%143360c','x'))", ["wide-row"]);
      return { wide: true };
    }
  };`;
  const customDefinition: DatasetDefinition = {
    ...definition,
    operations: [
      {
        operationId: id(6),
        name: "read",
        label: "Read",
        tableId: id(2),
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
      {
        operationId: id(5),
        name: "write",
        label: "Write",
        tableId: id(2),
        kind: "action",
        access: "owner",
        readOnly: false,
        profile: "bulk",
        fieldIds: [id(3), id(4)],
      },
    ],
  };
  const customRevision = describeDatasetRevision({
    definition: customDefinition,
    revision: 1,
    schemaSql,
    operationSource,
  });
  expect(
    (
      await f.http(`${f.path}/activate`, {
        revision: customRevision,
        schemaSql,
        operationSource,
        capacityBytes: 32 * 1024 * 1024,
      })
    ).status,
  ).toBe(200);
  const invoke = (operationId: string, input: unknown, idempotencyKey: string) =>
    f.http(`${f.path}/invoke`, {
      revision: 1,
      revisionSha256: customRevision.revisionSha256,
      operationId,
      input,
      idempotencyKey,
    });
  const paramLimit = await invoke(id(6), { kind: "params" }, "param-limit");
  expect(paramLimit.status).toBe(409);
  expect(await paramLimit.json()).toEqual({
    code: "resource_limit",
    message: "SQL statement exceeded its limit of 128 parameters. It used 136 parameters.",
  });
  const memoryLimit = await invoke(id(6), { kind: "memory" }, "memory-limit");
  if (sqliteEnforcesHardHeap) {
    expect(memoryLimit.status).toBe(409);
    expect(await memoryLimit.json()).toEqual({
      code: "resource_limit",
      message: "SQL statement exceeded its 64 MiB SQLite memory limit.",
    });
  } else {
    expect(memoryLimit.status).toBe(503);
    expect(await memoryLimit.json()).toMatchObject({
      code: "worker_budget",
      message: expect.stringMatching(
        /^Collection worker memory exceeded its limit of 256 MiB\. It used \d+ MiB\. Stopped while running the Collection action\. Try again\.$/,
      ),
    });
  }
  const recovered = await invoke(id(6), {}, "after-memory-limit");
  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toMatchObject({ result: [] });
  expect((await invoke(id(5), { kind: "seed" }, "seed-big")).status).toBe(200);
  const journalLimit = await invoke(id(5), { kind: "oversized_change" }, "oversized-change");
  expect(journalLimit.status).toBe(413);
  expect(await journalLimit.json()).toMatchObject({
    error: expect.stringMatching(
      /^Collection change exceeded its limit of 16777216 bytes\. It used \d+ bytes\.$/,
    ),
  });
  expect((await invoke(id(5), { kind: "wide" }, "wide-row")).status).toBe(200);
  const captured = (await (await f.http(`${f.path}/replica/capture`)).json()) as {
    head: unknown;
  };
  const nextSchemaSql = `${schemaSql} CREATE INDEX requests_name_idx ON requests(name);`;
  const nextRevision = describeDatasetRevision({
    definition: customDefinition,
    revision: 2,
    schemaSql: nextSchemaSql,
    operationSource,
  });
  const previewLimit = await f.http(`${f.path}/prepare-migration`, {
    expected: captured.head,
    revision: nextRevision,
    schemaSql: nextSchemaSql,
    operationSource,
    migrationSql: "CREATE INDEX requests_name_idx ON requests(name);",
  });
  expect(previewLimit.status).toBe(409);
  expect(await previewLimit.json()).toMatchObject({
    code: "resource_limit",
    message: expect.stringMatching(
      /^A migration preview source row exceeds 128 KiB \(131072 bytes\)\. It used \d+ bytes\. No values were omitted\.$/,
    ),
  });
});

it("skips pending-share email lookups for workspace owners on app-backend routes while still running them for non-owners", async () => {
  const lookedUp: string[] = [];
  const f = await httpFixture(undefined, true, limits, definition, {
    lookupVerifiedUserEmail: async (userId) => {
      lookedUp.push(userId);
      return `${userId}@dohc.test`;
    },
  });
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
      operationIds: [id(6)],
    },
    revision,
  );
  const approved = await f.http(`${f.path}/binding`, {
    localApp: { ...published, capabilities: [capability] },
  });
  expect(approved.status).toBe(200);
  const { publicationId, authorityRevision } = (await approved.json()) as {
    publicationId: string;
    authorityRevision: number;
  };
  lookedUp.length = 0;
  const invoke = (as: string, key: string) =>
    f.http(
      `w/app-publications/${publicationId}/backend/invoke`,
      {
        authorityRevision,
        operation: "read",
        input: {},
        idempotencyKey: key,
        readOnly: true,
      },
      { authorization: `Bearer ${as}` },
    );
  expect((await invoke("owner", "owner-no-claim")).status).toBe(200);
  expect(lookedUp).toEqual([]);
  await invoke("helper", "helper-claim");
  expect(lookedUp).toEqual(["helper"]);
});

it("marks replica capture when the Collection's dataset.json is missing from the synced workspace", async () => {
  const f = await httpFixture();
  await f.activate();
  const present = await f.http(`${f.path}/replica/capture`);
  expect(present.status).toBe(200);
  expect(present.headers.get("x-dohc-collection-file-missing")).toBeNull();
  pushFile(
    f.storage,
    "dataset-file",
    { path: "data/dataset.json", text: JSON.stringify({ datasetId: id(1) }) },
    null,
  );
  const missing = await f.http(`${f.path}/replica/capture`);
  expect(missing.status).toBe(200);
  expect(missing.headers.get("x-dohc-collection-file-missing")).toBe("1");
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
