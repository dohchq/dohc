import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRelayFixture } from "../../scripts/build.mjs";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
  type AppCollectionCapability,
} from "@dohc/security-contract/app-publication";

import { parseCollectionRecordFields } from "@dohc/workspace-contracts/collection-values";
import { openSyncRelayStorage } from "../storage";
import { createSyncRelayHandler, type CreateSyncRelayHandlerOptions } from "../server";
import { hashLinkBearer, hashLinkProfileSecret } from "../linkSecurity";

import type { StorageContext } from "./context";
import type { AcceptAppCollectionInput } from "./appCollections";

import { createShareReadQueries } from "../shareReadQueries";
import { ensureLiveLinkPublicPrincipal } from "./liveAuthorSnapshot";
import { workspaceUsageBytes } from "./workspaces";

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const limits = { maxFiles: 10, maxMetadataBytes: 16_384, maxBundleBytes: 4096 };
const cleanups: (() => void)[] = [];
const children = new Map<ChildProcess, Promise<void>>();
let writerDirectory: string, writerEntry: string;
beforeAll(async () => {
  const output = fileURLToPath(new URL("../../.output", import.meta.url));
  await mkdir(output, { recursive: true });
  writerDirectory = await mkdtemp(join(output, "collection-writer-"));
  writerEntry = join(writerDirectory, "writer.mjs");
  await buildRelayFixture(
    fileURLToPath(new URL("../testing/appCollectionWriter.ts", import.meta.url)),
    writerEntry,
  );
}, 30_000);
afterAll(async () => {
  if (writerDirectory) await rm(writerDirectory, { recursive: true, force: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const [child, exited] of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    children.delete(child);
  }
  for (const close of cleanups.splice(0).reverse()) close();
});
const schemaText =
  "fields:\n  name:\n    type: text\n  destination:\n    type: select\n    options: [Tokyo, Manila]\n  secret:\n    type: text\n";
const capability: AppCollectionCapability = {
  kind: "collection-create",
  collectionPath: "responses",
  schemaSha256: hash(schemaText),
  allowedFields: ["destination", "name"],
  requiredFields: ["destination"],
  readFields: ["destination", "name"],
};
const script = Buffer.from("document.body.textContent='Trip poll'");
function candidate(): AppPublicationCandidate {
  const value = parseAppPublicationCandidate(
    {
      versionId: "main",
      appRoot: "app",
      entryPath: "app/index.ts",
      packageMap: {},
      sourceRevision: "1".repeat(64),
      sourceDigest: "2".repeat(64),
      dependencyLockDigest: "3".repeat(64),
      bundleDigest: "4".repeat(64),
      buildDigest: "5".repeat(64),
      compilerIdentity: {
        recipe: "closed-esbuild",
        version: "0.28.1",
        binarySha256: "6".repeat(64),
      },
      inputs: [{ path: "app/index.ts", sha256: "7".repeat(64), byteLength: 20 }],
      dependencies: ["app/index.ts"],
      files: [
        {
          path: "bundle.js",
          sha256: hash(script),
          byteLength: script.byteLength,
          contentType: "text/javascript; charset=utf-8",
        },
      ],
      capabilities: [capability],
    },
    limits,
  );
  const digest = (domain: string, value: unknown) => hash(JSON.stringify([domain, value]));
  value.sourceDigest = digest("dohc-app-source-v2", {
    entry: value.entryPath,
    files: value.inputs,
    packages: [],
  });
  value.dependencyLockDigest = digest("dohc-app-dependencies-v1", value.inputs);
  value.bundleDigest = digest("dohc-app-bundle-v1", value.files);
  value.buildDigest = digest("dohc-app-build-v1", {
    sourceDigest: value.sourceDigest,
    dependencyLockDigest: value.dependencyLockDigest,
    compiler: value.compilerIdentity,
    bundleDigest: value.bundleDigest,
  });
  return value;
}
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "app-collections-")),
    path = join(directory, "relay.sqlite");
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  let storage = openSyncRelayStorage(path);
  cleanups.push(() => storage.close());
  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  storage.createShare({
    share: {
      shareId: "s",
      workspaceId: "w",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["app", "responses"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: "g",
      shareId: "s",
      principalKind: "user",
      principalUserId: "reader",
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  (storage as StorageContext).db
    .prepare(
      "UPDATE sync_relay_share_grants SET principal_kind='link',principal_user_id=NULL WHERE grant_id='g'",
    )
    .run();
  function write(path: string, text: string, objectId = path, operation = "write") {
    const before = (storage as StorageContext).db
      .prepare(
        "SELECT blob_sha256 FROM sync_relay_current_files WHERE workspace_id='w' AND version_id='main' AND path=?",
      )
      .get(path);
    const now = storage.maxOriginSeq("w", "owner") + 2;
    storage.putBlob({
      workspaceId: "w",
      sha256: hash(text),
      content: Buffer.from(text),
      createdAtMs: now,
    });
    storage.appendLogBatch({
      workspaceId: "w",
      originId: "owner",
      ops: [
        {
          originSeq: now - 1,
          opKind: "moment.append",
          recordedAtMs: now,
          payloadJson: JSON.stringify({
            momentId: `owner-${now}`,
            versionId: "main",
            objectId,
            path,
            recordedAtMs: now,
            operation,
            beforePresent: before ? "present" : "null",
            payloadBeforeBlobSha256: before?.blob_sha256 ?? null,
            payloadBeforePath: before ? path : null,
            payloadAfterBlobSha256: operation === "delete" ? null : hash(text),
            payloadAfterPath: operation === "delete" ? null : path,
            payloadAfterContentKind: "text",
            payloadAfterByteLength: Buffer.byteLength(text),
            metadata: { origin: "api" },
          }),
        },
      ],
    });
  }
  write("responses/collection.yaml", schemaText);
  const publication = storage.publishAppPublication({
    workspaceId: "w",
    shareId: "s",
    grantId: "g",
    generation: 1,
    ownerUserId: "owner",
    candidate: candidate(),
    blobs: [{ sha256: hash(script), bytes: script }],
    limits,
    nowMs: 10,
  });
  const owner = {
    workspaceId: "w",
    publicationId: publication.publicationId,
    ownerUserId: "owner",
    limits,
  };
  storage.approveAppCollection({ ...owner, expectedAuthorityRevision: 1, capability });
  storage.mintLinkSession({
    session: {
      sessionId: "session",
      capabilityHash: "session-secret-hash",
      grantId: "g",
      generation: 1,
      mintedAtMs: 2,
      expiresAtMs: 10000,
    },
  });
  const input: AcceptAppCollectionInput = {
    publicEditRelease: undefined,
    publicationId: publication.publicationId,
    capabilityHash: "session-secret-hash",
    profileTokenHash: "profile-secret-hash",
    nowMs: 20,
    limits,
    expectedAuthorityRevision: 2,
    idempotencyKey: "vote-1",
    fields: { destination: "Tokyo", name: "Sam" },
  };
  return {
    directory,
    path,
    owner,
    input,
    write,
    get storage() {
      return storage;
    },
    get raw() {
      return (storage as StorageContext).db;
    },
    restart() {
      storage.close();
      storage = openSyncRelayStorage(path);
    },
    accept(patch: Partial<AcceptAppCollectionInput> = {}, maxCreatesPerGrant = 100) {
      return storage.acceptAppCollection({ ...input, ...patch }, { maxCreatesPerGrant });
    },
  };
}

it.each(["Sam"])(
  "snapshots the app link holder's name %j for authenticated readers only",
  (displayName) => {
    const f = fixture();
    if (displayName !== null) {
      f.accept({ idempotencyKey: "enroll" });
      f.raw.prepare("UPDATE sync_relay_link_principals SET display_name=?").run(displayName);
    }
    const since = f.storage.fetchLogPage({
      workspaceId: "w",
      sinceRelaySeq: 0,
      limit: 10,
    }).nextCursor;
    const before = workspaceUsageBytes(f.storage as StorageContext, "w");
    const receipt = f.accept();
    const row = f.storage.fetchLogPage({ workspaceId: "w", sinceRelaySeq: since, limit: 10 })
      .rows[0]!;
    const payload = JSON.parse(row.payloadJson);
    const principalId = String(
      f.raw.prepare("SELECT principal_id FROM sync_relay_link_principals").get()!.principal_id,
    );
    const publicPrincipalId = (f.storage as StorageContext).tx(() =>
      ensureLiveLinkPublicPrincipal(f.storage as StorageContext, {
        principalKind: "link",
        principalId,
        grantId: "g",
        grantGeneration: 1,
      }),
    );
    const authors = [{ kind: "link", publicPrincipalId, label: displayName ?? "Anonymous" }];
    expect(row.admittedAuthorSnapshot).toEqual(authors);
    expect(payload.authors).toEqual([
      { kind: "public", principalId: publicPrincipalId, grantId: "g" },
    ]);
    const blob = f.storage.getBlob("w", payload.payloadAfterBlobSha256)!;
    expect(parseCollectionRecordFields(Buffer.from(blob).toString())?.created_by).toBe(
      publicPrincipalId,
    );
    const durableCharges =
      Number(
        f.raw
          .prepare(
            "SELECT storage_bytes FROM sync_relay_app_collection_receipts WHERE acceptance_id=?",
          )
          .get(receipt.acceptanceId)!.storage_bytes,
      ) +
      (displayName === null
        ? Number(
            f.raw.prepare("SELECT storage_bytes FROM sync_relay_app_public_principals").get()!
              .storage_bytes,
          ) +
          Number(
            f.raw.prepare("SELECT storage_bytes FROM sync_relay_link_principals").get()!
              .storage_bytes,
          )
        : 0);
    expect(workspaceUsageBytes(f.storage as StorageContext, "w") - before).toBe(
      durableCharges +
        blob.byteLength +
        Buffer.byteLength(row.payloadJson) +
        Buffer.byteLength(JSON.stringify(authors)),
    );
    const queries = createShareReadQueries(f.storage, 500);
    const selector = { paths: ["responses"], versionId: null, access: "view" as const };
    const authenticated = queries.filteredLogPage(
      "w",
      "s",
      () => selector,
      since,
      10,
      "authenticated",
    );
    expect(authenticated.ops).toHaveLength(1);
    expect(authenticated.ops[0]!.payload).toMatchObject({ authors });
    const accountless = queries.filteredLogPage("w", "s", () => selector, since, 10, "accountless");
    expect(accountless.ops).toHaveLength(1);
    expect(accountless.ops[0]!.payload).not.toHaveProperty("authors");
    expect(accountless.ops[0]).not.toHaveProperty("originId");
    for (const page of [authenticated, accountless]) {
      const serialized = JSON.stringify(page);
      for (const secret of [
        principalId,
        f.input.capabilityHash,
        f.input.profileTokenHash,
        '"grantId"',
        '"grantGeneration"',
        '"principalId"',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }
    f.raw.prepare("UPDATE sync_relay_link_principals SET display_name='Changed'").run();
    expect(f.accept()).toEqual(receipt);
    expect(
      f.storage.fetchLogPage({ workspaceId: "w", sinceRelaySeq: since, limit: 10 }).rows[0]!
        .admittedAuthorSnapshot,
    ).toEqual(authors);
  },
);

it("keeps private grant metadata out of app-created share blobs", () => {
  const f = fixture();
  f.accept();
  const queries = createShareReadQueries(f.storage, 500);
  const selector = { paths: ["responses"], versionId: null, access: "view" as const };
  for (const audience of ["authenticated", "accountless"] as const) {
    const page = queries.filteredLogPage("w", "s", () => selector, 1, 10, audience);
    const payload = page.ops[0]!.payload as Record<string, unknown>;
    const blob = queries.namedShareBlob(
      "w",
      () => selector,
      String(payload.payloadAfterBlobSha256),
    );
    expect(blob).not.toBeNull();
    expect(parseCollectionRecordFields(Buffer.from(blob!).toString())).not.toHaveProperty(
      "grant_id",
    );
  }
});

it("accepts one durable workspace moment and payload-bound receipt across retries and restart", () => {
  const f = fixture(),
    receipt = f.accept();
  expect(receipt.kind).toBe("accepted");
  expect(receipt.path).toMatch(/^responses\/accepted_/);
  expect(receipt).not.toHaveProperty("recordId");
  const row = f.storage.fetchLogPage({ workspaceId: "w", sinceRelaySeq: 1, limit: 10 }).rows[0];
  expect(row.originId).toBe("relay:collection-create:g");
  const payload = JSON.parse(row.payloadJson),
    blob = f.storage.getBlob("w", payload.payloadAfterBlobSha256)!;
  const record = parseCollectionRecordFields(Buffer.from(blob).toString("utf8"))!;
  expect(record).toMatchObject({
    destination: "Tokyo",
    name: "Sam",
    created_at: 20,
    acceptance_id: receipt.acceptanceId,
  });
  expect(record).not.toHaveProperty("grant_id");
  expect(record).not.toHaveProperty("idempotency_key");
  expect(record).not.toHaveProperty("id");
  expect(record.created_by).toMatch(/^public_/);
  expect(payload).toMatchObject({
    metadata: { origin: "sync" },
    authors: [{ kind: "public", principalId: record.created_by, grantId: "g" }],
  });
  const privatePrincipal = f.raw
    .prepare("SELECT principal_id FROM sync_relay_link_principals")
    .get()!.principal_id;
  expect(JSON.stringify(payload) + Buffer.from(blob).toString()).not.toContain(privatePrincipal);
  expect(f.accept({ fields: { name: "Sam", destination: "Tokyo" } })).toEqual(receipt);
  f.restart();
  expect(f.accept()).toEqual(receipt);
  expect(() => f.accept({ fields: { destination: "Manila" } })).toThrow(/another payload/);
  expect(
    f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_app_collection_receipts").get()!.n,
  ).toBe(1);
  expect(f.storage.maxOriginSeq("w", "relay:collection-create:g")).toBe(0);
});

it.each([{}, { destination: "Tokyo", created_by: "owner" }])(
  "refuses invalid fields atomically, case %#",
  (fields) => {
    const f = fixture();
    expect(() => f.accept({ fields })).toThrow();
    expect(f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_link_principals").get()!.n).toBe(0);
    expect(
      f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_app_collection_receipts").get()!.n,
    ).toBe(0);
    expect(f.storage.maxOriginSeq("w", "relay:collection-create:g")).toBe(-1);
  },
);

it("refuses approval widening and unselected collections before updating revision", () => {
  const f = fixture();
  for (const approval of [
    { ...capability, allowedFields: [...capability.allowedFields, "secret"] },
    { ...capability, requiredFields: [] },
    { ...capability, collectionPath: "private" },
    { ...capability, readFields: [...capability.readFields, "secret"] },
  ])
    expect(() =>
      f.storage.approveAppCollection({
        ...f.owner,
        expectedAuthorityRevision: 2,
        capability: approval,
      }),
    ).toThrow();
  expect(f.storage.readAppPublication(f.owner).authorityRevision).toBe(2);
});

async function writer(path: string) {
  const child = fork(writerEntry, [path], {
    execArgv: [],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  children.set(child, new Promise((resolve) => child.once("close", () => resolve())));
  let errors = "";
  child.stderr!.on("data", (data) => {
    errors += data.toString();
  });
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new Error("Collection writer did not become ready within 40 seconds.")),
      40_000,
    );
    child.once("message", () => {
      clearTimeout(deadline);
      resolve();
    });
    child.once("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once("exit", () => {
      clearTimeout(deadline);
      reject(new Error(errors || "Collection writer exited before readiness."));
    });
  });
  return {
    child,
    send(input: AcceptAppCollectionInput) {
      return new Promise<any>((resolve, reject) => {
        child.once("message", resolve);
        child.once("error", reject);
        child.send(input);
      });
    },
  };
}
describe("independent SQLite writers", () => {
  let f: ReturnType<typeof fixture>, a: Awaited<ReturnType<typeof writer>>;
  beforeEach(async () => {
    f = fixture();
    a = await writer(f.path);
  }, 45_000);

  it("refuses a worker request prepared before owner withdrawal", async () => {
    f.storage.withdrawAppPublication({ ...f.owner, expectedAuthorityRevision: 2 });
    const result = await a.send(f.input);
    expect(result.kind).toBe("refused");
    expect(f.storage.maxOriginSeq("w", "relay:collection-create:g")).toBe(-1);
  });
});

it("rolls back the blob, enrollment, public mapping and receipt when log append fails", () => {
  const f = fixture(),
    usage = Number(
      f.raw
        .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='w'")
        .get()!.usage_bytes,
    );
  f.raw.exec(
    "CREATE TRIGGER reject_collection_log BEFORE INSERT ON sync_relay_log WHEN NEW.origin_id LIKE 'relay:collection-create:%' BEGIN SELECT RAISE(ABORT,'injected log failure'); END;",
  );
  expect(() => f.accept()).toThrow(/injected/);
  for (const table of [
    "sync_relay_app_collection_receipts",
    "sync_relay_app_public_principals",
    "sync_relay_link_principals",
  ])
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n).toBe(0);
  expect(
    Number(
      f.raw
        .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='w'")
        .get()!.usage_bytes,
    ),
  ).toBe(usage);
  expect(f.storage.maxOriginSeq("w", "relay:collection-create:g")).toBe(-1);
  f.raw.exec("DROP TRIGGER reject_collection_log");
  expect(f.accept().kind).toBe("accepted");
});

function httpFixture(options: Partial<CreateSyncRelayHandlerOptions> = {}) {
  const f = fixture(),
    token = "A".repeat(43),
    profile = "P".repeat(43),
    key = "collection-test-key";
  f.input.capabilityHash = hashLinkBearer(token, key);
  f.input.profileTokenHash = hashLinkProfileSecret(profile, key);
  f.raw
    .prepare("UPDATE sync_relay_link_sessions SET capability_hash=?")
    .run(f.input.capabilityHash);
  let now = 20;
  const handler = createSyncRelayHandler({
    storage: f.storage,
    appPublicationLimits: limits,
    appCollectionPolicy: { maxCreatesPerGrant: 100 },
    linkKey: key,
    nowMs: () => now,
    resolveActor: () => {
      throw new Error("Collection routes must not resolve an account.");
    },
    ...options,
  });
  const path = `/sync/link/app-publications/${f.input.publicationId}/collection`;
  const headers = {
    authorization: `LinkCapability ${token}`,
    "x-dohc-link-profile-secret": profile,
  };
  const request = (
    method = "GET",
    body?: unknown,
    query = method === "GET" ? "?authorityRevision=2" : "",
    extra: RequestInit = {},
  ) =>
    handler(
      new Request(`https://relay${path}${query}`, {
        method,
        ...extra,
        headers: {
          ...headers,
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
          ...Object.fromEntries(new Headers(extra.headers)),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const body = {
    authorityRevision: 2,
    idempotencyKey: "vote-1",
    fields: { destination: "Tokyo", name: "Sam" },
  };
  return {
    ...f,
    handler,
    path,
    headers,
    body,
    request,
    setTime(value: number) {
      now = value;
    },
  };
}

it("keeps collection HTTP off by default and rejects ambient or forged authority", async () => {
  const off = httpFixture({ appCollectionPolicy: undefined });
  expect((await off.request()).status).toBe(404);
  const f = httpFixture();
  for (const headers of [
    { cookie: "owner" },
    { authorization: "Bearer owner" },
    { "x-dohc-link-profile-secret": "bad" },
  ] as Record<string, string>[])
    expect((await f.request("POST", f.body, "", { headers })).status).toBe(404);
  expect((await f.request("PUT", f.body)).status).toBe(405);
  for (const body of [
    { ...f.body, principalId: "owner" },
    { ...f.body, workspaceId: "w" },
  ])
    expect((await f.request("POST", body)).status).toBe(400);
  expect((await f.request("POST", { ...f.body, authorityRevision: 1 })).status).toBe(404);
  expect((await f.request("POST", { ...f.body, fields: { destination: null } })).status).toBe(400);
  expect(f.storage.maxOriginSeq("w", "relay:collection-create:g")).toBe(-1);
});

it("withdrawal after HTTP acceptance invalidates the retained response stream", async () => {
  const f = httpFixture(),
    response = await f.request("POST", f.body);
  expect(response.status).toBe(200);
  f.storage.withdrawAppPublication({ ...f.owner, expectedAuthorityRevision: 2 });
  await expect(response.text()).rejects.toThrow();
  expect(f.storage.maxOriginSeq("w", "relay:collection-create:g")).toBe(0);
});

function ownerHttpFixture(options: Partial<CreateSyncRelayHandlerOptions> = {}) {
  const f = httpFixture({
    resolveActor: () => ({ workspaceId: "w", userId: "owner" }),
    ...options,
  });
  const url = `https://relay/sync/w/app-publications/${f.input.publicationId}/collection-approval`;
  const approve = (body: unknown, extra: RequestInit = {}) =>
    f.handler(
      new Request(url, {
        method: "POST",
        ...extra,
        headers: {
          authorization: "Bearer owner",
          "content-type": "application/json",
          ...Object.fromEntries(new Headers(extra.headers)),
        },
        body: JSON.stringify(body),
      }),
    );
  return { ...f, url, approve };
}

it("refuses owner approval without explicit owner authority or the disabled feature policy", async () => {
  const input = { expectedAuthorityRevision: 2, capability };
  const off = ownerHttpFixture({ appCollectionPolicy: undefined });
  expect((await off.approve(input)).status).toBe(404);
  const revoked = await off.approve({ expectedAuthorityRevision: 2, capability: null });
  expect(revoked.status).toBe(200);
  expect(await revoked.json()).toEqual({
    publicationId: off.input.publicationId,
    authorityRevision: 3,
    capability: null,
  });
  const other = ownerHttpFixture({ resolveActor: () => ({ workspaceId: "w", userId: "other" }) });
  expect((await other.approve(input)).status).toBe(404);
  const scope = ownerHttpFixture({
    resolveActor: () => ({ workspaceId: "other", userId: "owner" }),
  });
  expect((await scope.approve(input)).status).toBe(404);
  const f = ownerHttpFixture();
  for (const headers of [
    { cookie: "session=owner" },
    { authorization: "LinkCapability forged" },
    { authorization: "" },
  ] as Record<string, string>[])
    expect((await f.approve(input, { headers })).status).toBe(404);
  expect(f.storage.readAppPublication(f.owner).authorityRevision).toBe(2);
});
it("keeps a damaged active approval revocable", async () => {
  const f = ownerHttpFixture({ appCollectionPolicy: undefined });
  f.raw
    .prepare(
      "UPDATE sync_relay_app_collection_approvals SET capability_json='broken' WHERE publication_id=?",
    )
    .run(f.input.publicationId);
  const list = () =>
    f.storage.listAppPublications({ workspaceId: "w", ownerUserId: "owner", limits })
      .publications[0];
  expect(list()).toMatchObject({
    publicationId: f.input.publicationId,
    authorityRevision: 2,
    collectionCapability: "unavailable",
    linkCurrent: true,
    manifestUnavailable: false,
  });
  expect((await f.approve({ expectedAuthorityRevision: 2, capability: null })).status).toBe(200);
  expect(list()).toMatchObject({ authorityRevision: 3, collectionCapability: null });
});

it("operator takedown refuses Collection writes and receipt retries from an existing launch", () => {
  const f = fixture();
  f.accept();
  const before = f.storage.maxOriginSeq("w", "relay:collection-create:g");
  const disabled = f.storage.disableAppPublication({
    publicationId: f.owner.publicationId,
    reason: "Confirmed phishing",
    nowMs: 30,
  });
  expect(disabled.authorityRevision).toBe(3);
  expect(() => f.accept()).toThrow(/not found/i);
  expect(() => f.accept({ idempotencyKey: "after-takedown" })).toThrow(/not found/i);
  expect(() =>
    f.accept({ idempotencyKey: "guessed-revision", expectedAuthorityRevision: 3 }),
  ).toThrow(/not found/i);
  expect(() =>
    f.storage.reactivateAppPublication({ ...f.owner, expectedAuthorityRevision: 3, nowMs: 3 }),
  ).toThrow(/operator disabled/);
  f.restart();
  expect(() => f.accept({ idempotencyKey: "after-restart" })).toThrow(/not found/i);
  expect(f.storage.maxOriginSeq("w", "relay:collection-create:g")).toBe(before);
  expect(f.raw.prepare("SELECT COUNT(*) n FROM sync_relay_app_collection_receipts").get()!.n).toBe(
    1,
  );
});
