import { join } from "node:path";
import {
  SourceCreationConflict,
  type SourceCreationProgress,
} from "../workspaces/datasetSourceCreation";
import { invalidateDatasetAddresses } from "../workspaces/datasetAddress";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { expect, it, vi } from "vitest";
import { isDatasetOwnerOnly, readError } from "./errorWords";
import { createDatasetHandler } from "./datasetIpc";
import { type LocalDatasetHost } from "../workspaces/localDatasetHost";
import { type DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { OwnerDatasetData } from "../workspaces/remoteDataset";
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
    | "writeSharedSources"
    | "callerKey"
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

it("uses owner authority before disclosing standalone Collections", async () => {
  const f = fixture();
  await expect(f.handler("window", { action: "list", workspaceId: "elsewhere" })).rejects.toThrow(
    "wrong workspace",
  );
  expect(f.host.list).not.toHaveBeenCalled();
  expect(await f.handler("window", { action: "list", workspaceId: "workspace" })).toEqual({
    kind: "list",
    datasets: [],
    nextCursor: null,
  });
});

it("says a new Collection's name is taken when its folder holds other files", async () => {
  const f = fixture();
  f.createSources.mockRejectedValueOnce(
    new SourceCreationConflict(
      "data/schema.sql contains different source. Keep it and choose another folder.",
    ),
  );
  await expect(
    f.handler("window", {
      action: "create",
      workspaceId: "workspace",
      definition: JSON.parse(f.sources.get("data/dataset.json")!),
    }),
  ).rejects.toThrow("A Collection or folder named data already exists. Choose another name.");
});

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

it("routes lifecycle changes to current authority and refuses shared recipients", async () => {
  const remote = {
    archive: vi.fn(async () => ({ archived: true, generation: 1 })),
    restore: vi.fn(async () => ({ archived: false, generation: 2 })),
    lifecycle: vi.fn(async () => ({
      archived: false,
      generation: 0,
      reason: "",
      apps: [],
      nextCursor: null,
    })),
  } as unknown as OwnerDatasetData;
  const f = fixture(remote);
  expect(
    await f.handler("window", {
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      action: "archive",
    }),
  ).toMatchObject({ kind: "lifecycle-updated", archived: true });
  expect(remote.archive).toHaveBeenCalled();
  f.workspace.shareView = {};
  await expect(
    f.handler("window", {
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      action: "restore",
    }),
  ).rejects.toThrow("original workspace");
  expect(remote.restore).not.toHaveBeenCalled();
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
it("refuses stale workspace results after an asynchronous invocation", async () => {
  const f = fixture();
  f.host.invoke.mockImplementation(async () => {
    f.stale();
    return { result: [], revision: 1, replayed: false };
  });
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
    }),
  ).rejects.toThrow("stale workspace");
});
it("carries the agent main derived into an owner CLI invocation, and nothing of it from the request", async () => {
  const f = fixture();
  const request = {
    action: "invoke",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    operationId: datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    input: {},
    idempotencyKey: "retry",
  };
  await f.handler("cli", request, { depth: 3 });
  expect(f.host.invoke).toHaveBeenLastCalledWith(
    expect.objectContaining({ idempotencyKey: "retry", agent: { depth: 3 } }),
  );
  await f.handler("cli", request, { depth: 0 });
  expect(f.host.invoke).toHaveBeenLastCalledWith(expect.objectContaining({ agent: { depth: 0 } }));
  await f.handler("cli", request);
  expect(f.host.invoke).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ agent: expect.anything() }),
  );
  for (const forged of [{ agent: { depth: 0 } }, { agentDepth: 9 }])
    await expect(f.handler("cli", { ...request, ...forged })).rejects.toThrow();
  expect(f.host.invoke).toHaveBeenCalledTimes(3);
});

