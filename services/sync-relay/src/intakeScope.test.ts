import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { hashLinkBearer } from "./linkSecurity";
import { createSyncRelayHandler } from "./server";
import { openSyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DEPLOYMENT = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const [TABLE, KEY, NAME, LIST, CREATE, REMOVE] = [2, 3, 4, 5, 6, 7].map(id) as [
  string,
  string,
  string,
  string,
  string,
  string,
];
const limits = { maxFiles: 20, maxMetadataBytes: 65536, maxBundleBytes: 65536 };
const linkKey = "intake-test-key";
const token = "T".repeat(43);
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const digest = (domain: string, value: unknown) => sha(JSON.stringify([domain, value]));

function definitionWith(operations: DatasetDefinition["operations"]): DatasetDefinition {
  return {
    formatVersion: 1,
    datasetId: DEPLOYMENT,
    name: "Sign-ups",
    schemaPath: "app/schema.sql",
    operationsPath: "app/operations.js",
    tables: [
      {
        tableId: TABLE,
        name: "Sign-ups",
        sqlName: "records",
        primaryKey: "id",
        fields: [
          {
            fieldId: KEY,
            name: "Record ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
            generated: "record-id",
          },
          {
            fieldId: NAME,
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: false,
            unique: false,
          },
        ],
      },
    ],
    operations,
  };
}
const op = (
  operationId: string,
  name: string,
  kind: "read" | "create" | "delete" | "edit",
  access: "link" | "owner" | "helper",
  fieldIds: string[],
) => ({
  operationId,
  name,
  label: name,
  tableId: TABLE,
  kind,
  access,
  readOnly: kind === "read",
  fieldIds,
});
const schemaSql = `CREATE TABLE records(id TEXT PRIMARY KEY NOT NULL,name TEXT,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;`;
function revisionOf(definition: DatasetDefinition) {
  const operationSource = generateDatasetOperations(definition);
  return {
    revision: describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource }),
    schemaSql,
    operationSource,
  };
}
const intake = revisionOf(
  definitionWith([
    op(LIST, "records.list", "read", "owner", [KEY, NAME]),
    op(CREATE, "records.create", "create", "link", [NAME]),
    op(REMOVE, "records.delete", "delete", "owner", []),
  ]),
);
const pin = { datasetId: DEPLOYMENT, revisionSha256: intake.revision.revisionSha256 };

