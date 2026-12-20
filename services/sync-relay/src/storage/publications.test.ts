import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import { openSyncRelayStorage, type SyncRelayStorage } from "../storage";
import { RelayError } from "../errors";
import type { StorageContext } from "./context";
import { readAccountUsage } from "./accountPlans";
import { parseAppExternalDeclaration } from "@dohc/security-contract/app-external";
import { approvePhoneApp, issuePhoneAppGrant, redeemPhoneAppGrant } from "./phoneApps";
import { rebuildTables } from "./rebuildTables";
import { createSyncRelayHandler } from "../server";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { hashLinkBearer, hashLinkProfileSecret, LinkEgressRateLimiter } from "../linkSecurity";
import { startPublicationOperator } from "../appPublicationOperator";
import { operatorSocketPath } from "../appPublicationOperatorProtocol";
import { requestPublicationTakedown } from "../appPublicationOperatorClient";
import { TokenBucketLimiter } from "@dohc/service-http";
import { sealWorkspaceSecret, workspaceSecretKeyring } from "../workspaceSecretCrypto";

const limits = { maxFiles: 10, maxMetadataBytes: 16_384, maxBundleBytes: 4096 };
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const script = Buffer.from("document.body.textContent='Trip poll';");
const style = Buffer.from("body { color: red }");
const candidate = (root = "app"): AppPublicationCandidate => ({
  versionId: "main",
  appRoot: root,
  entryPath: `${root}/index.ts`,
  packageMap: {},
  sourceRevision: "1".repeat(64),
  sourceDigest: "2".repeat(64),
  dependencyLockDigest: "6".repeat(64),
  bundleDigest: "7".repeat(64),
  buildDigest: "8".repeat(64),
  compilerIdentity: { recipe: "closed-esbuild", version: "0.28.1", binarySha256: "3".repeat(64) },
  inputs: [
    { path: `${root}/index.ts`, sha256: "4".repeat(64), byteLength: 20 },
    { path: "shared/util.ts", sha256: "5".repeat(64), byteLength: 10 },
  ],
  dependencies: [`${root}/index.ts`, "shared/util.ts"],
  files: [
    {
      path: "bundle.js",
      sha256: digest(script),
      byteLength: script.byteLength,
      contentType: "text/javascript; charset=utf-8",
    },
    {
      path: "bundle.css",
      sha256: digest(style),
      byteLength: style.byteLength,
      contentType: "text/css; charset=utf-8",
    },
  ],
  capabilities: [],
});
const owner = { workspaceId: "w", shareId: "s", grantId: "g", generation: 1, ownerUserId: "owner" };
const request = (root?: string) => {
  const value = parseAppPublicationCandidate(candidate(root), limits);
  const recordDigest = (domain: string, value: unknown) => digest(JSON.stringify([domain, value]));
  value.sourceDigest = recordDigest("dohc-app-source-v2", {
    entry: value.entryPath,
    files: value.inputs,
    packages: Object.entries(value.packageMap),
  });
  value.dependencyLockDigest = recordDigest("dohc-app-dependencies-v1", value.inputs);
  value.bundleDigest = recordDigest("dohc-app-bundle-v1", value.files);
  value.buildDigest = recordDigest("dohc-app-build-v1", {
    sourceDigest: value.sourceDigest,
    dependencyLockDigest: value.dependencyLockDigest,
    compiler: value.compilerIdentity,
    bundleDigest: value.bundleDigest,
  });
  return {
    ...owner,
    candidate: value,
    limits,
    nowMs: 10,
    blobs: [
      { sha256: digest(script), bytes: script },
      { sha256: digest(style), bytes: style },
    ],
  };
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});
function seed(storage: SyncRelayStorage, paths = ["app", "shared"]) {
  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  storage.workspaces.claim({ workspaceId: "other", ownerUserId: "other-owner", createdAtMs: 1 });
  storage.createShare({
    share: {
      shareId: "s",
      workspaceId: "w",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths, versionId: null }),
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
}
function fixture(options: { paths?: string[]; quota?: number; maxPublications?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "publication-test-")),
    path = join(dir, "relay.sqlite");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let storage = openSyncRelayStorage(path, {
    blobGraceMs: 0,
    ...(options.quota ? { workspaceQuotaBytes: options.quota } : {}),
    accountLimits: {
      storageQuotaBytes: null,
      maxWorkspaces: null,
      maxPublications: options.maxPublications ?? null,
    },
  });
  cleanups.push(() => storage.close());
  seed(storage, options.paths);
  return {
    directory: dir,
    path,
    get storage() {
      return storage;
    },
    restart() {
      storage.close();
      storage = openSyncRelayStorage(path, { blobGraceMs: 0 });
    },
    get raw() {
      return (storage as StorageContext).db;
    },
  };
}

it("stores complete bytes atomically, persists withdrawal, and retains immutable blobs during GC", async () => {
  const f = fixture(),
    published = f.storage.publishAppPublication(request());
  expect(f.storage.publishAppPublication({ ...request(), blobs: [] })).toEqual(published);
  const read = {
    workspaceId: "w",
    publicationId: published.publicationId,
    ownerUserId: "owner",
    limits,
  };
  expect(() =>
    f.storage.withdrawAppPublication({ ...read, expectedAuthorityRevision: 2 }),
  ).toThrow();
  const { publication: withdrawn } = f.storage.withdrawAppPublication({
    ...read,
    expectedAuthorityRevision: 1,
  });
  expect(withdrawn.active).toBe(false);
  expect(withdrawn.authorityRevision).toBe(2);
  expect(f.storage.publishAppPublication(request())).toEqual({
    ...withdrawn,
    candidate: published.candidate,
  });
  expect(
    f.storage.withdrawAppPublication({ ...read, expectedAuthorityRevision: 2 }).publication,
  ).toEqual(withdrawn);
  await f.storage.collectUnreferencedBlobs("w", { nowMs: 1000 });
  expect(f.storage.getBlob("w", digest(script))).toEqual(script);
  f.restart();
  expect(f.storage.readAppPublication(read)).toEqual({
    ...withdrawn,
    candidate: published.candidate,
    linkCurrent: true,
  });
  f.raw
    .prepare(
      "UPDATE sync_relay_share_grants SET status='revoked', revoked_at_ms=50 WHERE grant_id='g'",
    )
    .run();
  expect(f.storage.readAppPublication(read).linkCurrent).toBe(false);
});

