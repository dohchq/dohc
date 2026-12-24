import { createHash } from "node:crypto";
import { join } from "node:path";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { type SourceCreationProgress } from "../workspaces/datasetSourceCreation";
import { invalidateDatasetAddresses } from "../workspaces/datasetAddress";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { describe, expect, it, vi } from "vitest";
import { isDatasetOwnerOnly, readError } from "./errorWords";
import { createDatasetHandler } from "./datasetIpc";
import { type LocalDatasetHost } from "../workspaces/localDatasetHost";
import { type AppDatasetCapability, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { reachingServer, type OwnerDatasetData } from "../workspaces/remoteDataset";
import type { NamedDatasetData } from "../workspaces/namedDataset";
import { DatasetResult, type DatasetPlace } from "@dohc/cli/dataset";
import { PersistentRuntimeError } from "@dohc/app-backend-runtime/persistent";

const datasetId = "00000000-0000-4000-8000-000000000001";

function fixture(
  remote?: OwnerDatasetData,
  named?: NamedDatasetData,
  automationName?: (
    workspace: { workspaceId: string },
    automationId: string,
  ) => Promise<string | null>,
  // Main's own host, which export opens first as main's does.
  localHost?: () => Promise<LocalDatasetHost>,
  collectionPlace?: () => Promise<DatasetPlace>,
  extra: Pick<
    Parameters<typeof createDatasetHandler>[0],
    | "historyPeople"
    | "readShareLinkPublication"
    | "withMainVersionLock"
    | "governanceForWorkspace"
    | "callerKey"
    | "signedInAccount"
    | "dataForWorkspace"
  > = {},
) {
  const abort = new AbortController();
  const workspace = { workspaceId: "workspace", shareView: undefined as unknown };
  let current = true;
  const definition: DatasetDefinition = {
    formatVersion: 1,
    datasetId,
    name: "Responses",
    schemaPath: "data/schema.sql",
    operationsPath: "data/operations.js",
    tables: [
      {
        tableId: "00000000-0000-4000-8000-000000000002",
        name: "Responses",
        sqlName: "responses",
        primaryKey: "id",
        fields: [
          {
            fieldId: "00000000-0000-4000-8000-000000000003",
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          {
            fieldId: "00000000-0000-4000-8000-000000000004",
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
        operationId: "00000000-0000-4000-8000-000000000005",
        name: "submit",
        label: "Submit",
        tableId: "00000000-0000-4000-8000-000000000002",
        kind: "create",
        access: "link",
        readOnly: false,
        fieldIds: ["00000000-0000-4000-8000-000000000004"],
      },
    ],
  };
  const revision = describeDatasetRevision({
    definition,
    revision: 1,
    schemaSql: "SCHEMA",
    operationSource: "OPERATIONS",
  });
  const host = {
    prepareRecovery: vi.fn(async () => ({
      transferId: datasetId,
      manifestSha256: "a".repeat(64),
      sourceCursor: {
        workspaceId: "workspace",
        datasetId,
        hostEpoch: "epoch",
        approvedRevisionHash: revision.revisionSha256,
        revision: 0,
        digest: "b".repeat(64),
      },
      revision,
    })),
    claimRecovery: vi.fn(),
    discardRecovery: vi.fn(async () => {}),
    list: vi.fn(() => ({ datasets: [], nextCursor: null })),
    invoke: vi.fn(async (_request: { signal: AbortSignal }) => ({
      result: [],
      revision: 1,
      replayed: false,
    })),
    approvedArtifacts: vi.fn(() => ({
      active: true,
      revision,
      schemaSql: "SCHEMA",
      operationSource: "OPERATIONS",
    })),
  };
  const createSources = vi.fn(
    async (
      _workspace: typeof workspace,
      files: Record<string, string>,
      _signal: AbortSignal,
      _progress?: SourceCreationProgress,
    ) => {
      for (const [path, source] of Object.entries(files)) sources.set(path, source);
      invalidateDatasetAddresses({ workspaceId: "workspace" });
    },
  );
  const flushSourceCapture = vi.fn(
    async (
      _workspace: typeof workspace,
      _signal: AbortSignal,
    ): Promise<import("../workspaces/datasetSourceCapture").SourceCaptureStatus> => ({
      heldFiles: [],
      deferredWrites: [],
    }),
  );
  const sources = new Map([["data/dataset.json", JSON.stringify(definition)]]);
  const sourceRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const adapter = sourceCaptureAdapter(sources, {
    workspaceId: "workspace",
    onRequest(method, params) {
      sourceRequests.push({ method, params });
    },
  });
  // Production reads null as an unavailable engine.
  const withAdapter = vi.fn(async (_workspace, work) => {
    const result = await work(adapter);
    if (result === null) throw Error("The workspace engine is unavailable. Reopen the workspace.");
    return result;
  });
  const handler = createDatasetHandler({
    flushSourceCapture,
    async withWorkspaceOperation(_caller: string, workspaceId, work) {
      if (workspaceId !== workspace.workspaceId) throw Error("wrong workspace");
      const result = await work({
        workspace,
        signal: abort.signal,
        assertCurrent() {
          if (!current) throw Error("stale workspace");
        },
      });
      if (!current) throw Error("stale workspace");
      return result;
    },
    hostForWorkspace: vi.fn(localHost ?? (async () => host as unknown as LocalDatasetHost)),
    ...(localHost
      ? {
          exportArchive: async () => {
            await localHost();
            return null;
          },
        }
      : {}),
    ...(remote ? { dataForWorkspace: async () => remote } : {}),
    ...(named ? { namedDataForWorkspace: async () => named } : {}),
    withAdapter,
    createSources,
    ...(automationName ? { automationName } : {}),
    ...(collectionPlace ? { collectionPlace } : {}),
    ...extra,
  });
  const createForm = {
    action: "createForm",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    revision: 1,
    revisionSha256: revision.revisionSha256,
    tableId: definition.tables[0]!.tableId,
    createOperationId: definition.operations[0]!.operationId,
    appRoot: "apps/form",
    fieldIds: definition.operations[0]!.fieldIds,
  };
  return {
    revision,
    sources,
    sourceRequests,
    handler,
    host,
    workspace,
    abort,
    createSources,
    createForm,
    flushSourceCapture,
    withAdapter,
    stale() {
      current = false;
    },
  };
}

it("does not treat a descriptor's ID as a grant", async () => {
  const remote = {
    invoke: vi.fn(async () => {
      throw Error("Dataset access denied");
    }),
  } as unknown as OwnerDatasetData;
  const f = fixture(remote);
  await expect(
    f.handler("agent", {
      action: "invoke",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      operationId: datasetId,
      revision: 1,
      revisionSha256: "a".repeat(64),
      input: {},
      idempotencyKey: "denied",
    }),
  ).rejects.toThrow("Dataset access denied");
  expect(f.host.invoke).not.toHaveBeenCalled();
});

it("refuses a Collection named by a path under shared-with-me, even when that path has an address", async () => {
  const shared = "shared-with-me/ana/data/dataset.json";
  const exportHost = vi.fn(async () => {
    throw Error("export opened the host");
  });
  for (const f of [fixture(), fixture(undefined, undefined, undefined, exportHost)]) {
    f.sources.set(shared, f.sources.get("data/dataset.json")!);
    f.sources.delete("data/dataset.json");
    invalidateDatasetAddresses({ workspaceId: "workspace" });
    // A Collection's address follows the write floor, which reserves shared-with-me.
    const refusal = "Use the caller-relative dataset.json path.";
    await expect(
      f.handler("agent", {
        action: "invoke",
        workspaceId: "workspace",
        datasetPath: shared,
        operationId: datasetId,
        revision: 1,
        revisionSha256: "a".repeat(64),
        input: {},
        idempotencyKey: "shared",
      }),
    ).rejects.toThrow(refusal);
    await expect(
      f.handler("agent", {
        action: "export",
        workspaceId: "workspace",
        datasetPath: shared,
        savePath: join(process.cwd(), "shared-export.dohc"),
      }),
    ).rejects.toThrow(refusal);
    expect(f.host.invoke).not.toHaveBeenCalled();
  }
  expect(exportHost).not.toHaveBeenCalled();
});

it("routes pending submission review to current authority and rejects acknowledgement spoofing", async () => {
  const remote = {
    pendingAttempts: vi.fn(async () => ({ datasetId, entries: [], nextAfter: null })),
    reconcileAttempt: vi.fn(async () => ({ cleared: true })),
  } as unknown as OwnerDatasetData;
  const f = fixture(remote);
  expect(
    await f.handler("window", {
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      action: "pendingAttempts",
    }),
  ).toMatchObject({ kind: "pending-attempts" });
  await expect(
    f.handler("window", {
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      action: "reconcileAttempt",
      reference: "a".repeat(64),
      acknowledge: false,
    }),
  ).rejects.toThrow();
  expect(remote.reconcileAttempt).not.toHaveBeenCalled();
  await f.handler("window", {
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    action: "reconcileAttempt",
    reference: "a".repeat(64),
    acknowledge: true,
  });
  expect(remote.reconcileAttempt).toHaveBeenCalledOnce();
});
it("does not accept authority or raw SQL in an invocation", async () => {
  const f = fixture();
  await expect(
    f.handler("window", {
      action: "invoke",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      operationId: datasetId,
      revision: 1,
      revisionSha256: "a".repeat(64),
      input: {},
      idempotencyKey: "retry",
      caller: { kind: "owner" },
    }),
  ).rejects.toThrow();
  expect(f.host.invoke).not.toHaveBeenCalled();
});

it("saves many records through one owner request, and takes no authority or more than 500 rows", async () => {
  const f = fixture();
  const rows = [{ input: { name: "Ada" }, idempotencyKey: "a" }];
  const request = {
    action: "invokeMany",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    operationId: datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    rows,
  };
  const outcomes = [{ kind: "saved", result: {}, revision: 1, replayed: false }];
  const invokeMany = vi.fn(async (_input: unknown) => ({ rows: outcomes }));
  Object.assign(f.host, { invokeMany });
  expect(await f.handler("window", request)).toMatchObject({
    kind: "invoked-many",
    rows: outcomes,
  });
  expect(invokeMany.mock.calls[0]![0]).toMatchObject({ datasetId, operationId: datasetId, rows });
  for (const refused of [
    { ...request, caller: { kind: "owner" } },
    { ...request, rows: [] },
    { ...request, rows: [{ ...rows[0], caller: { kind: "owner" } }] },
    {
      ...request,
      rows: Array.from({ length: 501 }, (_, n) => ({ input: {}, idempotencyKey: String(n) })),
    },
  ])
    await expect(f.handler("window", refused)).rejects.toThrow();
  f.workspace.shareView = { shareId: "shared" };
  await expect(f.handler("window", request)).rejects.toThrow(/original workspace/);
  expect(invokeMany).toHaveBeenCalledOnce();
});

it("keeps recovery owner-only and rejects mismatched approval scope", async () => {
  const f = fixture();
  const prepared = await f.handler("window", {
    workspaceId: "workspace",
    action: "prepareRecovery",
    sourcePath: "C:/private/backup.dohc-recovery",
  });
  expect(prepared.kind).toBe("recovery-prepared");
  expect(f.host.prepareRecovery).toHaveBeenCalledOnce();
  if (prepared.kind !== "recovery-prepared" || !prepared.recovery)
    throw Error("missing preparation");
  const { revision: _, ...claim } = prepared.recovery;
  await expect(
    f.handler("window", {
      workspaceId: "workspace",
      action: "claimRecovery",
      ...claim,
      sourceCursor: { ...claim.sourceCursor, workspaceId: "other" },
      oldHostStopped: true,
    }),
  ).rejects.toThrow(/another Collection/);
  expect(f.host.claimRecovery).not.toHaveBeenCalled();
  f.workspace.shareView = { shareId: "shared" };
  await expect(
    f.handler("window", {
      workspaceId: "workspace",
      action: "prepareRecovery",
      sourcePath: "C:/private/backup.dohc-recovery",
    }),
  ).rejects.toThrow(/original workspace/);
  expect(f.host.prepareRecovery).toHaveBeenCalledOnce();
});

it("allows owner sql and trace while refusing both on shared views", async () => {
  const f = fixture();
  const querySql = vi.fn(async () => ({
    columns: ["id"],
    rows: [["r1"]],
    truncated: false,
    durationMs: 2,
    revision: 1,
    explain: false,
  }));
  const trace = vi.fn(async () => ({
    limit: 20,
    entries: [
      {
        atMs: 1700000000000,
        operation: "submit",
        durationMs: 3,
        statementCount: 1,
        rowsRead: 1,
        changesetBytes: 64,
        callerKind: "owner",
        revision: 1,
        status: "ok" as const,
        refusalCode: null,
      },
    ],
  }));
  Object.assign(f.host, { querySql, trace });

  const sql = DatasetResult.parse(
    await f.handler("window", {
      action: "sql",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      sql: "SELECT id FROM responses",
    }),
  );
  expect(sql).toMatchObject({ kind: "sql", columns: ["id"], rows: [["r1"]] });
  const traced = DatasetResult.parse(
    await f.handler("window", {
      action: "trace",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      limit: 20,
    }),
  );
  expect(traced).toMatchObject({ kind: "trace", limit: 20 });

  const refusedWords =
    "Only read-only SELECT queries against this Collection's approved tables are allowed.";
  querySql.mockRejectedValueOnce(new PersistentRuntimeError("not_authorized", refusedWords));
  const refusedSql = await f
    .handler("window", {
      action: "sql",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      sql: "DELETE FROM responses",
    })
    .catch((error) => error);
  expect(readError(refusedSql).words).toBe(refusedWords);

  f.workspace.shareView = { shareId: "share-1", grantId: "grant-1" };
  const sqlRefusal = await f
    .handler("window", {
      action: "sql",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      sql: "SELECT id FROM responses",
    })
    .catch((error) => error);
  expect(isDatasetOwnerOnly(sqlRefusal)).toBe(true);
  const traceRefusal = await f
    .handler("window", {
      action: "trace",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
    })
    .catch((error) => error);
  expect(isDatasetOwnerOnly(traceRefusal)).toBe(true);
});

it("names a list by its id only in a received share, where the share's own data answers", async () => {
  const named = {
    describe: vi.fn(async (id: string) => ({ datasetId: id })),
    invoke: vi.fn(async (_request: { datasetId: string }) => ({
      result: [],
      revision: 1,
      replayed: false,
    })),
  };
  const f = fixture(undefined, named as unknown as NamedDatasetData);
  const byId = { workspaceId: "workspace", datasetId };
  const invoke = {
    ...byId,
    action: "invoke",
    operationId: datasetId,
    revision: 1,
    revisionSha256: f.revision.revisionSha256,
    input: {},
    idempotencyKey: "by-id",
  };
  // A home has its dataset.json, so a list there is never named by id.
  for (const request of [{ ...byId, action: "describe" }, invoke])
    await expect(f.handler("window", request)).rejects.toThrow(/dataset\.json path/);
  expect(f.host.invoke).not.toHaveBeenCalled();
  expect(named.describe).not.toHaveBeenCalled();

  f.workspace.shareView = { shareId: "share-1", grantId: "grant-1" };
  await expect(f.handler("window", { ...byId, action: "describe" })).resolves.toMatchObject({
    kind: "description",
    dataset: { datasetId, datasetPath: null },
  });
  await expect(f.handler("window", invoke)).resolves.toMatchObject({ kind: "invoked" });
  expect(named.describe).toHaveBeenCalledWith(datasetId);
  expect(named.invoke).toHaveBeenCalledWith(expect.objectContaining({ datasetId }));
  expect(f.host.invoke).not.toHaveBeenCalled();

  // The same share can use the list but cannot read its owner’s History.
  const historyRefusal = await f
    .handler("window", {
      action: "history",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      limit: 10,
    })
    .catch((error) => error);
  expect(isDatasetOwnerOnly(historyRefusal)).toBe(true);
});

it("checks the connected apps on every page of a Collection's access, not just the first", async () => {
  const revision = fixture().revision;
  const binding = (principal: string) => ({
    kind: "app" as const,
    principal,
    current: true,
    metadata: {
      kind: "dataset" as const,
      datasetId,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationIds: ["00000000-0000-4000-8000-000000000005"],
    },
  });
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  const permissions = vi.fn(async (input: { after?: string }) =>
    input.after === undefined
      ? { permissions: [binding(first)], nextCursor: "page-2" }
      : { permissions: [binding(second)], nextCursor: null },
  );
  const capability = resolveAppDatasetCapability(
    {
      kind: "dataset",
      datasetId,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationIds: ["00000000-0000-4000-8000-000000000005"],
    },
    revision,
  );
  const readShareLinkPublication = vi.fn(async (_workspace: unknown, publicationId: string) => ({
    publicationId,
    active: true,
    linkCurrent: true,
    authorityRevision: 1,
    shareId: "share-1",
    grantId: "grant-1",
    candidate: appCandidate(publicationId === first ? "apps/first" : "apps/second", [capability]),
  }));
  const f = fixture(
    {
      permissions,
      approvedArtifacts: vi.fn(async () => ({
        active: true,
        revision,
        schemaSql: "SCHEMA",
        operationSource: "OPERATIONS",
      })),
    } as unknown as OwnerDatasetData,
    undefined,
    undefined,
    undefined,
    undefined,
    { readShareLinkPublication },
  );
  const read = (after?: string) =>
    f.handler("window", {
      action: "permissions",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      limit: 1,
      ...(after ? { after } : {}),
    });
  await expect(read()).resolves.toMatchObject({
    boundApps: [{ publicationId: first, appRoot: "apps/first", status: "compatible" }],
  });
  await expect(read("page-2")).resolves.toMatchObject({
    boundApps: [{ publicationId: second, appRoot: "apps/second", status: "compatible" }],
  });
});

function appCandidate(appRoot: string, capabilities: AppDatasetCapability[]) {
  const digest = (seed: string) => createHash("sha256").update(seed).digest("hex");
  return {
    appRoot,
    versionId: "main",
    sourceRevision: digest(`src:${appRoot}`),
    sourceDigest: digest(`sd:${appRoot}`),
    dependencyLockDigest: digest(`lock:${appRoot}`),
    bundleDigest: digest(`bundle:${appRoot}`),
    buildDigest: digest(`build:${appRoot}`),
    entryPath: `${appRoot}/index.html`,
    inputs: [{ path: `${appRoot}/index.html`, sha256: digest(`in:${appRoot}`), byteLength: 10 }],
    packageMap: {},
    dependencies: [`${appRoot}/index.html`],
    compilerIdentity: { recipe: "test", version: "1", binarySha256: digest("compiler") },
    files: [
      {
        path: "bundle.js",
        sha256: digest(`out:${appRoot}`),
        byteLength: 10,
        contentType: "text/javascript; charset=utf-8",
      },
    ],
    capabilities,
  };
}

describe("a change and the account it was made in", () => {
  const change = {
    action: "invoke",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    operationId: datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    input: {},
    idempotencyKey: "typed",
  };
  const answer = { result: [], revision: 1, replayed: false };
  function home(signedIn: string | null, data?: () => Promise<OwnerDatasetData>) {
    const state = { signedIn };
    const invoke = vi.fn(async (_input: object) => answer);
    const invokeMany = vi.fn(async (_input: object) => ({ rows: [] }));
    const upload = vi.fn();
    const f = fixture(undefined, undefined, undefined, undefined, undefined, {
      signedInAccount: () => state.signedIn,
      dataForWorkspace:
        data ?? (async () => ({ invoke, invokeMany, upload }) as unknown as OwnerDatasetData),
    });
    return { ...f, state, invoke, invokeMany, upload };
  }

  it.each([["ben"], [null]])("sends nothing of ana's while %s is signed in", async (signedIn) => {
    const f = home(signedIn);
    expect(await f.handler("window", { ...change, account: "ana" })).toMatchObject({
      kind: "refused",
      code: "other_account",
    });
    const { input: _, idempotencyKey: __, ...many } = change;
    await expect(
      f.handler("window", {
        ...many,
        action: "invokeMany",
        rows: [{ input: {}, idempotencyKey: "row" }],
        account: "ana",
      }),
    ).rejects.toThrow("another account");
    for (const send of [f.invoke, f.invokeMany, f.upload]) expect(send).not.toHaveBeenCalled();
  });

  it("sends nothing made while signed out to a list on a server", async () => {
    const f = home(null);
    expect(await f.handler("window", { ...change, account: null })).toMatchObject({
      kind: "refused",
      code: "other_account",
    });
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("sends the account's own change, and never its name", async () => {
    const f = home("ana");
    expect(await f.handler("window", { ...change, account: "ana" })).toMatchObject({
      kind: "invoked",
    });
    expect(f.invoke.mock.calls[0]![0]).not.toHaveProperty("account");
  });

  it("asks again right before it sends, after its last wait", async () => {
    const invoke = vi.fn(async () => answer);
    const f = home("ana", async () => {
      f.state.signedIn = "ben";
      return { invoke } as unknown as OwnerDatasetData;
    });
    expect(await f.handler("window", { ...change, account: "ana" })).toMatchObject({
      kind: "refused",
      code: "other_account",
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("knows nothing ran when the session went before the list's server was reached", async () => {
    const f = home("ana", () =>
      reachingServer(async () => {
        f.state.signedIn = null;
        throw Error("Sign in to your server first.");
      }),
    );
    expect(await f.handler("window", { ...change, account: "ana" })).toMatchObject({
      kind: "refused",
      code: "other_account",
    });
    // Still signed in, the failure is its own.
    const offline = home("ana", () =>
      reachingServer(async () => {
        throw Error("Offline.");
      }),
    );
    await expect(offline.handler("window", { ...change, account: "ana" })).rejects.toThrow(
      "Offline.",
    );
  });

  it.each([["ben"], [null]])(
    "says a list moved before it asks who is signed in, with %s signed in",
    async (signedIn) => {
      const f = home(signedIn, () =>
        reachingServer(async () => {
          throw Error("Sign in to the account that synced this workspace.");
        }),
      );
      expect(
        await f.handler("window", { ...change, account: "ana", onlyHere: true }),
      ).toMatchObject({ kind: "refused", code: "moved" });
    },
  );

  it("still runs a change to a list on this computer after another account signed in", async () => {
    const f = home("ben");
    expect(
      await f.handler("window", { ...change, account: "ana", onlyHere: true }),
    ).toMatchObject({ kind: "invoked" });
    expect(f.invoke).toHaveBeenCalledOnce();
  });
});
