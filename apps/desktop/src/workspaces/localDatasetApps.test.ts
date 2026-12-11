import type { LocalAppExternal } from "./localAppExternal";
import { createHash } from "node:crypto";
import { openedLocalState } from "../testing/preparedLocalState";
import { StatementSync } from "node:sqlite";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { verifyAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { checkStagingRules } from "../../../../packages/app-backend-runtime/src/dataset-staging.test-helper";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import type { JournalDb } from "@dohc/app-backend-runtime/journal";
import {
  createLocalDatasetHost,
  type LocalDatasetAgent,
  type LocalDatasetHost,
} from "./localDatasetHost";
import { generateDatasetSources } from "./datasetGenerator";
import { generateDatasetFormSources } from "./datasetFormGenerator";
import { prepareLocalAppPublication } from "./ownerAppPublication";
import { compileClosedApp } from "./closedAppCompiler";
import { createLocalAppLaunchHost, type LocalAppLaunchHost } from "./localAppLaunch";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { unguardedCollections } from "../testing/collectionsHolder";
import { recordNewCollectionsHolder, type CollectionsHolderCheck } from "./collectionsHolder";
import { createServerCollectionsTransport } from "./serverDatasetApps";

// Counts each check of an app's approved Collection access, and changes nothing else.
vi.mock("@dohc/security-contract/dataset-authorization", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@dohc/security-contract/dataset-authorization")>();
  return { ...actual, verifyAppDatasetCapability: vi.fn(actual.verifyAppDatasetCapability) };
});

