import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { type AppDatasetBinding, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { fixture as appFixture, limits, owner } from "./datasetTestFixture";
import type { AppBackendAuth } from "./appBackendAuthority";
import { type AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { disableAppPublication } from "./storage/publications";
import type { PublicEditRelease } from "@dohc/security-contract";
import { createRelayDatasetHost, type RelayDatasetHost } from "./datasetHost";
import { workspaceUsageBytes } from "./storage/workspaces";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import { createDatasetJournal } from "@dohc/app-backend-runtime/journal";
import { encodeRecoveryManifest } from "@dohc/app-backend-runtime/recovery";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const schemaSql = "CREATE TABLE people(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL);";
const operationSource = `globalThis.operations={
  submit(ctx,input){ctx.db.execute('INSERT INTO people VALUES(?,?)',[ctx.requestId,input.name]);return {accepted:true};},
  read(ctx){return ctx.db.query('SELECT * FROM people ORDER BY id');},
  edit(ctx,input){ctx.db.execute('UPDATE people SET name=? WHERE id=?',[input.name,input.id]);return true;}
};`;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Registrations",
  schemaPath: "registrations/schema.sql",
  operationsPath: "registrations/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "People",
      sqlName: "people",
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
      operationId: id(7),
      name: "edit",
      label: "Edit",
      tableId: id(2),
      kind: "edit",
      access: "helper",
      readOnly: false,
      fieldIds: [id(4)],
    },
  ],
};
const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
const scope = { workspaceId: "w", datasetId: definition.datasetId };
const helper: AppBackendAuth = {
  kind: "named",
  workspaceId: "w",
  userId: "helper",
  grantId: "helper-grant",
};