it("lets Cancel stop an invocation only for a caller with the same key", async () => {
  const invocationId = "00000000-0000-4000-8000-000000000099";
  const invoke = {
    action: "invoke",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    operationId: datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    input: {},
    idempotencyKey: "cancel",
    invocationId,
  };
  const cancel = { action: "cancelInvoke", workspaceId: "workspace", invocationId };
  // Each agent call is a fresh caller; its key names the workspace it was admitted to.
  for (const [extra, stopped] of [
    [{}, false],
    [{ callerKey: (caller: string) => caller.split(":")[0] }, true],
  ] as const) {
    const f = fixture(undefined, undefined, undefined, undefined, undefined, extra);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.host.invoke.mockImplementation(async ({ signal }) => {
      started.resolve();
      await Promise.race([
        release.promise,
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        ),
      ]);
      return { result: [], revision: 1, replayed: false };
    });
    const running = f.handler("workspace:first", invoke);
    await started.promise;
    await f.handler("workspace:second", cancel);
    release.resolve();
    if (stopped) await expect(running).rejects.toThrow("could not confirm");
    else await expect(running).resolves.toMatchObject({ kind: "invoked" });
  }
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

it("refuses shared-view deletion before reaching owner data", async () => {
  const remote = { deleteDataset: vi.fn(), deletePreview: vi.fn() } as unknown as OwnerDatasetData;
  const f = fixture(remote);
  f.workspace.shareView = { shareId: "shared" };
  await expect(
    f.handler("window", {
      action: "deletePreview",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
    }),
  ).rejects.toThrow(/original workspace/);
  expect(remote.deletePreview).not.toHaveBeenCalled();
});

it.each([
  { action: "describe" },
  { action: "permissions" },
  { action: "lifecycle" },
  { action: "history" },
  { action: "archive" },
  { action: "restore" },
  { action: "export" },
  { action: "deletePreview" },
  { action: "removeGrant", principalKey: "person" },
  {
    action: "setGrant",
    grantId: "grant",
    grant: {
      revision: 1,
      revisionSha256: "a".repeat(64),
      operationIds: [datasetId],
      discover: true,
    },
  },
  { action: "pendingAttempts" },
  { action: "prepareMigration", migrationPath: "data/change.sql" },
  {
    action: "invoke",
    operationId: datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    input: {},
    idempotencyKey: "pinned",
  },
])("refuses $action when a selected path now names another Collection", async (action) => {
  const f = fixture();
  await f.handler("window", {
    action: "invoke",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    operationId: datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    input: {},
    idempotencyKey: "before",
  });
  f.sources.set(
    "data/dataset.json",
    JSON.stringify({ datasetId: "00000000-0000-4000-8000-000000000099" }),
  );
  invalidateDatasetAddresses({ workspaceId: "workspace" });
  await expect(
    f.handler("window", {
      ...action,
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      expectedDatasetId: datasetId,
    }),
  ).rejects.toThrow("This Collection moved. Reopen it.");
  expect(f.host.invoke).toHaveBeenCalledTimes(1);
});

it.each(["approve", "approveMigration", "confirmApproval"])(
  "refuses automation and received-share %s authority before calling a host",
  async (action) => {
    const governed = { approval: vi.fn(), confirmApproval: vi.fn() };
    const f = fixture(undefined, undefined, undefined, undefined, undefined, {
        governanceForWorkspace: async () => governed,
      }),
      input = {
        action,
        workspaceId: "workspace",
        revisionSha256: f.revision.revisionSha256,
        ...(action === "confirmApproval"
          ? { datasetPath: "data/dataset.json" }
          : { preparationId: datasetId }),
        ...(action === "approveMigration" ? { approvalDigest: "a".repeat(64) } : {}),
      };
    await expect(f.handler("agent", input, { depth: 1 })).rejects.toThrow(
      "Automations cannot approve",
    );
    f.workspace.shareView = {};
    await expect(f.handler("agent", input, { depth: 0 })).rejects.toThrow("original workspace");
    expect(governed.confirmApproval).not.toHaveBeenCalled();
  },
);

it("reads who approved a Collection's rules, and lets only its Owner confirm them", async () => {
  const approval = {
    revisionSha256: "c".repeat(64),
    approvedBy: { role: "admin" as const, name: "Ada", former: true, approvedAtMs: 1 },
    needsOwnerConfirmation: true,
  };
  const confirmed = {
    ...approval,
    approvedBy: { role: "owner" as const, name: null, former: false, approvedAtMs: 2 },
    needsOwnerConfirmation: false,
  };
  const governed = {
    approval: vi.fn(async () => approval),
    confirmApproval: vi.fn(async () => confirmed),
  };
  const selection = { workspaceId: "workspace", datasetPath: "data/dataset.json" };
  const governanceForWorkspace = vi.fn(async () => governed);
  const owner = fixture(undefined, undefined, undefined, undefined, undefined, {
    governanceForWorkspace,
  });
  expect(await owner.handler("window", { ...selection, action: "approval" })).toEqual({
    kind: "approval",
    ...approval,
  });
  expect(
    await owner.handler("cli", {
      ...selection,
      action: "confirmApproval",
      revisionSha256: approval.revisionSha256,
    }),
  ).toEqual({ kind: "approval", ...confirmed });
  expect(governed.confirmApproval).toHaveBeenCalledWith(datasetId, approval.revisionSha256);
  expect(governanceForWorkspace).toHaveBeenCalledWith(
    owner.workspace,
    datasetId,
    expect.any(AbortSignal),
  );

  const local = fixture();
  expect(await local.handler("window", { ...selection, action: "approval" })).toEqual({
    kind: "approval",
    revisionSha256: local.revision.revisionSha256,
    approvedBy: null,
    needsOwnerConfirmation: false,
  });
  await expect(
    local.handler("cli", {
      ...selection,
      action: "confirmApproval",
      revisionSha256: local.revision.revisionSha256,
    }),
  ).rejects.toThrow("This Collection is kept on this computer. Its rules need no confirmation.");

  const localHost = vi.fn(async (): Promise<LocalDatasetHost> => {
    throw new Error("Unexpected local store.");
  });
  const named = { approval: governed.approval };
  const admin = fixture(undefined, named as unknown as NamedDatasetData, undefined, localHost);
  admin.workspace.shareView = { shareId: "s" };
  expect(await admin.handler("window", { ...selection, action: "approval" })).toEqual({
    kind: "approval",
    ...approval,
  });
  await expect(
    admin.handler("cli", {
      ...selection,
      action: "confirmApproval",
      revisionSha256: approval.revisionSha256,
    }),
  ).rejects.toThrow("Open the original workspace to manage this Collection.");
  expect(governed.confirmApproval).toHaveBeenCalledTimes(1);
  expect(localHost).not.toHaveBeenCalled();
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