const compileFixture = createDatasetFixtureCompiler();

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Registrations",
  schemaPath: "data/schema.sql",
  operationsPath: "data/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Responses",
      sqlName: "responses",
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
          fieldId: id(5),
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
      operationId: id(6),
      name: "submit",
      label: "Submit",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4), id(5)],
    },
    {
      operationId: id(7),
      name: "list",
      label: "List",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4), id(5)],
    },
    {
      operationId: id(8),
      name: "fileRead",
      label: "Read receipt",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(5)],
    },
  ],
};
// `add` keeps who added a record, and `mine` reads only the caller's own.
const ownedDefinition: DatasetDefinition = {
  ...definition,
  tables: [
    {
      ...definition.tables[0]!,
      fields: [
        ...definition.tables[0]!.fields,
        {
          fieldId: id(9),
          name: "Added by",
          sqlColumn: "added_by",
          type: "text",
          required: false,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    ...definition.operations,
    {
      operationId: id(11),
      name: "add",
      label: "Add",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4)],
      rowStamp: { fieldId: id(9), value: "caller.id" },
    },
    {
      operationId: id(10),
      name: "mine",
      label: "Mine",
      tableId: id(2),
      kind: "read",
      access: "link",
      readOnly: true,
      fieldIds: [id(4)],
      rowFilter: { fieldId: id(9), equals: "caller.id" },
    },
  ],
};
const roots: string[] = [],
  hosts: LocalDatasetHost[] = [],
  launchers: LocalAppLaunchHost[] = [];
afterEach(async () => {
  for (const launcher of launchers.splice(0)) await launcher.close();
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const sourceAdapter = (files: Map<string, string>) => sourceCaptureAdapter(files);
async function fixture(
  agentRun?: () => LocalDatasetAgent | null,
  holder: CollectionsHolderCheck = unguardedCollections,
  {
    customRead = true,
    schema = "",
    external,
    firstTable,
    datasetPath,
    collectionsServer,
    resources,
    owned,
  }: {
    customRead?: boolean;
    owned?: boolean;
    schema?: string;
    external?: LocalAppExternal;
    firstTable?: DatasetDefinition["tables"][number];
  } & Pick<
    Parameters<typeof createLocalDatasetHost>[0],
    "datasetPath" | "collectionsServer" | "resources"
  > = {},
) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-dataset-app-"));
  roots.push(workspaceRoot);
  // Workers and exports live in .dohc/local, which an engine open prepares.
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  if (holder.required()) await recordNewCollectionsHolder(workspaceRoot, "w", holder.here());
  const host = await createLocalDatasetHost({
    holder,
    localPersonId: () => "person-local",
    workspaceId: "w",
    workspaceRoot,
    capacityBytes: 1024 * 1024,
    compile: compileFixture,
    ...(agentRun ? { agentRun } : {}),
    ...(external ? { external } : {}),
    ...(datasetPath ? { datasetPath } : {}),
    ...(collectionsServer ? { collectionsServer } : {}),
    ...(resources ? { resources } : {}),
  });
  hosts.push(host);
  const base = owned ? ownedDefinition : definition;
  const generated = generateDatasetSources(
    firstTable ? { ...base, tables: [firstTable, ...base.tables] } : base,
  );
  const files = new Map(Object.entries(generated.files));
  if (customRead)
    files.set(
      definition.operationsPath,
      files.get(definition.operationsPath) +
        `\nglobalThis.operations.fileRead=(ctx,input)=>{
    if(input.echo)return {echo:input.fileId};
    if(input.extra)return {fileId:input.fileId,extra:true};
    if(input.guess)return {fileId:input.fileId};
    return {fileId:ctx.db.query('SELECT receipt FROM responses WHERE receipt=?',[input.fileId])[0]?.receipt||null};
  };`,
    );
  files.set(definition.schemaPath, files.get(definition.schemaPath) + schema);
  const adapter = sourceAdapter(files);
  const prepared = await host.prepare({ descriptorPath: "data/dataset.json", adapter });
  const revision = await host.approve({
    preparationId: prepared.preparationId,
    revisionSha256: prepared.revision.revisionSha256,
  });
  async function prepareApp(
    appRoot: string,
    operationIds = [id(6)],
    fieldIds = [id(4), id(5)],
    versionId = "main",
  ) {
    const generated = generateDatasetFormSources({
      datasetPath: "data/dataset.json",
      approvedRevision: revision,
      tableId: id(2),
      createOperationId: id(6),
      appRoot,
      fieldIds,
    });
    for (const [path, source] of Object.entries(generated.files))
      files.set(`${appRoot}/${path}`, source);
    const manifest = JSON.parse(files.get(`${appRoot}/app.publish.json`)!);
    manifest.dataset.operationIds = operationIds;
    if (!operationIds.includes(id(6))) delete manifest.dataset.createFields;
    files.set(`${appRoot}/app.publish.json`, JSON.stringify(manifest));
    return prepareLocalAppPublication(
      { workspaceId: "w", appRoot, versionId },
      {
        deferredWrites: [],
        adapter,
        compile: compileClosedApp,
        signal: new AbortController().signal,
        assertCurrent() {},
        async resolveDatasetRevision(binding) {
          return host.approvedArtifacts(binding.datasetId).revision;
        },
      },
    );
  }
  const app = await prepareApp("app");
  const published = await host.apps.activate(app, new AbortController().signal);
  const invocation = (name = "Alex", key = "submit-one") => ({
    authorityRevision: published.authorityRevision,
    operation: "submit",
    idempotencyKey: key,
    input: { values: { [id(4)]: name } },
  });
  return { host, workspaceRoot, revision, files, prepareApp, app, published, invocation };
}

describe("local approved dataset apps", () => {
  it("opens only a table used by the app's approved operations, and refuses after sync starts", async () => {
    const firstTable = {
      tableId: id(20),
      name: "Private notes",
      sqlName: "private_notes",
      primaryKey: "id",
      fields: [
        {
          fieldId: id(21),
          name: "ID",
          sqlColumn: "id",
          type: "text",
          required: true,
          unique: true,
        },
      ],
    } satisfies DatasetDefinition["tables"][number];
    const datasetPath = vi.fn(async () => "data/dataset.json");
    const relay = vi.fn();
    const server = createServerCollectionsTransport("w", relay);
    let synced = false;
    const f = await fixture(undefined, undefined, {
      firstTable,
      datasetPath,
      collectionsServer: () => (synced ? server : null),
    });
    expect(f.revision.definition.tables.map((table) => table.tableId)).toEqual([id(20), id(2)]);
    const show = vi.fn(() => true);
    const life = new AbortController();
    const launcher = await createLocalAppLaunchHost({
      backend: f.host.apps,
      lifetime: life.signal,
    });
    launchers.push(launcher);
    const open = async (table: string, dataset?: string) => {
      const session = await launcher.launchSession(f.published.publicationId, life.signal, {
        keepAlive: true,
        beginOpenCollection: () => show,
      });
      try {
        const url = new URL(session.url);
        const post = (path: string, body: unknown, extra?: Record<string, string>) =>
          fetch(url.origin + path, {
            method: "POST",
            headers: { origin: url.origin, "content-type": "application/json", ...extra },
            body: JSON.stringify(body),
          });
        const handoff = await post("/session", { handoff: url.hash.slice(1) });
        const { proof } = await handoff.json();
        const response = await post(
          "/host",
          { op: "host.openCollection", table, history: true, ...(dataset && { dataset }) },
          {
            "x-dohc-app-proof": proof,
            "x-dohc-app-activated": "1",
          },
        );
        expect(response.status).toBe(200);
        return await response.json();
      } finally {
        await session.stop();
      }
    };
    expect(await open(id(20))).toBe(false);
    expect(await open(id(2), "elsewhere")).toBe(false);
    expect(datasetPath).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    expect(await open(id(2))).toBe(true);
    expect(show).toHaveBeenCalledExactlyOnceWith({
      datasetPath: "data/dataset.json",
      datasetId: id(1),
      tableId: id(2),
      history: true,
    });
    synced = true;
    expect(await open(id(2))).toBe(false);
    expect(datasetPath).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledTimes(1);
    expect(relay).not.toHaveBeenCalled();

    synced = false;
    const lookup = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    datasetPath.mockImplementationOnce(() => {
      started.resolve();
      return lookup.promise;
    });
    const inFlight = open(id(2));
    await Promise.race([
      started.promise,
      inFlight.then(() => {
        throw Error("Path lookup did not start");
      }),
    ]);
    await f.host.apps.withdraw(f.published.publicationId, f.published.authorityRevision);
    lookup.resolve("data/dataset.json");
    expect(await inFlight).toBe(false);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("refuses a running app's next write once another computer keeps the Collections, with nothing else asked first", async () => {
    const f = await fixture(undefined, {
      here: () => ({ installId: "install-here", label: "Studio" }),
      required: () => true,
    });
    expect(
      await f.host.apps.request(f.published.publicationId, "invoke", f.invocation()),
    ).toMatchObject({ replayed: false });
    await writeFile(
      join(f.workspaceRoot, ".dohc", "collections.json"),
      JSON.stringify({
        version: 1,
        workspaceId: "w",
        installId: "install-laptop",
        label: "Laptop",
        storeId: null,
      }),
    );
    await expect(
      f.host.apps.request(f.published.publicationId, "invoke", f.invocation("Blake", "submit-two")),
    ).rejects.toThrow("These Collections are on Laptop.");
    await expect(
      f.host.apps.request(f.published.publicationId, "invoke", f.invocation()),
    ).rejects.toThrow("These Collections are on Laptop.");
  });

  it("keeps one exact pending form submission across tabs and restart within its app authority", async () => {
    const f = await fixture(),
      invocation = f.invocation();
    const other = await f.host.apps.activate(
      await f.prepareApp("other"),
      new AbortController().signal,
    );
    const envelope = {
      authorityRevision: invocation.authorityRevision,
      operation: invocation.operation,
    };
    const first = (await f.host.apps.request(f.published.publicationId, "attempt", {
      ...envelope,
      action: "save",
      idempotencyKey: invocation.idempotencyKey,
      input: invocation.input,
    })) as { attempt: { token: string; input: unknown } };
    expect(first.attempt.input).toEqual(invocation.input);
    expect(
      await f.host.apps.request(f.published.publicationId, "attempt", {
        ...envelope,
        action: "save",
        idempotencyKey: "second-tab",
        input: { values: { [id(4)]: "Other" } },
      }),
    ).toEqual(first);
    await expect(
      f.host.apps.request(f.published.publicationId, "attempt", {
        ...envelope,
        action: "clear",
        token: "A".repeat(43),
      }),
    ).rejects.toThrow(/Another submission/);
    await expect(
      f.host.apps.activate(await f.prepareApp("replacement"), new AbortController().signal),
    ).rejects.toThrow(/response is pending/);
    expect(
      await f.host.apps.request(other.publicationId, "attempt", {
        authorityRevision: other.authorityRevision,
        operation: "submit",
        action: "get",
      }),
    ).toEqual({ attempt: null });
    await f.host.close();
    const restarted = await createLocalDatasetHost({
      holder: unguardedCollections,
      localPersonId: () => "person-local",
      workspaceId: "w",
      workspaceRoot: f.workspaceRoot,
    });
    hosts.push(restarted);
    expect(
      await restarted.apps.request(f.published.publicationId, "attempt", {
        ...envelope,
        action: "get",
      }),
    ).toEqual(first);
    expect(
      await restarted.apps.request(f.published.publicationId, "attempt", {
        ...envelope,
        action: "clear",
        token: first.attempt.token,
      }),
    ).toEqual({ attempt: null });
    await expect(
      restarted.apps.request(f.published.publicationId, "attempt", {
        ...envelope,
        operation: "list",
        action: "get",
      }),
    ).rejects.toThrow(/not approved/);
    await restarted.apps.withdraw(f.published.publicationId, f.published.authorityRevision);
    await expect(
      restarted.apps.request(f.published.publicationId, "attempt", { ...envelope, action: "get" }),
    ).rejects.toThrow(/approval changed/);
  });

  it("rejects altered capabilities and bundle bytes before replacing a working app", async () => {
    const f = await fixture();
    const forged = structuredClone(f.app);
    const cap = forged.candidate.capabilities[0];
    if (cap?.kind !== "dataset") throw Error();
    cap.operations[0]!.readOnly = true;
    await expect(f.host.apps.activate(forged, new AbortController().signal)).rejects.toThrow();
    const broken = structuredClone(f.app);
    broken.files[0]!.bytes[0] ^= 1;
    await expect(f.host.apps.activate(broken, new AbortController().signal)).rejects.toThrow(
      /bundle files changed/,
    );
    expect(f.host.apps.browserPublication(f.published.publicationId).authorityRevision).toBe(
      f.published.authorityRevision,
    );
  });

  it("does not let another app attach a staged upload even when it knows its ID", async () => {
    const f = await fixture();
    const upload = {
      authorityRevision: f.published.authorityRevision,
      idempotencyKey: "same-key",
      name: "receipt.pdf",
      contentType: "application/pdf",
      byteLength: 5,
      bytes: Buffer.from("%PDF-"),
    };
    const first = (await f.host.apps.request(f.published.publicationId, "upload", upload)) as {
      file: { fileId: string };
    };
    const other = await f.host.apps.activate(
      await f.prepareApp("other"),
      new AbortController().signal,
    );
    const own = (await f.host.apps.request(other.publicationId, "upload", {
      ...upload,
      authorityRevision: other.authorityRevision,
    })) as { file: { fileId: string } };
    expect(own.file.fileId).not.toBe(first.file.fileId);
    const input = f.invocation();
    input.authorityRevision = other.authorityRevision;
    input.input.values[id(5)] = first.file.fileId;
    await expect(f.host.apps.request(other.publicationId, "invoke", input)).rejects.toThrow();
    const attach = f.invocation("First app", "attach-first");
    attach.input.values[id(5)] = first.file.fileId;
    await f.host.apps.request(f.published.publicationId, "invoke", attach);
    await expect(
      f.host.apps.request(other.publicationId, "invoke", {
        ...input,
        idempotencyKey: "steal-attached",
      }),
    ).rejects.toThrow();
    const native = { datasetId: id(1), revision: 1, revisionSha256: f.revision.revisionSha256 };
    const ownerUpload = await f.host.upload({
      ...native,
      idempotencyKey: "owner-file",
      name: "receipt.pdf",
      contentType: "application/pdf",
      bytes: Buffer.from("%PDF-"),
    });
    await f.host.action({
      ...native,
      operationId: id(6),
      idempotencyKey: "owner-attach",
      input: { values: { [id(4)]: "Owner", [id(5)]: ownerUpload.file.fileId } },
    });
    input.input.values[id(5)] = ownerUpload.file.fileId;
    await expect(
      f.host.apps.request(other.publicationId, "invoke", {
        ...input,
        idempotencyKey: "steal-owner-attached",
      }),
    ).rejects.toThrow();
    expect(
      await f.host.action({
        ...native,
        operationId: id(6),
        idempotencyKey: "owner-reuse-app",
        input: { values: { [id(4)]: "Owner reuse", [id(5)]: first.file.fileId } },
      }),
    ).toMatchObject({ replayed: false });
    // Every upload held the same bytes, so the workspace stores them once, named by their hash,
    // until the Collection's delete commits.
    const stored = async () =>
      (
        await readdir(join(f.workspaceRoot, ".dohc/local/datasets/blobs"), { recursive: true })
      ).filter((name) => name.split(/[\\/]/).length === 3);
    expect(await stored()).toEqual([
      expect.stringMatching(createHash("sha256").update("%PDF-").digest("hex")),
    ]);
    await f.host.archive({ datasetId: id(1) });
    const preview = await f.host.deletePreview({ datasetId: id(1) });
    await f.host.deleteDataset({
      datasetId: id(1),
      expected: preview.cursor,
      reviewToken: preview.reviewToken,
      acknowledge: true,
    });
    await vi.waitFor(async () => expect(await stored()).toEqual([]));
  });

  it("keeps the relay's staging rules for an app and the owner", async () => {
    let db: JournalDb | undefined;
    const f = await fixture(undefined, undefined, {
      resources(storage) {
        db = storage.db;
        return {};
      },
    });
    const { publicationId, authorityRevision } = f.published;
    const files = [Buffer.from("%PDF-"), Buffer.from("%PDF-1")];
    const meta = { name: "receipt.pdf", contentType: "application/pdf" };
    const now = vi.spyOn(Date, "now");
    try {
      await checkStagingRules(
        {
          upload: (participant, idempotencyKey, file) =>
            (participant === 0
              ? f.host.apps.request(publicationId, "upload", {
                  ...meta,
                  authorityRevision,
                  idempotencyKey,
                  byteLength: files[file]!.byteLength,
                  bytes: files[file],
                })
              : f.host.upload({
                  ...meta,
                  datasetId: id(1),
                  revision: 1,
                  revisionSha256: f.revision.revisionSha256,
                  idempotencyKey,
                  bytes: files[file]!,
                })) as Promise<{ replayed: boolean }>,
          expire: () => void now.mockReturnValue(Date.now() + 86_400_001),
          crowd(count) {
            db!
              .prepare(
                `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
                INSERT INTO local_dataset_files SELECT workspace_id,dataset_id,'!'||i,json_array(workspace_id,dataset_id,'!other','c-'||i),metadata,0,0,NULL,1
                FROM (SELECT * FROM local_dataset_files WHERE attached_revision IS NULL LIMIT 1),n`,
              )
              .run(count);
            db!.prepare("UPDATE local_dataset_budget SET bytes=bytes+?").run(count);
            db!.prepare("UPDATE local_dataset_usage SET bytes=bytes+?").run(count);
          },
        },
        { pending: /Attach or wait for existing uploads/, retryKey: /retry key was already used/ },
      );
    } finally {
      now.mockRestore();
    }
  });
});

describe("an app the owner runs as a share link's visitor", () => {
  it("reaches only what a link's visitor reaches, and each visitor only their own records", async () => {
    const f = await fixture(undefined, undefined, { owned: true, customRead: false });
    const app = await f.host.apps.activate(
      await f.prepareApp("visitors", [id(6), id(7), id(10), id(11)], [id(4)]),
      new AbortController().signal,
    );
    const a = { user: { appUserId: "preview-a", email: "visitor-a@example.com" } },
      b = { user: { appUserId: "preview-b", email: "visitor-b@example.com" } },
      signedOut = { user: null };
    const call = (
      visitor: { user: { appUserId: string; email: string } | null } | undefined,
      operation: string,
      input: unknown,
      key = operation,
    ) =>
      f.host.apps.request(
        app.publicationId,
        operation === "add" ? "invoke" : "query",
        { authorityRevision: app.authorityRevision, operation, idempotencyKey: key, input },
        undefined,
        false,
        visitor,
      );
    const add = (visitor: typeof a | typeof signedOut | undefined, name: string) =>
      call(visitor, "add", { values: { [id(4)]: name } }, `add-${name}`);
    const names = async (visitor: typeof a | undefined, operation: string) =>
      (
        (await call(visitor, operation, { limit: 10 })) as {
          result: { rows: Array<{ values: Record<string, unknown> }> };
        }
      ).result.rows.map((row) => row.values[id(4)]);

    await add(a, "Ann");
    await add(b, "Bo");
    await expect(add(signedOut, "Nobody")).rejects.toThrow("Sign in to use this.");
    expect(await names(a, "mine")).toEqual(["Ann"]);
    expect(await names(b, "mine")).toEqual(["Bo"]);
    // The owner's own read stays the owner's, and the owner, who reaches every record, sees what each visitor added.
    await expect(names(a, "list")).rejects.toThrow(/not approved|access/);
    expect((await names(undefined, "list")).sort()).toEqual(["Ann", "Bo"]);
  });

  it("tells the app who signed in, and its sign-out asks the tab to open signed out", async () => {
    const f = await fixture(undefined, undefined, { owned: true, customRead: false });
    const app = await f.host.apps.activate(
      await f.prepareApp("visitors", [id(10), id(11)], [id(4)]),
      new AbortController().signal,
    );
    const life = new AbortController();
    const launcher = await createLocalAppLaunchHost({
      backend: f.host.apps,
      lifetime: life.signal,
    });
    launchers.push(launcher);
    const switchTo = vi.fn(() => true);
    const user = { appUserId: "preview-a", email: "visitor-a@example.com" };
    const session = await launcher.launchSession(app.publicationId, life.signal, {
      keepAlive: true,
      visitor: { user, switchTo },
    });
    const url = new URL(session.url);
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(url.origin + path, {
        method: "POST",
        headers: { origin: url.origin, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const { proof } = (await (await post("/session", { handoff: url.hash.slice(1) })).json()) as {
      proof: string;
    };
    const host = async (op: string, activated = "1") =>
      (
        await post(
          "/host",
          { op: `host.${op}` },
          { "x-dohc-app-proof": proof, "x-dohc-app-activated": activated },
        )
      ).json();
    const backend = async (operation: string, input: unknown, readOnly?: true) =>
      post(
        "/backend",
        {
          id: operation,
          op: "backend.invoke",
          operation,
          idempotencyKey: operation,
          input,
          ...(readOnly && { readOnly }),
        },
        { "x-dohc-app-proof": proof },
      ).then((response) => response.json());

    expect(await host("appUser")).toEqual({ user });
    await backend("add", { values: { [id(4)]: "Ann" } });
    await f.host.apps.request(
      app.publicationId,
      "invoke",
      {
        authorityRevision: app.authorityRevision,
        operation: "add",
        idempotencyKey: "bo",
        input: { values: { [id(4)]: "Bo" } },
      },
      undefined,
      false,
      { user: { appUserId: "preview-b", email: "visitor-b@example.com" } },
    );
    expect(await backend("mine", { limit: 10 }, true)).toMatchObject({
      result: { rows: [{ values: { [id(4)]: "Ann" } }] },
    });
    // Signing out takes a press in the app.
    expect(await host("signOut", "0")).toBe(false);
    expect(switchTo).not.toHaveBeenCalled();
    expect(await host("signOut")).toBe(true);
    expect(switchTo).toHaveBeenCalledExactlyOnceWith(false);
    await session.stop();
  });
});

describe("local app write attribution", () => {
  const watcher = "collection:registrations#tally";
  async function attributed() {
    let run: LocalDatasetAgent | null = null;
    const f = await fixture(() => run);
    f.host.automations.subscribe(id(1), {
      automationId: watcher,
      tableId: id(2),
      kinds: ["added"],
      fieldIds: null,
      definitionHash: hash(watcher),
    });
    const invoke = (key: string, activated?: boolean) =>
      f.host.apps.request(
        f.published.publicationId,
        "invoke",
        f.invocation(key, key),
        undefined,
        activated,
      );
    return {
      ...f,
      invoke,
      setRun(value: LocalDatasetAgent | null) {
        run = value;
      },
    };
  }

  it("grants an app nothing through a run and takes no actor or depth from its request", async () => {
    const f = await attributed();
    f.setRun({ depth: 1 });
    await expect(
      f.host.apps.request(f.published.publicationId, "invoke", {
        ...f.invocation("x", "listed"),
        operation: "list",
      }),
    ).rejects.toThrow(/not approved/);
    for (const forged of [
      { agent: { depth: 0 } },
      { depth: 0 },
      { actor: { kind: "owner" } },
      { activated: true },
    ]) {
      await expect(
        f.host.apps.request(f.published.publicationId, "invoke", {
          ...f.invocation("x", "forged"),
          ...forged,
        }),
      ).rejects.toThrow(/Unexpected app backend fields/);
    }
    await f.host.apps.withdraw(f.published.publicationId, f.published.authorityRevision);
    await expect(f.invoke("revoked")).rejects.toThrow(/approval changed/);
    expect(f.host.automations.next()).toBeNull();
    expect(f.host.history({ datasetId: id(1) }).entries).toEqual([]);
  });

  it("wakes parked /events on external writes, enforces readOnly on query reads, and aborts cleanly on withdrawal", async () => {
    const f = await fixture();
    const readWriteApp = await f.prepareApp("app-live", [id(6), id(7)]);
    const published = await f.host.apps.activate(readWriteApp, new AbortController().signal);
    const lifetime = new AbortController();
    let subscribedCount = 0;
    const watchedBackend = {
      ...f.host.apps,
      subscribeDatasetChanges(pubId: string, rev: number, onWake: () => void) {
        subscribedCount++;
        const unsub = f.host.apps.subscribeDatasetChanges!(pubId, rev, onWake);
        return () => {
          subscribedCount--;
          unsub();
        };
      },
    };
    const launcher = await createLocalAppLaunchHost({
      backend: watchedBackend,
      lifetime: lifetime.signal,
    });
    launchers.push(launcher);
    const session = await launcher.launchSession(published.publicationId, lifetime.signal, {
      keepAlive: true,
    });
    const origin = new URL(session.url).origin,
      handoff = new URL(session.url).hash.slice(1);
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(origin + path, {
        method: "POST",
        headers: { origin, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const opened = (await (await post("/session", { handoff })).json()) as { proof: string };
    const headers = { "x-dohc-app-proof": opened.proof };

    const refusedWrite = await post(
      "/backend",
      {
        id: "ro-write",
        op: "backend.invoke",
        operation: "submit",
        idempotencyKey: "read-submit-1",
        input: { values: { [id(4)]: "ShouldNotWrite" } },
        readOnly: true,
      },
      headers,
    );
    expect(refusedWrite.status).toBe(404);
    const beforeRows = (await (
      await post(
        "/backend",
        {
          id: "ro-list-1",
          op: "backend.invoke",
          operation: "list",
          idempotencyKey: "read-list-1",
          input: {},
          readOnly: true,
        },
        headers,
      )
    ).json()) as { result: { rows: unknown[] }; revision: number };
    expect(beforeRows.revision).toBe(0);
    expect(beforeRows.result.rows).toHaveLength(0);

    const parked = post("/events", { since: { "": 0 }, holdMs: 10_000 }, headers);
    await expect.poll(() => subscribedCount).toBe(1);
    await f.host.invoke({
      datasetId: f.revision.datasetId,
      revision: f.revision.revision,
      revisionSha256: f.revision.revisionSha256,
      operationId: id(6),
      idempotencyKey: "external-cli-write-1",
      input: { values: { [id(4)]: "FromCLI" } },
    });
    const woken = await parked;
    expect(woken.status).toBe(200);
    const eventPayload = (await woken.json()) as {
      changed: Array<{ dataset: string; revision: number }>;
    };
    expect(eventPayload).toEqual({
      changed: [{ dataset: "", revision: 1 }],
    });
    expect(JSON.stringify(eventPayload)).not.toContain(f.revision.datasetId);

    const afterRows = (await (
      await post(
        "/backend",
        {
          id: "ro-list-2",
          op: "backend.invoke",
          operation: "list",
          idempotencyKey: "read-list-2",
          input: {},
          readOnly: true,
        },
        headers,
      )
    ).json()) as { result: { rows: Array<Record<string, unknown>> }; revision: number };
    expect(afterRows.revision).toBe(1);
    expect(afterRows.result.rows).toHaveLength(1);

    const parkedBeforeWithdraw = post("/events", { since: { "": 1 }, holdMs: 10_000 }, headers);
    await expect.poll(() => subscribedCount).toBe(1);
    await f.host.apps.withdraw(published.publicationId, published.authorityRevision);
    const withdrawnRes = await parkedBeforeWithdraw;
    expect(withdrawnRes.status).toBe(404);
    expect(session.ended.aborted).toBe(true);
    expect(session.ended.reason).toBe("needs-approval");
    expect(subscribedCount).toBe(0);
  });
  it("reads an app's approval a bounded number of times per call and refuses the next call after withdrawal", async () => {
    const f = await fixture();
    const app = await f.prepareApp("app-checks", [id(6), id(7)]);
    const published = await f.host.apps.activate(app, new AbortController().signal);
    const lifetime = new AbortController();
    const launcher = await createLocalAppLaunchHost({
      backend: f.host.apps,
      lifetime: lifetime.signal,
    });
    launchers.push(launcher);
    const session = await launcher.launchSession(published.publicationId, lifetime.signal, {
      keepAlive: true,
    });
    const url = new URL(session.url);
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(url.origin + path, {
        method: "POST",
        headers: { origin: url.origin, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const { proof } = (await (await post("/session", { handoff: url.hash.slice(1) })).json()) as {
      proof: string;
    };
    const list = (n: number) =>
      post(
        "/backend",
        {
          id: `list-${n}`,
          op: "backend.invoke",
          operation: "list",
          idempotencyKey: `list-${n}`,
          input: {},
          readOnly: true,
        },
        { "x-dohc-app-proof": proof },
      );
    const query = {
      authorityRevision: published.authorityRevision,
      operation: "list",
      idempotencyKey: "direct",
      input: {},
    };
    expect((await list(0)).status).toBe(200);
    await f.host.apps.request(published.publicationId, "query", query);

    const statements = vi.spyOn(StatementSync.prototype, "get");
    const checks = vi.mocked(verifyAppDatasetCapability);
    checks.mockClear();
    try {
      expect((await list(1)).status).toBe(200);
      // Each read of the approval row reads its app root's current approval once. The launch, routing and
      // dataset layers read it 4 times and the dataset host 5; this call read it 14 times before.
      const rowReads = statements.mock.contexts.filter(
        (statement) =>
          statement instanceof StatementSync &&
          statement.sourceSQL.includes("FROM local_app_roots WHERE app_root=?"),
      ).length;
      expect(rowReads).toBeGreaterThan(0);
      expect(rowReads).toBeLessThanOrEqual(9);
      expect(checks.mock.calls.length).toBeGreaterThan(0);
      expect(checks.mock.calls.length).toBeLessThanOrEqual(9);
    } finally {
      statements.mockRestore();
    }

    await f.host.apps.withdraw(published.publicationId, published.authorityRevision);
    await expect(f.host.apps.request(published.publicationId, "query", query)).rejects.toThrow();
    expect((await list(2)).status).not.toBe(200);
  });
});
