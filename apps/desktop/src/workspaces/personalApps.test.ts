import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { serveFetchHandler } from "@dohc/service-http";
import { compileDatasetOperations } from "@dohc/app-backend-runtime/dataset-compiler";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { fixture, limits } from "../../../../services/sync-relay/src/datasetTestFixture";
import { createSyncRelayHandler } from "../../../../services/sync-relay/src/server";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { withUnreadablePath } from "../testing/withUnreadablePath";
import { createOwnerAppPublicationHandler } from "../ipc/ownerAppPublicationIpc";
import { OwnerAppPublicationResult } from "../ipc/ownerAppPublicationContract";
import { compileClosedApp } from "./closedAppCompiler";
import { createLocalAppLaunchHost } from "./localAppLaunch";
import { createNamedDatasetData } from "./namedDataset";
import { createPersonalAppPublication, createPersonalApps, personalAppEdits } from "./personalApps";
import type { CloudCredentials } from "./cloudCredentialStore";
import type { AppFrontendBrowserVerifyInput } from "../window/appFrontendVerifyBrowser";
import { readDatasetResponse } from "../ipc/readDatasetResponse";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const reads = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const readFile = ((path: string, ...rest: never[]) => {
    reads.push(String(path));
    return actual.readFile(path, ...rest);
  }) as typeof actual.readFile;
  return { ...actual, readFile, default: { ...actual, readFile } };
});

type Door = "agent" | "terminal" | "window";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function collection(n: number, name: string, folder: string): DatasetDefinition {
  return {
    formatVersion: 1,
    datasetId: id(n),
    name,
    schemaPath: `${folder}/schema.sql`,
    operationsPath: `${folder}/actions.js`,
    tables: [
      {
        tableId: id(n + 1),
        name,
        sqlName: "trips",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(n + 2),
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          {
            fieldId: id(n + 3),
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
          {
            fieldId: id(n + 15),
            name: "Receipt",
            sqlColumn: "receipt",
            type: "attachment",
            required: false,
            unique: false,
          },
        ],
      },
    ],
    operations: (
      [
        ["read", "helper", true],
        ["edit", "helper", false],
        ["audit", "owner", true],
        ["remove", "helper", false],
        ["whoami", "helper", true],
        ["attach", "helper", false, [id(n + 15)]],
        ["receipt", "helper", true, [id(n + 15)]],
      ] as const
    ).map(([operation, access, readOnly, fieldIds], index) => ({
      operationId: id(n + 4 + index),
      name: operation,
      label: operation,
      tableId: id(n + 1),
      kind: readOnly ? ("read" as const) : ("edit" as const),
      access,
      readOnly,
      fieldIds: fieldIds ? [...fieldIds] : readOnly ? [id(n + 2), id(n + 3)] : [id(n + 3)],
    })),
  };
}