async function fixture(
  startupExclusive = false,
  prepared = { revision, schemaSql, operationSource },
  publicEditRelease?: PublicEditRelease,
) {
  const { revision, schemaSql, operationSource } = prepared;
  const base = appFixture(),
    directory = await mkdtemp(join(tmpdir(), "relay-dataset-test-"));
  let host: RelayDatasetHost;
  const shutdownErrors: unknown[] = [];
  let now = 10;
  const create = () =>
    createRelayDatasetHost({
      publicEditRelease,
      storage: base.storage,
      directory,
      blobDirectory: join(directory, "blobs"),
      limits,
      startupExclusive,
      nowMs: () => now,
      onShutdownError(error) {
        shutdownErrors.push(error);
      },
    });
  host = await create();
  cleanups.push(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
    expect(shutdownErrors).toEqual([]);
  });
  const activate = () =>
    host.activate(owner, {
      ...scope,
      revision,
      schemaSql,
      operationSource,
      capacityBytes: 1024 * 1024,
    });
  const invoke = (
    auth: AppBackendAuth,
    operationId: string,
    input = {},
    publicationId?: string,
    key = "request",
  ) =>
    host.invoke(auth, {
      ...scope,
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      operationId,
      input,
      idempotencyKey: key,
      ...(publicationId ? { access: { kind: "app" as const, appId: publicationId } } : {}),
    });
  function addHelper() {
    base.storage.tx(() =>
      base.storage.db
        .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
      VALUES('helper-grant','s','user','helper',NULL,'view',1,'active',1,NULL,NULL)`)
        .run(),
    );
  }
  function publish(operationIds = [id(5)], linkReads?: AppDatasetBinding["linkReads"]) {
    const capability = resolveAppDatasetCapability(
      {
        kind: "dataset",
        datasetId: id(1),
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationIds,
        ...(linkReads ? { linkReads } : {}),
      },
      revision,
    );
    const publicationId = publishWith([capability]);
    host.bindPublication(owner, { ...scope, publicationId });
    return publicationId;
  }
  /** Publishes the fixture's app again, requesting `capabilities`, to the link or to the workspace's members. */
  function publishWith(
    capabilities: AppPublicationCandidate["capabilities"],
    audience: "link" | "workspace" | "owner" = "link",
    external?: AppPublicationCandidate["external"],
    expected?: string | null,
  ) {
    const previous = base.storage.readAppPublication({
      ...scope,
      publicationId: base.publicationId,
      ownerUserId: "owner",
      limits,
    });
    const candidate = {
      ...previous.candidate,
      capabilities,
      files: previous.candidate.files.filter((file) => file.path === "bundle.js"),
      ...(external ? { external } : {}),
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
    const head = base.storage.db
      .prepare(
        "SELECT publication_id FROM sync_relay_app_publications WHERE audience='owner' AND active=1 AND owner_state IN ('pending','current') ORDER BY owner_state='pending' DESC, created_at_ms DESC, rowid DESC LIMIT 1",
      )
      .get();
    const result = base.storage.publishAppPublication({
      workspaceId: "w",
      ownerUserId: "owner",
      ...(audience === "owner"
        ? {
            expectedCurrentPublicationId:
              expected !== undefined ? expected : head ? String(head.publication_id) : null,
          }
        : audience === "workspace"
          ? { shareId: "members" }
          : { shareId: "s", grantId: "g", generation: 1 }),
      candidate,
      blobs: [],
      limits,
      nowMs: 10,
    });
    return result.publicationId;
  }
  // These tests move the clock by minutes, so their link sessions outlast it.
  return {
    ...base,
    link: (id: string) => base.link(id, Number.MAX_SAFE_INTEGER),
    get storage() {
      return base.storage;
    },
    directory,
    get host() {
      return host;
    },
    activate,
    invoke,
    publish,
    publishWith,
    addHelper,
    async reopen() {
      await host.close();
      host = await create();
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

it("permanently deletes at the owner authority and releases private storage without deleting source publications", async () => {
  const f = await fixture();
  await f.activate();
  const publicationId = f.publish(),
    link = f.link("friend");
  await f.invoke(link, id(5), { name: "Deleted" }, publicationId);
  f.host.archiveDataset(owner, scope);
  const preview = f.host.deletePreview(owner, scope);
  const request = {
    ...scope,
    expected: preview.cursor,
    reviewToken: preview.reviewToken,
    acknowledge: true as const,
  };
  await expect(f.host.deleteDataset(link, request)).rejects.toThrow();
  const usage = Number(
    f.storage.db
      .prepare(
        "SELECT storage_bytes FROM sync_relay_dataset_usage WHERE workspace_id=? AND dataset_id=?",
      )
      .get(scope.workspaceId, scope.datasetId)!.storage_bytes,
  );
  const before = workspaceUsageBytes(f.storage, "w");
  await expect(f.host.deleteDataset(owner, request)).resolves.toEqual({
    deleted: true,
    datasetId: scope.datasetId,
  });
  expect(workspaceUsageBytes(f.storage, "w")).toBe(before - usage);
  for (const table of [
    "dohc_dataset_catalog",
    "dohc_dataset_bindings",
    "dohc_dataset_events",
    "dohc_dataset_checkpoint_chunks",
    "sync_relay_dataset_files",
    "sync_relay_dataset_usage",
  ])
    expect(f.storage.db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n).toBe(0);
  expect(
    f.storage.db
      .prepare("SELECT 1 FROM sync_relay_app_publications WHERE publication_id=?")
      .get(publicationId),
  ).toBeTruthy();
  await f.reopen();
  await expect(f.activate()).rejects.toThrow("deleted");
  await expect(f.invoke(link, id(5), { name: "Deleted" }, publicationId)).rejects.toThrow();
});

it("keeps public submission separate from discovery and rejects forged cross-workspace bindings", async () => {
  const f = await fixture();
  await f.activate();
  const publicationId = f.publish(),
    link = f.link("friend");
  expect(() => f.host.list(link, { workspaceId: "w" })).toThrow();
  expect(() => f.host.describe(link, scope)).toThrow();
  await expect(f.invoke(link, id(6), {}, publicationId)).rejects.toThrow();
  await expect(f.invoke(link, id(5), { name: "friend" })).rejects.toThrow();
  const otherOwner: AppBackendAuth = { kind: "named", workspaceId: "other", userId: "other-owner" };
  f.storage.workspaces.claim({ workspaceId: "other", ownerUserId: "other-owner", createdAtMs: 1 });
  await expect(
    f.host.activate(otherOwner, { ...scope, revision, schemaSql, operationSource }),
  ).rejects.toThrow();
  await expect(
    f.host.invoke(link, {
      ...scope,
      workspaceId: "other",
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: id(5),
      input: { name: "bad" },
      idempotencyKey: "bad",
      access: { kind: "app", appId: publicationId },
    }),
  ).rejects.toThrow();
  expect(() => f.host.bindPublication(otherOwner, { ...scope, publicationId })).toThrow();
  expect(f.host.list(otherOwner, { workspaceId: "other" }).datasets).toEqual([]);
});

it("refuses a share link's running submit once its link is paused, its app's manifest record changes, or its app is taken down", async () => {
  const f = await fixture();
  await f.activate();
  const publicationId = f.publish(),
    link = f.link("friend");
  await f.invoke(link, id(5), { name: "warm" }, publicationId, "warm");
  const original = f.storage.findLinkSessionByCapabilityHash.bind(f.storage);
  let change: (() => void) | undefined;
  const dispatched = () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = Infinity;
    const stack = String(new Error().stack);
    Error.stackTraceLimit = limit;
    return stack.includes("supervisor.mjs");
  };
  vi.spyOn(f.storage, "findLinkSessionByCapabilityHash").mockImplementation((...args) => {
    if (change && dispatched()) {
      setImmediate(change);
      change = undefined;
    }
    return original(...args);
  });
  const submit = async (name: string, next: () => void) => {
    change = next;
    await expect(f.invoke({ ...link }, id(5), { name }, publicationId, name)).rejects.toThrow();
    expect(change).toBeUndefined();
  };
  const pause = (pausedAtMs: number | null) =>
    f.storage.setShareLinkWritesPaused({
      shareId: "s",
      workspaceId: "w",
      actorUserId: "owner",
      pausedAtMs,
    });
  await submit("paused", () => pause(20));
  pause(null);
  const manifest = f.storage.db
    .prepare("SELECT manifest_sha256 FROM sync_relay_app_publications WHERE publication_id=?")
    .get(publicationId)!.manifest_sha256;
  const setManifest = (sha256: unknown) =>
    f.storage.db
      .prepare("UPDATE sync_relay_app_publications SET manifest_sha256=? WHERE publication_id=?")
      .run(sha256 as string, publicationId);
  const other = f.publishWith([
    resolveAppDatasetCapability(
      {
        kind: "dataset",
        datasetId: id(1),
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationIds: [id(5), id(6)],
      },
      revision,
    ),
  ]);
  const swapped = f.storage.db
    .prepare("SELECT manifest_sha256 FROM sync_relay_app_publications WHERE publication_id=?")
    .get(other)!.manifest_sha256;
  await submit("tampered", () => setManifest(swapped));
  setManifest(manifest);
  await f.invoke({ ...link }, id(5), { name: "restored" }, publicationId, "restored");
  await submit("taken-down", () =>
    disableAppPublication(f.storage, { publicationId, reason: "Abuse", nowMs: 30 }),
  );
  const names = (await f.invoke(owner, id(6))).result as Array<{ name: string }>;
  expect(names.map((row) => row.name).sort()).toEqual(["restored", "warm"]);
});

it("allows only explicitly granted helper operations with view-only source access", async () => {
  const f = await fixture();
  await f.activate();
  f.addHelper();
  const publicationId = f.publish([id(5), id(6), id(7)]);
  expect(f.host.list(helper, { workspaceId: "w" }).datasets).toEqual([]);
  await expect(f.invoke(helper, id(6), {}, publicationId)).rejects.toThrow();
  f.host.setDataGrant(owner, {
    ...scope,
    grantId: "helper-grant",
    grant: {
      operationIds: [id(6)],
      discover: true,
      revision: 1,
      revisionSha256: revision.revisionSha256,
    },
  });
  expect((await f.invoke(helper, id(6), {}, publicationId)).result).toEqual([]);
  await expect(
    f.invoke(helper, id(7), { id: "other", name: "bad" }, publicationId),
  ).rejects.toThrow();
  expect(f.host.describe(helper, scope).operations.map((operation) => operation.name)).toEqual([
    "read",
  ]);
  expect(() => f.host.bindPublication(helper, { ...scope, publicationId })).toThrow();
  f.storage.tx(() =>
    f.storage.db
      .prepare(
        "UPDATE sync_relay_share_grants SET status='revoked',revoked_at_ms=10 WHERE grant_id='helper-grant'",
      )
      .run(),
  );
  expect(() => f.host.list(helper, { workspaceId: "w" })).toThrow();
  await expect(f.invoke(helper, id(6), {}, publicationId)).rejects.toThrow();
});

it("runs only read-only operations for a named caller below Edit, whatever their data grant holds", async () => {
  const f = await fixture();
  await f.activate();
  f.addHelper();
  f.host.setDataGrant(owner, {
    ...scope,
    grantId: "helper-grant",
    grant: {
      operationIds: [id(5), id(6), id(7)],
      discover: true,
      revision: 1,
      revisionSha256: revision.revisionSha256,
    },
  });
  const setLevel = (access: string) =>
    f.storage.tx(() =>
      f.storage.db
        .prepare("UPDATE sync_relay_share_grants SET access=? WHERE grant_id='helper-grant'")
        .run(access),
    );
  const names = () => f.host.describe(helper, scope).operations.map((operation) => operation.name);
  for (const level of ["view", "comment"]) {
    setLevel(level);
    await expect(
      f.invoke(helper, id(5), { name: "Ana" }, undefined, `${level}-submit`),
    ).rejects.toThrow();
    await expect(
      f.invoke(helper, id(7), { id: "x", name: "Ana" }, undefined, `${level}-edit`),
    ).rejects.toThrow();
    expect(names()).toEqual(["read"]);
    expect((await f.invoke(helper, id(6), {}, undefined, `${level}-read`)).result).toEqual([]);
  }
  setLevel("edit");
  expect(names()).toEqual(["submit", "read", "edit"]);
  expect((await f.invoke(helper, id(5), { name: "Ana" }, undefined, "edit-submit")).result).toEqual(
    {
      accepted: true,
    },
  );
});

it.each(["invalid principal", "revoked parent", "stale generation"] as const)(
  "refuses named publication access with a %s",
  async (reason) => {
    const f = await fixture();
    await f.activate();
    f.addHelper();
    const publicationId = f.publish([id(6)]);
    f.host.setDataGrant(owner, {
      ...scope,
      grantId: "helper-grant",
      grant: {
        operationIds: [id(6)],
        discover: true,
        revision: 1,
        revisionSha256: revision.revisionSha256,
      },
    });
    if (reason === "revoked parent") {
      f.storage.tx(() => {
        f.storage.db
          .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
        VALUES('publication-parent','s','link',NULL,NULL,'view',1,'active',1,NULL,NULL)`)
          .run();
        f.storage.db
          .prepare(
            "UPDATE sync_relay_share_grants SET principal_kind='user',principal_user_id='reader',parent_grant_id='publication-parent' WHERE grant_id='g'",
          )
          .run();
      });
    }
    for (const auth of [owner, helper])
      expect(f.host.publication(auth, publicationId)).toBeTruthy();
    const readGrant = f.storage.getShareGrant.bind(f.storage);
    const storedGrant = vi.spyOn(f.storage, "getShareGrant");
    try {
      if (reason === "invalid principal") {
        storedGrant.mockImplementation((grantId) => {
          const grant = readGrant(grantId);
          return grantId === "g" && grant
            ? { ...grant, principalUserId: "unexpected-user" }
            : grant;
        });
      } else if (reason === "revoked parent") {
        f.storage.tx(() =>
          f.storage.db
            .prepare(
              "UPDATE sync_relay_share_grants SET status='revoked',revoked_at_ms=10 WHERE grant_id='publication-parent'",
            )
            .run(),
        );
      } else {
        f.storage.tx(() =>
          f.storage.db
            .prepare("UPDATE sync_relay_share_grants SET generation=2 WHERE grant_id='g'")
            .run(),
        );
      }
      for (const auth of [owner, helper]) {
        expect(() => f.host.publication(auth, publicationId)).toThrow();
        await expect(f.invoke(auth, id(6), {}, publicationId)).rejects.toThrow();
      }
      expect(f.host.describe(helper, scope).operations.map((operation) => operation.name)).toEqual([
        "read",
      ]);
    } finally {
      storedGrant.mockRestore();
    }
  },
);