it("authorizes link publication descriptors from the server session and exact bundle membership", () => {
  const f = fixture();
  f.raw
    .prepare(
      "UPDATE sync_relay_share_grants SET principal_kind='link', principal_user_id=NULL, principal_email=NULL WHERE grant_id='g'",
    )
    .run();
  const published = f.storage.publishAppPublication(request());
  const token = "A".repeat(43),
    key = "test-key";
  f.storage.mintLinkSession({
    session: {
      sessionId: "session",
      capabilityHash: hashLinkBearer(token, key),
      grantId: "g",
      generation: 1,
      mintedAtMs: 2,
      expiresAtMs: 100,
    },
    guard: () => undefined,
  });
  const descriptor = f.storage.authorizeLinkAppPublication({
    publicEditRelease: undefined,
    publicationId: published.publicationId,
    capabilityHash: hashLinkBearer(token, key),
    profileTokenHash: "profile",
    nowMs: 3,
    limits,
  });
  expect(descriptor.descriptor.files.map((file) => file.path)).toEqual(["bundle.css", "bundle.js"]);
  expect(descriptor.descriptor).not.toHaveProperty("owner");
  expect(() =>
    f.storage.readLinkAppPublicationBlob({
      publicEditRelease: undefined,
      publicationId: published.publicationId,
      capabilityHash: hashLinkBearer(token, key),
      profileTokenHash: "profile",
      nowMs: 3,
      limits,
      expectedAuthorityRevision: 1,
      sha256: "f".repeat(64),
    }),
  ).toThrow();
  expect(
    f.storage.readLinkAppPublicationBlob({
      publicEditRelease: undefined,
      publicationId: published.publicationId,
      capabilityHash: hashLinkBearer(token, key),
      profileTokenHash: "profile",
      nowMs: 3,
      limits,
      expectedAuthorityRevision: 1,
      sha256: digest(script),
    }).bytes,
  ).toEqual(script);
  f.storage.withdrawAppPublication({
    workspaceId: "w",
    publicationId: published.publicationId,
    ownerUserId: "owner",
    expectedAuthorityRevision: 1,
  });
  expect(() =>
    f.storage.authorizeLinkAppPublication({
      publicEditRelease: undefined,
      publicationId: published.publicationId,
      capabilityHash: hashLinkBearer(token, key),
      profileTokenHash: "profile",
      nowMs: 3,
      limits,
    }),
  ).toThrow();
});

it.each(["view", "comment", "edit"] as const)(
  "admits %s links to their app exactly when they may read its files",
  (access) => {
    const f = fixture(),
      published = f.storage.publishAppPublication(request());
    f.raw
      .prepare(
        "UPDATE sync_relay_share_grants SET principal_kind='link', principal_user_id=NULL, principal_email=NULL, access=? WHERE grant_id='g'",
      )
      .run(access);
    const capabilityHash = hashLinkBearer("A".repeat(43), "test-key");
    f.storage.mintLinkSession({
      session: {
        sessionId: "session",
        capabilityHash,
        grantId: "g",
        generation: 1,
        mintedAtMs: 2,
        expiresAtMs: 100,
      },
      guard: () => undefined,
    });
    for (const publicEditRelease of [undefined, { version: 1 } as const]) {
      const input = {
        publicEditRelease,
        capabilityHash,
        profileTokenHash: "profile",
        nowMs: 3,
        limits,
      };
      const admit = () =>
        f.storage.authorizeLinkAppPublication({ ...input, publicationId: published.publicationId });
      const list = () =>
        f.storage
          .listLinkAppPublications(input)
          .page.publications.map((value) => value.publicationId);
      if (access === "edit" && !publicEditRelease) {
        expect(admit).toThrow(expect.objectContaining({ code: "not_found" }));
        expect(list).toThrow(expect.objectContaining({ code: "not_found" }));
      } else {
        expect(admit().descriptor.publicationId).toBe(published.publicationId);
        expect(list()).toEqual([published.publicationId]);
      }
    }
  },
);

it.each(["corrupt-upload", "quota"])("rolls back all publication writes on %s", (kind) => {
  const f = fixture({ quota: kind === "quota" ? 100 : undefined }),
    input = request();
  if (kind === "missing") input.blobs = input.blobs.slice(0, 1);
  if (kind === "corrupt-upload") input.blobs[0].bytes = Buffer.alloc(script.byteLength);
  if (kind === "corrupt-existing") {
    f.storage.putBlob({
      workspaceId: "w",
      sha256: digest(style),
      content: Buffer.alloc(style.byteLength),
      createdAtMs: 1,
    });
    input.blobs = input.blobs.slice(0, 1);
  }
  expect(() => f.storage.publishAppPublication(input)).toThrow();
  expect(f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_app_publications").get()?.n).toBe(0);
  expect(f.storage.getBlob("w", digest(script))).toBeNull();
});

function httpFixture(
  configured = true,
  handlerOptions: Partial<Parameters<typeof createSyncRelayHandler>[0]> = {},
) {
  const f = fixture();
  const handler = createSyncRelayHandler({
    storage: f.storage,
    ...(configured ? { appPublicationLimits: limits } : {}),
    nowMs: () => 20,
    resolveActor: (request, workspaceId) => {
      const token = request.headers.get("authorization");
      if (token !== "Bearer owner" && token !== "Bearer reader") throw new UnauthorizedError();
      return { userId: token.slice(7), workspaceId };
    },
    ...handlerOptions,
  });
  const http = (path: string, body?: unknown, token = "owner") =>
    handler(
      new Request(`http://relay/sync/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const input = request();
  const upload = async () => {
    for (const blob of input.blobs)
      expect(
        (
          await handler(
            new Request(`http://relay/sync/w/blobs/${blob.sha256}`, {
              method: "PUT",
              headers: { authorization: "Bearer owner" },
              body: blob.bytes,
            }),
          )
        ).status,
      ).toBe(200);
  };
  return {
    ...f,
    get storage() {
      return f.storage;
    },
    get raw() {
      return f.raw;
    },
    handler,
    http,
    upload,
    body: {
      shareId: "s",
      grantId: "g",
      expectedGrantGeneration: 1,
      candidate: input.candidate,
      expectedCurrentPublicationId: null,
    },
  };
}

it("publishes through authenticated bounded HTTP and withdraws without disclosing other workspaces", async () => {
  const f = httpFixture();
  await f.upload();
  expect((await f.http("w/app-publications", f.body, "unknown")).status).toBe(401);
  expect((await f.http("w/app-publications", f.body, "reader")).status).toBe(404);
  expect((await f.http("w/app-publications", { ...f.body, ownerUserId: "owner" })).status).toBe(
    400,
  );
  expect(
    (await f.http("w/app-publications", { ...f.body, expectedGrantGeneration: 2 })).status,
  ).toBe(409);
  const response = await f.http("w/app-publications", f.body);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const published = await response.json();
  expect(published.owner.ownerUserId).toBe("owner");
  expect(published.createdAtMs).toBe(20);
  const path = `w/app-publications/${published.publicationId}`;
  expect((await f.http(path)).status).toBe(200);
  f.storage.workspaces.claim({ workspaceId: "same-owner", ownerUserId: "owner", createdAtMs: 1 });
  expect((await f.http(`same-owner/app-publications/${published.publicationId}`)).status).toBe(404);
  expect(
    (
      await f.http(`same-owner/app-publications/${published.publicationId}/withdraw`, {
        expectedAuthorityRevision: 1,
      })
    ).status,
  ).toBe(404);
  const withdrawn = await f.http(`${path}/withdraw`, { expectedAuthorityRevision: 1 });
  expect(withdrawn.status).toBe(200);
  expect((await withdrawn.json()).active).toBe(false);
  expect((await (await f.http("w/app-publications", f.body)).json()).active).toBe(false);
});