async function memberWorkspace() {
  const f = fixture(),
    directory = await mkdtemp(join(tmpdir(), "personal-apps-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const host = await f.storage.createDatasetHost({
    publicEditRelease: undefined,
    directory: join(directory, "host"),
    blobDirectory: join(directory, "host", "blobs"),
    limits,
    onShutdownError(error) {
      throw error;
    },
  });
  cleanups.push(() => host.close());
  const actor = { kind: "named" as const, workspaceId: "w", userId: "owner" };
  const schemaSql = `CREATE TABLE trips(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,receipt TEXT);
    INSERT INTO trips(id,name) VALUES('a','Kyoto');`;
  const operationSource = `globalThis.operations={read(ctx){const rows=ctx.db.query('SELECT id,name FROM trips ORDER BY id');return {rows,count:rows.length,nextCursor:null};},edit(ctx){return {caller:ctx.caller.kind,access:ctx.caller.access};},whoami(ctx){return {caller:ctx.caller.kind,access:ctx.caller.access};},remove(){return null;},audit(){return {rows:[],count:0,nextCursor:null};},attach(ctx,input){ctx.files.attach(input.fileId);ctx.db.execute('UPDATE trips SET receipt=? WHERE id=?',[input.fileId,'a']);return {attached:true};},receipt(ctx){const rows=ctx.db.query('SELECT id,receipt FROM trips WHERE receipt IS NOT NULL').map(row=>({id:row.id,values:{'${id(16)}':row.receipt}}));return {rows,count:rows.length,nextCursor:null};}};`;
  const trips = collection(1, "Trips", "trips"),
    budget = collection(21, "Budget", "budget");
  const revisions = [trips, budget].map((definition) =>
    describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource }),
  );
  for (const revision of revisions)
    await host.activate(actor, { workspaceId: "w", revision, schemaSql, operationSource });
  f.storage.tx(() =>
    f.storage.db
      .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
        VALUES('ana-grant','s','user','ana',NULL,'edit',1,'active',1,NULL,NULL)`)
      .run(),
  );
  host.setDataGrant(actor, {
    workspaceId: "w",
    datasetId: trips.datasetId,
    grantId: "ana-grant",
    grant: {
      revision: 1,
      revisionSha256: revisions[0]!.revisionSha256,
      operationIds: [id(5), id(6), id(9), id(10), id(11)],
      discover: true,
    },
  });
  const server = serveFetchHandler({
    handler: createSyncRelayHandler({
      storage: f.storage,
      datasetHost: host,
      nowMs: () => 10,
      resolveActor(request, workspaceId) {
        if (request.headers.get("authorization") !== "Bearer ana") throw Error("Unknown account");
        return { workspaceId, userId: "ana" };
      },
    }),
    maxBodyBytes: () => 1024 * 1024,
    oversized: () => new Response(null, { status: 413 }),
    failure: () => new Response(null, { status: 500 }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No server address");
  const origin = `http://127.0.0.1:${address.port}`;
  const credentials: CloudCredentials = {
    serverUrl: origin,
    relayUrl: origin,
    userId: "ana",
    token: "ana",
    email: "ana@example.test",
  };
  const shareView: {
    shareId: string;
    recipientUserId: string | undefined;
    relayUrl: string;
    grantedSelector: {
      paths: string[];
      versionId: string | null;
      access: string;
      wholeWorkspace: boolean | undefined;
    };
    role: string;
    reach: unknown;
    ended?: boolean;
    fromLink?: boolean;
  } = {
    shareId: "s",
    recipientUserId: "ana",
    relayUrl: origin,
    grantedSelector: {
      paths: [] as string[],
      versionId: null,
      access: "edit",
      wholeWorkspace: true as boolean | undefined,
    },
    role: "member",
    reach: undefined as unknown,
  };
  const workspace = { workspaceId: "local", shareView, rootPath: "D:/Team Drive/ws" };
  const memberCalls: string[] = [];
  const named = () =>
    createNamedDatasetData({
      workspaceId: "local",
      shareView,
      credentials,
      signal: new AbortController().signal,
      credentialGeneration: 1,
      currentCredentialGeneration: () => 1,
      assertCurrent() {},
      async relayJson(account, path, init) {
        const response = await fetch(`${origin}${path}`, {
          ...init,
          headers: {
            ...(init.headers as Record<string, string>),
            authorization: `Bearer ${account.token}`,
          },
        });
        if (!response.ok)
          throw new Error(`The relay refused: ${JSON.stringify(await response.json())}`);
        return readDatasetResponse(response, path.split("/").at(-1)!, AbortSignal.timeout(30_000));
      },
    });
  const data = () => {
    const member = named();
    return {
      ...member,
      describe: (datasetId: string) => (memberCalls.push("describe"), member.describe(datasetId)),
      invoke: ((input) => (
        memberCalls.push("invoke"),
        member.invoke(input)
      )) as typeof member.invoke,
    };
  };
  const synced: string[] = [];
  const sources = new Map([
    ["trips/dataset.json", JSON.stringify(trips)],
    ["trips/schema.sql", schemaSql],
    ["trips/actions.js", operationSource],
    ["budget/dataset.json", JSON.stringify(budget)],
    ["budget/schema.sql", schemaSql],
    ["budget/actions.js", operationSource],
  ]);
  const compileDataset = vi.fn((source: string, path: string) =>
    compileDatasetOperations(source, path),
  );
  const runBrowser = vi.fn(async (_input: AppFrontendBrowserVerifyInput) => ({
    ok: true,
    stage: "complete" as const,
    startupOk: true,
    stepsOk: true,
    handshake: { delivered: true, messageCount: 1 },
    brokerCalls: [],
    steps: [],
    diagnostics: [],
    externalRequestsBlocked: 0,
  }));
  const adapter = sourceCaptureAdapter(sources, {
    workspaceId: "local",
    onRequest(_method, params) {
      if (Array.isArray(params.paths)) synced.push(...(params.paths as string[]));
    },
  });
  const lifetime = new AbortController();
  cleanups.push(async () => lifetime.abort());
  const apps = createPersonalApps({
    workspaceId: "local",
    databasePath: join(directory, "local.approvals.sqlite"),
    lifetime: lifetime.signal,
    data: async () => data(),
    edits: async (datasetId) =>
      personalAppEdits(shareView, async () =>
        datasetId === id(1) ? "trips/dataset.json" : "budget/dataset.json",
      ),
  });
  cleanups.push(() => apps.close());
  const launcher = await createLocalAppLaunchHost({
    backend: apps.backend,
    lifetime: lifetime.signal,
  });
  const operation = {
    workspace,
    signal: lifetime.signal,
    assertCurrent() {},
  };
  const localPublication = vi.fn(async () => null);
  // The owner's apps in the shared folder verify elsewhere (sharedAppVerifier).
  const sharedVerifyFrontend = vi.fn(async () => {
    throw new Error("Verified on the shared path.");
  });
  const openFolder = vi.fn(async () => {});
  type Propose = Parameters<
    typeof createPersonalAppPublication<typeof workspace, typeof operation>
  >[0]["propose"];
  const propose = vi.fn<Propose>(async () => ({
    proposalId: "proposal-1",
    state: "open",
  }));
  const account = { other: false };
  const waiting = new Map<string, string>();
  const personal = createPersonalAppPublication<typeof workspace, typeof operation>({
    stateDir: () => directory,
    receivedByAnotherAccount: async () => account.other,
    hostFor: async () => ({ apps, launcher }),
    data: async () => data(),
    withAdapter: async (_workspace, work) => work(adapter),
    compile: (request) => compileClosedApp(request),
    openFolder,
    propose,
    waits: async (_workspaceId, appRoot, asks) => {
      if (asks === null) waiting.delete(appRoot);
      else waiting.set(appRoot, asks.words);
    },
    verify: () => ({ compileDataset, datasetRuntime: {}, runBrowser }),
  });
  const doorway = {
    sharesChanged() {},
    callerKey: (caller: string) => caller,
    withWorkspaceOperation: <Result>(
      _caller: string,
      _workspaceId: string,
      work: (current: typeof operation) => Promise<Result>,
    ) => work(operation),
    remoteForWorkspace: vi.fn(async () => {
      throw new Error("The owner's server is not for members.");
    }),
    currentCredentialGeneration: () => 1,
    flushCapture: async () => ({ deferredWrites: [] }),
    withAdapter: async <Result>(
      _workspace: typeof workspace,
      work: (current: typeof adapter) => Promise<Result>,
    ) => work(adapter),
    compile: (request: Parameters<typeof compileClosedApp>[0]) => compileClosedApp(request),
    relayJson: vi.fn(),
    relayJsonOrUnavailable: vi.fn(),
    upload: vi.fn(),
    localPublication,
    personalPublication: personal,
    sharedVerifyFrontend,
  };
  const outside = createOwnerAppPublicationHandler<string, typeof workspace, typeof operation>(
    doorway,
  );
  const inWindow = createOwnerAppPublicationHandler<string, typeof workspace, typeof operation>({
    ...doorway,
    fromWindow: true,
  });
  /** A command from Ana's terminal, which main can't tell from an agent's, unless `by` says more. */
  const invoke = async (request: Record<string, unknown>, by: Door = "terminal") =>
    OwnerAppPublicationResult.parse(
      await (by === "window" ? inWindow : outside)(
        `ana-${by}`,
        { workspaceId: "local", ...request },
        by === "agent" ? { kind: "agent", label: "Scout", labelSource: "agent-declared" } : null,
      ),
    );
  const writeApp = async (appRoot: string, dataset: Record<string, unknown>) => {
    const folder = await invoke({ action: "personalFolder" });
    if (folder.kind !== "personalFolder") throw new Error("No Personal app folder");
    await mkdir(join(folder.path, appRoot), { recursive: true });
    await writeFile(
      join(folder.path, appRoot, "app.publish.json"),
      JSON.stringify({
        version: 1,
        entryPath: "main.ts",
        inputs: ["main.ts"],
        packageMap: {},
        dataset: {
          kind: "dataset",
          ...("datasetId" in dataset ? {} : { datasetPath: "trips/dataset.json" }),
          ...dataset,
        },
      }),
    );
    await writeFile(join(folder.path, appRoot, "main.ts"), "document.body.textContent = 'trip';");
    return folder.path;
  };
  const approve = async (
    appRoot: string,
    by: Door = "window",
    request: object = { action: "prepareLocal", appRoot },
  ) => {
    const prepared = await invoke({ ...request }, by);
    if (prepared.kind !== "prepared") throw new Error("Not prepared");
    const { approvalId, candidateDigest } = prepared;
    const published = await invoke({ action: "approve", approvalId, candidateDigest }, by);
    if (published.kind !== "published") throw new Error("Not approved");
    return { prepared, publicationId: published.publicationId };
  };
  /** The owner gives the list another name, and Ana keeps the same actions on it. */
  const renameTrips = async () => {
    const definition = { ...trips, name: "Journeys" };
    const revision = describeDatasetRevision({
      definition,
      revision: 2,
      schemaSql,
      operationSource,
    });
    const list = { workspaceId: "w", datasetId: trips.datasetId };
    const { candidateId, checkpointSha256 } = await host.prepareMigration(actor, {
      workspaceId: "w",
      expected: host.approvedArtifacts(actor, list).cursor,
      revision,
      schemaSql,
      operationSource,
      migrationSql: "SELECT 1;",
    });
    await host.approveMigration(actor, { ...list, candidateId, checkpointSha256 });
    host.setDataGrant(actor, {
      workspaceId: "w",
      datasetId: trips.datasetId,
      grantId: "ana-grant",
      grant: {
        revision: 2,
        revisionSha256: revision.revisionSha256,
        operationIds: [id(5), id(6), id(9), id(10), id(11)],
        discover: true,
      },
    });
    sources.set("trips/dataset.json", JSON.stringify(definition));
  };
  const grantBudget = () =>
    host.setDataGrant(actor, {
      workspaceId: "w",
      datasetId: budget.datasetId,
      grantId: "ana-grant",
      grant: {
        revision: 1,
        revisionSha256: revisions[1]!.revisionSha256,
        operationIds: [id(25)],
        discover: true,
      },
    });
  return {
    f,
    directory,
    shareView,
    workspace,
    propose,
    grantBudget,
    renameTrips,
    sources,
    operationSource,
    memberCalls,
    compileDataset,
    runBrowser,
    apps,
    synced,
    waiting,
    invoke,
    writeApp,
    approve,
    localPublication,
    openFolder,
    account,
    personal,
    operation,
    sharedVerifyFrontend,
  };
}