async function relay(publications = true) {
  const directory = await mkdtemp(join(tmpdir(), "relay-intake-"));
  const storage = openSyncRelayStorage(join(directory, "relay.sqlite")) as StorageContext;
  let now = 10;
  const host = await storage.createDatasetHost({
    publicEditRelease: undefined,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    nowMs: () => now,
    onShutdownError(error) {
      throw error;
    },
  });
  cleanups.push(async () => {
    await host.close();
    storage.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  });
  const handler = createSyncRelayHandler({
    storage,
    datasetHost: host,
    ...(publications ? { appPublicationLimits: limits } : {}),
    linkKey,
    shareWebOrigin: "https://viewer.test",
    nowMs: () => now,
    resolveActor(request, workspaceId) {
      const credential = request.headers.get("authorization");
      if (credential !== "Bearer owner" && credential !== "Bearer stranger")
        throw new UnauthorizedError();
      return { workspaceId, userId: credential.slice(7) };
    },
  });
  const http = (
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    method = body === undefined ? "GET" : "POST",
  ) =>
    handler(
      new Request(`https://relay/sync/${path}`, {
        method,
        headers: { authorization: "Bearer owner", "content-type": "application/json", ...headers },
        ...(body === undefined
          ? {}
          : { body: body instanceof Uint8Array ? Uint8Array.from(body) : JSON.stringify(body) }),
      }),
    );
  return {
    storage,
    http,
    advance(ms: number) {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}

const register = (r: Awaited<ReturnType<typeof relay>>, body: unknown, who = "owner") =>
  r.http("workspaces", body, { authorization: `Bearer ${who}` });

function candidateFor(capabilities: unknown[], bytes: Uint8Array, extra: object = {}) {
  const candidate = {
    versionId: "main",
    appRoot: "app",
    entryPath: "app/index.ts",
    packageMap: {},
    sourceRevision: "1".repeat(64),
    sourceDigest: "",
    dependencyLockDigest: "",
    bundleDigest: "",
    buildDigest: "",
    compilerIdentity: { recipe: "closed-esbuild", version: "0.28.1", binarySha256: "6".repeat(64) },
    inputs: [{ path: "app/index.ts", sha256: "7".repeat(64), byteLength: 10 }],
    dependencies: ["app/index.ts"],
    files: [
      {
        path: "bundle.js",
        sha256: sha(bytes),
        byteLength: bytes.byteLength,
        contentType: "text/javascript; charset=utf-8",
      },
    ],
    capabilities,
    ...extra,
  };
  candidate.sourceDigest = digest("dohc-app-source-v2", {
    entry: candidate.entryPath,
    files: candidate.inputs,
    packages: [],
  });
  candidate.dependencyLockDigest = digest("dohc-app-dependencies-v1", candidate.inputs);
  candidate.bundleDigest = digest("dohc-app-bundle-v1", candidate.files);
  candidate.buildDigest = digest("dohc-app-build-v1", {
    sourceDigest: candidate.sourceDigest,
    dependencyLockDigest: candidate.dependencyLockDigest,
    compiler: candidate.compilerIdentity,
    bundleDigest: candidate.bundleDigest,
  });
  return candidate;
}

it("registers an intake once, for its owner and its pin, only on a publishing relay", async () => {
  const r = await relay();
  const body = { deploymentId: DEPLOYMENT, intake: pin };
  const created = await register(r, body);
  expect(created.status).toBe(200);
  expect(await created.json()).toEqual({
    ok: true,
    workspaceId: DEPLOYMENT,
    created: true,
    intake: pin,
  });
  // The same owner's retry gets the same answer.
  expect(await (await register(r, body)).json()).toEqual({
    ok: true,
    workspaceId: DEPLOYMENT,
    created: false,
    intake: pin,
  });
  expect((await register(r, body, "stranger")).status).toBe(404);
  // Neither a changed pin nor an ordinary claim takes the workspace over.
  const changed = { deploymentId: DEPLOYMENT, intake: { ...pin, revisionSha256: "a".repeat(64) } };
  expect((await register(r, changed)).status).toBe(409);
  expect((await register(r, { workspaceId: DEPLOYMENT })).status).toBe(409);
  expect(r.storage.workspaces.intake(DEPLOYMENT)).toEqual(pin);
  // Nor does an intake claim convert an ordinary workspace.
  expect((await register(r, { workspaceId: id(40) })).status).toBe(200);
  expect(
    (await register(r, { deploymentId: id(40), intake: { ...pin, datasetId: id(40) } })).status,
  ).toBe(409);
  expect(r.storage.workspaces.intake(id(40))).toBeNull();
  for (const malformed of [
    { deploymentId: DEPLOYMENT, intake: { ...pin, datasetId: id(41) } },
    { deploymentId: DEPLOYMENT, workspaceId: DEPLOYMENT, intake: pin },
    { deploymentId: DEPLOYMENT, intake: { ...pin, extra: true } },
    { deploymentId: "shares", intake: { ...pin, datasetId: "shares" } },
    { deploymentId: DEPLOYMENT, intake: { ...pin, revisionSha256: "A".repeat(64) } },
  ])
    expect((await register(r, malformed)).status).toBe(400);
  // The pin is fixed in storage, and leaves with its workspace.
  expect(() =>
    r.storage.db
      .prepare("UPDATE sync_relay_intake_scopes SET revision_sha256=? WHERE workspace_id=?")
      .run("b".repeat(64), DEPLOYMENT),
  ).toThrow(/immutable/);
  // A relay that can't publish never creates the workspace.
  const old = await relay(false);
  expect((await register(old, body)).status).toBe(404);
  expect(old.storage.workspaces.owner(DEPLOYMENT)).toBeNull();
});

it("hosts one app on one View link, takes records from visitors, and keeps every other route closed", async () => {
  const r = await relay();
  await register(r, { deploymentId: DEPLOYMENT, intake: pin });
  const ws = DEPLOYMENT,
    dataset = `${ws}/datasets/${DEPLOYMENT}`;

  // Only the pinned generated revision activates.
  const widened = revisionOf(
    definitionWith([
      op(LIST, "records.list", "read", "helper", [KEY, NAME]),
      op(CREATE, "records.create", "create", "link", [NAME]),
    ]),
  );
  expect((await r.http(`${dataset}/activate`, widened)).status).toBe(409);
  expect(
    (await r.http(`${dataset}/activate`, intake, { authorization: "Bearer stranger" })).status,
  ).toBe(404);
  expect((await r.http(`${dataset}/activate`, intake)).status).toBe(200);

  // The bundle goes up through the ordinary blob route.
  const bytes = new TextEncoder().encode("document.body.textContent='sign up'");
  expect((await r.http(`${ws}/blobs/${sha(bytes)}`, bytes, {}, "PUT")).status).toBeLessThan(300);

  // One View link to app, and no other.
  expect(
    (await r.http(`${ws}/shares/links`, { paths: ["app"], versionId: null, access: "comment" }))
      .status,
  ).toBe(409);
  expect(
    (await r.http(`${ws}/shares/links`, { paths: ["other"], versionId: null, access: "view" }))
      .status,
  ).toBe(409);
  const linkResponse = await r.http(`${ws}/shares/links`, {
    paths: ["app"],
    versionId: null,
    access: "view",
  });
  expect(linkResponse.status).toBe(200);
  const link = (await linkResponse.json()) as { shareId: string; grantId: string; url: string };
  expect(
    (await r.http(`${ws}/shares/links`, { paths: ["app"], versionId: null, access: "view" }))
      .status,
  ).toBe(409);
  expect((await (await r.http(`${ws}/shares/links`)).json()).links).toHaveLength(1);

  // The app may run only the pinned link create.
  const create = resolveAppDatasetCapability(
    {
      kind: "dataset",
      datasetId: DEPLOYMENT,
      revision: 1,
      revisionSha256: pin.revisionSha256,
      operationIds: [CREATE],
      createFields: [{ operationId: CREATE, fieldIds: [NAME] }],
    },
    intake.revision,
  );
  const owned = resolveAppDatasetCapability(
    {
      kind: "dataset",
      datasetId: DEPLOYMENT,
      revision: 1,
      revisionSha256: pin.revisionSha256,
      operationIds: [CREATE, LIST],
    },
    intake.revision,
  );
  const publish = (candidate: unknown) =>
    r.http(`${ws}/app-publications`, {
      shareId: link.shareId,
      grantId: link.grantId,
      expectedGrantGeneration: 1,
      expectedCurrentPublicationId: null,
      candidate,
    });
  expect((await publish(candidateFor([owned], bytes))).status).toBe(409);
  expect((await publish(candidateFor([create], bytes, { signIn: true }))).status).toBe(409);
  expect(
    (
      await publish(
        candidateFor([create], bytes, {
          appRoot: "app/other",
          entryPath: "app/other/index.ts",
          inputs: [{ path: "app/other/index.ts", sha256: "7".repeat(64), byteLength: 10 }],
          dependencies: ["app/other/index.ts"],
        }),
      )
    ).status,
  ).toBe(409);
  const published = await publish(candidateFor([create], bytes));
  expect(published.status).toBe(200);
  const app = (await published.json()) as { publicationId: string; authorityRevision: number };
  const listed = await (await r.http(`${ws}/app-publications?appRoot=app`)).json();
  expect(listed.publications.map((row: { publicationId: string }) => row.publicationId)).toEqual([
    app.publicationId,
  ]);
  expect(
    (
      await r.http(`${ws}/app-publications/${app.publicationId}/backend/activate`, {
        authorityRevision: app.authorityRevision,
      })
    ).status,
  ).toBe(200);

  // A visitor holding the link's session runs the app's create.
  r.storage.mintLinkSession({
    session: {
      sessionId: "visitor",
      capabilityHash: hashLinkBearer(token, linkKey),
      grantId: link.grantId,
      generation: 1,
      mintedAtMs: r.now,
      expiresAtMs: r.now + 10 * 60_000,
    },
  });
  const visitor = {
    authorization: `LinkCapability ${token}`,
    "x-dohc-link-profile-secret": "P".repeat(43),
  };
  const submit = (key: string) =>
    r.http(
      `link/app-publications/${app.publicationId}/backend/invoke`,
      {
        authorityRevision: app.authorityRevision,
        operation: "records.create",
        input: { values: { [NAME]: key } },
        idempotencyKey: key,
      },
      visitor,
    );
  expect((await submit("Ada")).status).toBe(200);
  // The workspace has no dataset.json; its pin keeps the app open past the missing-file grace.
  r.advance(121_000);
  expect((await submit("Grace")).status).toBe(200);
  // The visitor reaches nothing else the app wasn't given.
  expect(
    (
      await r.http(
        `link/app-publications/${app.publicationId}/backend/invoke`,
        {
          authorityRevision: app.authorityRevision,
          operation: "records.list",
          input: {},
          idempotencyKey: "peek",
        },
        visitor,
      )
    ).status,
  ).toBe(404);
  for (const path of ["link-handoff", "link/collection-writes"])
    expect((await r.http(path, {}, visitor)).status).toBe(404);

  // The owner reads the records; nobody else does.
  const read = (who = "owner") =>
    r.http(
      `${dataset}/invoke`,
      {
        revision: 1,
        revisionSha256: pin.revisionSha256,
        operationId: LIST,
        input: {},
        idempotencyKey: `read-${who}`,
      },
      { authorization: `Bearer ${who}` },
    );
  const records = await read();
  expect(records.status).toBe(200);
  expect(JSON.stringify(await records.json())).toMatch(/Ada[\s\S]*Grace|Grace[\s\S]*Ada/);
  expect((await read("stranger")).status).toBe(404);

  // Every other route answers as if the workspace didn't exist.
  for (const [path, body, method] of [
    [`${ws}/bootstrap`],
    [`${ws}/epoch`],
    [`${ws}/keys`],
    [`${ws}/log`, { originId: "desktop", ops: [] }],
    [`${ws}/shares`, { paths: ["app"], versionId: null, recipients: [] }],
    [`${dataset}/describe`],
    [`${dataset}/grant`, {}],
    [`${dataset}/binding`, { publicationId: app.publicationId, enabled: true }],
    [`${ws}/app-publications/${app.publicationId}/withdraw`, {}],
    [`${ws}/app-publications/${app.publicationId}`],
    [`shares/${link.shareId}/links/${link.grantId}/rotate`, {}],
    [`${ws}/live-host`],
  ] as Array<[string, unknown?, string?]>)
    expect([path, (await r.http(path, body, {}, method)).status]).toEqual([path, 404]);

  // Nothing lists it beside the owner's ordinary workspaces.
  expect(r.storage.listAccountWorkspaces("owner").map((w) => w.workspaceId)).not.toContain(ws);
  expect(r.storage.listPersonalAgents("owner").workspaces.map((w) => w.workspaceId)).not.toContain(
    ws,
  );

  // Ending the link ends the visitor's access.
  const ended = await r.http(`shares/${link.shareId}/revoke`, {
    grantId: link.grantId,
    workspaceId: ws,
    expectedDependentGrantIds: [],
  });
  expect(ended.status).toBe(200);
  expect((await submit("Late")).status).not.toBe(200);
});