it("rechecks a revoked grant after request body parsing yields", async () => {
  const f = httpFixture();
  await f.upload();
  let send!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      send = controller;
    },
  });
  let reading!: () => void;
  const readerAcquired = new Promise<void>((resolve) => {
    reading = resolve;
  });
  const getReader = body.getReader.bind(body);
  body.getReader = (() => {
    const reader = getReader();
    reading();
    return reader;
  }) as typeof body.getReader;
  const pending = f.handler(
    new Request("http://relay/sync/w/app-publications", {
      method: "POST",
      headers: { authorization: "Bearer owner", "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit),
  );
  await readerAcquired;
  f.storage.revokeShareGrant({ shareId: "s", grantId: "g", revokedAtMs: 2 });
  send.enqueue(Buffer.from(JSON.stringify(f.body)));
  send.close();
  expect((await pending).status).toBe(404);
  expect(f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_app_publications").get()?.n).toBe(0);
});

function linkFixture(
  options: {
    large?: boolean;
    maxMetadataBytes?: number;
    egress?: LinkEgressRateLimiter;
    limiter?: TokenBucketLimiter;
  } = {},
) {
  const f = fixture();
  f.raw
    .prepare(
      "UPDATE sync_relay_share_grants SET principal_kind='link', principal_user_id=NULL WHERE grant_id='g'",
    )
    .run();
  const input = request();
  if (options.maxMetadataBytes !== undefined)
    input.limits = { ...input.limits, maxMetadataBytes: options.maxMetadataBytes };
  if (options.large) {
    const bytes = Buffer.from("a".repeat(140_000));
    input.limits = { ...limits, maxBundleBytes: 200_000 };
    const file = input.candidate.files.find((file) => file.path === "bundle.js")!;
    file.sha256 = digest(bytes);
    file.byteLength = bytes.byteLength;
    input.blobs = [
      { sha256: file.sha256, bytes },
      { sha256: digest(style), bytes: style },
    ];
    input.candidate.bundleDigest = digest(
      JSON.stringify(["dohc-app-bundle-v1", input.candidate.files]),
    );
    input.candidate.buildDigest = digest(
      JSON.stringify([
        "dohc-app-build-v1",
        {
          sourceDigest: input.candidate.sourceDigest,
          dependencyLockDigest: input.candidate.dependencyLockDigest,
          compiler: input.candidate.compilerIdentity,
          bundleDigest: input.candidate.bundleDigest,
        },
      ]),
    );
  }
  const published = f.storage.publishAppPublication(input);
  const token = "A".repeat(43),
    key = "test-key",
    capabilityHash = hashLinkBearer(token, key);
  f.storage.mintLinkSession({
    session: {
      sessionId: "session",
      capabilityHash,
      grantId: "g",
      generation: 1,
      mintedAtMs: 2,
      expiresAtMs: 100,
    },
  });
  let now = 20;
  const handler = createSyncRelayHandler({
    storage: f.storage,
    appPublicationLimits: input.limits,
    nowMs: () => now,
    linkKey: key,
    linkGrantEgressRateLimiter: options.egress,
    linkReadRateLimiter: options.limiter,
    resolveActor: () => {
      throw new Error("App reads must not resolve an account.");
    },
  });
  const path = `/sync/link/app-publications/${published.publicationId}`;
  const blobPath = `${path}/blobs/${input.candidate.files.find((file) => file.path === "bundle.js")!.sha256}?authorityRevision=1`;
  const http = (suffix = path, init: RequestInit = {}) =>
    handler(
      new Request(`https://relay${suffix}`, {
        ...init,
        headers: {
          authorization: `LinkCapability ${token}`,
          "x-dohc-link-profile-secret": "P".repeat(43),
          ...Object.fromEntries(new Headers(init.headers)),
        },
      }),
    );
  return {
    ...f,
    published,
    path,
    blobPath,
    http,
    input,
    capabilityHash,
    setTime(value: number) {
      now = value;
    },
  };
}

it("serves only public bundle descriptors and verified bytes through the existing link contract", async () => {
  const f = linkFixture(),
    response = await f.http();
  expect(response.status).toBe(200);
  expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({
    publicationId: f.published.publicationId,
    authorityRevision: 1,
    files: f.published.candidate.files,
  });
  expect(await (await f.http(f.blobPath)).text()).toBe(script.toString());
  expect(
    (await f.http(f.blobPath.replace("authorityRevision=1", "authorityRevision=2"))).status,
  ).toBe(404);
  expect((await f.http(f.blobPath.split("?")[0])).status).toBe(400);
  expect((await f.http(`${f.path}?authorityRevision=1&authorityRevision=1`)).status).toBe(400);
  expect((await f.http(`${f.path}?principalId=owner`)).status).toBe(400);
  expect((await f.http(f.path, { headers: { cookie: "ambient" } })).status).toBe(404);
  expect((await f.http(f.path, { headers: { authorization: "Bearer owner" } })).status).toBe(404);
  const manifest = f.raw
    .prepare("SELECT manifest_sha256 FROM sync_relay_app_publications")
    .get()!.manifest_sha256;
  expect((await f.http(`${f.path}/blobs/${manifest}?authorityRevision=1`)).status).toBe(404);
});

it.each([
  "session",
  "grant",
  "generation",
  "owner",
  "selector",
  "withdrawn",
  "principal",
  "other-grant",
  "corrupt-hash",
])("refuses recipient publication reads after %s changes", async (kind) => {
  const f = linkFixture();
  if (kind === "session") f.raw.prepare("DELETE FROM sync_relay_link_sessions").run();
  if (kind === "grant") f.storage.revokeShareGrant({ shareId: "s", grantId: "g", revokedAtMs: 20 });
  if (kind === "generation") f.raw.prepare("UPDATE sync_relay_share_grants SET generation=2").run();
  if (kind === "owner")
    f.raw
      .prepare("UPDATE sync_relay_workspaces SET owner_user_id='lost' WHERE workspace_id='w'")
      .run();
  if (kind === "selector")
    f.raw
      .prepare("UPDATE sync_relay_shares SET selector_json=?")
      .run(JSON.stringify({ paths: ["app"], versionId: null }));
  if (kind === "withdrawn")
    f.storage.withdrawAppPublication({
      workspaceId: "w",
      publicationId: f.published.publicationId,
      ownerUserId: "owner",
      expectedAuthorityRevision: 1,
    });
  if (kind === "principal") {
    f.raw
      .prepare(
        "INSERT INTO sync_relay_link_principals(principal_id,grant_id,mint_generation,profile_token_hash,created_at_ms,blocked_at_ms,storage_bytes) VALUES('p','g',1,'profile',1,2,1)",
      )
      .run();
    f.raw.prepare("UPDATE sync_relay_link_sessions SET principal_id='p'").run();
  }
  if (kind === "other-grant") {
    f.raw
      .prepare(
        "INSERT INTO sync_relay_share_grants SELECT 'different',share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id FROM sync_relay_share_grants WHERE grant_id='g'",
      )
      .run();
    f.raw.prepare("UPDATE sync_relay_app_publications SET grant_id='different'").run();
  }
  if (kind === "corrupt-hash")
    f.raw
      .prepare("UPDATE sync_relay_blobs SET content=? WHERE sha256=?")
      .run(Buffer.alloc(script.byteLength), digest(script));
  expect((await f.http(f.blobPath)).status).toBe(404);
});

it("retains damaged owner rows for withdrawal and refuses their manifests generically to recipients", async () => {
  const f = linkFixture();
  const healthy = request();
  healthy.candidate.sourceRevision = digest("healthy");
  f.raw
    .prepare(
      "UPDATE sync_relay_blobs SET content=x'00' WHERE sha256=(SELECT manifest_sha256 FROM sync_relay_app_publications WHERE publication_id=?)",
    )
    .run(f.published.publicationId);
  const other = f.storage.publishAppPublication(healthy);
  const page = f.storage.listAppPublications({
    workspaceId: "w",
    ownerUserId: "owner",
    limits,
    appRoot: "app",
  });
  expect(page.publications).toHaveLength(2);
  const damaged = page.publications.find((row) => row.publicationId === f.published.publicationId)!;
  expect(damaged).toEqual({
    approvalProvenance: f.published.approvalProvenance,
    publicationId: f.published.publicationId,
    createdAtMs: f.published.createdAtMs,
    authorityRevision: 1,
    audience: "link",
    shareId: "s",
    grantId: "g",
    active: true,
    collectionCapability: null,
    datasetCapabilities: "unavailable",
    datasetBindings: "unavailable",
    linkCurrent: true,
    manifestUnavailable: true,
  });
  expect(page.publications.find((row) => row.publicationId === other.publicationId)).toMatchObject({
    collectionCapability: null,
    datasetCapabilities: [],
    linkCurrent: true,
    manifestUnavailable: false,
    appRoot: "app",
  });
  const refused = await f.http();
  expect(refused.status).toBe(404);
  expect(await refused.json()).toEqual({ ok: false, error: "not found" });
  expect(
    f.storage.withdrawAppPublication({
      workspaceId: "w",
      publicationId: damaged.publicationId,
      ownerUserId: "owner",
      expectedAuthorityRevision: damaged.authorityRevision,
    }).publication.active,
  ).toBe(false);
});

it("reactivates only through explicit owner approval with the displayed authority revision", async () => {
  const f = httpFixture();
  await f.upload();
  const original = await (await f.http("w/app-publications", f.body)).json();
  const path = `w/app-publications/${original.publicationId}`;
  expect((await f.http(`${path}/withdraw`, { expectedAuthorityRevision: 1 })).status).toBe(200);
  const retry = await (await f.http("w/app-publications", f.body)).json();
  expect(retry).toMatchObject({ active: false, authorityRevision: 2 });
  expect(
    (await f.http(`${path}/reactivate`, { expectedAuthorityRevision: 2 }, "reader")).status,
  ).toBe(404);
  expect((await f.http(`${path}/reactivate`, { expectedAuthorityRevision: 1 })).status).toBe(409);
  expect(
    (await f.http(`${path}/reactivate`, { expectedAuthorityRevision: 2, active: true })).status,
  ).toBe(400);
  const approved = await f.http(`${path}/reactivate`, { expectedAuthorityRevision: 2 });
  expect(approved.status).toBe(200);
  expect(await approved.json()).toMatchObject({
    publicationId: original.publicationId,
    active: true,
    authorityRevision: 3,
  });
  expect((await f.http(`${path}/reactivate`, { expectedAuthorityRevision: 2 })).status).toBe(409);
  expect((await (await f.http(path)).json()).candidate).toEqual(original.candidate);
  expect(f.storage.getBlob("w", digest(script))).toEqual(script);
});

it("operator takedown stops serving and cached launch authority without disclosing the reason to recipients", async () => {
  const f = linkFixture({ large: true });
  const guard = f.storage.createLinkAppPublicationGuard({
    publicEditRelease: undefined,
    ...f.input,
    publicationId: f.published.publicationId,
    capabilityHash: f.capabilityHash,
    profileTokenHash: hashLinkProfileSecret("P".repeat(43), "test-key"),
    nowMs: 20,
  });
  const stream = await f.http(f.blobPath),
    reader = stream.body!.getReader();
  expect((await reader.read()).value!.byteLength).toBe(64 * 1024);
  const socketPath = operatorSocketPath({ SYNC_RELAY_DB_PATH: f.path });
  const operator = await startPublicationOperator(
    f.storage,
    socketPath,
    join(f.directory, "operator.secret"),
  );
  try {
    expect(operator.address()).toBe(socketPath);
    const disabled = await requestPublicationTakedown(
      socketPath,
      {
        type: "disable-publication",
        publicationId: f.published.publicationId,
        reason: "Confirmed phishing",
      },
      readFileSync(join(f.directory, "operator.secret"), "utf8"),
    );
    expect(disabled).toMatchObject({
      code: 0,
      authorityRevision: 2,
      operatorTakedown: { actor: "operator", reason: "Confirmed phishing" },
      otherActiveCopies: { publicationIds: [], total: 0 },
      message: expect.stringContaining("no other active publication of this app"),
    });
  } finally {
    await operator.close();
  }
  expect(() => guard(22)).toThrow();
  await expect(reader.read()).rejects.toThrow();
  for (const path of [f.path, f.blobPath]) {
    const response = await f.http(path);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "not found" });
  }
  expect((await (await f.http("/sync/link/app-publications")).json()).publications).toEqual([]);
});