const APP_ACCESS = "in dohc: open Your apps on that canvas and choose App access.";

/** An app on the shared list that Ana can change in what it asks for and what it shows. */
async function tripApp() {
  const m = await memberWorkspace();
  m.shareView.grantedSelector = {
    paths: ["canvas-1"],
    versionId: null,
    access: "edit",
    wholeWorkspace: undefined,
  };
  m.shareView.fromLink = false;
  let edits = 0;
  const save = async (operations: string[]) => {
    const folder = await m.writeApp("trip", { datasetId: id(1), operations });
    await writeFile(join(folder, "trip", "main.ts"), `document.body.textContent = "${++edits}";`);
  };
  const check = async () => {
    const checked = await m.invoke({ action: "checkLocal", appRoot: "trip" }, "window");
    if (checked.kind !== "localChecked") throw new Error("Not checked");
    return checked;
  };
  /** What the app may run now and who allowed it. */
  const active = async () => {
    const { approval } = await check();
    return (
      approval && {
        runs:
          "datasetCapability" in approval
            ? approval.datasetCapability.operations.map(({ name }) => name)
            : [],
        by: approval.accessApproval?.by,
      }
    );
  };
  return { ...m, save, check, active };
}

for (const door of ["agent", "terminal"] as const) {
  it(`leaves a Personal app's wider access to the person, when asked by ${door}`, async () => {
    const m = await tripApp();
    await m.save(["read"]);
    await expect(m.approve("trip", door)).rejects.toThrow(
      `This app asks to use Trips, which no one has approved yet. It is waiting for a person to approve it ${APP_ACCESS}`,
    );
    expect(await m.active()).toBeNull();
    await m.approve("trip");
    expect(await m.active()).toEqual({ runs: ["read"], by: "person" });

    // An update within the access goes through, and the access stays the person's.
    await m.save(["read"]);
    const { publicationId } = await m.approve("trip", door);
    expect(await m.active()).toEqual({ runs: ["read"], by: "person" });
    expect(await m.invoke({ action: "launchLocal", publicationId }, door)).toMatchObject({
      kind: "localLaunched",
    });

    await m.save(["read", "edit"]);
    await expect(m.approve("trip", door)).rejects.toThrow(
      `This app asks to run "edit" in Trips, which its approval doesn't allow. It is waiting for a person to approve it ${APP_ACCESS}`,
    );
    expect(await m.active()).toEqual({ runs: ["read"], by: "person" });
    await m.approve("trip");
    expect(await m.active()).toEqual({ runs: ["read", "edit"], by: "person" });
  }, 60_000);

  it(`restores a Personal app only within its access, when asked by ${door}`, async () => {
    const m = await tripApp();
    for (const operations of [["read", "edit"], ["read"], ["read"]]) {
      await m.save(operations);
      await m.approve("trip");
    }
    const [narrow, wide] = (await m.check()).history!.map(({ publicationId }) => ({
      action: "reviewReactivation",
      publicationId,
    }));
    await expect(m.approve("trip", door, wide)).rejects.toThrow(
      "A person must restore it in dohc: open Your apps on that canvas, choose App access, then choose Review beside that version under Earlier versions.",
    );
    await m.approve("trip", door, narrow);
    expect(await m.active()).toEqual({ runs: ["read"], by: "person" });
    await m.approve("trip", "window", wide);
    expect(await m.active()).toEqual({ runs: ["read", "edit"], by: "person" });
  }, 60_000);

  it(`keeps a Personal app stopped once its approval is removed, when asked by ${door}`, async () => {
    const m = await tripApp();
    await m.save(["read"]);
    const { publicationId } = await m.approve("trip");
    await m.invoke({ action: "withdraw", publicationId, expectedAuthorityRevision: 1 }, "window");
    await expect(m.approve("trip", door)).rejects.toThrow(
      `This app's approval was removed. Only a person can approve it again, ${APP_ACCESS}`,
    );
    expect(await m.active()).toBeNull();
    await m.approve("trip");
    expect(await m.active()).toEqual({ runs: ["read"], by: "person" });
  }, 60_000);

  it(`opens a Personal app that asks for nothing, when asked by ${door}`, async () => {
    const m = await tripApp();
    const folder = await m.writeApp("trip", { operations: ["read"] });
    await rm(join(folder, "trip"), { recursive: true });
    await mkdir(join(folder, "trip"));
    await writeFile(join(folder, "trip", "index.html"), "<!doctype html><p>Hi</p>");
    const { publicationId } = await m.approve("trip", door);
    expect(await m.active()).toEqual({ runs: [], by: door === "agent" ? "agent" : "unknown" });
    expect(await m.invoke({ action: "launchLocal", publicationId }, door)).toMatchObject({
      kind: "localLaunched",
    });
    await expect(
      m.apps.backend.request(publicationId, "invoke", {
        authorityRevision: 1,
        operation: "read",
        input: {},
        idempotencyKey: "read-1",
      }),
    ).rejects.toThrow("This app is not approved for workspace data.");
    // Once it asks for a list, it waits like any other.
    await rm(join(folder, "trip", "index.html"));
    await m.save(["read"]);
    await expect(m.approve("trip", door)).rejects.toThrow(APP_ACCESS);
    await m.approve("trip");
    expect(await m.active()).toEqual({ runs: ["read"], by: "person" });
    expect(m.apps.list("trip").filter((row) => row.active)).toHaveLength(1);
  }, 60_000);
}