it.each([
  // The build's only input stays shown, so the folder alone decides.
  ["the app's folder", { paths: ["app/index.ts"] }],
  ["the build's version", { versionId: "draft" }],
] as const)("refuses an app build once its share no longer shows %s", async (_, change) => {
  const f = await fixture();
  await f.activate();
  f.addHelper();
  const publicationId = f.publish([id(6)]);
  const select = (selector: string) =>
    f.storage.tx(() =>
      f.storage.db
        .prepare("UPDATE sync_relay_shares SET selector_json=? WHERE share_id='s'")
        .run(selector),
    );
  const shown = f.storage.getShare("s")!.selectorJson;
  for (const auth of [owner, helper]) expect(f.host.publication(auth, publicationId)).toBeTruthy();
  select(JSON.stringify({ ...JSON.parse(shown), ...change }));
  for (const auth of [owner, helper])
    expect(() => f.host.publication(auth, publicationId)).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
  select(shown);
  for (const auth of [owner, helper]) expect(f.host.publication(auth, publicationId)).toBeTruthy();
});

it("rejects cross-workspace grant targets and returns metadata quota on revocation", async () => {
  const f = await fixture();
  await f.activate();
  f.addHelper();
  const before = workspaceUsageBytes(f.storage, "w");
  f.host.setDataGrant(owner, {
    ...scope,
    grantId: "helper-grant",
    grant: {
      operationIds: [id(6)],
      discover: true,
      revision: 1,
      revisionSha256: revision.revisionSha256,
    },
  });
  expect(workspaceUsageBytes(f.storage, "w")).toBeGreaterThan(before);
  f.host.setDataGrant(owner, { ...scope, grantId: "helper-grant", grant: null });
  expect(workspaceUsageBytes(f.storage, "w")).toBe(before);
  f.storage.workspaces.claim({ workspaceId: "other", ownerUserId: "other-owner", createdAtMs: 1 });
  f.storage.createShare({
    share: {
      shareId: "other-share",
      workspaceId: "other",
      granterUserId: "other-owner",
      selectorJson: JSON.stringify({ paths: ["app"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: "other-grant",
      shareId: "other-share",
      principalKind: "user",
      principalUserId: "helper",
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  expect(() =>
    f.host.setDataGrant(owner, {
      ...scope,
      grantId: "other-grant",
      grant: {
        operationIds: [id(6)],
        discover: true,
        revision: 1,
        revisionSha256: revision.revisionSha256,
      },
    }),
  ).toThrow();
  expect(() =>
    f.host.setDataGrant(owner, {
      ...scope,
      grantId: "missing",
      grant: {
        operationIds: [id(6)],
        discover: true,
        revision: 1,
        revisionSha256: revision.revisionSha256,
      },
    }),
  ).toThrow();
});

const receiptSchemaSql =
  "CREATE TABLE people(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,receipt TEXT);";
const receiptSource = `globalThis.operations={
  submit(ctx,input){if(input.fileId)ctx.files.attach(input.fileId);ctx.db.execute('INSERT INTO people VALUES(?,?,?)',[ctx.requestId,input.name,input.fileId??null]);return {accepted:true};},
  read(ctx){return ctx.db.query('SELECT * FROM people ORDER BY id');},
  edit(ctx,input){ctx.db.execute('UPDATE people SET name=? WHERE id=?',[input.name,input.id]);return true;}
};`;
const receiptDefinition: DatasetDefinition = {
  ...definition,
  tables: [
    {
      ...definition.tables[0]!,
      fields: [
        ...definition.tables[0]!.fields,
        {
          fieldId: id(8),
          name: "Receipt",
          sqlColumn: "receipt",
          type: "attachment",
          required: false,
          unique: false,
        },
      ],
    },
  ],
};
const receipts = {
  revision: describeDatasetRevision({
    definition: receiptDefinition,
    revision: 1,
    schemaSql: receiptSchemaSql,
    operationSource: receiptSource,
  }),
  schemaSql: receiptSchemaSql,
  operationSource: receiptSource,
};
const receiptBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
/** The bytes the owner reads back for `fileId`. */
async function ownerFileBytes(host: RelayDatasetHost, fileId: string) {
  const parts: Uint8Array[] = [];
  const read = host.ownerReadFile(owner, {
    ...scope,
    revision: 1,
    revisionSha256: receipts.revision.revisionSha256,
    fileId,
  });
  for await (const part of read.bytes) parts.push(part);
  return Buffer.concat(parts);
}

it("keeps attached file bytes on disk until the Collection's delete commits, and sweeps crash residue on restart", async () => {
  const f = await fixture(true, receipts);
  await f.activate();
  const blobs = join(f.directory, "blobs");
  const stored = async () =>
    (await readdir(blobs, { recursive: true })).filter(
      (name) => name.split(/[\\/]/).length === 3 && /[a-f0-9]{64}$/.test(name),
    );
  const { file } = await f.host
    .ownerUpload(owner, {
      ...scope,
      revision: 1,
      revisionSha256: receipts.revision.revisionSha256,
      idempotencyKey: "receipt-upload",
      name: "receipt.png",
      contentType: "image/png",
      byteLength: receiptBytes.byteLength,
    })
    .write([receiptBytes]);
  await f.invoke(owner, id(5), { name: "Kept", fileId: file.fileId });
  expect(await stored()).toHaveLength(1);
  // A crash between an upload's rename and its commit leaves bytes no row names, and a temp part.
  const orphan = createHash("sha256").update("orphan").digest("hex");
  const orphanDir = join(blobs, createHash("sha256").update("w").digest("hex"), orphan.slice(0, 2));
  await mkdir(orphanDir, { recursive: true });
  await writeFile(join(orphanDir, orphan), "orphan");
  await writeFile(join(blobs, "tmp", "crashed.part"), "partial");
  await f.reopen();
  expect(await stored()).toHaveLength(1);
  expect(await readdir(blobs)).not.toContain("tmp");
  f.host.archiveDataset(owner, scope);
  const preview = f.host.deletePreview(owner, scope);
  await f.host.deleteDataset(owner, {
    ...scope,
    expected: preview.cursor,
    reviewToken: preview.reviewToken,
    acknowledge: true,
  });
  await vi.waitFor(async () => expect(await stored()).toEqual([]));
});

it("moves file bytes an older relay kept in its database to disk when it starts", async () => {
  const f = await fixture(true, receipts);
  await f.activate();
  const { file } = await f.host
    .ownerUpload(owner, {
      ...scope,
      revision: 1,
      revisionSha256: receipts.revision.revisionSha256,
      idempotencyKey: "receipt-upload",
      name: "receipt.png",
      contentType: "image/png",
      byteLength: receiptBytes.byteLength,
    })
    .write([receiptBytes]);
  await f.invoke(owner, id(5), { name: "Kept", fileId: file.fileId });
  // The older relay's layout: bytes in a content column, none on disk.
  f.storage.tx(() => {
    for (const table of ["sync_relay_dataset_files", "sync_relay_dataset_import_files"])
      f.storage.db.exec(`ALTER TABLE ${table} ADD COLUMN content BLOB NOT NULL DEFAULT x''`);
    f.storage.db
      .prepare("UPDATE sync_relay_dataset_files SET content=? WHERE file_id=?")
      .run(receiptBytes, file.fileId);
  });
  await rm(join(f.directory, "blobs"), { recursive: true, force: true });
  await f.reopen();
  for (const table of ["sync_relay_dataset_files", "sync_relay_dataset_import_files"])
    expect(
      f.storage.db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((column) => column.name),
    ).not.toContain("content");
  expect(await ownerFileBytes(f.host, file.fileId)).toEqual(receiptBytes);
});

it("restores a deleted recipient's change without claiming their account as its author", async () => {
  const source = await fixture();
  await source.activate();
  source.addHelper();
  expect(
    source.storage.retuneNamedShareGrant({
      shareId: "s",
      grantId: "helper-grant",
      access: "edit",
      changedAtMs: 6,
      guard() {},
    }).ok,
  ).toBe(true);
  source.host.setDataGrant(owner, {
    ...scope,
    grantId: "helper-grant",
    grant: {
      operationIds: [id(7)],
      discover: true,
      revision: 1,
      revisionSha256: revision.revisionSha256,
    },
  });
  const edit = await source.invoke(helper, id(7), { id: "x", name: "y" }, undefined, "edit");
  expect(source.host.history(owner, scope).entries[0]).toMatchObject({
    revision: edit.revision,
    actor: { kind: "named", userId: "helper" },
  });
  const journal = createDatasetJournal({
    db: source.storage.db,
    transaction: (run) => source.storage.tx(run),
  });
  const sourceCursor = journal.head(scope, () => {}).cursor;
  journal.fence({ expected: sourceCursor, authorize() {} });
  const archive = await source.host.exportRecovery(owner, scope);
  const legacy = await source.host.exportRecovery(owner, { ...scope, includeAttribution: false });
  const restore = async (saved: typeof archive) => {
    const target = await fixture();
    const initialUsage = workspaceUsageBytes(target.storage, scope.workspaceId);
    await target.host.importRecovery(owner, {
      ...scope,
      transferId: "archived-recipient",
      manifestSha256: createHash("sha256")
        .update(
          encodeRecoveryManifest(saved.manifest, {
            maxTotalBytes: target.storage.options.workspaceQuotaBytes,
          }),
        )
        .digest("hex"),
      sourceCursor,
      activate: true,
      stream: saved.stream(),
    });
    const datasetUsage = Number(
      target.storage.db
        .prepare(
          "SELECT storage_bytes FROM sync_relay_dataset_usage WHERE workspace_id=? AND dataset_id=?",
        )
        .get(scope.workspaceId, scope.datasetId)!.storage_bytes,
    );
    return { target, initialUsage, datasetUsage };
  };
  try {
    const key = "archived-recipient-deletion-key-at-least-32-bytes";
    initializeAccountDeletion(source.storage, key);
    const fenced = fenceAccount(source.storage, key, "helper", "helper@dohc.test");
    purgeAccountRows(source.storage, "helper", "helper@dohc.test", fenced.manifest!);
    expect(
      source.storage.db.prepare("SELECT actor FROM dohc_dataset_revision_actors").all(),
    ).toEqual([]);

    const { target, initialUsage, datasetUsage } = await restore(archive);
    const [entry] = target.host.history(owner, scope).entries;
    expect(entry).toMatchObject({
      revision: edit.revision,
      by: { kind: "person", name: "Member · From recovery file" },
    });
    expect(entry).not.toHaveProperty("actor");
    const rows = target.storage.db
      .prepare("SELECT actor,storage_bytes FROM dohc_dataset_revision_actors")
      .all();
    const actor = JSON.stringify({ kind: "recovered", role: "named" });
    const bytes =
      Buffer.byteLength(
        JSON.stringify([scope.workspaceId, scope.datasetId, edit.revision, actor]),
      ) + 256;
    expect(rows).toEqual([{ actor, storage_bytes: bytes }]);
    const older = await restore(legacy);
    expect(older.target.host.history(owner, scope).entries).toEqual([
      expect.objectContaining({ revision: edit.revision }),
    ]);
    expect(older.target.host.history(owner, scope).entries[0]).not.toHaveProperty("by");
    expect(datasetUsage - older.datasetUsage).toBe(bytes);
    expect(
      workspaceUsageBytes(target.storage, scope.workspaceId) -
        workspaceUsageBytes(older.target.storage, scope.workspaceId),
    ).toBe(bytes);
    target.host.archiveDataset(owner, scope);
    const preview = target.host.deletePreview(owner, scope);
    await target.host.deleteDataset(owner, {
      ...scope,
      expected: preview.cursor,
      reviewToken: preview.reviewToken,
      acknowledge: true,
    });
    expect(workspaceUsageBytes(target.storage, scope.workspaceId)).toBe(initialUsage);
    expect(
      target.storage.db.prepare("SELECT actor FROM dohc_dataset_revision_actors").all(),
    ).toEqual([]);
  } finally {
    await Promise.all([archive.dispose(), legacy.dispose()]);
  }
});