const held =
  /The server operator stopped your account from publishing apps\. Contact the server operator\./;
function addShare(
  storage: SyncRelayStorage,
  workspaceId: string,
  id: string,
  ownerUserId = "owner",
) {
  storage.createShare({
    share: {
      shareId: `s-${id}`,
      workspaceId,
      granterUserId: ownerUserId,
      selectorJson: JSON.stringify({ paths: ["app", "shared"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: `g-${id}`,
      shareId: `s-${id}`,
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
  return { workspaceId, shareId: `s-${id}`, grantId: `g-${id}`, ownerUserId };
}
const edited = () => ({ ...request().candidate, sourceRevision: digest("edited revision") });

it("holds the owner's app publishing after a takedown until the operator lifts the hold", async () => {
  const f = httpFixture();
  await f.upload();
  const original = await (await f.http("w/app-publications", f.body)).json();
  const withdrawn = f.storage.publishAppPublication({
    ...request(),
    candidate: { ...request().candidate, sourceRevision: digest("withdrawn revision") },
  });
  f.storage.withdrawAppPublication({
    ...owner,
    publicationId: withdrawn.publicationId,
    expectedAuthorityRevision: 1,
  });
  f.storage.disableAppPublication({
    publicationId: original.publicationId,
    reason: "Malware",
    nowMs: 30,
  });
  const newLink = addShare(f.storage, "w", "new-link");
  const refused = await f.http("w/app-publications", {
    ...f.body,
    shareId: newLink.shareId,
    grantId: newLink.grantId,
  });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toMatch(held);
  expect((await f.http("w/app-publications", { ...f.body, candidate: edited() })).status).toBe(409);
  expect(
    (
      await f.http(`w/app-publications/${withdrawn.publicationId}/reactivate`, {
        expectedAuthorityRevision: 2,
      })
    ).status,
  ).toBe(409);
  f.storage.workspaces.claim({ workspaceId: "moved", ownerUserId: "owner", createdAtMs: 1 });
  const moved = { ...request(), ...addShare(f.storage, "moved", "moved") };
  expect(() => f.storage.publishAppPublication(moved)).toThrow(held);
  const elsewhere = { ...request(), ...addShare(f.storage, "other", "elsewhere", "other-owner") };
  expect(f.storage.publishAppPublication(elsewhere).active).toBe(true);
  f.restart();
  expect(() => f.storage.publishAppPublication({ ...request(), candidate: edited() })).toThrow(
    held,
  );
  expect(f.storage.liftAppPublishingHold(original.publicationId)).toBe(true);
  expect(f.storage.liftAppPublishingHold(original.publicationId)).toBe(false);
  expect(f.storage.publishAppPublication({ ...request(), candidate: edited() }).active).toBe(true);
  expect(f.storage.publishAppPublication(moved).active).toBe(true);
  expect(
    f.storage.reactivateAppPublication({
      ...owner,
      publicationId: withdrawn.publicationId,
      expectedAuthorityRevision: 2,
      limits,
      nowMs: 3,
    }).active,
  ).toBe(true);
  expect(
    f.storage.readAppPublication({ ...owner, publicationId: original.publicationId, limits }),
  ).toMatchObject({ active: false, operatorTakedown: { reason: "Malware" } });
});

it("upgrades the existing publication schema without changing publications", () => {
  const f = fixture(),
    p = f.storage.publishAppPublication(request());
  f.raw.exec(
    "DROP TABLE sync_relay_app_publication_takedowns; DELETE FROM sync_relay_migrations WHERE migration_id='app-publication-operator-takedowns-v1'",
  );
  f.restart();
  expect(
    f.storage.readAppPublication({ ...owner, publicationId: p.publicationId, limits }).active,
  ).toBe(true);
  f.storage.disableAppPublication({ publicationId: p.publicationId, reason: "Malware", nowMs: 30 });
  f.restart();
  expect(
    f.storage.readAppPublication({ ...owner, publicationId: p.publicationId, limits })
      .operatorTakedown?.reason,
  ).toBe("Malware");
});

const ownRequest = (
  sourceRevision = "1".repeat(64),
  nowMs = 10,
  expectedCurrentPublicationId: string | null = null,
) => {
  const { shareId: _s, grantId: _g, generation: _n, ...input } = request();
  return {
    ...input,
    nowMs,
    expectedCurrentPublicationId,
    candidate: { ...input.candidate, sourceRevision },
  };
};
const phone = (f: ReturnType<typeof fixture>, publicationId: string, approvalId: string) => {
  approvePhoneApp(f.storage, {
    userId: "owner",
    workspaceId: "w",
    publicationId,
    authorityRevision: 1,
    newApprovalId: approvalId,
    nowMs: 10,
  });
  return (name: string) => {
    issuePhoneAppGrant(f.storage, {
      userId: "owner",
      sessionId: "phone",
      workspaceId: "w",
      publicationId,
      authorityRevision: 1,
      approvalId,
      grantHash: digest(name),
      expiresAtMs: 100,
      nowMs: 10,
    });
    return () =>
      redeemPhoneAppGrant(f.storage, {
        grantHash: digest(name),
        launchHash: digest(`launch-${name}`),
        launchHost: `${name}.apps.test`,
        workspaceId: "w",
        publicationId,
        nowMs: 20,
        expiresAtMs: 100,
      });
  };
};
const ownRead = (publicationId: string) => ({
  workspaceId: "w",
  publicationId,
  ownerUserId: "owner",
  limits,
});
const rowExists = (f: ReturnType<typeof fixture>, publicationId: string) =>
  !!f.raw
    .prepare("SELECT 1 FROM sync_relay_app_publications WHERE publication_id=?")
    .get(publicationId);

function removeLinkMoveMigration(db: StorageContext["db"]) {
  db.exec(`DROP TABLE sync_relay_canvas_apps;
    ALTER TABLE sync_relay_app_publications DROP COLUMN moved_to_root;
    ALTER TABLE sync_relay_app_publications DROP COLUMN successor_publication_id;
    DELETE FROM sync_relay_migrations WHERE migration_id='app-publication-link-move-v1';`);
}

it("keeps every publication, Member app and consent when the owner audience migration runs on a populated store", () => {
  const f = fixture();
  const link = f.storage.publishAppPublication(request());
  removeLinkMoveMigration(f.raw);
  const manifest = String(
    f.raw
      .prepare("SELECT manifest_sha256 FROM sync_relay_app_publications WHERE publication_id=?")
      .get(link.publicationId)!.manifest_sha256,
  );
  const member = "c".repeat(64);
  f.raw
    .exec(`INSERT INTO sync_relay_app_publications(publication_id,workspace_id,share_id,grant_id,grant_generation,owner_user_id,manifest_sha256,created_at_ms,active,authority_revision,audience)
    VALUES('${member}','w','s',NULL,NULL,'reader','${manifest}',5,1,1,'workspace');
    INSERT INTO sync_relay_member_apps VALUES('${member}','w','reader','member','poll',5);
    INSERT INTO sync_relay_app_viewer_consents VALUES('w','owner','${member}','','[]',6);
    DROP INDEX idx_sync_relay_owner_publications;
    DROP INDEX idx_sync_relay_ended_owner_publications;
    DROP INDEX idx_sync_relay_owner_rollback;
    DELETE FROM sync_relay_migrations WHERE migration_id IN ('app-publication-owner-audience-v1','owner-app-rollback-v1');`);
  const before = f.raw
    .prepare("SELECT sql FROM sqlite_schema WHERE name='sync_relay_app_publications'")
    .get()!;
  const audienceSql = String(before.sql)
    .replace("share_id TEXT,", "share_id TEXT NOT NULL,")
    .replace("'workspace', 'owner'", "'workspace'")
    .replace(/\s*app_root TEXT,\s*owner_state[^\n]*\n/, "\n")
    .replace(/,\s*last_approved_at_ms INTEGER CHECK \([^)]*\)/, "")
    .replace(/\s*CHECK \(\(audience = 'owner'\)[^\n]*/g, "");
  (f.storage as StorageContext).tx(() =>
    rebuildTables(
      f.raw,
      [
        "sync_relay_app_publications",
        "sync_relay_app_publication_approvals",
        "sync_relay_app_publication_blobs",
        "sync_relay_app_publication_takedowns",
        "sync_relay_app_collection_approvals",
        "sync_relay_member_apps",
        "sync_relay_app_viewer_consents",
      ],
      (table, sql) => (table === "sync_relay_app_publications" ? audienceSql : sql),
      ["app_root", "owner_state", "last_approved_at_ms"],
    ),
  );
  const count = (table: string) =>
    Number(f.raw.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
  const tables = [
    "sync_relay_app_publications",
    "sync_relay_app_publication_approvals",
    "sync_relay_app_publication_blobs",
    "sync_relay_member_apps",
    "sync_relay_app_viewer_consents",
  ];
  const counts = tables.map(count);
  expect(audienceSql).not.toMatch(/app_root|owner_state|'owner'/);
  expect(counts).toEqual([2, 1, 3, 1, 1]);
  f.restart();
  expect(count("sync_relay_canvas_apps")).toBe(0);
  expect(tables.map(count)).toEqual(counts);
  expect(f.storage.readAppPublication(ownRead(link.publicationId))).toMatchObject({
    active: true,
    linkCurrent: true,
  });
  const own = f.storage.publishAppPublication(ownRequest());
  expect(own.owner).toEqual({ workspaceId: "w", ownerUserId: "owner" });
  f.restart();
  expect(f.storage.readAppPublication(ownRead(own.publicationId)).linkCurrent).toBe(true);
});

it("upgrades pre-rollback relay DBs, backfills last_approved_at_ms, and retains up to 3 replaced approved versions", async () => {
  const f = fixture();
  const existing = f.storage.publishAppPublication(ownRequest("1".repeat(64), 10)).publicationId;
  phone(f, existing, "a".repeat(32));
  removeLinkMoveMigration(f.raw);
  f.raw.exec(`DROP INDEX idx_sync_relay_owner_rollback;
    DELETE FROM sync_relay_migrations WHERE migration_id='owner-app-rollback-v1';`);
  const beforeSql = String(
    f.raw.prepare("SELECT sql FROM sqlite_schema WHERE name='sync_relay_app_publications'").get()!
      .sql,
  ).replace(/,\s*last_approved_at_ms INTEGER CHECK \([^)]*\)/, "");
  (f.storage as StorageContext).tx(() =>
    rebuildTables(
      f.raw,
      [
        "sync_relay_app_publications",
        "sync_relay_app_publication_approvals",
        "sync_relay_app_publication_blobs",
        "sync_relay_app_publication_takedowns",
        "sync_relay_app_collection_approvals",
        "sync_relay_member_apps",
        "sync_relay_app_viewer_consents",
      ],
      (table, sql) => (table === "sync_relay_app_publications" ? beforeSql : sql),
      ["last_approved_at_ms"],
    ),
  );
  f.restart();
  expect(f.storage.readAppPublication(ownRead(existing)).lastApprovedAtMs).toBe(10);
  f.restart();

  const ids = [existing];
  for (let i = 2; i <= 5; i++) {
    const draft = f.storage.publishAppPublication(
      ownRequest(String(i + 4).repeat(64), i * 100 - 10, ids.at(-1)!),
    ).publicationId;
    const approved = f.storage.publishAppPublication(
      ownRequest(String(i).repeat(64), i * 100, draft),
    ).publicationId;
    expect(rowExists(f, draft)).toBe(false);
    phone(f, approved, String(i).repeat(32));
    ids.push(approved);
  }
  await f.storage.collectUnreferencedBlobs("w", { nowMs: 10_000 });
  expect(rowExists(f, ids[0]!)).toBe(false);
  expect(ids.slice(1).every((id) => rowExists(f, id))).toBe(true);
});

it("publishes to the owner's phones over HTTP only without outside calls or Collection files, and lists them only when asked", async () => {
  const f = httpFixture();
  await f.upload();
  const { candidate } = ownRequest();
  const body = { audience: "owner", candidate, expectedCurrentPublicationId: null };
  const { expectedCurrentPublicationId: _expected, ...unsure } = body;
  expect((await f.http("w/app-publications", unsure)).status).toBe(400);
  expect((await f.http("w/app-publications", body, "reader")).status).toBe(404);
  expect((await f.http("w/app-publications", { ...body, shareId: "s", grantId: "g" })).status).toBe(
    400,
  );
  const creating = {
    ...body,
    candidate: {
      ...candidate,
      capabilities: [
        {
          kind: "collection-create",
          collectionPath: "app/responses",
          schemaSha256: "f".repeat(64),
          allowedFields: ["name"],
          requiredFields: ["name"],
          readFields: ["name"],
        },
      ],
    },
  };
  expect(await (await f.http("w/app-publications", creating)).json()).toMatchObject({
    error: "Apps that create Collection files open on your phone only through a link.",
  });
  const calling = {
    ...body,
    candidate: {
      ...candidate,
      external: parseAppExternalDeclaration({
        count: {
          method: "GET",
          url: "https://api.example.com/count",
          secret: { name: "KEY", header: "X-Key" },
          access: "viewers",
        },
      }),
    },
  };
  expect(await (await f.http("w/app-publications", calling)).json()).toMatchObject({
    error:
      "This app calls outside services with a workspace secret, so it opens on your phone only through a link. Share it by link in the dohc window.",
  });
  const response = await f.http("w/app-publications", body);
  expect(response.status).toBe(200);
  const published = await response.json();
  expect(published.owner).toEqual({ workspaceId: "w", ownerUserId: "owner" });
  const list = async (query = "") =>
    (await (await f.http(`w/app-publications${query}`)).json()).publications;
  expect(await list()).toEqual([]);
  expect(await list("?audience=owner")).toEqual([
    expect.objectContaining({
      publicationId: published.publicationId,
      audience: "owner",
      shareId: null,
      grantId: null,
      linkCurrent: true,
    }),
  ]);
  expect((await f.http("w/app-publications?audience=link")).status).toBe(400);
});

it("refuses to publish or reactivate an app that reads the daily work summary", async () => {
  const f = httpFixture();
  await f.upload();
  const { candidate } = ownRequest();
  const body = {
    audience: "owner",
    candidate: { ...candidate, workSummary: true },
    expectedCurrentPublicationId: null,
  };
  // The phone sender strips it; the relay doesn't trust that it did.
  expect(await (await f.http("w/app-publications", body)).json()).toMatchObject({
    error: "This app reads the daily work summary, so it runs only on its owner's computer.",
  });
  // No supported path stores one; if one is stored, it is not made current again.
  const shared = request();
  const { publicationId } = f.storage.publishAppPublication({
    ...shared,
    candidate: { ...shared.candidate, workSummary: true },
  });
  const path = `w/app-publications/${publicationId}`;
  expect((await f.http(`${path}/withdraw`, { expectedAuthorityRevision: 1 })).status).toBe(200);
  expect(
    await (await f.http(`${path}/reactivate`, { expectedAuthorityRevision: 2 })).json(),
  ).toMatchObject({
    error:
      'This app reads the daily work summary, so it runs only on its owner\'s computer. Share a version without "workSummary" in its app.publish.json.',
  });
});

it("refuses to share an app that sends messages to an agent", async () => {
  const f = httpFixture();
  await f.upload();
  const body = { ...f.body, candidate: { ...f.body.candidate, agent: true } };
  const response = await f.http("w/app-publications", body);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error:
      'This app sends messages to an agent, so it runs only on its owner\'s computer. Share a version without "agent" in its app.publish.json.',
  });
});

it("shares and reactivates an app that calls outside services only from the owner's desktop", async () => {
  let clientKind: "browser" | "desktop" = "browser";
  const f = httpFixture(true, {
    resolveAccountSession: async (request) => ({
      userId: request.headers.get("authorization")!.slice(7),
      sessionId: "session",
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      clientKind,
    }),
  });
  await f.upload();
  const external = parseAppExternalDeclaration({
    count: {
      method: "GET",
      url: "https://api.example.com/count",
      secret: { name: "KEY", header: "X-Key" },
      access: "viewers",
    },
  });
  const link = { ...f.body, candidate: { ...f.body.candidate, external } };
  const keyring = workspaceSecretKeyring({ linkKey: "publication-test-key" })!;
  const secret = {
    workspaceId: "w",
    ownerUserId: "owner",
    name: "KEY",
    usage: "http-header" as const,
    allowedHosts: ["api.example.com"],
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
        plaintext: "key",
      }),
    nowMs: 10,
  });
  const refused = async (response: Response) => {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error:
        "This app calls outside services with a workspace secret. Share it in the dohc window: open the app and choose Share.",
    });
  };
  await refused(await f.http("w/app-publications", link));
  clientKind = "desktop";
  const published = await f.http("w/app-publications", link);
  expect(published.status).toBe(200);
  const path = `w/app-publications/${(await published.json()).publicationId}`;
  expect((await f.http(`${path}/withdraw`, { expectedAuthorityRevision: 1 })).status).toBe(200);
  clientKind = "browser";
  await refused(await f.http(`${path}/reactivate`, { expectedAuthorityRevision: 2 }));
  clientKind = "desktop";
  expect((await f.http(`${path}/reactivate`, { expectedAuthorityRevision: 2 })).status).toBe(200);
});