it("leaves a list's changed rules to the person, who sees them wait without a new source", async () => {
  const m = await tripApp();
  await m.save(["read"]);
  const before = await m.approve("trip");
  expect(await m.check()).toMatchObject({ review: "approved" });
  expect((await m.check()).collectionsChanged).toBeUndefined();
  await m.renameTrips();
  await expect(m.approve("trip", "agent")).rejects.toThrow(
    "This app asks to use the changed rules of Journeys, which its approval doesn't allow.",
  );
  // The person can't read the owner's rules, so dohc doesn't say the approved version still runs.
  expect(await m.check()).toMatchObject({
    review: "approved",
    collectionsChanged: true,
    collectionsUnchecked: true,
    approval: { publicationId: before.publicationId },
  });
  const after = await m.approve("trip");
  expect(after.prepared.change).toEqual({
    adds: ["use the changed rules of Journeys"],
    drops: [],
  });
  expect(after.publicationId).not.toBe(before.publicationId);
  expect((await m.check()).collectionsChanged).toBeUndefined();
}, 60_000);

it("names a Personal app only by its folder's own name, so a removed approval can't be got round", async () => {
  const m = await tripApp();
  const folder = await m.writeApp("trip", { datasetId: id(1), operations: ["read"] });
  await mkdir(join(folder, "trip", "sub"));
  const page = "<!doctype html><p>Hi</p>";
  await writeFile(join(folder, "trip", "sub", "index.html"), page);
  await symlink(join(folder, "trip", "sub"), join(folder, "linked"), "junction");
  const { publicationId } = await m.approve("trip");
  await m.invoke({ action: "withdraw", publicationId, expectedAuthorityRevision: 1 });
  await rm(join(folder, "trip", "app.publish.json"));
  await writeFile(join(folder, "trip", "index.html"), page);
  for (const appRoot of ["TRIP", "trip/sub", "linked"])
    for (const door of ["terminal", "window"] as const)
      for (const request of [
        { action: "prepareLocal", appRoot },
        { action: "listLocal", appRoot },
        { action: "checkLocal", appRoot },
        { action: "verifyFrontend", appRoot, personal: true },
      ])
        await expect(m.invoke(request, door), `${request.action} ${appRoot}`).rejects.toThrow(
          "Set appRoot to the app's folder name, exactly as personalFolder lists it.",
        );
  await expect(m.approve("trip", "terminal")).rejects.toThrow("approval was removed");
}, 60_000);

it("still lists an approved Personal app whose folder is gone, until the person stops it", async () => {
  const m = await tripApp();
  const folder = await m.writeApp("trip", { datasetId: id(1), operations: ["read"] });
  const { publicationId } = await m.approve("trip");
  await rename(join(folder, "trip"), join(folder, "voyage"));
  const listed = async () => {
    const found = await m.invoke({ action: "personalFolder" });
    return found.kind === "personalFolder" && found.apps;
  };
  expect(await listed()).toEqual([{ appRoot: "trip", missing: true }, { appRoot: "voyage" }]);
  const { approval, ...checked } = await m.check();
  expect(approval).toMatchObject({ publicationId, active: true });
  expect(checked).toMatchObject({ review: "unchecked", sourceError: expect.any(String) });
  await expect(m.invoke({ action: "prepareLocal", appRoot: "trip" })).rejects.toThrow(
    "exactly as personalFolder lists it",
  );
  await m.invoke({ action: "withdraw", publicationId, expectedAuthorityRevision: 1 }, "window");
  expect(await listed()).toEqual([{ appRoot: "voyage" }]);
  // The card is still open on it.
  expect((await m.check()).approval).toBeNull();
}, 60_000);

it("refuses visitor sign-in for a Personal app, which has no link, and still offers one that asks for it", async () => {
  const m = await sharedCanvas();
  const manifest = join(m.folder, "trip", "app.publish.json");
  await writeFile(
    manifest,
    JSON.stringify({ ...JSON.parse(await readFile(manifest, "utf8")), signIn: true }),
  );
  for (const door of ["agent", "window"] as const)
    await expect(m.approve("trip", door)).rejects.toThrow(
      'Visitor sign-in works only on a published link, and a Personal app has none. Remove "signIn" from its app.publish.json.',
    );
  await expect(m.offer()).resolves.toMatchObject({ kind: "offered" });
}, 60_000);

it("refuses a Personal app that calls outside services or messages an agent, in the window too", async () => {
  const m = await tripApp();
  await m.save(["read"]);
  const folder = await m.writeApp("trip", { datasetId: id(1), operations: ["read"] });
  const manifest = join(folder, "trip", "app.publish.json");
  await writeFile(
    manifest,
    JSON.stringify({ ...JSON.parse(await readFile(manifest, "utf8")), agent: true }),
  );
  for (const door of ["agent", "window"] as const)
    await expect(m.approve("trip", door)).rejects.toThrow(
      "which only the workspace owner's own apps can do",
    );
}, 60_000);

