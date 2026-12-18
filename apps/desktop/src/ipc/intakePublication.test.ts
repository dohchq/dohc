import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { hashLinkBearer } from "../../../../services/sync-relay/src/linkSecurity";
import { createSyncRelayHandler } from "../../../../services/sync-relay/src/server";
import { openSyncRelayStorage } from "../../../../services/sync-relay/src/storage";
import type { StorageContext } from "../../../../services/sync-relay/src/storage/context";
import { appViewOperations } from "./bridgeContract";
import {
  createIntakePublication,
  drainLocalIntakesBeforeSync,
  UPLOAD_CONCURRENCY,
  uploadFiles,
} from "./intakePublication";
import type { RegistryEntry } from "../workspaces/registryStore";
import { compileClosedApp } from "../workspaces/closedAppCompiler";
import { generateDatasetFormSources } from "../workspaces/datasetFormGenerator";
import { generateFieldMigration } from "../workspaces/datasetFieldMigration";
import { generateDatasetSources } from "../workspaces/datasetGenerator";
import { createLocalDatasetHost, type LocalDatasetHost } from "../workspaces/localDatasetHost";
import { sendCollectionsUp } from "../workspaces/collectionMove";
import { createRemoteDatasetData } from "../workspaces/remoteDataset";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { unguardedCollections } from "../testing/collectionsHolder";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("only the active home can confirm a prepared intake, without supplying an account, list or grant", () => {
  const { guard, payload } = appViewOperations.publishIntake;
  expect(guard).toBe("active-workspace");
  const input = { action: "publish", workspaceId: "home", digest: "a".repeat(64) };
  expect(payload.parse(input)).toEqual(input);
  for (const extra of [
    { datasetId: "other" },
    { userId: "owner" },
    { grantId: "other" },
    { url: "https://example.test" },
    { digest: undefined },
  ])
    expect(payload.safeParse({ ...input, ...extra }).success).toBe(false);
});

test("rejects a switched, connected, paused or received home before loading credentials or publishing anything", async () => {
  const workspace = {
    workspaceId: "home",
    kind: "personal",
    mode: "local-first",
    rootPath: "original",
    attachmentId: Symbol(),
  } as const;
  let current: RegistryEntry | null = workspace;
  const stop = vi.fn(async (): Promise<never> => {
    throw new Error("Unexpected side effect");
  });
  const publish = createIntakePublication({
    findWorkspace: () => current,
    compile: stop,
    withAdapter: stop,
    flushCapture: stop,
    currentCredentialGeneration: () => 1,
    relayJson: stop,
    upload: stop,
    credentials: stop,
    hostForWorkspace: stop,
    storeExists: stop,
  });
  const operation = {
    workspace,
    session: { generation: 1 },
    signal: new AbortController().signal,
    assertCurrent: () => {},
  };
  const remote = { serverUrl: "https://example.test", ownerUserId: "owner" };
  for (const value of [
    null,
    { ...workspace, remote },
    { ...workspace, pausedRemote: remote },
    { ...workspace, joinBootstrapPending: true as const },
    { ...workspace, kind: "shared" as const },
    { ...workspace, mode: "cloud-only" as const },
    {
      ...workspace,
      shareView: {
        shareId: "other",
        granterEmail: null,
        genericChatWritable: false,
        grantedSelector: { paths: ["other"], versionId: null, access: "view" as const },
      },
    },
  ]) {
    current = value;
    await expect(
      publish({ workspaceId: "home", action: "review", appRoot: "form" }, operation, 1),
    ).rejects.toThrow("original local workspace");
  }
  current = workspace;
  await expect(
    publish({ workspaceId: "another-home", action: "receive" }, operation, 1),
  ).rejects.toThrow("original local workspace");
  expect(stop).not.toHaveBeenCalled();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

test("uploads overlap but never more than four at a time", async () => {
  const files = Array.from({ length: 10 }, (_, i) => i);
  const gates = files.map(deferred);
  const started: number[] = [];
  let inFlight = 0;
  let most = 0;
  const done = uploadFiles(
    files,
    async (file) => {
      started.push(file);
      most = Math.max(most, ++inFlight);
      await gates[file]!.promise;
      inFlight--;
    },
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3]));
  for (const gate of gates) {
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await done;
  expect(started.sort((a, b) => a - b)).toEqual(files);
  expect(most).toBe(UPLOAD_CONCURRENCY);
  expect(UPLOAD_CONCURRENCY).toBe(4);
});

test("a failed upload cancels its siblings and reports only after every started upload settles", async () => {
  const slow = deferred();
  const started: number[] = [];
  const aborted: number[] = [];
  let slowSettled = false;
  let rejected = false;
  const done = uploadFiles(
    [0, 1, 2, 3, 4, 5],
    async (file, signal) => {
      started.push(file);
      if (file === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        throw new Error("upload 0 failed");
      }
      if (file === 1) {
        // An upload that is slow to notice the abort still finishes before the failure is reported.
        await slow.promise;
        slowSettled = true;
        return;
      }
      await new Promise((_, reject) =>
        signal.addEventListener("abort", () => {
          aborted.push(file);
          reject(new Error(`upload ${file} stopped`));
        }),
      );
    },
    new AbortController().signal,
  ).catch((error: unknown) => {
    rejected = true;
    throw error;
  });
  await vi.waitFor(() => expect(aborted.sort()).toEqual([2, 3]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(rejected).toBe(false);
  slow.resolve();
  await expect(done).rejects.toThrow("upload 0 failed");
  expect(slowSettled).toBe(true);
  expect(started.sort()).toEqual([0, 1, 2, 3]);
});

test("a caller's abort reaches every upload and the listener is removed afterwards", async () => {
  const parent = new AbortController();
  const remove = vi.spyOn(parent.signal, "removeEventListener");
  const done = uploadFiles(
    [0, 1],
    (_file, signal) =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason as Error)),
      ),
    parent.signal,
  );
  parent.abort(new Error("window closed"));
  await expect(done).rejects.toThrow("window closed");
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
});