function linkVersions(f: ReturnType<typeof linkFixture>) {
  return (name: string, nowMs: number, expectedCurrentPublicationId?: string | null) => {
    const input = request();
    input.candidate.sourceRevision = digest(name);
    return f.storage.publishAppPublication({ ...input, nowMs, expectedCurrentPublicationId });
  };
}
const opened = async (f: ReturnType<typeof linkFixture>, publicationId: string) => {
  const response = await f.http(`/sync/link/app-publications/${publicationId}`);
  return response.status === 200 ? (await response.json()).publicationId : response.status;
};

it("opens an app link copied from any earlier version at the newest one, and at a restored one", async () => {
  const f = linkFixture(),
    version = linkVersions(f);
  const v1 = f.published.publicationId;
  const v2 = version("v2", 11, v1).publicationId;
  const v3 = version("v3", 12, v2).publicationId;
  for (const id of [v1, v2, v3]) expect(await opened(f, id)).toBe(v3);
  // An earlier version's own files stop: only its link moves on.
  expect((await f.http(`${f.path}?authorityRevision=1`)).status).toBe(404);
  const rows = () =>
    f.storage.listAppPublications({
      workspaceId: "w",
      ownerUserId: "owner",
      limits,
      appRoot: "app",
    }).publications;
  expect(
    rows()
      .filter((row) => row.active)
      .map((row) => row.publicationId),
  ).toEqual([v3]);
  expect(rows().find((row) => row.publicationId === v1)).toMatchObject({
    active: false,
    successorPublicationId: v3,
  });
  // Restoring v2 with an older clock still makes it the one live version.
  const replaced = f.storage.readAppPublication({ ...owner, limits, publicationId: v2 });
  f.storage.reactivateAppPublication({
    ...owner,
    publicationId: v2,
    expectedAuthorityRevision: replaced.authorityRevision,
    limits,
    nowMs: 5,
  });
  expect(
    rows()
      .filter((row) => row.active)
      .map((row) => row.publicationId),
  ).toEqual([v2]);
  for (const id of [v1, v2, v3]) expect(await opened(f, id)).toBe(v2);
});