it("lets a member compile, approve, and launch a Personal app that runs a granted action as them", async () => {
  const m = await memberWorkspace();
  const folder = await m.writeApp("trip", { operations: ["read"] });
  expect(folder).toBe(join(m.directory, "personal-apps", "local"));
  expect(await m.invoke({ action: "personalFolder" })).toEqual({
    kind: "personalFolder",
    path: folder,
    apps: [{ appRoot: "trip" }],
  });
  expect(m.openFolder).not.toHaveBeenCalled();
  await m.invoke({ action: "personalFolder", open: true });
  expect(m.openFolder).toHaveBeenCalledExactlyOnceWith(folder);
  await writeFile(join(folder, "trip", "clip.mp4"), "");
  await truncate(join(folder, "trip", "clip.mp4"), 129 * 1024 * 1024);
  await writeFile(join(folder, "trip", "notes.bin"), new Uint8Array(1024 * 1024));
  reads.length = 0;
  const { prepared, publicationId } = await m.approve("trip");
  expect(prepared.sourcePaths).toEqual(["trip/app.publish.json", "trip/main.ts"]);
  expect(reads.some((path) => path.endsWith("main.ts"))).toBe(true);
  expect(reads.filter((path) => /clip\.mp4|notes\.bin/.test(path))).toEqual([]);
  expect(prepared.capabilities).toEqual([
    expect.objectContaining({
      datasetId: id(1),
      operations: [{ operationId: id(5), name: "read", access: "helper", readOnly: true }],
    }),
  ]);
  expect(m.synced.some((path) => path.startsWith("trip/"))).toBe(false);
  expect(await m.invoke({ action: "listLocal", appRoot: "trip" })).toMatchObject({
    kind: "localListed",
    publications: [{ publicationId, active: true }],
  });
  const launched = await m.invoke({ action: "launchLocal", publicationId });
  if (launched.kind !== "localLaunched") throw new Error("Not launched");
  const url = new URL(launched.url);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url.origin + path, {
      method: "POST",
      headers: { origin: url.origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const session = (await (await post("/session", { handoff: url.hash.slice(1) })).json()) as {
    proof: string;
  };
  const read = await post(
    "/backend",
    { id: "one", op: "backend.invoke", operation: "read", idempotencyKey: "read-1", input: {} },
    { "x-dohc-app-proof": session.proof },
  );
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({
    result: { rows: [{ id: "a", name: "Kyoto" }], count: 1 },
  });
  expect(m.localPublication).not.toHaveBeenCalled();
}, 60_000);

it("refuses a Personal app actions the member's grant does not show, owner actions, linkReads, and hidden Collections", async () => {
  const m = await memberWorkspace();
  for (const [appRoot, dataset, refusal] of [
    ["ungranted", { operations: ["remove"] }, /remove is not an action you can use in Trips/],
    ["owner", { operations: ["audit"] }, /audit is not an action you can use in Trips/],
    [
      "links",
      { operationIds: [id(5)], linkReads: [{ operationId: id(5), fieldIds: [id(4)] }] },
      /cannot use linkReads/,
    ],
    ["names", { operations: ["read"], fieldNames: true }, /cannot use fieldNames/],
    ["hidden", { datasetPath: "budget/dataset.json", operations: ["read"] }, /not found/],
    [
      "by-id",
      { datasetId: id(1), operations: ["read", "edit"] },
      /edit changes records\. Name Trips by its dataset\.json path in app\.publish\.json to change records\./,
    ],
  ] as const) {
    await m.writeApp(appRoot, dataset);
    await expect(m.invoke({ action: "prepareLocal", appRoot })).rejects.toThrow(refusal);
  }
  await m.writeApp("trip", { operations: ["read"] });
  const { publicationId } = await m.approve("trip");
  const request = async (operation: string) =>
    m.apps.backend.request(publicationId, "invoke", {
      authorityRevision: 1,
      operation,
      input: {},
      idempotencyKey: operation,
    });
  await expect(request("edit")).rejects.toThrow("This action is not approved for the app.");
  await expect(request("read")).resolves.toMatchObject({ result: { count: 1 } });
  m.f.storage.tx(() =>
    m.f.storage.db
      .prepare(
        "UPDATE sync_relay_share_grants SET status='revoked',revoked_at_ms=20 WHERE grant_id='ana-grant'",
      )
      .run(),
  );
  await expect(request("read")).rejects.toThrow("The owner removed your access.");
}, 60_000);

it("runs only read-only actions in a Personal app while the share is at View", async () => {
  const m = await memberWorkspace();
  const share = (access: string) => ({
    paths: ["trips"],
    versionId: null,
    access,
    wholeWorkspace: undefined,
  });
  m.shareView.fromLink = false;
  m.shareView.grantedSelector = share("view");
  await m.writeApp("trip", { operations: ["read", "edit"] });
  await expect(m.invoke({ action: "prepareLocal", appRoot: "trip" })).rejects.toThrow(
    /edit changes records, and you can only view Trips/,
  );
  m.shareView.grantedSelector = share("edit");
  const { publicationId } = await m.approve("trip");
  m.shareView.grantedSelector = share("view");
  const request = async (operation: string) =>
    m.apps.backend.request(publicationId, "invoke", {
      authorityRevision: 1,
      operation,
      input: {},
      idempotencyKey: operation,
    });
  await expect(request("edit")).rejects.toThrow("You can only view Trips now");
  await expect(request("read")).resolves.toMatchObject({ result: { count: 1 } });
}, 60_000);

it("keeps the owner's publishing actions refused in a joined workspace, and Personal apps to members", async () => {
  const m = await memberWorkspace();
  const hash = "a".repeat(64);
  for (const request of [
    { action: "stage", appRoot: "trip" },
    { action: "approveStaged", stageId: id(90), reviewDigest: hash },
    { action: "createLink", appRoot: "trip", operationId: id(91) },
    { action: "prepare", appRoot: "trip", shareId: "s", grantId: "ana-grant" },
    { action: "approve", approvalId: id(92), candidateDigest: hash },
    { action: "revokeCollection", publicationId: hash, expectedAuthorityRevision: 1 },
  ])
    await expect(m.invoke(request)).rejects.toThrow("Only the original workspace");
  m.shareView.grantedSelector = {
    paths: ["trips"],
    versionId: null,
    access: "edit",
    wholeWorkspace: undefined,
  };
  m.shareView.fromLink = false;
  // A named share builds them too, until it ends. A copy that lost its recipient builds none.
  expect(await m.invoke({ action: "personalFolder" })).toMatchObject({ kind: "personalFolder" });
  m.shareView.recipientUserId = undefined;
  await expect(m.invoke({ action: "personalFolder" })).rejects.toThrow(
    "Only the original workspace",
  );
  m.shareView.recipientUserId = "ana";
  // Nor does a share that ended or reads as ended, a copy opened from a share link or one the
  // server hasn't said wasn't, or a saved version, since Personal apps run on Main.
  const refused: Array<Partial<typeof m.shareView>> = [
    { ended: true },
    { ended: "yes" as unknown as boolean },
    { fromLink: true },
    { fromLink: undefined },
    { grantedSelector: { ...m.shareView.grantedSelector, versionId: "v-1" } },
  ];
  const before = structuredClone(m.shareView);
  for (const change of refused) {
    Object.assign(m.shareView, change);
    await expect(m.invoke({ action: "personalFolder" }), JSON.stringify(change)).rejects.toThrow(
      "Only the original workspace",
    );
    // A Personal app check there isn't sent to the owner's apps instead.
    await expect(
      m.invoke({ action: "verifyFrontend", appRoot: "trip", personal: true }),
      JSON.stringify(change),
    ).rejects.toThrow("Only the original workspace");
    Object.assign(m.shareView, structuredClone(before));
    delete m.shareView.ended;
  }
  // The owner naming the person who opened the link lets them build again.
  expect(await m.invoke({ action: "personalFolder" })).toMatchObject({ kind: "personalFolder" });
  expect(m.localPublication).not.toHaveBeenCalled();
  expect(m.sharedVerifyFrontend).not.toHaveBeenCalled();
});

it("builds a Personal app in a canvas share on a list the share includes, named by its id", async () => {
  const m = await memberWorkspace();
  m.shareView.grantedSelector = {
    paths: ["canvas-1"],
    versionId: null,
    access: "view",
    wholeWorkspace: undefined,
  };
  m.shareView.fromLink = false;
  for (const [appRoot, dataset, refusal] of [
    ["writes", { datasetId: id(1), operations: ["read", "edit"] }, /you can only view Trips/],
    ["ungranted", { datasetId: id(1), operations: ["remove"] }, /remove is not an action/],
    ["excluded", { datasetId: id(21), operations: ["read"] }, /not found/],
  ] as const) {
    await m.writeApp(appRoot, dataset);
    await expect(m.invoke({ action: "prepareLocal", appRoot })).rejects.toThrow(refusal);
  }
  // Named by id or by path, a shared list's rule files stay with its owner.
  await m.writeApp("by-path", { operations: ["read"] });
  await m.writeApp("trip", { datasetId: id(1), operations: ["read"] });
  for (const appRoot of ["by-path", "trip"])
    expect(await m.invoke({ action: "verifyFrontend", appRoot, personal: true })).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "collection_rules_unavailable",
          detail: expect.stringContaining("rules aren't available to people it's shared with"),
        },
      ],
    });
  // Without "personal", an app root names the owner's app in the shared folder, even where a
  // Personal app has the same name.
  for (const appRoot of ["canvas-1/board", "trip"])
    await expect(m.invoke({ action: "verifyFrontend", appRoot })).rejects.toThrow(
      "Verified on the shared path.",
    );
  expect(m.sharedVerifyFrontend).toHaveBeenCalledTimes(2);
  // Sharing a Personal app with members needs a joined workspace.
  await expect(m.personal.prepare(m.operation, "trip")).rejects.toThrow(
    "Share Personal apps in a workspace you joined.",
  );
  const { prepared, publicationId } = await m.approve("trip");
  expect(prepared.capabilities).toEqual([expect.objectContaining({ datasetId: id(1) })]);
  const read = () =>
    m.apps.backend.request(publicationId, "invoke", {
      authorityRevision: 1,
      operation: "read",
      input: {},
      idempotencyKey: crypto.randomUUID(),
    });
  await expect(read()).resolves.toMatchObject({ result: { count: 1 } });
  m.shareView.ended = true;
  await expect(read()).rejects.toThrow("Your access to this share ended");
  expect(m.runBrowser).not.toHaveBeenCalled();
}, 60_000);