test("link checks the link and the app publications together and waits for both on failure", async () => {
  const workspace = {
    workspaceId: "home",
    kind: "personal",
    mode: "local-first",
    rootPath: "original",
    attachmentId: Symbol(),
  } as const;
  const credentials: CloudCredentials = {
    serverUrl: "https://relay.test",
    relayUrl: "https://relay.test",
    userId: "owner",
    email: "owner@example.test",
    token: "owner",
  };
  const record = {
    deploymentId: "deployment",
    appRoot: "form",
    serverUrl: credentials.serverUrl,
    relayUrl: credentials.relayUrl,
    userId: credentials.userId,
    phase: "live",
    publicationId: "a".repeat(64),
    grant: { shareId: "share", grantId: "grant" },
    remote: { revision: 1, revisionSha256: "b".repeat(64), readId: "read", deleteId: "delete" },
    local: { datasetId: "list" },
    files: [],
    fields: [],
    digest: "c".repeat(64),
  };
  const host = { intakes: { list: () => [record] } } as unknown as LocalDatasetHost;
  const linksAnswer = deferred();
  const requested: string[] = [];
  let linksSignal: AbortSignal | undefined;
  let linksSettled = false;
  const relayJson = vi.fn(async (_creds: CloudCredentials, path: string, init?: RequestInit) => {
    requested.push(path);
    if (path.endsWith("/shares/links")) {
      linksSignal = init!.signal!;
      await linksAnswer.promise;
      linksSettled = true;
      throw new Error("links unavailable");
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    throw new Error("publications unavailable");
  });
  const stop = async (): Promise<never> => {
    throw new Error("Unexpected side effect");
  };
  const publish = createIntakePublication({
    findWorkspace: () => workspace,
    compile: stop,
    withAdapter: stop,
    flushCapture: stop,
    currentCredentialGeneration: () => 1,
    relayJson: relayJson as never,
    upload: stop,
    credentials: async () => credentials,
    hostForWorkspace: async () => host,
    storeExists: async () => true,
  });
  let rejected = false;
  const done = publish(
    { workspaceId: "home", action: "link", deploymentId: "deployment" },
    {
      workspace,
      session: { generation: 1 },
      signal: new AbortController().signal,
      assertCurrent: () => {},
    },
    1,
  ).catch((error: unknown) => {
    rejected = true;
    throw error;
  });
  await vi.waitFor(() =>
    expect(requested).toEqual([
      "/sync/deployment/shares/links",
      "/sync/deployment/app-publications?appRoot=app",
    ]),
  );
  await vi.waitFor(() => expect(linksSignal?.aborted).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(rejected).toBe(false);
  linksAnswer.resolve();
  await expect(done).rejects.toThrow("publications unavailable");
  expect(linksSettled).toBe(true);
});

test("end-to-end: broader fields + null fidelity, in-place frontend & schema updates keeping exact URL, A->B->A revert, and post-sync delivery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dohc-intake-e2e-"));
  const workspaceRoot = join(dir, "home");
  const relayDir = join(dir, "relay");
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));

  const workspaceId = randomUUID();
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const [DATASET, TABLE, PK, NAME, QTY, SIZE, DATE, CREATE, LIST] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(
    id,
  ) as [string, string, string, string, string, string, string, string, string];

  const limits = { maxFiles: 40, maxMetadataBytes: 256 * 1024, maxBundleBytes: 2 * 1024 * 1024 };
  const linkKey = "intake-integration-key";
  const storage = openSyncRelayStorage(join(relayDir, "relay.sqlite")) as StorageContext;
  let now = 1_000;
  const relayHost = await storage.createDatasetHost({
    publicEditRelease: undefined,
    directory: relayDir,
    blobDirectory: join(relayDir, "blobs"),
    limits,
    nowMs: () => now,
    onShutdownError(error) {
      throw error;
    },
  });
  cleanups.push(async () => {
    await relayHost.close();
    storage.close();
  });
  const relayHandler = createSyncRelayHandler({
    storage,
    datasetHost: relayHost,
    appPublicationLimits: limits,
    linkKey,
    shareWebOrigin: "https://viewer.test",
    nowMs: () => now,
    resolveActor(request, wsId) {
      const auth = request.headers.get("authorization");
      if (!auth?.startsWith("Bearer ")) throw new Error("Unauthorized");
      return { workspaceId: wsId, userId: auth.slice(7) };
    },
  });

  const ownerCreds: CloudCredentials = {
    serverUrl: "https://relay.test",
    relayUrl: "https://relay.test",
    userId: "owner-1",
    email: "owner@example.test",
    token: "owner-1",
  };
  let activeCreds: CloudCredentials | null = ownerCreds;

  const relayStream = async (creds: CloudCredentials, path: string, init: RequestInit) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.set("authorization", `Bearer ${creds.token}`);
    const req = new Request(`https://relay.test${path}`, {
      ...init,
      headers: reqHeaders,
      ...(init.body && typeof init.body !== "string" && !(init.body instanceof Uint8Array)
        ? ({ duplex: "half" } as RequestInit)
        : {}),
    });
    const res = await relayHandler(req);
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try {
        const parsed = JSON.parse(text) as { message?: string };
        if (parsed.message) msg = parsed.message;
      } catch {}
      throw new Error(msg || `HTTP ${res.status}`);
    }
    return text ? JSON.parse(text) : null;
  };
  let injectBeforeFirstPrepareMigration: (() => Promise<void>) | null = null;
  let injectBeforeNextBackendActivate: (() => Promise<void>) | null = null;
  let dropNextBackendActivateResponse = false;
  let prepareMigrationCalls = 0;
  const relayJson = async (
    creds: CloudCredentials,
    path: string,
    init?: {
      method?: string;
      body?: string;
      signal?: AbortSignal;
      headers?: Record<string, string>;
    },
  ) => {
    if (path.endsWith("/prepare-migration")) {
      prepareMigrationCalls += 1;
      if (injectBeforeFirstPrepareMigration) {
        const hook = injectBeforeFirstPrepareMigration;
        injectBeforeFirstPrepareMigration = null;
        await hook();
      }
    }
    if (
      injectBeforeNextBackendActivate &&
      (init?.method ?? (init?.body === undefined ? "GET" : "POST")) === "POST" &&
      path.endsWith("/backend/activate")
    ) {
      const hook = injectBeforeNextBackendActivate;
      injectBeforeNextBackendActivate = null;
      await hook();
    }
    const req = new Request(`https://relay.test${path}`, {
      method: init?.method ?? (init?.body === undefined ? "GET" : "POST"),
      headers: {
        authorization: `Bearer ${creds.token}`,
        ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
        ...init?.headers,
      },
      ...(init?.body !== undefined ? { body: init.body } : {}),
    });
    const res = await relayHandler(req);
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try {
        const parsed = JSON.parse(text) as { message?: string };
        if (parsed.message) msg = parsed.message;
      } catch {}
      throw new Error(msg || `HTTP ${res.status}`);
    }
    if (
      dropNextBackendActivateResponse &&
      (init?.method ?? (init?.body === undefined ? "GET" : "POST")) === "POST" &&
      path.endsWith("/backend/activate")
    ) {
      dropNextBackendActivateResponse = false;
      throw new Error("Simulated lost HTTP response after backend/activate.");
    }
    return text ? JSON.parse(text) : null;
  };
  const upload = async (
    creds: CloudCredentials,
    wsId: string,
    sha256: string,
    bytes: Uint8Array,
  ) => {
    const res = await relayHandler(
      new Request(`https://relay.test/sync/${wsId}/blobs/${sha256}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${creds.token}`,
          "content-type": "application/octet-stream",
        },
        body: Uint8Array.from(bytes),
      }),
    );
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  };

  await openedLocalState({ workspaceId, rootPath: workspaceRoot });
  const localHost: LocalDatasetHost = await createLocalDatasetHost({
    workspaceId,
    workspaceRoot,
    holder: unguardedCollections,
    localPersonId: () => "person-local",
    compile: async (source) => source,
  });
  cleanups.push(() => localHost.close());

  const definition: DatasetDefinition = {
    formatVersion: 1,
    datasetId: DATASET,
    name: "Orders",
    schemaPath: "orders/schema.sql",
    operationsPath: "orders/operations.js",
    tables: [
      {
        tableId: TABLE,
        name: "Orders",
        sqlName: "orders",
        primaryKey: "id",
        fields: [
          { fieldId: PK, name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
          {
            fieldId: NAME,
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
          {
            fieldId: QTY,
            name: "Qty",
            sqlColumn: "qty",
            type: "number",
            required: false,
            unique: false,
            default: 2,
          },
          {
            fieldId: SIZE,
            name: "Size",
            sqlColumn: "size",
            type: "select",
            required: false,
            unique: false,
            options: ["S", "M", "L"],
            default: "M",
          },
          {
            fieldId: DATE,
            name: "Date",
            sqlColumn: "due_date",
            type: "date",
            required: false,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: CREATE,
        name: "orders.create",
        label: "Place order",
        tableId: TABLE,
        kind: "create",
        access: "link",
        readOnly: false,
        fieldIds: [NAME, QTY, SIZE, DATE],
      },
      {
        operationId: LIST,
        name: "orders.list",
        label: "List orders",
        tableId: TABLE,
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [PK, NAME, QTY, SIZE, DATE],
      },
    ],
  };

  const generatedDataset = generateDatasetSources(definition);
  const sources = new Map<string, string>(Object.entries(generatedDataset.files));
  const preparedDataset = await localHost.prepare({
    descriptorPath: "orders/dataset.json",
    adapter: sourceCaptureAdapter(sources, { workspaceId }),
  });
  let approvedDataset = await localHost.approve({
    preparationId: preparedDataset.preparationId,
    revisionSha256: preparedDataset.revision.revisionSha256,
  });

  const appRoot = "order-form";
  const writeForm = (fieldIds: string[], marker: string) => {
    const generatedForm = generateDatasetFormSources({
      approvedRevision: approvedDataset,
      datasetPath: "orders/dataset.json",
      tableId: TABLE,
      createOperationId: CREATE,
      appRoot,
      fieldIds,
    });
    for (const [path, text] of Object.entries(generatedForm.files)) {
      sources.set(`${appRoot}/${path}`, path === "frontend.js" ? `${text}\n// ${marker}\n` : text);
    }
  };
  writeForm([NAME, QTY, SIZE], "v1");

  let entry: RegistryEntry = {
    workspaceId,
    kind: "personal",
    mode: "local-first",
    rootPath: workspaceRoot,
  };
  const attachmentId = Symbol("home");
  const operation = () => ({
    workspace: { ...entry, attachmentId },
    session: { generation: 1 },
    signal: new AbortController().signal,
    assertCurrent() {},
  });

  const publishIntake = createIntakePublication({
    findWorkspace: (idLookup) => (idLookup === workspaceId ? entry : null),
    compile: compileClosedApp,
    withAdapter: async (_ws, work) => work(sourceCaptureAdapter(sources, { workspaceId })),
    flushCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
    currentCredentialGeneration: () => 1,
    relayJson,
    upload,
    credentials: async () => activeCreds,
    hostForWorkspace: async () => localHost,
    storeExists: async () => true,
  });

  // 1. Review and publish v1 (Name, Qty with default 2, Size with default M).
  const rev1 = await publishIntake({ workspaceId, action: "review", appRoot }, operation(), 1);
  expect(rev1.review?.fields.map((f) => [f.name, f.type, f.hasDefault])).toEqual([
    ["Name", "text", undefined],
    ["Qty", "number", true],
    ["Size", "select", true],
  ]);
  const pub1 = await publishIntake(
    { workspaceId, action: "publish", digest: rev1.review!.digest },
    operation(),
    1,
  );
  expect(pub1.items).toHaveLength(1);
  const deploymentId = pub1.items[0]!.deploymentId;
  const link1 = (await publishIntake({ workspaceId, action: "link", deploymentId }, operation(), 1))
    .link!;
  const originalLinkPubId = link1.publicationId;

  // Create visitor session on the intake grant.
  const grant = localHost.intakes.list()[0]!.grant!;
  const visitorToken = "V".repeat(43);
  storage.mintLinkSession({
    session: {
      sessionId: "visitor-1",
      capabilityHash: hashLinkBearer(visitorToken, linkKey),
      grantId: grant.grantId,
      generation: 1,
      mintedAtMs: now,
      expiresAtMs: now + 60 * 60_000,
    },
  });
  const visitorHeaders = {
    authorization: `LinkCapability ${visitorToken}`,
    "x-dohc-link-profile-secret": "P".repeat(43),
  };
  const openOriginalUrl = async () => {
    const res = await relayHandler(
      new Request(`https://relay.test/sync/link/app-publications/${originalLinkPubId}`, {
        headers: visitorHeaders,
      }),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as { publicationId: string; authorityRevision: number };
  };
  const submitViaOriginalUrl = async (key: string, values: Record<string, unknown>) => {
    const current = await openOriginalUrl();
    const res = await relayHandler(
      new Request(
        `https://relay.test/sync/link/app-publications/${current.publicationId}/backend/invoke`,
        {
          method: "POST",
          headers: { ...visitorHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            authorityRevision: current.authorityRevision,
            operation: "orders.create",
            input: { values },
            idempotencyKey: key,
          }),
        },
      ),
    );
    expect(res.status).toBe(200);
  };

  // 2. Visitor submits explicit null for optional defaulted Qty & Size -> preserved as null locally!
  await submitViaOriginalUrl("sub-1", { [NAME]: "Ada", [QTY]: null, [SIZE]: null });
  await publishIntake({ workspaceId, action: "receive" }, operation(), 1);
  const localRows = async () =>
    (
      (
        await localHost.query({
          datasetId: DATASET,
          revision: approvedDataset.revision,
          revisionSha256: approvedDataset.revisionSha256,
          operationId: LIST,
          idempotencyKey: randomUUID(),
          input: {},
        })
      ).result as { rows: Array<{ values: Record<string, unknown> }> }
    ).rows.map((r) => r.values);
  expect(await localRows()).toEqual([
    expect.objectContaining({ [NAME]: "Ada", [QTY]: null, [SIZE]: null }),
  ]);

  // 3. Frontend-only in-place update -> same linkPublicationId!
  writeForm([NAME, QTY, SIZE], "v2-frontend");
  const rev2 = await publishIntake({ workspaceId, action: "review", appRoot }, operation(), 1);
  expect(rev2.review!.digest).not.toBe(pub1.items[0]!.digest);
  await publishIntake(
    { workspaceId, action: "publish", digest: rev2.review!.digest },
    operation(),
    1,
  );
  const link2 = (await publishIntake({ workspaceId, action: "link", deploymentId }, operation(), 1))
    .link!;
  expect(link2.publicationId).toBe(originalLinkPubId);
  expect(link2.url).toBe(link1.url);
  expect(localHost.intakes.list()[0]!.remote.revision).toBe(1);

  // 4. Schema in-place update (adding Date field) with:
  //    (a) a queued submission AND a mid-flight submission arriving right before prepare-migration, AND
  //    (b) a simulated lost HTTP response AFTER backend/activate SUCCEEDED on the relay!
  //    Verifies: (i) digest stayed at prior activated digest (Update stays offered),
  //    (ii) local record already has rev 2 + Date field so a visitor submitting Date right now
  //    delivers cleanly via receive() (and would also drain cleanly on End link!), AND
  //    (iii) retrying review+publish finishes cleanly with ZERO extra migrations!
  await submitViaOriginalUrl("sub-before-schema-update", { [NAME]: "Grace", [QTY]: 4 });
  writeForm([NAME, QTY, SIZE, DATE], "v3-schema");
  const digestBeforeV3 = localHost.intakes.list()[0]!.digest;
  const rev3 = await publishIntake({ workspaceId, action: "review", appRoot }, operation(), 1);
  prepareMigrationCalls = 0;
  injectBeforeFirstPrepareMigration = async () => {
    await submitViaOriginalUrl("sub-midflight-migration", { [NAME]: "Hedy", [QTY]: 5 });
  };
  dropNextBackendActivateResponse = true;
  await expect(
    publishIntake({ workspaceId, action: "publish", digest: rev3.review!.digest }, operation(), 1),
  ).rejects.toThrow(/Simulated lost HTTP response after backend\/activate/);
  expect(prepareMigrationCalls).toBe(2);
  expect(localHost.intakes.list()[0]!.remote.revision).toBe(2);
  expect(localHost.intakes.list()[0]!.digest).toBe(digestBeforeV3);
  // Even BEFORE the owner retries Update, backend/activate already succeeded on the relay:
  // a visitor submits the new Date field, and receive() delivers it cleanly without failing!
  await submitViaOriginalUrl("sub-after-lost-activate-response", {
    [NAME]: "Linus",
    [QTY]: 3,
    [SIZE]: "L",
    [DATE]: "2026-12-25",
  });
  const receiveBeforeRetry = await publishIntake(
    { workspaceId, action: "receive" },
    operation(),
    1,
  );
  expect(receiveBeforeRetry.items[0]!.problem).toBeUndefined();
  expect(await localRows()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ [NAME]: "Linus", [QTY]: 3, [SIZE]: "L", [DATE]: "2026-12-25" }),
    ]),
  );

  // Crash recovery: re-review & re-publish confirms activation with ZERO extra migrations!
  prepareMigrationCalls = 0;
  const rev3Recover = await publishIntake(
    { workspaceId, action: "review", appRoot },
    operation(),
    1,
  );
  await publishIntake(
    { workspaceId, action: "publish", digest: rev3Recover.review!.digest },
    operation(),
    1,
  );
  expect(prepareMigrationCalls).toBe(0);
  expect(localHost.intakes.list()[0]!.remote.revision).toBe(2);
  expect(localHost.intakes.list()[0]!.digest).toBe(rev3Recover.review!.digest);
  // Both pre-update and mid-flight submissions were drained before migration, not lost!
  expect(await localRows()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ [NAME]: "Grace", [QTY]: 4, [SIZE]: "M" }),
      expect.objectContaining({ [NAME]: "Hedy", [QTY]: 5, [SIZE]: "M" }),
    ]),
  );
  const link3 = (await publishIntake({ workspaceId, action: "link", deploymentId }, operation(), 1))
    .link!;
  expect(link3.publicationId).toBe(originalLinkPubId);

  // 5. A -> B -> A frontend revert on rev 2 exercises reactivate while keeping the exact same URL!
  const v3PubId = (await openOriginalUrl()).publicationId;
  writeForm([NAME, QTY, SIZE, DATE], "v4-temp");
  const rev4 = await publishIntake({ workspaceId, action: "review", appRoot }, operation(), 1);
  await publishIntake(
    { workspaceId, action: "publish", digest: rev4.review!.digest },
    operation(),
    1,
  );
  expect((await openOriginalUrl()).publicationId).not.toBe(v3PubId);
  writeForm([NAME, QTY, SIZE, DATE], "v3-schema");
  const revBack = await publishIntake({ workspaceId, action: "review", appRoot }, operation(), 1);
  await publishIntake(
    { workspaceId, action: "publish", digest: revBack.review!.digest },
    operation(),
    1,
  );
  expect((await openOriginalUrl()).publicationId).toBe(v3PubId);
  const linkBack = (
    await publishIntake({ workspaceId, action: "link", deploymentId }, operation(), 1)
  ).link!;
  expect(linkBack.publicationId).toBe(originalLinkPubId);

  // 5b. Concurrent local migration adding a default on Date while activation is in flight:
  // mergedDelivery must rebuild against the latest local revision so hasDefault=true is preserved
  // and an explicit null submission is NOT overwritten by the new default!
  writeForm([NAME, QTY, SIZE, DATE], "v5-concurrent-default");
  const rev5 = await publishIntake({ workspaceId, action: "review", appRoot }, operation(), 1);
  injectBeforeNextBackendActivate = async () => {
    const prevArt = localHost.approvedArtifacts(DATASET);
    const nextDef = structuredClone(prevArt.revision.definition);
    const dateField = nextDef.tables[0]!.fields.find(
      (f) => f.type !== "button" && f.fieldId === DATE,
    )!;
    if (dateField.type === "button") throw new Error("Expected column field.");
    Object.assign(dateField, { default: "2026-01-01" });
    const nextGen = generateDatasetSources(nextDef);
    const { migrationSql } = generateFieldMigration({
      previous: prevArt.revision.definition,
      next: nextDef,
      schemaSql: prevArt.schemaSql,
      tableId: TABLE,
      field: dateField,
      numberMarks: { group: ",", decimal: "." },
    });
    const migSources = new Map(Object.entries(nextGen.files));
    migSources.set("orders/migration.sql", migrationSql);
    const migPrep = await localHost.prepareMigration({
      datasetId: DATASET,
      descriptorPath: "orders/dataset.json",
      migrationPath: "orders/migration.sql",
      adapter: sourceCaptureAdapter(migSources, { workspaceId }),
    });
    approvedDataset = (
      await localHost.approveMigration({
        preparationId: migPrep.preparationId,
        revisionSha256: migPrep.revision.revisionSha256,
        approvalDigest: migPrep.approvalDigest,
      })
    ).revision;
  };
  await publishIntake(
    { workspaceId, action: "publish", digest: rev5.review!.digest },
    operation(),
    1,
  );
  const savedAfterConcurrentMig = localHost.intakes.list()[0]!;
  expect(savedAfterConcurrentMig.local.revision).toBe(2);
  expect(savedAfterConcurrentMig.fields.find((f) => f.fieldId === DATE)!.hasDefault).toBe(true);
  await submitViaOriginalUrl("sub-null-date-after-concurrent-default", {
    [NAME]: "Mary",
    [QTY]: 2,
    [DATE]: null,
  });
  await publishIntake({ workspaceId, action: "receive" }, operation(), 1);
  expect(await localRows()).toEqual(
    expect.arrayContaining([expect.objectContaining({ [NAME]: "Mary", [QTY]: 2, [DATE]: null })]),
  );

  // 6. Enable sync while form is still published!
  // Mismatched account is refused cleanly.
  await expect(
    drainLocalIntakesBeforeSync({
      workspace: entry,
      credentials: { ...ownerCreds, userId: "other-user" },
      credentialGeneration: 1,
      signal: new AbortController().signal,
      deps: {
        currentCredentialGeneration: () => 1,
        relayJson,
        findWorkspace: (idLookup) => (idLookup === workspaceId ? entry : null),
        hostForWorkspace: async () => localHost,
      },
    }),
  ).rejects.toThrow(/Sign in to the account that published order-form/);

  // Queue one more pre-sync submission, drain before sync, claim workspace, and send Collections up!
  await submitViaOriginalUrl("sub-just-before-sync", { [NAME]: "Margaret", [QTY]: 1 });
  await drainLocalIntakesBeforeSync({
    workspace: entry,
    credentials: ownerCreds,
    credentialGeneration: 1,
    signal: new AbortController().signal,
    deps: {
      currentCredentialGeneration: () => 1,
      relayJson,
      findWorkspace: (idLookup) => (idLookup === workspaceId ? entry : null),
      hostForWorkspace: async () => localHost,
    },
  });
  expect(await localRows()).toHaveLength(6);

  await relayJson(ownerCreds, "/sync/workspaces", { body: JSON.stringify({ workspaceId }) });
  const unsent = await sendCollectionsUp({
    local: localHost,
    workspaceId,
    relayStream,
    currentCredentialGeneration: () => 1,
    server: async () => ({ credentials: ownerCreds, credentialGeneration: 1 }),
    signal: new AbortController().signal,
  });
  expect([...unsent.entries()]).toEqual([]);

  // Resuming a paused sync or retrying sync setup after a Collection already reached "imported"
  // (while workspace.remote is not installed yet) must NOT deadlock drainLocalIntakesBeforeSync!
  await submitViaOriginalUrl("sub-while-paused", { [NAME]: "Dorothy", [QTY]: 2, [SIZE]: "L" });
  await drainLocalIntakesBeforeSync({
    workspace: {
      ...entry,
      pausedRemote: { serverUrl: ownerCreds.serverUrl, ownerUserId: ownerCreds.userId },
    },
    credentials: ownerCreds,
    credentialGeneration: 1,
    signal: new AbortController().signal,
    deps: {
      currentCredentialGeneration: () => 1,
      relayJson,
      findWorkspace: (idLookup) =>
        idLookup === workspaceId
          ? {
              ...entry,
              pausedRemote: { serverUrl: ownerCreds.serverUrl, ownerUserId: ownerCreds.userId },
            }
          : null,
      hostForWorkspace: async () => localHost,
    },
  });

  // Mark workspace synced!
  entry = {
    ...entry,
    remote: { serverUrl: ownerCreds.serverUrl, ownerUserId: ownerCreds.userId },
  };

  // Both Dorothy (submitted while paused) and Katherine (submitted post-sync) deliver to the synced server!
  await submitViaOriginalUrl("sub-post-sync", { [NAME]: "Katherine", [QTY]: 7, [SIZE]: "S" });
  const postSyncReceive = await publishIntake({ workspaceId, action: "receive" }, operation(), 1);
  expect(postSyncReceive.items[0]!.problem).toBeUndefined();

  const remoteData = createRemoteDatasetData({
    workspaceId,
    credentials: ownerCreds,
    credentialGeneration: 1,
    currentCredentialGeneration: () => 1,
    assertCurrent() {},
    relayJson: relayStream,
    signal: new AbortController().signal,
  });
  const remoteRows = (
    (
      await remoteData.invoke({
        datasetId: DATASET,
        revision: approvedDataset.revision,
        revisionSha256: approvedDataset.revisionSha256,
        operationId: LIST,
        idempotencyKey: randomUUID(),
        input: {},
      })
    ).result as { rows: Array<{ values: Record<string, unknown> }> }
  ).rows.map((r) => r.values);
  expect(remoteRows).toHaveLength(8);
  expect(remoteRows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ [NAME]: "Ada", [QTY]: null, [SIZE]: null }),
      expect.objectContaining({ [NAME]: "Hedy", [QTY]: 5, [SIZE]: "M" }),
      expect.objectContaining({ [NAME]: "Mary", [QTY]: 2, [DATE]: null }),
      expect.objectContaining({ [NAME]: "Margaret", [QTY]: 1 }),
      expect.objectContaining({ [NAME]: "Dorothy", [QTY]: 2, [SIZE]: "L" }),
      expect.objectContaining({ [NAME]: "Katherine", [QTY]: 7, [SIZE]: "S" }),
    ]),
  );

  // End link still works cleanly on the synced home and removes the intake once drained!
  await publishIntake({ workspaceId, action: "end", deploymentId }, operation(), 1);
  const drained = await publishIntake({ workspaceId, action: "receive" }, operation(), 1);
  expect(drained.items).toEqual([]);
});