it("refuses an update that would replace a version someone else shared first", () => {
  const f = linkFixture(),
    version = linkVersions(f);
  const v1 = f.published.publicationId;
  const v2 = version("v2", 11, v1).publicationId;
  expect(() => version("stale", 12, v1)).toThrow(
    "Someone shared another version of this app first.",
  );
  expect(() => version("blind", 12, null)).toThrow(
    "Someone shared another version of this app first.",
  );
  // A retry of the live version repeats it.
  expect(version("v2", 13, v1).publicationId).toBe(v2);
});

it("gives a shared update a newer time than the version it replaces, even in the same millisecond", () => {
  const f = linkFixture(),
    v1 = f.published;
  const v2 = linkVersions(f)("v2", v1.createdAtMs, v1.publicationId);
  expect(v2.createdAtMs).toBeGreaterThan(v1.createdAtMs);
});

it("refuses reactivation atomically when the caller's expected current publication changed", async () => {
  const f = linkFixture(),
    version = linkVersions(f);
  const v1 = f.published;
  const v2 = version("v2", 11, v1.publicationId);
  const v3 = version("v3", 12, v2.publicationId);
  const replaced = f.storage.readAppPublication({
    ...owner,
    limits,
    publicationId: v1.publicationId,
  });
  // Another device reactivates v2 before the slow caller's reactivate commits.
  f.storage.reactivateAppPublication({
    ...owner,
    publicationId: v2.publicationId,
    expectedAuthorityRevision: replaced.authorityRevision,
    limits,
    nowMs: 20,
    expectedCurrentPublicationId: v3.publicationId,
  });
  // Slow caller still believes v3 is live.
  expect(() =>
    f.storage.reactivateAppPublication({
      ...owner,
      publicationId: v1.publicationId,
      expectedAuthorityRevision: replaced.authorityRevision,
      limits,
      nowMs: 21,
      expectedCurrentPublicationId: v3.publicationId,
    }),
  ).toThrow("Another device or agent changed this app's live version.");
});