it("keeps the receiving account's Personal apps from another account signed in here", async () => {
  const m = await memberWorkspace();
  m.shareView.grantedSelector = {
    paths: ["canvas-1"],
    versionId: null,
    access: "edit",
    wholeWorkspace: undefined,
  };
  m.shareView.fromLink = false;
  await m.writeApp("trip", { datasetId: id(1), operations: ["read"] });
  const { publicationId } = await m.approve("trip");
  const refusal =
    "This computer is signed in to a different account than the one the owner invited.";
  m.account.other = true;
  reads.length = 0;
  for (const request of [
    { action: "personalFolder" },
    { action: "prepareLocal", appRoot: "trip" },
    { action: "withdraw", publicationId, expectedAuthorityRevision: 1 },
    { action: "launchLocal", publicationId },
    { action: "offer", appRoot: "trip", operationId: crypto.randomUUID() },
  ])
    await expect(m.invoke(request), request.action).rejects.toThrow(refusal);
  expect(reads.filter((path) => path.includes("trip"))).toEqual([]);
  expect(m.propose).not.toHaveBeenCalled();
  m.account.other = false;
  expect(m.apps.has(publicationId)).toBe(true);
  await expect(m.invoke({ action: "personalFolder" })).resolves.toMatchObject({
    kind: "personalFolder",
  });
}, 60_000);

it("looks up a Collection's folder for its edit level only in a joined workspace", async () => {
  const m = await memberWorkspace();
  m.shareView.reach = {
    signature: "s1",
    visibilitySignature: "v1",
    rootLevel: "edit",
    folders: [{ path: "trips", level: "view" }],
    groupDefault: "edit",
    groups: [],
  };
  const path = vi.fn(async () => "trips/dataset.json");
  expect(await personalAppEdits(m.shareView, path)).toBe(false);
  expect(path).toHaveBeenCalledOnce();
  path.mockClear();
  m.shareView.grantedSelector = {
    paths: ["canvas-1"],
    versionId: null,
    access: "edit",
    wholeWorkspace: undefined,
  };
  m.shareView.fromLink = false;
  expect(await personalAppEdits(m.shareView, path)).toBe(true);
  expect(path).not.toHaveBeenCalled();
});

