import { expect, it } from "vitest";
import type { AppCollectionCapability } from "@dohc/security-contract/app-publication";
import { parseCollectionRecordFields } from "@dohc/workspace-contracts/collection-values";
import { createSyncRelayHandler, type CreateSyncRelayHandlerOptions } from "../server";
import { hashLinkBearer, hashLinkProfileSecret } from "../linkSecurity";
import { createShareReadQueries } from "../shareReadQueries";
import {
  candidate,
  capability,
  fixture,
  hash,
  limits,
  script,
} from "../testing/appCollectionFixture";
import type { StorageContext } from "./context";
import { ensureLiveLinkPublicPrincipal } from "./liveAuthorSnapshot";
import { workspaceUsageBytes } from "./workspaces";

it("snapshots the app link holder's name for authenticated readers only", () => {
  const displayName = "Sam";
  const f = fixture();
  f.accept({ idempotencyKey: "enroll" });
  f.raw.prepare("UPDATE sync_relay_link_principals SET display_name=?").run(displayName);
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
  const authors = [{ kind: "link", publicPrincipalId, label: displayName }];
  expect(row.admittedAuthorSnapshot).toEqual(authors);
  expect(payload.authors).toEqual([
    { kind: "public", principalId: publicPrincipalId, grantId: "g" },
  ]);
  const blob = f.storage.getBlob("w", payload.payloadAfterBlobSha256)!;
  expect(parseCollectionRecordFields(Buffer.from(blob).toString())?.created_by).toBe(
    publicPrincipalId,
  );
  const durableCharges = Number(
    f.raw
      .prepare("SELECT storage_bytes FROM sync_relay_app_collection_receipts WHERE acceptance_id=?")
      .get(receipt.acceptanceId)!.storage_bytes,
  );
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

it("refuses invalid fields atomically", () => {
  const fields = { destination: "Tokyo", created_by: "owner" };
  const f = fixture();
  expect(() => f.accept({ fields })).toThrow();
  expect(f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_link_principals").get()!.n).toBe(0);
  expect(
    f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_app_collection_receipts").get()!.n,
  ).toBe(0);
  expect(f.storage.maxOriginSeq("w", "relay:collection-create:g")).toBe(-1);
});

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

/** The next version of the fixture's app on the same link, published and waiting for its Collection approval. */
function nextVersion(f: ReturnType<typeof fixture>) {
  const value = candidate();
  value.sourceRevision = hash("next");
  const { publicationId } = f.storage.publishAppPublication({
    workspaceId: "w",
    shareId: "s",
    grantId: "g",
    generation: 1,
    ownerUserId: "owner",
    candidate: value,
    blobs: [{ sha256: hash(script), bytes: script }],
    limits,
    nowMs: 11,
  });
  const approve = (allowedFields = capability.allowedFields) =>
    f.storage.approveAppCollection({
      ...f.owner,
      publicationId,
      expectedAuthorityRevision: 1,
      capability: { ...capability, allowedFields, readFields: allowedFields },
      requireActiveBindingsFrom: f.owner.publicationId,
    });
  return { publicationId, approve };
}
const setApproval = (f: ReturnType<typeof fixture>, next: AppCollectionCapability | null) =>
  f.storage.approveAppCollection({ ...f.owner, expectedAuthorityRevision: 2, capability: next });
const CHANGED = "Collection access changed while deploying.";

it("approves the next version within what the live one may use", () => {
  const f = fixture();
  expect(nextVersion(f).approve()).toMatchObject({ authorityRevision: 2 });
});

it.each<[string, (f: ReturnType<typeof fixture>) => unknown]>([
  ["ended the live version's Collection access", (f) => setApproval(f, null)],
  [
    "unpublished the live version",
    (f) => f.storage.withdrawAppPublication({ ...f.owner, expectedAuthorityRevision: 2 }),
  ],
])("approves no next version once the owner %s", (_change, change) => {
  const f = fixture();
  const next = nextVersion(f);
  change(f);
  expect(() => next.approve()).toThrow(CHANGED);
});

it("approves only the fields the owner left the live version", () => {
  const f = fixture();
  const left = ["destination"];
  setApproval(f, { ...capability, allowedFields: left, readFields: left });
  const next = nextVersion(f);
  expect(() => next.approve()).toThrow(CHANGED);
  expect(next.approve(left)).toMatchObject({ authorityRevision: 2 });
});

it("gives a restored version no Collection access from its earlier approval", () => {
  const f = fixture();
  expect(nextVersion(f).approve()).toMatchObject({ authorityRevision: 2 });
  const { authorityRevision } = f.storage.readAppPublication(f.owner);
  const restored = f.storage.reactivateAppPublication({
    ...f.owner,
    expectedAuthorityRevision: authorityRevision,
    nowMs: 12,
  });
  expect(restored.active).toBe(true);
  const revision = { expectedAuthorityRevision: restored.authorityRevision };
  expect(() => f.accept(revision)).toThrow();
  f.storage.approveAppCollection({ ...f.owner, ...revision, capability });
  expect(f.accept({ expectedAuthorityRevision: restored.authorityRevision + 1 })).toBeTruthy();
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
  const handler = createSyncRelayHandler({
    storage: f.storage,
    appPublicationLimits: limits,
    appCollectionPolicy: { maxCreatesPerGrant: 100 },
    linkKey: key,
    nowMs: () => 20,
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
    body,
    request,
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
  return { ...f, approve };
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