it("surfaces effective dataset bindings on listed publications", () => {
  const f = linkFixture();
  const listed = f.storage.listAppPublications({
    workspaceId: "w",
    ownerUserId: "owner",
    limits,
    appRoot: "app",
  }).publications;
  expect(listed).toHaveLength(1);
  const row = listed[0]!;
  // No dataset capabilities in the test fixture, so bindings list is empty rather than unavailable.
  if (!row.manifestUnavailable) expect(row.datasetBindings).toEqual([]);
});

it("stops an old app link when its newest version is unpublished or taken down", async () => {
  const f = linkFixture(),
    version = linkVersions(f);
  const v1 = f.published.publicationId;
  const v2 = version("v2", 11, v1);
  const withdrawn = f.storage.withdrawAppPublication({
    ...owner,
    publicationId: v2.publicationId,
    expectedAuthorityRevision: v2.authorityRevision,
  }).publication;
  expect(await opened(f, v1)).toBe(404);
  // Unpublishing ended the links made before it, even once the same build or a new one is shared again.
  const reshared = f.storage.reactivateAppPublication({
    ...owner,
    publicationId: v2.publicationId,
    expectedAuthorityRevision: withdrawn.authorityRevision,
    limits,
    nowMs: 12,
  });
  expect(await opened(f, v1)).toBe(404);
  f.storage.withdrawAppPublication({
    ...owner,
    publicationId: v2.publicationId,
    expectedAuthorityRevision: reshared.authorityRevision,
  });
  const v3 = version("v3", 12, null).publicationId;
  expect(await opened(f, v1)).toBe(404);
  const v4 = version("v4", 13, v3).publicationId;
  expect(await opened(f, v3)).toBe(v4);
  f.storage.disableAppPublication({ publicationId: v4, reason: "Malware", nowMs: 30 });
  expect(await opened(f, v3)).toBe(404);
  expect(await opened(f, v4)).toBe(404);
});