it("refuses to verify a Personal app's view-only writes, owner actions, or anything but its folder on Main", async () => {
  const m = await memberWorkspace();
  m.shareView.reach = {
    signature: "s1",
    visibilitySignature: "v1",
    rootLevel: "edit",
    folders: [{ path: "trips", level: "view" }],
    groupDefault: "edit",
    groups: [],
  };
  for (const [appRoot, operations, refusal] of [
    ["writes", ["read", "edit"], /edit changes records, and you can only view Trips/],
    ["owner", ["audit"], /audit is not an action you can use in Trips/],
  ] as const) {
    await m.writeApp(appRoot, { operations });
    expect(await m.invoke({ action: "verifyFrontend", appRoot, personal: true })).toMatchObject({
      ok: false,
      diagnostics: [{ detail: expect.stringMatching(refusal) }],
    });
  }
  await expect(
    m.invoke({ action: "verifyFrontend", appRoot: "writes", versionId: "draft", personal: true }),
  ).rejects.toThrow(/appRoot on Main|on Main only/);
  expect(m.runBrowser).not.toHaveBeenCalled();
}, 60_000);

it("checks a Personal app at View access in a copy left from a membership", async () => {
  const m = await memberWorkspace();
  await m.writeApp("trip", { operations: ["whoami"] });
  let caller: unknown;
  m.runBrowser.mockImplementationOnce(async (input) => {
    const started = await input.startSession();
    try {
      const url = new URL(started.url);
      const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        fetch(url.origin + path, {
          method: "POST",
          headers: { origin: url.origin, "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      const { proof } = (await (await post("/session", { handoff: url.hash.slice(1) })).json()) as {
        proof: string;
      };
      caller = await (
        await post(
          "/backend",
          { id: "w", op: "backend.invoke", operation: "whoami", idempotencyKey: "w", input: {} },
          { "x-dohc-app-proof": proof },
        )
      ).json();
    } finally {
      await started.stop();
    }
    return {
      ok: true,
      stage: "complete",
      startupOk: true,
      stepsOk: true,
      handshake: { delivered: true, messageCount: 1 },
      brokerCalls: [],
      steps: [],
      diagnostics: [],
      externalRequestsBlocked: 0,
    };
  });
  expect(
    await m.invoke({ action: "verifyFrontend", appRoot: "trip", personal: true }),
  ).toMatchObject({ ok: true });
  expect(caller).toMatchObject({ result: { caller: "named", access: "view" } });
}, 60_000);

const CANVAS = `canvas-${id(70)}`;

/** A canvas shared with Ana by name at Edit, and one app they built on its list. */
async function sharedCanvas() {
  const m = await memberWorkspace();
  m.shareView.grantedSelector = {
    paths: [CANVAS],
    versionId: null,
    access: "edit",
    wholeWorkspace: undefined,
  };
  m.shareView.fromLink = false;
  m.workspace.rootPath = join(m.directory, "synced");
  await mkdir(join(m.workspace.rootPath, CANVAS), { recursive: true });
  const folder = await m.writeApp("trip", { datasetId: id(1), operations: ["read"] });
  const offer = (appRoot = "trip", operationId = id(80)) =>
    m.invoke({ action: "offer", appRoot, operationId });
  return { ...m, folder, offer };
}

it("offers the canvas's owner only the app's own source, and leaves nothing waiting for approval", async () => {
  const m = await sharedCanvas();
  await writeFile(join(m.folder, "trip", "diary.md"), "Not part of the app.");
  await m.writeApp("other", { datasetId: id(1), operations: ["read"] });
  expect(await m.offer()).toEqual({
    kind: "offered",
    proposalId: "proposal-1",
    state: "open",
    folder: `${CANVAS}/trip`,
    sourcePaths: [`${CANVAS}/trip/app.publish.json`, `${CANVAS}/trip/main.ts`],
  });
  const [, sent] = m.propose.mock.calls[0]!;
  expect(sent.files.map((file) => [file.path, file.contentKind])).toEqual([
    [`${CANVAS}/trip/app.publish.json`, "text"],
    [`${CANVAS}/trip/main.ts`, "text"],
  ]);
  expect(new TextDecoder().decode(sent.files[1]!.bytes)).toBe(
    "document.body.textContent = 'trip';",
  );
  expect(await m.invoke({ action: "listLocal", appRoot: "trip" })).toMatchObject({
    publications: [],
  });
  // The same files under the same operation are the same offer. Changed files are another.
  await m.offer();
  await writeFile(join(m.folder, "trip", "main.ts"), "document.body.textContent = 'new';");
  await m.offer();
  const [first, again, changed] = m.propose.mock.calls.map(([, input]) => input.submitId);
  expect(again).toBe(first);
  expect(changed).not.toBe(first);
}, 60_000);

it("sends data and images only when the person listed the app's files", async () => {
  const m = await sharedCanvas();
  const manifest = join(m.folder, "trip", "app.publish.json");
  const { inputs: _, ...unlisted } = JSON.parse(await readFile(manifest, "utf8"));
  const names = async (listed: Record<string, unknown>) => {
    await writeFile(manifest, JSON.stringify(listed));
    await m.offer();
    return m.propose.mock.calls.at(-1)![1].files.map((file) => file.path.split("/").at(-1));
  };
  await writeFile(join(m.folder, "trip", "types.ts"), "export type Trip = string;");
  expect(await names(unlisted)).toEqual(["app.publish.json", "main.ts", "types.ts"]);

  // Tailwind reads every JSON file in the folder, so what the build read doesn't tell them apart.
  await writeFile(join(m.folder, "trip", "main.css"), '@import "tailwindcss";');
  await writeFile(
    join(m.folder, "trip", "main.ts"),
    'import "./main.css"; import used from "./used.json"; document.body.textContent = used.name;',
  );
  await writeFile(join(m.folder, "trip", "used.json"), '{"name":"Trip"}');
  await writeFile(join(m.folder, "trip", "export.json"), '{"mine":"private"}');
  m.propose.mockClear();
  await expect(names(unlisted)).rejects.toThrow(
    "trip/export.json may not be part of the app, so dohc didn't send it. List the app's files in inputs in trip/app.publish.json, then offer it again.",
  );
  expect(m.propose).not.toHaveBeenCalled();
  expect(await names({ ...unlisted, inputs: ["main.ts", "main.css", "used.json"] })).toEqual([
    "app.publish.json",
    "main.css",
    "main.ts",
    "used.json",
  ]);
}, 60_000);

it("sends nothing when an app holds a likely secret, reaches outside its folder, or has no app.publish.json", async () => {
  const m = await sharedCanvas();
  await writeFile(
    join(m.folder, "trip", "main.ts"),
    `const key = "ghp_${"a1B2".repeat(9)}"; document.body.textContent = key;`,
  );
  await expect(m.offer()).rejects.toThrow(/trip\/main\.ts looks like it holds a secret/);

  await m.writeApp("other", { datasetId: id(1), operations: ["read"] });
  await m.writeApp("linked", { datasetId: id(1), operations: ["read"] });
  await rm(join(m.folder, "linked"), { recursive: true });
  await symlink(join(m.folder, "other"), join(m.folder, "linked"), "junction");
  await expect(m.offer("linked")).rejects.toThrow();

  // A link inside the folder can point at a file the app may not send.
  await m.writeApp("alias", { datasetId: id(1), operations: ["read"] });
  await mkdir(join(m.folder, "alias", ".private"));
  await writeFile(join(m.folder, "alias", ".private", "keys.json"), "{}");
  await symlink(join(m.folder, "alias", ".private"), join(m.folder, "alias", "lib"), "junction");
  const manifest = join(m.folder, "alias", "app.publish.json");
  await writeFile(
    manifest,
    JSON.stringify({
      ...JSON.parse(await readFile(manifest, "utf8")),
      inputs: ["main.ts", "lib/keys.json"],
    }),
  );
  await expect(m.offer("alias")).rejects.toThrow("alias/lib/keys.json is a link to another file.");

  await mkdir(join(m.folder, "plain"));
  await writeFile(join(m.folder, "plain", "index.html"), "<!doctype html><p>Hi</p>");
  await expect(m.offer("plain")).rejects.toThrow(/Add an app\.publish\.json to plain/);
  await expect(m.offer("../local")).rejects.toThrow();
  await expect(m.offer("trip/main.ts")).rejects.toThrow(/folder name/);
  expect(m.propose).not.toHaveBeenCalled();
}, 60_000);

it("refuses an offer when the canvas has something by that name, whatever its case", async () => {
  const m = await sharedCanvas();
  await mkdir(join(m.workspace.rootPath, CANVAS, "Trip"));
  await expect(m.offer()).rejects.toThrow("The canvas already has something named trip.");
  expect(m.propose).not.toHaveBeenCalled();
}, 60_000);

it("takes an offer only from a person the canvas is shared with by name at Edit", async () => {
  const m = await sharedCanvas();
  const before = structuredClone(m.shareView);
  const selector = before.grantedSelector;
  for (const [change, refusal] of [
    [{ grantedSelector: { ...selector, access: "view" } }, /need Edit access/],
    [{ grantedSelector: { ...selector, access: "comment" } }, /need Edit access/],
    [{ grantedSelector: { ...selector, paths: ["trips"] } }, /by name/],
    [{ grantedSelector: { ...selector, paths: [CANVAS, `canvas-${id(71)}`] } }, /by name/],
    [{ grantedSelector: { ...selector, versionId: "v-1" } }, /by name/],
    [{ fromLink: true }, /by name/],
    [{ ended: true }, /by name/],
    [
      { grantedSelector: { ...selector, paths: [], wholeWorkspace: true } },
      /share the app with its members instead/,
    ],
  ] as Array<[Partial<typeof m.shareView>, RegExp]>) {
    Object.assign(m.shareView, change);
    await expect(m.offer(), JSON.stringify(change)).rejects.toThrow(refusal);
    Object.assign(m.shareView, structuredClone(before));
    delete m.shareView.ended;
  }
  expect(m.propose).not.toHaveBeenCalled();
});

it("says when a Personal app waits, until the person allows it, its source asks for less or its folder goes", async () => {
  const m = await tripApp();
  await m.save(["read"]);
  await expect(m.approve("trip", "agent")).rejects.toThrow(APP_ACCESS);
  expect([...m.waiting]).toEqual([["trip", "It asks to use Trips."]]);
  await m.approve("trip");
  expect(m.waiting.size).toBe(0);

  await m.save(["read", "edit"]);
  await expect(m.approve("trip", "agent")).rejects.toThrow(APP_ACCESS);
  expect(m.waiting.get("trip")).toBe('It asks to run "edit" in Trips.');
  await m.save(["read"]);
  await m.invoke({ action: "prepareLocal", appRoot: "trip" }, "window");
  expect(m.waiting.size).toBe(0);

  await m.save(["read", "edit"]);
  await expect(m.approve("trip", "agent")).rejects.toThrow(APP_ACCESS);
  await rm(join(m.directory, "personal-apps", "local", "trip"), { recursive: true });
  await m.check();
  expect(m.waiting.size).toBe(0);

  await m.save(["read", "edit"]);
  await expect(m.approve("trip", "agent")).rejects.toThrow(APP_ACCESS);
  const { approval } = await m.check();
  await m.invoke(
    {
      action: "withdraw",
      publicationId: approval!.publicationId,
      expectedAuthorityRevision: approval!.authorityRevision,
    },
    "window",
  );
  expect(m.waiting.size).toBe(0);
}, 60_000);

it("ends the wait of a Personal app never approved, once its folder is gone", async () => {
  const m = await tripApp();
  await m.save(["read"]);
  await expect(m.approve("trip", "agent")).rejects.toThrow(APP_ACCESS);
  await rm(join(m.directory, "personal-apps", "local", "trip"), { recursive: true });
  await expect(m.check()).rejects.toThrow("exactly as personalFolder lists it");
  expect(m.waiting.size).toBe(0);
}, 60_000);

it("keeps a Personal app's wait while its folder can't be read", async () => {
  const m = await tripApp();
  await m.save(["read"]);
  await m.approve("trip");
  await m.save(["read", "edit"]);
  await expect(m.approve("trip", "agent")).rejects.toThrow(APP_ACCESS);
  const folder = join(m.directory, "personal-apps", "local", "trip");
  await withUnreadablePath(folder, async () => {
    expect((await m.check()).source).toBeUndefined();
    expect(m.waiting.size).toBe(1);
  });
}, 60_000);
