import { createDatasetAppRoutes } from "./datasetRoutes";
import { createMemberAppRoutes } from "./memberAppRoutes";
import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { type AppDatasetBinding, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { fixture as appFixture, limits, owner, pushFile } from "./datasetTestFixture";
import type { AppBackendAuth } from "./appBackendAuthority";
import type { AppBackendAction } from "./appBackendRoutes";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import { setMemberAppSetting, withdrawMemberApp } from "./storage/memberApps";
import { disableAppPublication } from "./storage/publications";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { AccountSession, AccountSessions } from "@dohc/workspace-auth/session";
import { createPhoneApps } from "./phoneApps";
import type { PublicEditRelease } from "@dohc/security-contract";
import { createRelayDatasetHost, type RelayDatasetHost } from "./datasetHost";
import { workspaceUsageBytes } from "./storage/workspaces";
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

it("reads a Collection while another connection holds the relay's write lock", async () => {
  const f = await fixture();
  await f.activate();
  const [main] = f.storage.db.prepare("PRAGMA database_list").all() as Array<{ file: string }>;
  const writer = new DatabaseSync(main!.file);
  try {
    writer.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    expect(f.host.approvedArtifacts(owner, scope).revision.revisionSha256).toBe(
      revision.revisionSha256,
    );
    expect(f.host.approval(owner, scope).revisionSha256).toBe(revision.revisionSha256);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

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

it("serves an app that requests nothing in the workspace its files, and no backend", async () => {
  const f = await fixture();
  f.addHelper();
  const route = createDatasetAppRoutes(f.host, f.storage, {
    nowMs: () => 10,
    publications: true,
    shareSenderLabel: async () => "Ana (owner@dohc.test)",
  });
  const call = (
    auth: AppBackendAuth,
    action: AppBackendAction,
    { publicationId = f.publicationId, sha256 = "", query = "" } = {},
  ) =>
    route(
      new Request(
        `https://relay.test/${action}${query}`,
        action === "descriptor" || action === "summary" || action === "blob"
          ? {}
          : { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      ),
      { route: "app-backend", action, publicationId, workspaceId: "w", ...(sha256 && { sha256 }) },
      auth,
    );
  const { authorityRevision, candidate } = f.storage.readAppPublication({
    ...scope,
    publicationId: f.publicationId,
    ownerUserId: "owner",
    limits,
  });
  const file = candidate.files[0]!;
  const blob = (auth: AppBackendAuth, revision = authorityRevision) =>
    call(auth, "blob", { sha256: file.sha256, query: `?authorityRevision=${revision}` });

  for (const auth of [owner, helper]) {
    expect(await (await call(auth, "descriptor")).json()).toEqual({
      publicationId: f.publicationId,
      authorityRevision,
      files: candidate.files,
    });
    expect(await (await blob(auth)).text()).toBe("document.body.textContent='app'");
    await expect(blob(auth, authorityRevision + 1)).rejects.toThrow();
  }
  expect(await (await call(owner, "summary")).json()).toEqual({
    subjectName: "app",
    sharerName: null,
    access: "owner",
  });
  expect(await (await call(helper, "summary")).json()).toMatchObject({
    sharerName: "Ana (owner@dohc.test)",
    access: "view",
  });
  for (const action of ["activate", "invoke", "upload", "file", "attempt"] as const)
    await expect(call(owner, action)).rejects.toThrow();

  // A member who opens an earlier version gets the version that replaced it.
  const update = f.publishWith([]);
  expect((await (await call(helper, "descriptor")).json()).publicationId).toBe(update);

  // Nobody else reads its files: a stranger, a link visitor, or a member whose grant was revoked.
  await expect(
    call({ kind: "named", workspaceId: "w", userId: "stranger" }, "descriptor"),
  ).rejects.toThrow();
  await expect(call(f.link("visitor"), "descriptor")).rejects.toThrow();
  f.storage.revokeShareGrant({ shareId: "s", grantId: "helper-grant", revokedAtMs: 11 });
  await expect(call(helper, "descriptor")).rejects.toThrow();
  await expect(blob(helper)).rejects.toThrow();

  // An app that requests a Collection is not one that requests nothing, before or without its approval.
  const collectionApp = f.publishWith([
    {
      kind: "collection-create",
      collectionPath: "responses",
      schemaSha256: "f".repeat(64),
      allowedFields: ["name"],
      requiredFields: ["name"],
      readFields: ["name"],
    },
  ]);
  expect(f.host.servedPublication(owner, collectionApp)).toBeNull();
  await expect(call(owner, "descriptor", { publicationId: collectionApp })).rejects.toThrow();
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

async function movingCollection() {
  const source = await fixture(false, receipts);
  await source.activate();
  const { file } = await source.host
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
  await source.invoke(owner, id(5), { name: "Kept", fileId: file.fileId });
  const journal = createDatasetJournal({
    db: source.storage.db,
    transaction: (run) => source.storage.tx(run),
  });
  const sourceCursor = journal.head(scope, () => {}).cursor;
  journal.fence({ expected: sourceCursor, authorize() {} });
  const archive = await source.host.exportRecovery(owner, scope),
    chunks: Uint8Array[] = [];
  const manifestSha256 = createHash("sha256")
    .update(
      encodeRecoveryManifest(archive.manifest, {
        maxTotalBytes: source.storage.options.workspaceQuotaBytes,
      }),
    )
    .digest("hex");
  try {
    for await (const bytes of archive.stream()) chunks.push(bytes);
  } finally {
    await archive.dispose();
  }
  const body = Buffer.concat(chunks);
  return {
    fileId: file.fileId,
    sourceCursor,
    importInto: (host: RelayDatasetHost, activate: boolean, signal?: AbortSignal) =>
      host.importRecovery(owner, {
        ...scope,
        transferId: "move",
        manifestSha256,
        sourceCursor,
        activate,
        signal,
        stream: (async function* () {
          yield body;
        })(),
      }),
  };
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

it("finishes a move whose import stopped when the relay stopped, once the relay starts again (#2903)", async () => {
  const moved = await movingCollection(),
    target = await fixture(true, receipts);
  const usageBefore = workspaceUsageBytes(target.storage, "w");
  const leftover = () => ({
    imports: Number(
      target.storage.db.prepare("SELECT count(*) n FROM dohc_dataset_imports").get()!.n,
    ),
    attachments: Number(
      target.storage.db.prepare("SELECT count(*) n FROM sync_relay_dataset_import_files").get()!.n,
    ),
    stages: Number(
      target.storage.db.prepare("SELECT count(*) n FROM dohc_dataset_checkpoints").get()!.n,
    ),
    usage: workspaceUsageBytes(target.storage, "w"),
    // A usage row left for the Collection refuses creating it on this relay.
    usageRows: Number(
      target.storage.db
        .prepare(
          "SELECT count(*) n FROM sync_relay_dataset_usage WHERE workspace_id=? AND dataset_id=?",
        )
        .get(scope.workspaceId, scope.datasetId)!.n,
    ),
  });
  // The relay stops inside the final install transaction. Records, checkpoints, and the attachment are
  // durable and charged, the transaction rolls back, and the stopped storage cannot run the import's cleanup.
  const stopped = target.storage,
    prepare = stopped.db.prepare.bind(stopped.db);
  const stop = vi.spyOn(stopped.db, "prepare").mockImplementation((sql) => {
    if (sql.startsWith("SELECT 1 FROM dohc_dataset_import_checkpoints m JOIN"))
      stopped.invalidate();
    return prepare(sql);
  });
  await expect(moved.importInto(target.host, true)).rejects.toThrow();
  stop.mockRestore();
  const interrupted = leftover();
  expect(stopped.db.prepare("SELECT phase FROM dohc_dataset_imports").get()).toMatchObject({
    phase: "staging",
  });
  expect(interrupted).toMatchObject({ imports: 1, attachments: 1, usageRows: 1 });
  expect(interrupted.stages).toBeGreaterThan(0);
  expect(interrupted.usage).toBeGreaterThan(usageBefore);

  target.restart();
  await target.reopen();
  const restarted = leftover();
  await expect(moved.importInto(target.host, true)).resolves.toMatchObject({
    transferId: "move",
    sourceCursor: moved.sourceCursor,
    targetCursor: { revision: moved.sourceCursor.revision + 1 },
  });
  expect(restarted).toEqual({
    imports: 0,
    attachments: 0,
    stages: 0,
    usage: usageBefore,
    usageRows: 0,
  });
  expect((await target.invoke(owner, id(6))).result).toMatchObject([
    { name: "Kept", receipt: moved.fileId },
  ]);
  expect(await ownerFileBytes(target.host, moved.fileId)).toEqual(receiptBytes);
});

const collectionFile = (path = "registrations/dataset.json") => ({
  path,
  text: JSON.stringify({ datasetId: id(1) }),
});

const memberSource = operationSource.replace(
  "read(ctx){return ctx.db.query('SELECT * FROM people ORDER BY id');}",
  "read(ctx){return ctx.caller.access;}",
);
const memberRevision = describeDatasetRevision({
  definition,
  revision: 1,
  schemaSql,
  operationSource: memberSource,
});
const ana: AppBackendAuth = {
  kind: "named",
  workspaceId: "w",
  userId: "ana",
  grantId: "ana-grant",
};
const anaGrant = (revisionSha256 = memberRevision.revisionSha256) => ({
  operationIds: [id(6), id(7)],
  discover: true,
  revision: 1,
  revisionSha256,
});

async function memberFixture(dataGrant = true) {
  const f = await fixture(false, {
    revision: memberRevision,
    schemaSql,
    operationSource: memberSource,
  });
  await f.activate();
  pushFile(f.storage, "dataset", null, collectionFile());
  expect(
    f.storage.members.invite({
      workspaceId: "w",
      actorUserId: "owner",
      workspaceName: "Team",
      email: "ana@dohc.test",
      recipientUserId: "ana",
      newMemberId: () => "ana-entry",
      newGrantId: () => "ana-grant",
      newShareId: () => "members",
      nowMs: 5,
    }),
  ).toMatchObject({ ok: true });
  const level = (level: "view" | "comment" | "edit") =>
    expect(
      f.storage.members.setLevel({
        workspaceId: "w",
        actorUserId: "owner",
        level,
        workspaceName: undefined,
        newShareId: () => "unused",
        nowMs: 6,
      }),
    ).toEqual({ ok: true });
  level("edit");
  if (dataGrant) f.host.setDataGrant(owner, { ...scope, grantId: "ana-grant", grant: anaGrant() });
  const rule = (members: "view" | "edit" | null, folder = "registrations") => {
    const result = f.storage.changeFolderRule({
      workspaceId: "w",
      actorUserId: "owner",
      change: { kind: "create", folder, rule: { members, people: new Map() } },
      nowMs: 7,
    });
    if (!result.ok) throw new Error(result.reason);
    return result;
  };
  const admin = () =>
    expect(
      f.storage.members.setRole({
        workspaceId: "w",
        actorUserId: "owner",
        memberId: "ana-entry",
        role: "admin",
      }),
    ).toEqual({ ok: true });
  let request = 0;
  const read = () => f.invoke(ana, id(6), {}, undefined, `read-${request++}`);
  const listed = (page?: { after?: string; limit?: number }) =>
    f.host.list(ana, { workspaceId: "w", ...page });
  const collection = async (datasetId: string, folder: string, ownerOnlyRead = false) => {
    const other = describeDatasetRevision({
      definition: {
        ...definition,
        datasetId,
        schemaPath: `${folder}/schema.sql`,
        operationsPath: `${folder}/operations.js`,
        operations: definition.operations.map((operation) =>
          ownerOnlyRead && operation.name === "read"
            ? { ...operation, access: "owner" as const }
            : operation,
        ),
      },
      revision: 1,
      schemaSql,
      operationSource: memberSource,
    });
    await f.host.activate(owner, {
      workspaceId: "w",
      revision: other,
      schemaSql,
      operationSource: memberSource,
      capacityBytes: 1024 * 1024,
    });
    pushFile(f.storage, `dataset-${folder}`, null, {
      path: `${folder}/dataset.json`,
      text: JSON.stringify({ datasetId }),
    });
    return other;
  };
  const app = (revisions = [memberRevision], audience: "link" | "workspace" = "workspace") => {
    const publicationId = f.publishWith(
      revisions.map((value, index) =>
        resolveAppDatasetCapability(
          {
            kind: "dataset",
            ...(revisions.length > 1 ? { alias: `c${index}` } : {}),
            datasetId: value.datasetId,
            revision: 1,
            revisionSha256: value.revisionSha256,
            operationIds: [id(5), id(6), id(7)],
          },
          value,
        ),
      ),
      audience,
    );
    f.host.bindPublication(owner, { workspaceId: "w", publicationId });
    return publicationId;
  };
  return { ...f, level, rule, admin, read, listed, collection, app };
}

it("restores a deleted member's change without claiming their account as its author", async () => {
  const source = await memberFixture();
  const edit = await source.invoke(ana, id(7), { id: "x", name: "y" }, undefined, "edit");
  expect(source.host.history(owner, scope).entries[0]).toMatchObject({
    revision: edit.revision,
    actor: { kind: "named", userId: "ana" },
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
      transferId: "archived-member",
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
    const key = "archived-member-deletion-key-at-least-32-bytes";
    initializeAccountDeletion(source.storage, key);
    const fenced = fenceAccount(source.storage, key, "ana", "ana@dohc.test");
    purgeAccountRows(source.storage, "ana", "ana@dohc.test", fenced.manifest!);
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

const refused = { code: "not_authorized" };

it("hides a Collection in a folder a member can't reach, and every call on it", async () => {
  const f = await memberFixture();
  expect(f.listed().datasets.map((dataset) => dataset.datasetId)).toEqual([id(1)]);
  expect((await f.read()).result).toBe("edit");
  const fingerprint = f.host.offlineAccessFingerprint(ana);
  f.rule(null);
  expect(f.listed()).toEqual({ datasets: [], nextCursor: null });
  expect(() => f.host.describe(ana, scope)).toThrow(expect.objectContaining(refused));
  await expect(f.read()).rejects.toMatchObject(refused);
  await expect(
    f.invoke(ana, id(7), { id: "x", name: "y" }, undefined, "edit"),
  ).rejects.toMatchObject(refused);
  expect(() =>
    f.host.dataReadFile(ana, {
      ...scope,
      revision: 1,
      revisionSha256: memberRevision.revisionSha256,
      fileId: "file",
      fieldId: id(4),
      operationId: id(6),
      input: {},
    }),
  ).toThrow(expect.objectContaining(refused));
  expect(
    await f.storage.workReferenceDatasetAccess!({
      workspaceId: "w",
      userId: "ana",
      grantId: "ana-grant",
      target: { kind: "transactionalCollection", datasetId: id(1), tableId: id(2) },
    }),
  ).toBeNull();
  expect(f.host.offlineAccessFingerprint(ana)).not.toBe(fingerprint);
  f.admin();
  expect(f.listed().datasets.map((dataset) => dataset.datasetId)).toEqual([id(1)]);
  expect((await f.read()).result).toBe("edit");
});

it("refuses a member's running write when a folder rule hides its Collection before it commits", async () => {
  const f = await memberFixture();
  const original = f.storage.memberReach.bind(f.storage);
  let hide = false;
  const dispatched = () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = Infinity;
    const stack = String(new Error().stack);
    Error.stackTraceLimit = limit;
    return stack.includes("supervisor.mjs");
  };
  vi.spyOn(f.storage, "memberReach").mockImplementation((...args) => {
    if (hide && dispatched()) {
      hide = false;
      setImmediate(() => f.rule(null));
    }
    return original(...args);
  });
  const edit = (key: string) => f.invoke(ana, id(7), { id: "x", name: "y" }, undefined, key);
  const { revision } = await edit("edit-0");
  hide = true;
  await expect(edit("edit-1")).rejects.toMatchObject(refused);
  expect(hide).toBe(false);
  f.admin();
  expect((await edit("edit-2")).revision).toBe(revision + 1);
});

it("keeps owner-only Collection actions from a member and an admin", async () => {
  const f = await memberFixture();
  f.rule("edit");
  expect(() =>
    f.host.setDataGrant(ana, { ...scope, grantId: "ana-grant", grant: anaGrant() }),
  ).toThrow(expect.objectContaining({ code: "not_found" }));
  for (const promote of [() => {}, f.admin]) {
    promote();
    expect(() => f.host.archiveDataset(ana, scope)).toThrow(expect.objectContaining(refused));
    expect(() => f.host.lifecycle(ana, scope)).toThrow(expect.objectContaining(refused));
  }
  expect(f.host.lifecycle(owner, scope).archived).toBe(false);
});

it("lets only an Edit member run a write through a workspace app, and only one their grant or defaults hold", async () => {
  const f = await memberFixture();
  const shared = f.app();
  const submit = (key: string) => f.invoke(ana, id(5), { name: "Ana" }, shared, key);
  const edit = (key: string) => f.invoke(ana, id(7), { id: "x", name: "y" }, shared, key);
  for (const level of ["view", "comment"] as const) {
    f.level(level);
    await expect(submit(`${level}-submit`)).rejects.toMatchObject(refused);
    await expect(edit(`${level}-edit`)).rejects.toMatchObject(refused);
    expect((await f.invoke(ana, id(6), {}, shared, `${level}-read`)).result).toBe(level);
  }
  f.level("edit");
  await expect(submit("ungranted-submit")).rejects.toMatchObject(refused);
  expect((await edit("edit-edit")).result).toBe(true);
  f.host.setWorkspaceDefaults(owner, {
    ...scope,
    defaults: {
      view: [],
      comment: [],
      edit: [id(5)],
      revision: 1,
      revisionSha256: memberRevision.revisionSha256,
    },
  });
  expect((await submit("edit-submit")).result).toEqual({ accepted: true });
});

it("lets an Admin set Collection defaults with their own grant or none named, never with another grant", async () => {
  const f = await memberFixture(false);
  f.admin();
  const defaults = (auth: AppBackendAuth) =>
    f.host.setWorkspaceDefaults(auth, {
      ...scope,
      defaults: {
        view: [id(6)],
        comment: [],
        edit: [],
        revision: 1,
        revisionSha256: memberRevision.revisionSha256,
      },
    });
  expect(defaults({ kind: "named", workspaceId: "w", userId: "ana" })).toEqual({ generation: 1 });
  expect(defaults(ana)).toEqual({ generation: 2 });
  expect(() => defaults({ ...ana, grantId: "another-grant" } as AppBackendAuth)).toThrow(
    expect.objectContaining({ code: "not_found" }),
  );
});

async function adminRulesFixture(dataGrant = true) {
  const f = await memberFixture(dataGrant);
  const renamed = (n: number) => {
    const next = structuredClone(definition);
    next.tables[0]!.fields[1]!.name = `Name ${n}`;
    next.schemaPath = `registrations/revision-${n}/schema.sql`;
    next.operationsPath = `registrations/revision-${n}/operations.js`;
    return describeDatasetRevision({
      definition: next,
      revision: n,
      schemaSql,
      operationSource: memberSource,
    });
  };
  const prepare = (auth: AppBackendAuth, n: number) =>
    f.host.prepareMigration(auth, {
      workspaceId: "w",
      revision: renamed(n),
      schemaSql,
      operationSource: memberSource,
      expected: f.host.approvedArtifacts(owner, scope).cursor,
      migrationSql: "SELECT 1;",
    });
  const approve = (
    auth: AppBackendAuth,
    preview: { candidateId: string; checkpointSha256: string },
  ) =>
    f.host.approveMigration(auth, {
      ...scope,
      candidateId: preview.candidateId,
      checkpointSha256: preview.checkpointSha256,
    });
  const demote = () =>
    expect(
      f.storage.members.setRole({
        workspaceId: "w",
        actorUserId: "owner",
        memberId: "ana-entry",
        role: "member",
      }),
    ).toEqual({ ok: true });
  return { ...f, renamed, prepare, approve, demote };
}

it("lets an active Admin read every Collection without a grant until their next request after they're demoted, and never write", async () => {
  const f = await adminRulesFixture(false);
  expect(f.listed().datasets).toEqual([]);
  await expect(f.read()).rejects.toMatchObject(refused);
  f.admin();
  expect(f.listed().datasets.map((dataset) => dataset.datasetId)).toEqual([id(1)]);
  expect(f.host.describe(ana, scope).operations.map((operation) => operation.operationId)).toEqual([
    id(6),
  ]);
  expect((await f.read()).result).toBe("edit");
  await expect(
    f.invoke(ana, id(7), { id: "x", name: "y" }, undefined, "admin-edit"),
  ).rejects.toMatchObject(refused);
  await expect(f.invoke(ana, id(6), {}, f.app(), "admin-app-read")).rejects.toMatchObject(refused);
  f.storage.tx(() =>
    f.storage.db
      .prepare(
        `INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
      VALUES('ana-edit','s','user','ana',NULL,'edit',1,'active',1,NULL,NULL)`,
      )
      .run(),
  );
  await expect(
    f.invoke({ ...ana, grantId: "ana-edit" }, id(6), {}, undefined, "edit-share-read"),
  ).rejects.toMatchObject(refused);
  const fingerprint = f.host.offlineAccessFingerprint(ana);
  f.demote();
  expect(f.host.offlineAccessFingerprint(ana)).not.toBe(fingerprint);
  expect(f.listed().datasets).toEqual([]);
  await expect(f.read()).rejects.toMatchObject(refused);
});

it("lets an Admin create a Collection and approve its rules as themselves, never a Member", async () => {
  const f = await adminRulesFixture();
  await expect(f.prepare(ana, 2)).rejects.toMatchObject(refused);
  expect(() => f.host.approvedArtifacts(ana, scope)).toThrow(expect.objectContaining(refused));
  f.admin();
  await f.approve(ana, await f.prepare(ana, 2));
  expect(f.host.approvedArtifacts(owner, scope).revision.revisionSha256).toBe(
    f.renamed(2).revisionSha256,
  );
  expect(f.host.approval(owner, scope)).toEqual({
    revisionSha256: f.renamed(2).revisionSha256,
    approvedBy: { role: "admin", name: null, former: false, approvedAtMs: expect.any(Number) },
    needsOwnerConfirmation: false,
  });
  const created = describeDatasetRevision({
    definition: {
      ...definition,
      datasetId: id(31),
      schemaPath: "crm/schema.sql",
      operationsPath: "crm/operations.js",
    },
    revision: 1,
    schemaSql,
    operationSource: memberSource,
  });
  await f.host.activate(ana, {
    workspaceId: "w",
    revision: created,
    schemaSql,
    operationSource: memberSource,
    capacityBytes: 1024 * 1024,
  });
  expect(f.host.approval(ana, { workspaceId: "w", datasetId: id(31) }).approvedBy).toMatchObject({
    role: "admin",
  });
  expect(() => f.host.archiveDataset(ana, scope)).toThrow(expect.objectContaining(refused));
  expect(() => f.host.trace(ana, scope)).toThrow(expect.objectContaining(refused));
  expect(f.host.trace(owner, scope).limit).toBe(50);
  const agent: AppBackendAuth = { ...ana, agent: { depth: 1, agentId: "agent" } };
  expect(() => f.host.approvedArtifacts(agent, scope)).toThrow(
    expect.objectContaining({ code: "not_found" }),
  );
});

it("refuses an Admin's approval at its commit when they lose the role after it starts", async () => {
  const f = await adminRulesFixture();
  f.admin();
  const preview = await f.prepare(ana, 2);
  const checks = vi.spyOn(f.storage, "getShareGrant");
  const pending = f.approve(ana, preview);
  expect(checks).toHaveBeenCalled();
  f.demote();
  await expect(pending).rejects.toMatchObject(refused);
  expect(f.host.approvedArtifacts(owner, scope).revision.revisionSha256).toBe(
    memberRevision.revisionSha256,
  );
});

it("refuses an Admin's approval at its commit when their grant is removed and restored after it starts", async () => {
  const f = await adminRulesFixture();
  f.admin();
  const preview = await f.prepare(ana, 2);
  const checks = vi.spyOn(f.storage, "getShareGrant");
  const pending = f.approve(ana, preview);
  expect(checks).toHaveBeenCalled();
  // Removing and restoring a grant each raise its generation; the Admin keeps the role throughout.
  f.storage.db
    .prepare("UPDATE sync_relay_share_grants SET generation = generation + 2 WHERE grant_id = ?")
    .run("ana-grant");
  await expect(pending).rejects.toMatchObject(refused);
  expect(f.host.approvedArtifacts(owner, scope).revision.revisionSha256).toBe(
    memberRevision.revisionSha256,
  );
});

const memberAppSource = Buffer.from("export default 'tracker';\n");
const memberAppBundle = Buffer.from("document.body.textContent='tracker'");
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const ben: AppBackendAuth = { kind: "named", workspaceId: "w", userId: "ben" };

async function memberAppFixture() {
  const f = await memberFixture();
  expect(
    f.storage.members.invite({
      workspaceId: "w",
      actorUserId: "owner",
      workspaceName: "Team",
      email: "ben@dohc.test",
      recipientUserId: "ben",
      newMemberId: () => "ben-entry",
      newGrantId: () => "ben-grant",
      newShareId: () => "unused",
      nowMs: 5,
    }),
  ).toMatchObject({ ok: true });
  const grant = (grantId: string, operationIds: string[]) =>
    f.host.setDataGrant(owner, { ...scope, grantId, grant: { ...anaGrant(), operationIds } });
  grant("ben-grant", [id(6), id(7)]);
  const share = (membersCanShare: boolean) =>
    setMemberAppSetting(f.storage, { workspaceId: "w", actorUserId: "owner", membersCanShare });
  const base = f.storage.readAppPublication({
    ...scope,
    publicationId: f.publicationId,
    ownerUserId: "owner",
    limits,
  }).candidate;
  const candidate = (
    operationIds = [id(5), id(6), id(7)],
    revisions = [memberRevision],
    extra?: string,
  ) => {
    const digest = (domain: string, value: unknown) => sha(JSON.stringify([domain, value]));
    const inputs = ["app/index.ts", ...(extra ? [extra] : [])].map((path) => ({
      path,
      sha256: sha(memberAppSource),
      byteLength: memberAppSource.byteLength,
    }));
    const files = [
      {
        path: "bundle.js",
        sha256: sha(memberAppBundle),
        byteLength: memberAppBundle.byteLength,
        contentType: "text/javascript; charset=utf-8",
      },
    ];
    const sourceDigest = digest("dohc-app-source-v2", {
      entry: base.entryPath,
      files: inputs,
      packages: [],
    });
    const dependencyLockDigest = digest("dohc-app-dependencies-v1", inputs);
    const bundleDigest = digest("dohc-app-bundle-v1", files);
    return parseAppPublicationCandidate(
      {
        ...base,
        inputs,
        dependencies: inputs.map((input) => input.path),
        files,
        sourceDigest,
        dependencyLockDigest,
        bundleDigest,
        buildDigest: digest("dohc-app-build-v1", {
          sourceDigest,
          dependencyLockDigest,
          compiler: base.compilerIdentity,
          bundleDigest,
        }),
        capabilities: revisions.map((value, index) =>
          resolveAppDatasetCapability(
            {
              kind: "dataset",
              ...(revisions.length > 1 ? { alias: `c${index}` } : {}),
              datasetId: value.datasetId,
              revision: 1,
              revisionSha256: value.revisionSha256,
              operationIds,
            },
            value,
          ),
        ),
      },
      limits,
    );
  };
  const blobs = new Map([
    [sha(memberAppSource), memberAppSource],
    [sha(memberAppBundle), memberAppBundle],
  ]);
  const publish = (
    operationIds?: string[],
    auth: AppBackendAuth = ana,
    revisions?: Parameters<typeof candidate>[1],
  ) =>
    f.host.publishMemberApp(auth, {
      workspaceId: "w",
      slug: "tracker",
      candidate: candidate(operationIds, revisions),
      blobs,
      agent: null,
    }).publicationId;
  const review = (auth: AppBackendAuth, publicationId: string) =>
    f.host.servedPublication(auth, publicationId, true)!.member!;
  return { ...f, grant, share, candidate, blobs, publish, review };
}

it("defaults Member app sharing ON, stops only new shares when OFF, runs within author∩viewer reach without consent, and excludes other viewers from rowFilter ops", async () => {
  const f = await memberAppFixture();
  expect(() => f.publish(undefined, owner)).toThrow(
    expect.objectContaining({ code: "members_forbidden" }),
  );
  // Default ON: Ana can share immediately without the owner toggling sharing on first.
  const app = f.publish();
  // Ben and the owner open the app directly with zero viewer consent step.
  expect(f.review(ben, app)).toMatchObject({
    consent: "current",
    scope: [{ datasetId: id(1), operationIds: [id(6), id(7)].sort(), access: "edit" }],
  });
  expect((await f.invoke(ben, id(6), {}, app, "ben-no-consent")).result).toBe("edit");

  expect(f.review(owner, app).scope[0]!.operationIds).toEqual([id(6), id(7)].sort());
  await expect(f.invoke(owner, id(5), { name: "Owner" }, app, "escalate")).rejects.toMatchObject(
    refused,
  );
  expect((await f.invoke(owner, id(6), {}, app, "owner-read")).result).toBe("edit");

  f.grant("ben-grant", [id(6)]);
  expect((await f.invoke(ben, id(6), {}, app, "ben-read")).result).toBe("edit");
  await expect(f.invoke(ben, id(7), { id: "x", name: "y" }, app, "ben-edit")).rejects.toMatchObject(
    refused,
  );
  expect((await f.invoke(ana, id(6), {}, app, "author-read")).result).toBe("edit");

  // Turning sharing OFF stops new Member shares while keeping already-shared apps running.
  f.share(false);
  expect(() => f.publish([id(6)])).toThrow(expect.objectContaining({ code: "members_forbidden" }));
  expect((await f.invoke(ben, id(6), {}, app, "ben-still-works")).result).toBe("edit");
  f.share(true);

  // Row-filtered operations run for the author on their own app, and are excluded for other viewers (including the Owner).
  const privateDatasetId = id(21);
  const ownerFieldId = id(22);
  const privateReadId = id(23);
  const sharedReadId = id(24);
  const privateDefinition: DatasetDefinition = {
    formatVersion: 1,
    datasetId: privateDatasetId,
    name: "PrivateRows",
    schemaPath: "private-rows/schema.sql",
    operationsPath: "private-rows/operations.js",
    tables: [
      {
        tableId: id(25),
        name: "Rows",
        sqlName: "rows",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(26),
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          {
            fieldId: ownerFieldId,
            name: "Owner",
            sqlColumn: "owner_id",
            type: "text",
            required: false,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: privateReadId,
        name: "readMine",
        label: "Read mine",
        tableId: id(25),
        kind: "read",
        access: "helper",
        readOnly: true,
        fieldIds: [id(26)],
        rowFilter: { fieldId: ownerFieldId, equals: "caller.id" },
      },
      {
        operationId: sharedReadId,
        name: "readShared",
        label: "Read shared",
        tableId: id(25),
        kind: "read",
        access: "helper",
        readOnly: true,
        fieldIds: [id(26)],
      },
    ],
  };
  const privateSchemaSql =
    "CREATE TABLE rows(id TEXT PRIMARY KEY NOT NULL,owner_id TEXT,_record_version INTEGER NOT NULL DEFAULT 1);";
  const privateOperationSource = generateDatasetOperations(privateDefinition);
  const privateRevision = describeDatasetRevision({
    definition: privateDefinition,
    revision: 1,
    schemaSql: privateSchemaSql,
    operationSource: privateOperationSource,
  });
  await f.host.activate(owner, {
    workspaceId: "w",
    revision: privateRevision,
    schemaSql: privateSchemaSql,
    operationSource: privateOperationSource,
    capacityBytes: 1024 * 1024,
  });
  pushFile(f.storage, "dataset-private-rows", null, {
    path: "private-rows/dataset.json",
    text: JSON.stringify({ datasetId: privateDatasetId }),
  });
  for (const [grantId, ops] of [
    ["ana-grant", [privateReadId, sharedReadId]],
    ["ben-grant", [privateReadId, sharedReadId]],
  ] as const) {
    f.host.setDataGrant(owner, {
      workspaceId: "w",
      datasetId: privateDatasetId,
      grantId,
      grant: { ...anaGrant(privateRevision.revisionSha256), operationIds: [...ops] },
    });
  }
  const mixedApp = f.publish([privateReadId, sharedReadId], ana, [privateRevision]);
  expect(f.review(ana, mixedApp).scope[0]!.operationIds).toEqual(
    [privateReadId, sharedReadId].sort(),
  );
  expect(f.review(ben, mixedApp).scope[0]!.operationIds).toEqual([sharedReadId]);
  expect(f.review(owner, mixedApp).scope[0]!.operationIds).toEqual([sharedReadId]);
  const invokePrivate = (auth: AppBackendAuth, operationId: string, idempotencyKey: string) =>
    f.host.invoke(auth, {
      workspaceId: "w",
      datasetId: privateDatasetId,
      revision: privateRevision.revision,
      revisionSha256: privateRevision.revisionSha256,
      operationId,
      input: {},
      idempotencyKey,
      access: { kind: "app", appId: mixedApp },
    });
  await expect(invokePrivate(ben, privateReadId, "ben-private")).rejects.toMatchObject(refused);
  await expect(invokePrivate(owner, privateReadId, "owner-private")).rejects.toMatchObject(refused);
  expect((await invokePrivate(ben, sharedReadId, "ben-shared")).result).toMatchObject({
    rows: [],
  });
  expect((await invokePrivate(ana, privateReadId, "ana-private")).result).toMatchObject({
    rows: [],
  });
});

it("refuses a Member app's running write, and every later call, once its author loses reach", async () => {
  const f = await memberAppFixture();
  const app = f.publish();
  const original = f.storage.memberReach.bind(f.storage);
  let lower: (() => unknown) | null = null;
  const dispatched = () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = Infinity;
    const stack = String(new Error().stack);
    Error.stackTraceLimit = limit;
    return stack.includes("supervisor.mjs");
  };
  vi.spyOn(f.storage, "memberReach").mockImplementation((...args) => {
    if (lower && dispatched()) {
      const run = lower;
      lower = null;
      setImmediate(run);
    }
    return original(...args);
  });
  const edit = (key: string) => f.invoke(ben, id(7), { id: "x", name: "y" }, app, key);
  const { revision } = await edit("edit-0");
  lower = () => f.grant("ana-grant", [id(6)]);
  await expect(edit("edit-1")).rejects.toMatchObject(refused);
  expect(lower).toBeNull();
  await expect(edit("edit-2")).rejects.toMatchObject(refused);
  expect((await f.invoke(ben, id(6), {}, app, "read")).result).toBe("edit");
  f.grant("ana-grant", [id(6), id(7)]);
  expect((await edit("edit-3")).revision).toBe(revision + 1);
  expect(
    f.storage.members.remove({
      workspaceId: "w",
      actorUserId: "owner",
      memberId: "ana-entry",
      nowMs: 20,
    }),
  ).toEqual({ ok: true });
  await expect(f.invoke(ben, id(6), {}, app, "author-gone")).rejects.toMatchObject({
    code: "not_found",
  });
});

it("refuses Member apps that read for share links or use owner-only actions, and never opens or binds one as an official app", async () => {
  const f = await memberAppFixture();
  const plain = f.candidate([id(6)]);
  const linkReads = {
    ...plain.capabilities[0]!,
    linkReads: [{ operationId: id(6), fieldIds: [id(3), id(4)] }],
  } as AppPublicationCandidate["capabilities"][number];
  expect(() =>
    f.host.publishMemberApp(ana, {
      workspaceId: "w",
      slug: "tracker",
      candidate: { ...plain, capabilities: [linkReads] },
      blobs: f.blobs,
      agent: null,
    }),
  ).toThrow(expect.objectContaining({ code: "bad_request" }));
  const ownerOnly = await f.collection(id(12), "private", true);
  expect(() => f.publish([id(6)], ana, [memberRevision, ownerOnly])).toThrow(
    expect.objectContaining({ code: "bad_request" }),
  );
  const app = f.publish();
  expect(() => f.host.servedPublication(f.link("visitor"), app)).toThrow();
  expect(() => f.host.bindPublication(owner, { workspaceId: "w", publicationId: app })).toThrow(
    expect.objectContaining({ code: "not_found" }),
  );
  expect(() =>
    f.host.unbindPublication(owner, { workspaceId: "w", datasetId: id(1), publicationId: app }),
  ).toThrow(expect.objectContaining({ code: "not_found" }));
});

/** The workspace owner's phone, over the real dataset host: its app operations, and launches as share-web redeems them. */
function ownerPhone(f: Pick<Awaited<ReturnType<typeof memberFixture>>, "storage" | "host">) {
  const ended: string[] = [];
  let launches = 0;
  const phone = createPhoneApps({
    storage: f.storage,
    limits,
    sessions: { phoneSessionIsCurrent: async () => true } as unknown as AccountSessions,
    launchable: true,
    nowMs: () => 1e12,
    endShareWebLaunches: (hashes) => ended.push(...hashes),
    served: (auth, publicationId, reviewing) =>
      f.host.servedPublication(auth, publicationId, reviewing),
    authorName: async (userId) => `${userId} (${userId}@dohc.test)`,
  });
  const caller: AccountSession = {
    userId: "owner",
    sessionId: "phone-session",
    clientKind: "phone",
    expiresAtMs: Number.MAX_SAFE_INTEGER,
  };
  const run = async (operation: string, input: object) => {
    const result = phone.run(
      caller,
      "w",
      operation,
      input,
      (await phone.names("w", operation, input)) ?? undefined,
    ) as Record<string, unknown>;
    // The phone parses its app lists with the contract, so an answer that drifts from it fails here too.
    if (operation === "apps" || operation === "memberApps") PHONE_READS[operation].parse(result);
    return result;
  };
  const scope = (publicationId: string) => ({ workspaceId: "w", publicationId });
  // The phone's grant, share-web's redemption, and the launch's own authority on the backend.
  const open = async (publicationId: string): Promise<AppBackendAuth> => {
    const { grant } = (await run("appLaunch", { publicationId, authorityRevision: 1 })) as {
      grant: string;
    };
    const redeemed = await phone.redeem(
      new Request("https://relay.test/redeem", {
        method: "POST",
        body: JSON.stringify({ grant, launchHost: `launch-${launches++}.apps.test` }),
      }),
      scope(publicationId),
    );
    const { launchId } = (await redeemed.json()) as { launchId: string };
    const { userId, guard } = await phone.authorizeLaunch(launchId, scope(publicationId));
    return { kind: "named", workspaceId: "w", userId, launch: guard };
  };
  return { phone, run, open, ended };
}
const changed = { code: "conflict" };

it("tells a member which of a workspace app's Collections changed only where they can read, and nothing once one is hidden", async () => {
  const f = await memberFixture();
  const second = await f.collection(id(11), "second");
  f.host.setDataGrant(owner, {
    workspaceId: "w",
    datasetId: id(11),
    grantId: "ana-grant",
    grant: { ...anaGrant(second.revisionSha256), operationIds: [id(7)] },
  });
  const shared = f.app([memberRevision, second]);
  const both = [
    { dataset: "c0", datasetId: id(1), revision: f.host.datasetRevision("w", id(1)) },
    { dataset: "c1", datasetId: id(11), revision: f.host.datasetRevision("w", id(11)) },
  ];
  expect(f.host.appEventRevisions(owner, shared, 1)).toEqual({
    workspaceId: "w",
    actor: "named:w:owner",
    collections: both,
  });
  expect(f.host.appEventRevisions(ana, shared, 1)).toEqual({
    workspaceId: "w",
    actor: "named:w:ana",
    collections: [both[0]],
  });
  expect(() => f.host.appEventRevisions(ana, shared, 2)).toThrow(
    expect.objectContaining({ code: "not_found" }),
  );
  f.rule(null, "second");
  expect(() => f.host.appEventRevisions(ana, shared, 1)).toThrow(
    expect.objectContaining({ code: "not_found" }),
  );
  expect(f.host.appEventRevisions(owner, shared, 1).collections).toEqual(both);
});

it("refuses a phone launch of a Member app once it is withdrawn or taken down, while keeping it running when new sharing turns off", async () => {
  const f = await memberAppFixture();
  const { run, open, ended } = ownerPhone(f);
  const allow = async (publicationId: string) => {
    const { scopeDigest } = (await run("appReview", { publicationId })) as { scopeDigest: string };
    await run("appApprove", { publicationId, authorityRevision: 1, scopeDigest });
  };
  const app = f.publish();
  expect((await run("appReview", { publicationId: app })).revocable).toBe(false);
  await allow(app);
  expect((await run("appReview", { publicationId: app })).revocable).toBe(true);
  const auth = await open(app);
  const read = (key: string) => f.invoke(auth, id(6), {}, app, key);
  expect((await read("allowed")).result).toBe("edit");

  // Turning sharing off stops new Member shares without killing existing Member apps.
  f.share(false);
  expect((await read("sharing-off")).result).toBe("edit");
  f.share(true);

  // Revoke ends the phone's launch and device approval without blocking desktop/browser access.
  expect(await run("appRevoke", { publicationId: app })).toEqual({ revoked: true });
  expect(ended).toHaveLength(1);
  await expect(read("revoked")).rejects.toThrow();
  expect((await f.invoke(owner, id(6), {}, app, "desktop")).result).toBe("edit");

  await allow(app);
  const reopened = await open(app);
  withdrawMemberApp(f.storage, { workspaceId: "w", actorUserId: "owner", publicationId: app });
  await expect(f.invoke(reopened, id(6), {}, app, "withdrawn")).rejects.toThrow();
  await expect(
    run("appLaunch", { publicationId: app, authorityRevision: 1 }),
  ).rejects.toMatchObject({ code: "not_found" });
  // Shared again, the same version is immediately ready on the phone without a duplicate approval.
  expect(f.publish()).toBe(app);
  expect((await run("memberApps", {})).memberApps).toMatchObject([
    { approved: true, consent: "current" },
  ]);
  await expect(f.invoke(reopened, id(6), {}, app, "republished")).rejects.toThrow();
  const last = await open(app);
  disableAppPublication(f.storage, { publicationId: app, reason: "Abuse", nowMs: 30 });
  await expect(f.invoke(last, id(6), {}, app, "taken-down")).rejects.toThrow();
  expect((await run("memberApps", {})).memberApps).toEqual([]);
});

it("lets every member read the sharing switch and only the Owner and Admins change it", async () => {
  const f = await memberAppFixture();
  const app = f.publish();
  const official = f.app([await f.collection(id(12), "team")]);
  const route = createMemberAppRoutes({
    host: f.host,
    storage: f.storage,
    limits,
    shareWebOrigin: "https://share.test",
    authorName: async (userId) => ({ ana: "Ana", owner: "Olive" })[userId] ?? null,
  });
  const call = (action: "apps" | "settings", userId: string, body?: unknown) =>
    route(
      new Request(`https://relay.test/${action}`, {
        ...(body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      }),
      { route: "member-apps", workspaceId: "w", action },
      userId,
    );
  expect(await (await call("settings", "ben")).json()).toEqual({ membersCanShare: true });
  await expect(call("settings", "stranger")).rejects.toMatchObject({ code: "not_found" });
  await expect(call("settings", "stranger", { membersCanShare: false })).rejects.toMatchObject({
    code: "not_found",
  });
  await expect(call("settings", "ben", { membersCanShare: false })).rejects.toMatchObject({
    code: "members_forbidden",
  });
  expect(await (await call("settings", "owner", { membersCanShare: false })).json()).toEqual({
    membersCanShare: false,
  });
  f.share(true);
  expect(await (await call("apps", "ben")).json()).toMatchObject({
    apps: [{ kind: "workspace", publicationId: official, authorName: "Olive" }],
    nextCursor: "m",
  });
  const page = new URL("https://relay.test/apps?cursor=m");
  const listed = await route(
    new Request(page),
    { route: "member-apps", workspaceId: "w", action: "apps" },
    "ben",
  );
  expect(await listed.json()).toMatchObject({
    apps: [
      {
        publicationId: app,
        authorName: "Ana",
        consent: "current",
        url: `https://share.test/s/apps/w/${app}`,
      },
    ],
  });
});
