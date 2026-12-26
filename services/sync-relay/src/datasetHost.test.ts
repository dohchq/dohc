import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import {
  DATASET_STORAGE_FULL,
  type AppDatasetBinding,
  type DatasetDefinition,
} from "@dohc/security-contract/dataset";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { fixture as appFixture, limits, owner, pushFile } from "./datasetTestFixture";
import type { AppBackendAuth } from "./appBackendAuthority";
import { type AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { disableAppPublication } from "./storage/publications";
import type { PublicEditRelease } from "@dohc/security-contract";
import {
  createRelayDatasetHost,
  type RelayDatasetHost,
  type RelayDatasetHostOptions,
} from "./datasetHost";
import { response } from "./datasetRoutes";
import {
  ACCOUNT_STORAGE_BYTES_SQL,
  readAccountPlan,
  writeAccountPlan,
} from "./storage/accountPlans";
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
  maxWorkers?: number,
  overrides?: Partial<RelayDatasetHostOptions>,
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
      maxWorkers,
      nowMs: () => now,
      onShutdownError(error) {
        shutdownErrors.push(error);
      },
      ...overrides,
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

it("gives another owner a turn while one owner's Collections, in two workspaces, keep the worker busy", async () => {
  const f = await fixture(undefined, undefined, undefined, 1);
  const people = [
    { workspaceId: "w", userId: "owner" },
    { workspaceId: "w-two", userId: "owner" },
    { workspaceId: "other", userId: "other-owner" },
  ].map((person) => ({ kind: "named" as const, ...person }));
  const read = (auth: (typeof people)[number]) =>
    f.host.invoke(auth, {
      workspaceId: auth.workspaceId,
      datasetId: scope.datasetId,
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      operationId: id(6),
      input: {},
      idempotencyKey: "read",
    });
  for (const auth of people) {
    f.storage.workspaces.claim({
      workspaceId: auth.workspaceId,
      ownerUserId: auth.userId,
      createdAtMs: 1,
    });
    await f.host.activate(auth, {
      workspaceId: auth.workspaceId,
      revision,
      schemaSql,
      operationSource,
      capacityBytes: 1024 * 1024,
    });
  }
  let stopped = false,
    answered = 0;
  const busy = [people[0]!, people[0]!, people[1]!, people[1]!].map(async (auth) => {
    while (!stopped) {
      await read(auth);
      answered++;
    }
  });
  try {
    await vi.waitFor(() => expect(answered).toBeGreaterThan(10), { timeout: 10_000 });
    const started = performance.now();
    expect((await read(people[2]!)).result).toEqual([]);
    // One turn, the request running at its end, and a swap. The waiting limit is 30 seconds.
    expect(performance.now() - started).toBeLessThan(10_000);
  } finally {
    stopped = true;
    await Promise.all(busy);
  }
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

const ceiling = 128 * 1024 * 1024;
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** Creates a Collection as the desktop and the phone do, with no size ceiling of its own. */
const createCollection = (f: Fixture, prepared = { revision, schemaSql, operationSource }) =>
  f.host.activate(owner, { workspaceId: "w", ...prepared });
/** The fixture's Collection again, under its own ID. */
function another(n: number) {
  const renamed: DatasetDefinition = { ...definition, datasetId: id(n), name: `Collection ${n}` };
  return {
    revision: describeDatasetRevision({
      definition: renamed,
      revision: 1,
      schemaSql,
      operationSource,
    }),
    schemaSql,
    operationSource,
  };
}
const usageOf = (f: Fixture, datasetId = scope.datasetId) =>
  Number(
    f.storage.db
      .prepare(
        "SELECT storage_bytes FROM sync_relay_dataset_usage WHERE workspace_id='w' AND dataset_id=?",
      )
      .get(datasetId)?.storage_bytes ?? 0,
  );
const accountBytes = (f: Fixture) =>
  Number(f.storage.db.prepare(ACCOUNT_STORAGE_BYTES_SQL).get("owner")!.n);
/** Leaves `free` bytes under the workspace's limit. */
const leaveFree = (f: Fixture, free: number) =>
  Object.assign(f.storage.options, {
    workspaceQuotaBytes: workspaceUsageBytes(f.storage, "w") + free,
  });
/** What the database holds for a Collection, counted from its rows and each row's fixed overhead. */
function keptBytes(f: Fixture, datasetId = scope.datasetId): number {
  const all = (sql: string) => f.storage.db.prepare(sql).all("w", datasetId);
  const json = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const where = "WHERE workspace_id=? AND dataset_id=?";
  let bytes = 0;
  for (const row of all(
    `SELECT state,(SELECT coalesce(sum(length(bytes)),0)+count(*)*128 FROM dohc_dataset_checkpoint_chunks c
      WHERE c.stage_id=s.stage_id) AS n FROM dohc_dataset_checkpoints s ${where}`,
  )) {
    expect(row.state).toBe(2);
    bytes += Number(row.n) + 512;
  }
  for (const row of all(
    `SELECT cursor_json,previous_json,source,schema_sql,definition_json FROM dohc_dataset_checkpoint_history ${where}`,
  )) {
    const rules = [row.source, row.schema_sql, row.definition_json];
    const cursors = [row.cursor_json, row.previous_json].flatMap((value) =>
      value === null ? [] : [JSON.parse(String(value)) as unknown],
    );
    bytes += json([...cursors, ...rules]) + (cursors.length === 2 ? 1024 : 512);
  }
  for (const row of all(
    `SELECT host_epoch,approved_revision_hash,source,schema_sql,definition_json,checkpoint_revision,checkpoint_digest,
      checkpoint_previous_json FROM dohc_dataset_journals ${where}`,
  )) {
    const cursor = {
      workspaceId: "w",
      datasetId,
      hostEpoch: row.host_epoch,
      approvedRevisionHash: row.approved_revision_hash,
      revision: Number(row.checkpoint_revision),
      digest: row.checkpoint_digest,
    };
    const rules = [row.source, row.schema_sql, row.definition_json];
    bytes +=
      row.checkpoint_previous_json === null
        ? json([cursor, ...rules]) + 512
        : json([cursor, JSON.parse(String(row.checkpoint_previous_json)), ...rules]) + 1024;
  }
  // The Collection's first version has 512 bytes of overhead here, and each later one 256.
  bytes += 256;
  for (const table of ["dohc_dataset_catalog", "dohc_dataset_catalog_history"])
    for (const row of all(`SELECT revision_json,artifacts_json FROM ${table} ${where}`))
      bytes +=
        Buffer.byteLength(String(row.revision_json)) +
        Buffer.byteLength(String(row.artifacts_json)) +
        256;
  for (const row of all(`SELECT cursor_json FROM dohc_dataset_materializations ${where}`))
    bytes += Buffer.byteLength(String(row.cursor_json)) + 512;
  for (const table of [
    "dohc_dataset_events",
    "dohc_dataset_attempts",
    "dohc_dataset_revision_actors",
    "sync_relay_dataset_files",
  ])
    bytes += Number(all(`SELECT coalesce(sum(storage_bytes),0) AS n FROM ${table} ${where}`)[0]!.n);
  return bytes;
}
/** The fixture's Collection with one more text field, and the change that gives it. */
function withNote(from: { definition: DatasetDefinition; source: string; schema: string }) {
  const evolvedSchema = from.schema.replace(/\);$/, ", note TEXT);");
  const source = from.source.replace(
    "INSERT INTO people VALUES(?,?)",
    "INSERT INTO people(id,name) VALUES(?,?)",
  );
  const table = from.definition.tables[0]!;
  const evolved: DatasetDefinition = {
    ...from.definition,
    schemaPath: "registrations/schema-2.sql",
    operationsPath: "registrations/operations-2.js",
    tables: [
      {
        ...table,
        fields: [
          ...table.fields,
          {
            fieldId: id(9),
            name: "Note",
            sqlColumn: "note",
            type: "text",
            required: false,
            unique: false,
          },
        ],
      },
    ],
  };
  return {
    revision: describeDatasetRevision({
      definition: evolved,
      revision: 2,
      schemaSql: evolvedSchema,
      operationSource: source,
    }),
    schemaSql: evolvedSchema,
    operationSource: source,
    migrationSql: "ALTER TABLE people ADD COLUMN note TEXT;",
  };
}
const noteChange = withNote({ definition, source: operationSource, schema: schemaSql });
const previewNote = (f: Fixture) =>
  f.host.prepareMigration(owner, {
    workspaceId: "w",
    ...noteChange,
    expected: f.host.approvedArtifacts(owner, scope).cursor,
  });
async function deleteCollection(f: Fixture, datasetId = scope.datasetId) {
  const target = { workspaceId: "w", datasetId };
  f.host.archiveDataset(owner, target);
  const preview = f.host.deletePreview(owner, target);
  await f.host.deleteDataset(owner, {
    ...target,
    expected: preview.cursor,
    reviewToken: preview.reviewToken,
    acknowledge: true,
  });
}

it("counts a Collection's storage as the bytes the server keeps for it", async () => {
  const f = await fixture(true, receipts);
  const before = workspaceUsageBytes(f.storage, "w");
  const check = () => {
    expect(usageOf(f)).toBe(keptBytes(f));
    expect(workspaceUsageBytes(f.storage, "w")).toBe(before + usageOf(f));
    return usageOf(f);
  };
  await createCollection(f, receipts);
  const created = check();
  expect(created).toBeLessThan(64 * 1024);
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
  const uploaded = check();
  expect(uploaded).toBeGreaterThanOrEqual(created + receiptBytes.byteLength);
  const name = "n".repeat(10_000);
  await f.invoke(owner, id(5), { name, fileId: file.fileId });
  const written = check();
  expect(written).toBeGreaterThan(uploaded + name.length);
  await f.reopen();
  expect(check()).toBe(written);
});

it("counts saved copies and rule changes as the bytes the server keeps for them", async () => {
  const f = await fixture();
  await createCollection(f);
  for (let n = 0; n < 130; n++)
    await f.invoke(owner, id(5), { name: `Person ${n}` }, undefined, `request-${n}`);
  // The server saves a copy of the records after 128 changes, so the next open is quick.
  await vi.waitFor(() => {
    expect(
      f.storage.db.prepare("SELECT count(*) AS n FROM dohc_dataset_materializations").get()!.n,
    ).toBe(1);
    expect(usageOf(f)).toBe(keptBytes(f));
  }, 10_000);
  const before = usageOf(f);
  const preview = await previewNote(f);
  await f.host.approveMigration(owner, {
    ...scope,
    candidateId: preview.candidateId,
    checkpointSha256: preview.checkpointSha256,
  });
  await vi.waitFor(() => expect(usageOf(f)).toBe(keptBytes(f)), 10_000);
  expect(usageOf(f)).toBeLessThan(before + 1024 * 1024);
}, 60_000);

it("holds twenty Collections in the space their records need", async () => {
  const f = await fixture();
  leaveFree(f, 2 * 1024 * 1024);
  for (let n = 101; n <= 120; n++) await createCollection(f, another(n));
  expect(f.host.list(owner, { workspaceId: "w", limit: 100 }).datasets).toHaveLength(20);
}, 60_000);

/** What an earlier release left: each Collection's size ceiling counted as stored, and nothing given back. */
function chargeCeilings(f: Fixture, datasetIds: string[]) {
  f.storage.tx(() => {
    for (const datasetId of datasetIds) {
      f.storage.db
        .prepare(
          "UPDATE sync_relay_dataset_usage SET storage_bytes=storage_bytes+? WHERE dataset_id=?",
        )
        .run(ceiling, datasetId);
      f.storage.db
        .prepare(
          "UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes+? WHERE workspace_id='w'",
        )
        .run(ceiling);
    }
    f.storage.db
      .prepare("DELETE FROM sync_relay_migrations WHERE migration_id='dataset-size-ceilings-v1'")
      .run();
  });
}
const released = (f: Fixture) =>
  f.storage.db
    .prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id='dataset-size-ceilings-v1'")
    .get() !== undefined;

it("gives back the size ceilings earlier releases counted, all together and only once", async () => {
  const f = await fixture();
  const ids = [id(101), id(102), id(103)];
  for (const n of [101, 102, 103]) await createCollection(f, another(n));
  f.host.archiveDataset(owner, { workspaceId: "w", datasetId: id(102) });
  const totals = () => [
    ...ids.map((datasetId) => usageOf(f, datasetId)),
    workspaceUsageBytes(f.storage, "w"),
    accountBytes(f),
  ];
  const right = totals();
  chargeCeilings(f, ids);
  const charged = totals();
  expect(charged[3]).toBe(right[3]! + 3 * ceiling);

  // Stopped after the first Collection: nothing is given back, and the next start does it all.
  f.storage.db.exec(`CREATE TRIGGER stopped BEFORE UPDATE ON sync_relay_dataset_usage
    WHEN NEW.dataset_id='${id(102)}' BEGIN SELECT RAISE(ABORT,'stopped partway'); END`);
  await expect(f.reopen()).rejects.toThrow("stopped partway");
  expect(totals()).toEqual(charged);
  expect(released(f)).toBe(false);
  f.storage.db.exec("DROP TRIGGER stopped");
  await f.reopen();
  expect(totals()).toEqual(right);
  expect(released(f)).toBe(true);
  await f.reopen();
  expect(totals()).toEqual(right);
}, 60_000);

it("gives back no more than was counted, and leaves an unfinished import to its own cleanup", async () => {
  const f = await fixture(true);
  const empty = workspaceUsageBytes(f.storage, "w");
  await createCollection(f);
  await createCollection(f, another(101));
  chargeCeilings(f, [scope.datasetId]);
  const importing = id(102);
  f.storage.tx(() => {
    f.storage.db.prepare("INSERT INTO sync_relay_dataset_usage VALUES('w',?,5000)").run(importing);
    f.storage.db
      .prepare(
        "INSERT INTO dohc_dataset_imports VALUES('unfinished','w',?,'hash','{}',NULL,'staging','token',5000,NULL)",
      )
      .run(importing);
    f.storage.db
      .prepare(
        "UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes+5000 WHERE workspace_id='w'",
      )
      .run();
  });
  const other = usageOf(f, id(101));
  await f.reopen();
  expect(usageOf(f)).toBe(keptBytes(f));
  // This one never had its ceiling counted, so its row stops at zero.
  expect(usageOf(f, id(101))).toBe(0);
  expect(usageOf(f, importing)).toBe(0);
  expect(workspaceUsageBytes(f.storage, "w")).toBe(empty + usageOf(f));
  expect(other).toBeGreaterThan(0);
}, 60_000);

it("counts a Collection that moved here, with its earlier rules, as the bytes the server keeps", async () => {
  const source = await fixture();
  // Rules long enough that counting them twice would show.
  const long = `${schemaSql.replace(/;$/, "")} /* ${"x".repeat(50_000)} */;`;
  const first = describeDatasetRevision({
    definition,
    revision: 1,
    schemaSql: long,
    operationSource,
  });
  await createCollection(source, { revision: first, schemaSql: long, operationSource });
  await source.host.invoke(owner, {
    ...scope,
    revision: 1,
    revisionSha256: first.revisionSha256,
    operationId: id(5),
    input: { name: "Saved" },
    idempotencyKey: "first",
  });
  const preview = await previewNote(source);
  await source.host.approveMigration(owner, {
    ...scope,
    candidateId: preview.candidateId,
    checkpointSha256: preview.checkpointSha256,
  });
  const journal = createDatasetJournal({
    db: source.storage.db,
    transaction: (run) => source.storage.tx(run),
  });
  const sourceCursor = journal.head(scope, () => {}).cursor;
  journal.fence({ expected: sourceCursor, authorize() {} });
  const archive = await source.host.exportRecovery(owner, scope);
  try {
    const saved = (f: typeof source, idempotencyKey = "first") =>
      f.host.savedCreate(owner, { ...scope, tableId: id(2), idempotencyKey }, () => {});
    expect(() => saved(source)).toThrow();
    const f = await fixture();
    const empty = workspaceUsageBytes(f.storage, "w");
    const move = (activate: boolean) =>
      f.host.importRecovery(owner, {
        ...scope,
        transferId: "moved",
        manifestSha256: createHash("sha256")
          .update(
            encodeRecoveryManifest(archive.manifest, {
              maxTotalBytes: f.storage.options.workspaceQuotaBytes,
            }),
          )
          .digest("hex"),
        sourceCursor,
        activate,
        stream: archive.stream(),
      });
    // The ceiling an earlier release counted goes back whether or not the move had finished.
    for (const activate of [false, true]) {
      await move(activate);
      if (activate) {
        expect(saved(f)).toBe(true);
        expect(saved(f, "absent")).toBe(false);
      } else expect(() => saved(f)).toThrow();
      const moved = usageOf(f);
      expect(workspaceUsageBytes(f.storage, "w")).toBe(empty + moved);
      chargeCeilings(f, [scope.datasetId]);
      await f.reopen();
      expect(usageOf(f)).toBe(moved);
      expect(workspaceUsageBytes(f.storage, "w")).toBe(empty + moved);
    }
    // The move's own record stays too, so a retry is recognized.
    expect(saved(f)).toBe(true);
    expect(usageOf(f)).toBeGreaterThanOrEqual(keptBytes(f));
    expect(usageOf(f) - keptBytes(f)).toBeLessThan(5 * 1024);
    await deleteCollection(f);
    expect(workspaceUsageBytes(f.storage, "w")).toBe(empty);
  } finally {
    await archive.dispose();
  }
}, 60_000);

it("leaves correct totals when a Collection is deleted before or after its ceiling is given back", async () => {
  const f = await fixture();
  const empty = workspaceUsageBytes(f.storage, "w");
  await createCollection(f);
  await createCollection(f, another(101));
  chargeCeilings(f, [scope.datasetId, id(101)]);
  await deleteCollection(f);
  expect(workspaceUsageBytes(f.storage, "w")).toBe(empty + usageOf(f, id(101)));
  await f.reopen();
  expect(usageOf(f, id(101))).toBe(keptBytes(f, id(101)));
  expect(workspaceUsageBytes(f.storage, "w")).toBe(empty + usageOf(f, id(101)));
  await deleteCollection(f, id(101));
  expect(workspaceUsageBytes(f.storage, "w")).toBe(empty);
  expect(accountBytes(f)).toBe(empty);
}, 60_000);

it("keeps every saved record when a full workspace refuses a change, and takes the change once there is room", async () => {
  const f = await fixture();
  await createCollection(f);
  await f.invoke(owner, id(5), { name: "Saved" }, undefined, "first");
  const kept = usageOf(f);
  leaveFree(f, 100);
  const limit = f.storage.options.workspaceQuotaBytes;
  const refused = f.invoke(owner, id(5), { name: "Waiting" }, undefined, "second");
  await expect(refused).rejects.toMatchObject({
    code: "quota_exceeded",
    message: expect.stringContaining(String(limit)),
  });
  const names = async () =>
    ((await f.invoke(owner, id(6))).result as { name: string }[]).map((row) => row.name).sort();
  expect(await names()).toEqual(["Saved"]);
  expect(usageOf(f)).toBe(kept);
  leaveFree(f, 1024 * 1024);
  await f.invoke(owner, id(5), { name: "Waiting" }, undefined, "second");
  await f.invoke(owner, id(5), { name: "Waiting" }, undefined, "second");
  expect(await names()).toEqual(["Saved", "Waiting"]);
  expect(usageOf(f)).toBe(keptBytes(f));
});

it("holds room for two full copies while a field change waits for approval, and refuses it without that room", async () => {
  const f = await fixture();
  await createCollection(f);
  await f.invoke(owner, id(5), { name: "Saved" }, undefined, "first");
  const kept = usageOf(f);
  leaveFree(f, 2 * ceiling);
  await expect(previewNote(f)).rejects.toMatchObject({ code: "quota_exceeded" });
  // A refused change leaves nothing behind, and the Collection still takes records.
  expect(usageOf(f)).toBe(kept);
  await f.invoke(owner, id(5), { name: "Still saves" }, undefined, "second");
  leaveFree(f, 2 * ceiling + 1024 * 1024);
  const discarded = await previewNote(f);
  expect(usageOf(f)).toBeGreaterThan(2 * ceiling);
  await f.host.discardMigration(owner, { ...scope, candidateId: discarded.candidateId });
  expect(usageOf(f)).toBe(keptBytes(f));
  const preview = await previewNote(f);
  await f.host.approveMigration(owner, {
    ...scope,
    candidateId: preview.candidateId,
    checkpointSha256: preview.checkpointSha256,
  });
  await vi.waitFor(() => expect(usageOf(f)).toBe(keptBytes(f)), 10_000);
}, 60_000);

/** Leaves `free` bytes under the owner's storage limit. */
const leaveAccountFree = (f: Fixture, free: number) =>
  writeAccountPlan(f.storage, "owner", {
    planName: "Small",
    storageQuotaBytes: accountBytes(f) + free,
    maxWorkspaces: null,
    maxPublications: null,
    updatedAtMs: (readAccountPlan(f.storage, "owner")?.updatedAtMs ?? 0) + 1,
  });

/** A Collection with three changes no copy holds yet, in an account with no storage left. */
async function fullAccount(overrides?: Partial<RelayDatasetHostOptions>) {
  // Every replayed change with more left to replay needs a saved copy.
  const f = await fixture(true, undefined, undefined, undefined, {
    replayCacheMs: 0,
    freeBytes: () => Infinity,
    ...overrides,
  });
  await f.activate();
  for (const name of ["Ana", "Ben", "Cy"])
    await f.invoke(owner, id(5), { name }, undefined, `add-${name}`);
  await f.host.close();
  leaveAccountFree(f, 0);
  return f;
}

const isWorkers = (directory: string) => basename(directory).startsWith("relay-dataset-test-");

it("opens a Collection whose changes need a saved copy when its account has no storage left", async () => {
  const f = await fullAccount();
  const full = accountBytes(f);
  for (let turn = 0; turn < 2; turn++) {
    await f.reopen();
    const read = await f.invoke(owner, id(6), {}, undefined, `read-${turn}`);
    expect(read.result).toHaveLength(3);
    // The Collection's first copy and one newer one, however often it opens.
    expect(f.storage.db.prepare("SELECT 1 FROM dohc_dataset_checkpoints").all()).toHaveLength(2);
    expect(usageOf(f)).toBe(keptBytes(f));
  }
  expect(accountBytes(f)).toBeGreaterThan(full);
  await expect(f.invoke(owner, id(5), { name: "One more" }, undefined, "more")).rejects.toThrow(
    "This workspace has reached its storage limit.",
  );
});

it("gets an account back under its limit when a Collection is permanently deleted, not a file", async () => {
  const f = await fullAccount();
  const note = { path: "note.md", text: "A note. ".repeat(1024) };
  leaveAccountFree(f, 64 * 1024);
  pushFile(f.storage, "note", null, note);
  leaveAccountFree(f, 0);
  const limit = accountBytes(f);
  await f.reopen();
  await f.invoke(owner, id(6), {}, undefined, "read");
  const over = accountBytes(f);
  expect(over).toBeGreaterThan(limit);

  // Sync history keeps a deleted file's contents.
  pushFile(f.storage, "note", note, null);
  await f.storage.collectUnreferencedBlobs("w", { nowMs: Date.now() });
  expect(accountBytes(f)).toBeGreaterThanOrEqual(over);

  // The workspace has no room left either.
  leaveFree(f, 0);
  f.host.archiveDataset(owner, scope);
  const archived = accountBytes(f);
  f.host.restoreDataset(owner, scope);
  f.host.archiveDataset(owner, scope);
  expect(accountBytes(f)).toBe(archived);
  const preview = f.host.deletePreview(owner, scope);
  await f.host.deleteDataset(owner, {
    ...scope,
    expected: preview.cursor,
    reviewToken: preview.reviewToken,
    acknowledge: true,
  });
  expect(accountBytes(f)).toBeLessThan(limit);
  pushFile(f.storage, "later", null, { path: "later.md", text: "Room again." });
});

it.each([
  {
    refused: "the workspace is close to its limit",
    prepare: (f: Fixture) => leaveFree(f, 6 * 1024 * 1024),
    words:
      "There isn't enough storage to open this Collection. Its owner can permanently delete a Collection they don't need, or ask whoever runs the server for more room.",
    logged: "quota",
  },
  {
    refused: "the disk that holds the database is nearly full",
    freeBytes: (directory: string) => (isWorkers(directory) ? Infinity : 1024 ** 3),
    words:
      "This Collection can't open because this server is out of room. Whoever runs it needs to free up space.",
    logged: `has ${1024 ** 3} bytes free`,
  },
  {
    refused: "the disk that holds the workers' files is nearly full",
    freeBytes: (directory: string) => (isWorkers(directory) ? 1024 ** 3 : Infinity),
    words:
      "This Collection can't open because this server is out of room. Whoever runs it needs to free up space.",
    logged: `has ${1024 ** 3} bytes free`,
  },
  {
    refused: "the server can't read its free room",
    freeBytes() {
      throw new Error("statfs failed for a private path");
    },
    words:
      "This Collection can't open because this server could not check how much room it has. Whoever runs it can see why in its log.",
    logged: "statfs failed for a private path",
  },
])("says why a Collection in a full account can't open when $refused", async (row) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  cleanups.push(async () => warn.mockRestore());
  const f = await fullAccount(row.freeBytes && { freeBytes: row.freeBytes });
  row.prepare?.(f);
  const used = usageOf(f);
  await f.reopen();
  await expect(f.invoke(owner, id(6), {}, undefined, "first")).rejects.toMatchObject({
    code: "replay_not_saved",
    message: `${row.words} Try again later.`,
    storageFull: row.words,
  });
  // Whoever runs the server finds the cause in its log. People don't get it.
  expect(warn).toHaveBeenCalledWith(
    "dataset_materialization_deferred",
    scope,
    expect.stringContaining(row.logged),
  );
  await expect(f.invoke(owner, id(6), {}, undefined, "second")).rejects.toMatchObject({
    code: "dataset_reopen_wait",
    message: `${row.words} Try again in 5 seconds.`,
    storageFull: row.words,
  });
  const answer = await response(() => f.invoke(owner, id(6), {}, undefined, "third"));
  expect([answer.status, answer.headers.get("retry-after")]).toEqual([503, "5"]);
  expect(await answer.json()).toEqual({ code: DATASET_STORAGE_FULL, message: row.words });
  expect(usageOf(f)).toBe(used);
  expect(usageOf(f)).toBe(keptBytes(f));
});