describe("the account's publication limit", () => {
  const refused = (run: () => unknown) =>
    expect(run).toThrow(expect.objectContaining({ code: "quota_exceeded" }));
  const usage = (f: ReturnType<typeof fixture>) =>
    readAccountUsage(f.storage as StorageContext, "owner").publications;
  const app = (root: string, at = { ...owner }) => {
    const input = request(root);
    return { ...input, ...at, candidate: { ...input.candidate } };
  };

  it("counts each app on a grant, lets a live app update, and skips phone, member and taken-down apps", () => {
    const f = fixture({ maxPublications: 2 });
    f.storage.publishAppPublication(app("app"));
    const shared = f.storage.publishAppPublication(app("shared"));
    expect(usage(f)).toBe(2);
    const update = f.storage.publishAppPublication({ ...app("app"), candidate: edited() });
    expect(usage(f)).toBe(2);
    const other = addShare(f.storage, "w", "other");
    refused(() =>
      f.storage.publishAppPublication(app("app", { ...owner, ...other, generation: 1 })),
    );
    f.storage.publishAppPublication(ownRequest());
    expect(usage(f)).toBe(2);
    f.raw
      .prepare("INSERT INTO sync_relay_member_apps VALUES(?,?,?,?,?,?)")
      .run(update.publicationId, "w", "owner", "owner", "first", 1);
    expect(usage(f)).toBe(1);
    f.storage.disableAppPublication({
      publicationId: shared.publicationId,
      reason: "Malware",
      nowMs: 30,
    });
    expect(usage(f)).toBe(0);
  });

  it("turns external publishing off at 0 and refuses reactivating past the limit", () => {
    const off = fixture({ maxPublications: 0 });
    refused(() => off.storage.publishAppPublication(app("app")));
    off.storage.publishAppPublication(ownRequest());
    const f = fixture({ maxPublications: 1 });
    const first = f.storage.publishAppPublication(app("app"));
    const read = { ...owner, publicationId: first.publicationId, limits };
    f.storage.withdrawAppPublication({ ...read, expectedAuthorityRevision: 1 });
    f.storage.publishAppPublication(app("shared"));
    refused(() =>
      f.storage.reactivateAppPublication({ ...read, expectedAuthorityRevision: 2, nowMs: 40 }),
    );
  });

  it("frees publication quota when a link is rotated or revoked, or when workspace membership ends", () => {
    const f = fixture({ maxPublications: 1 });
    f.storage.createLinkGrant({
      grant: {
        grantId: "link-g",
        shareId: owner.shareId,
        principalKind: "link",
        principalUserId: null,
        principalEmail: null,
        access: "view",
        generation: 1,
        status: "active",
        createdAtMs: 2,
        revokedAtMs: null,
        parentGrantId: null,
      },
      credential: {
        credentialId: "cred-1",
        grantId: "link-g",
        secretHash: "1".repeat(64),
        secretSealed: null,
        generation: 1,
        mintedAtMs: 2,
        retiredAtMs: null,
      },
    });
    const linkOwner = { ...owner, grantId: "link-g", generation: 1 };
    f.storage.publishAppPublication(app("app", linkOwner));
    expect(usage(f)).toBe(1);
    // Rotating the link supersedes generation 1 so republishing on generation 2 fits the limit.
    const rotated = f.storage.rotateLinkGrant({
      shareId: owner.shareId,
      grantId: "link-g",
      rotatedAtMs: 20,
      expectedDependentGrantIds: [],
      guard: () => {},
      mintCredential: () => ({
        credentialId: "cred-2",
        secretHash: "2".repeat(64),
        secretSealed: null,
      }),
    });
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) throw new Error("expected rotateLinkGrant to succeed");
    expect(rotated.grant.generation).toBe(2);
    expect(usage(f)).toBe(0);
    f.storage.publishAppPublication(
      app("app", { ...linkOwner, generation: rotated.grant.generation }),
    );
    expect(usage(f)).toBe(1);
    // Revoking the grant frees the slot for a replacement share.
    f.storage.revokeShareGrant({
      shareId: owner.shareId,
      grantId: "link-g",
      revokedAtMs: 30,
    });
    expect(usage(f)).toBe(0);
    const second = addShare(f.storage, "w", "second");
    f.storage.publishAppPublication(app("app", { ...owner, ...second, generation: 1 }));
    expect(usage(f)).toBe(1);
    // Revoking the whole share frees the slot too.
    f.storage.revokeShare(second.shareId, 40);
    expect(usage(f)).toBe(0);
    // A Workspace Publication counts while membership is active and stops counting once membership ends.
    const invited = f.storage.members.invite({
      workspaceId: "w",
      actorUserId: "owner",
      workspaceName: "Team",
      email: "member@dohc.test",
      recipientUserId: "reader",
      newMemberId: () => "mem-1",
      newGrantId: () => "mem-grant-1",
      newShareId: () => "ws-share-1",
      nowMs: 50,
    });
    expect(invited.ok).toBe(true);
    const base = request("app");
    f.storage.publishAppPublication({
      workspaceId: "w",
      shareId: "ws-share-1",
      ownerUserId: "owner",
      candidate: base.candidate,
      blobs: base.blobs,
      limits,
      nowMs: 51,
    });
    expect(usage(f)).toBe(1);
    const ended = f.storage.members.end({
      workspaceId: "w",
      actorUserId: "owner",
      nowMs: 60,
    });
    expect(ended.ok).toBe(true);
    expect(usage(f)).toBe(0);
  });

  it("returns 409 conflict when requireActiveBindingsFrom runs before dataset tables are initialized", () => {
    const f = fixture();
    const base = request("app");
    const datasetCandidate = {
      ...base.candidate,
      capabilities: [
        {
          kind: "dataset",
          datasetId: "00000000-0000-4000-8000-000000000001",
          name: "Responses",
          revision: 1,
          revisionSha256: "a".repeat(64),
          operationIds: ["00000000-0000-4000-8000-000000000005"],
          operations: [
            {
              operationId: "00000000-0000-4000-8000-000000000005",
              name: "submit",
              access: "link",
              readOnly: false,
            },
          ],
        },
      ],
    };
    expect(() =>
      f.storage.publishAppPublication({
        ...owner,
        candidate: datasetCandidate,
        blobs: base.blobs,
        limits,
        nowMs: 10,
        requireActiveBindingsFrom: "b".repeat(64),
      }),
    ).toThrow(/Collection access changed while deploying/);
    try {
      f.storage.publishAppPublication({
        ...owner,
        candidate: datasetCandidate,
        blobs: base.blobs,
        limits,
        nowMs: 10,
        requireActiveBindingsFrom: "b".repeat(64),
      });
    } catch (error) {
      expect(error).toBeInstanceOf(RelayError);
      expect((error as RelayError).code).toBe("conflict");
    }
  });
});
