import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestScratch } from "../workspaces/testTemp";
import {
  createDatasetSources,
  type SourceCreationProgress,
} from "../workspaces/datasetSourceCreation";
import { invalidateDatasetAddresses } from "../workspaces/datasetAddress";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { openedLocalState } from "../testing/preparedLocalState";
import { expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import type { ShareLinkPublication } from "../workspaces/datasetBoundApps";
import { datasetOwnerOnlyError, isDatasetOwnerOnly, readError } from "./errorWords";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { flushDatasetSourceCapture } from "../workspaces/datasetSourceCapture";
import { createDatasetHandler } from "./datasetIpc";
import { CollectionsRefusalError } from "../workspaces/collectionsHolder";
import { createLocalDatasetHost, type LocalDatasetHost } from "../workspaces/localDatasetHost";
import {
  describeApprovedDataset,
  type DatasetDefinition,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "../workspaces/datasetGenerator";
import type { OwnerDatasetData } from "../workspaces/remoteDataset";
import type { NamedDatasetData } from "../workspaces/namedDataset";
import { DatasetResult, type DatasetPlace } from "@dohc/cli/dataset";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import { PersistentRuntimeError } from "@dohc/app-backend-runtime/persistent";

const datasetId = "00000000-0000-4000-8000-000000000001";
it("cancels the old workspace invocation after the window switches workspaces", async () => {
  const f = fixture(),
    invocationId = "00000000-0000-4000-8000-000000000097";
  let started!: (signal: AbortSignal) => void;
  const ready = new Promise<AbortSignal>((resolve) => {
    started = resolve;
  });
  f.host.invoke.mockImplementationOnce(
    (request: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        started(request.signal);
        request.signal.addEventListener("abort", () => reject(request.signal.reason), {
          once: true,
        });
      }),
  );
  const pending = f
    .handler("window", {
      action: "invoke",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      operationId: f.revision.definition.operations[0]!.operationId,
      revision: 1,
      revisionSha256: f.revision.revisionSha256,
      input: {},
      idempotencyKey: "old-workspace",
      invocationId,
    })
    .catch((error) => error);
  const signal = await ready;
  f.stale();
  try {
    await f.handler("window", { action: "cancelInvoke", workspaceId: "workspace", invocationId });
    expect(signal.aborted).toBe(true);
  } finally {
    f.abort.abort();
    await pending;
  }
});

it("keeps cancellation sent while the Collection address is still resolving", async () => {
  const f = fixture(),
    invocationId = "00000000-0000-4000-8000-000000000098";
  const pending = f
    .handler("window", {
      action: "invoke",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      operationId: f.revision.definition.operations[0]!.operationId,
      revision: 1,
      revisionSha256: f.revision.revisionSha256,
      input: {},
      idempotencyKey: "early",
      invocationId,
    })
    .catch((error) => error);
  await f.handler("window", { action: "cancelInvoke", workspaceId: "workspace", invocationId });
  expect(await pending).toBeInstanceOf(Error);
  expect(f.host.invoke).not.toHaveBeenCalled();
});

it("cancels only the caller's running invocation through its worker signal", async () => {
  const f = fixture();
  let started!: (signal: AbortSignal) => void;
  const ready = new Promise<AbortSignal>((resolve) => {
    started = resolve;
  });
  f.host.invoke.mockImplementationOnce(
    (request: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        started(request.signal);
        request.signal.addEventListener("abort", () => reject(request.signal.reason), {
          once: true,
        });
      }),
  );
  const invocationId = "00000000-0000-4000-8000-000000000099";
  const input = {
    action: "invoke",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    operationId: f.revision.definition.operations[0]!.operationId,
    revision: 1,
    revisionSha256: f.revision.revisionSha256,
    input: {},
    idempotencyKey: "same-retry",
    invocationId,
  };
  const pending = f.handler("window", input).catch((error) => error);
  const signal = await ready;
  const cancel = { action: "cancelInvoke", workspaceId: "workspace", invocationId };
  await f.handler("other-window", cancel);
  expect(signal.aborted).toBe(false);
  expect(await f.handler("window", cancel)).toEqual({
    kind: "invoke-cancel-requested",
    outcome: "unknown",
  });
  expect(signal.aborted).toBe(true);
  expect((await pending).message).toBe(
    "dohc could not confirm whether this action finished. Try again with the same idempotencyKey.",
  );
  expect(await f.handler("window", input)).toMatchObject({ kind: "invoked" });
  expect(await f.handler("window", cancel)).toEqual({
    kind: "invoke-cancel-requested",
    outcome: "unknown",
  });
});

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

it("lists an owner's Collection only while its dataset.json is there, and names the file to fix when it can't be read", async () => {
  const f = fixture();
  f.host.list.mockReturnValue({
    datasets: [describeApprovedDataset(f.revision, f.revision.definition.operations)] as never[],
    nextCursor: null,
  });
  const list = () => {
    invalidateDatasetAddresses({ workspaceId: "workspace" });
    return f.handler("window", { action: "list", workspaceId: "workspace" });
  };
  expect(await list()).toMatchObject({
    kind: "list",
    datasets: [{ datasetId, datasetPath: "data/dataset.json", datasetAddressStatus: "available" }],
  });
  const descriptor = f.sources.get("data/dataset.json")!;
  f.sources.delete("data/dataset.json");
  expect(await list()).toEqual({ kind: "list", datasets: [], nextCursor: null });
  f.sources.set("data/dataset.json", "{");
  expect(await list()).toMatchObject({
    datasets: [
      {
        datasetId,
        datasetPath: null,
        datasetAddressStatus: "unreadable",
        datasetPaths: ["data/dataset.json"],
      },
    ],
  });
  f.sources.set("data/dataset.json", descriptor);
  expect(await list()).toMatchObject({
    datasets: [{ datasetId, datasetPath: "data/dataset.json", datasetAddressStatus: "available" }],
  });
});

it("resolves request paths through the engine and sends only the ID to the current host", async () => {
  const f = fixture();
  const request = {
    action: "invoke",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    operationId: datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    input: {},
    idempotencyKey: "by-path",
  };
  await f.handler("agent", request);
  expect(f.host.invoke).toHaveBeenCalledWith(
    expect.objectContaining({ datasetId, workspaceId: "workspace" }),
  );
  expect(f.host.invoke).toHaveBeenCalledWith(
    expect.not.objectContaining({ datasetPath: request.datasetPath }),
  );
  await expect(f.handler("agent", { ...request, datasetId })).rejects.toThrow();
  f.sources.set("moved/dataset.json", f.sources.get("data/dataset.json")!);
  f.sources.delete("data/dataset.json");
  invalidateDatasetAddresses({ workspaceId: "workspace" });
  await expect(f.handler("agent", request)).rejects.toThrow(
    "Collection reference broken: data/dataset.json",
  );
  expect(f.host.invoke).toHaveBeenCalledTimes(1);
  await f.handler("agent", { ...request, datasetPath: "moved/dataset.json" });
  expect(f.host.invoke).toHaveBeenCalledTimes(2);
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

it("restores absent source files after recovery so the recovered dataset has an address", async () => {
  const f = fixture();
  f.sources.clear();
  f.sources.set("data/schema.sql", "keep existing source");
  const sourceCursor = {
    workspaceId: "workspace",
    datasetId,
    hostEpoch: "old",
    approvedRevisionHash: f.revision.revisionSha256,
    revision: 1,
    digest: "b".repeat(64),
  };
  f.host.claimRecovery.mockResolvedValue({
    transferId: datasetId,
    manifestSha256: "a".repeat(64),
    sourceCursor,
    targetCursor: { ...sourceCursor, hostEpoch: "new" },
  });
  f.host.approvedArtifacts.mockResolvedValue({
    active: true,
    revision: f.revision,
    schemaSql: "approved schema",
    operationSource: "approved operations",
  });
  const request = {
    action: "claimRecovery",
    workspaceId: "workspace",
    transferId: datasetId,
    manifestSha256: "a".repeat(64),
    sourceCursor,
    oldHostStopped: true,
  };
  expect(await f.handler("window", request)).toMatchObject({
    kind: "recovery-claimed",
    datasetPath: "data/dataset.json",
  });
  expect(f.sources.get("data/schema.sql")).toBe("keep existing source");
  const targeted = f.sourceRequests.find((request) => request.method === "files.resolve")!;
  expect(targeted.params).toEqual({
    versionId: "main",
    targets: [
      { path: "data/schema.sql" },
      { path: "data/operations.js" },
      { path: "data/dataset.json" },
    ],
  });
  // Address discovery still lists descriptors; the subsequent source collision check must not list again.
  expect(
    f.sourceRequests
      .slice(f.sourceRequests.indexOf(targeted) + 1)
      .filter((request) => request.method === "versionedText.list"),
  ).toHaveLength(0);
  expect(f.sources.get("data/operations.js")).toBe("approved operations");
  expect(JSON.parse(f.sources.get("data/dataset.json")!)).toEqual(f.revision.definition);
  await f.handler("window", request);
  expect(f.createSources).toHaveBeenCalledOnce();
  f.sources.clear();
  f.createSources.mockRejectedValue(new Error("Source folder is read-only"));
  expect(await f.handler("window", request)).toMatchObject({
    kind: "recovery-claimed",
    datasetPath: null,
    sourceError: "Source folder is read-only",
  });
});

it("tells a recipient which source the owner must share", async () => {
  const f = fixture();
  f.sources.clear();
  f.workspace.shareView = { shareId: "shared" };
  f.flushSourceCapture.mockRejectedValue(new Error("Capture unavailable"));
  await expect(
    f.handler("window", {
      action: "describe",
      workspaceId: "workspace",
      datasetPath: "private/dataset.json",
    }),
  ).rejects.toThrow("Ask the owner to include its dataset.json file in this share.");
  expect(f.flushSourceCapture).not.toHaveBeenCalled();
});

it("routes explicit cancellation to the current host and rejects stale completion", async () => {
  const remote = {
    cancelAttempt: vi.fn(async () => ({ cancelled: true })),
  } as unknown as OwnerDatasetData;
  const f = fixture(remote),
    request = {
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      action: "cancelAttempt",
      reference: "a".repeat(64),
      acknowledge: true,
    };
  expect(await f.handler("window", request)).toEqual({
    kind: "attempt-cancelled",
    cancelled: true,
  });
  await expect(f.handler("window", { ...request, acknowledge: false })).rejects.toThrow();
  vi.mocked(remote.cancelAttempt!).mockImplementation(async () => {
    f.stale();
    return { cancelled: true };
  });
  await expect(f.handler("window", request)).rejects.toThrow("stale workspace");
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
it("routes history to shared authority and rejects stale history replies", async () => {
  const page = { datasetId, headRevision: 0, entries: [], nextBeforeRevision: null };
  const remote = { history: vi.fn(async () => page) } as unknown as OwnerDatasetData;
  const f = fixture(remote);
  expect(
    await f.handler("window", {
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      action: "history",
      limit: 10,
    }),
  ).toEqual({ kind: "history", ...page });
  expect(remote.history).toHaveBeenCalledWith({
    workspaceId: "workspace",
    datasetId,
    action: "history",
    limit: 10,
  });
  vi.mocked(remote.history).mockImplementation(async () => {
    f.stale();
    return page;
  });
  await expect(
    f.handler("window", {
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      action: "history",
    }),
  ).rejects.toThrow("stale workspace");
});
it("names each automation in History once, as its Collection's automations.yaml names it now", async () => {
  const entry = (revision: number, automationId?: string) => ({
    revision,
    operation: "edit",
    callerReference: "a".repeat(64),
    recordedAtMs: 1000,
    approvedRevisionHash: "b".repeat(64),
    changesetBytes: 80,
    attachmentCount: 0,
    ...(automationId ? { automation: { automationId, depth: 1 } } : {}),
  });
  const page = {
    datasetId,
    headRevision: 3,
    nextBeforeRevision: null,
    entries: [
      entry(3, "collection:Budget#close-paid"),
      entry(2, "collection:Budget#gone"),
      entry(1, "collection:Budget#close-paid"),
    ],
  };
  const names = vi.fn(async (_workspace: { workspaceId: string }, automationId: string) =>
    automationId.endsWith("close-paid") ? "Close paid invoices" : null,
  );
  const f = fixture(
    { history: vi.fn(async () => page) } as unknown as OwnerDatasetData,
    undefined,
    names,
  );
  expect(
    await f.handler("window", {
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      action: "history",
    }),
  ).toEqual({
    kind: "history",
    ...page,
    entries: [
      {
        ...page.entries[0],
        automation: {
          automationId: "collection:Budget#close-paid",
          depth: 1,
          name: "Close paid invoices",
        },
      },
      page.entries[1],
      {
        ...page.entries[2],
        automation: {
          automationId: "collection:Budget#close-paid",
          depth: 1,
          name: "Close paid invoices",
        },
      },
    ],
  });
  expect(names).toHaveBeenCalledTimes(2);
});
it("names History's people and apps for the desktop, and leaves the owner CLI the raw actor", async () => {
  const entry = (revision: number, actor: object) => ({
    revision,
    operation: "edit",
    callerReference: "a".repeat(64),
    recordedAtMs: 1000,
    approvedRevisionHash: "b".repeat(64),
    changesetBytes: 80,
    attachmentCount: 0,
    actor,
  });
  const page = {
    datasetId,
    headRevision: 3,
    nextBeforeRevision: null,
    entries: [
      entry(3, { kind: "named", userId: "member-1", appId: "held" }),
      entry(2, { kind: "link", appId: "taken-down" }),
      entry(1, { kind: "owner", appId: "unknown" }),
    ],
  };
  const heldDatasetApp = vi.fn((id: string) =>
    id === "held" ? { appRoot: "team-roadmap/roadmap-pm" } : null,
  );
  const readShareLinkPublication = vi.fn(async (_workspace: unknown, id: string) =>
    id === "taken-down"
      ? {
          publicationId: id,
          active: true,
          operatorTakedown: true,
          authorityRevision: 1,
          shareId: "share",
          grantId: "grant",
          candidate: { appRoot: "secret-folder/hidden-app" },
        }
      : null,
  );
  const history = vi.fn(async () => page);
  const request = {
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    action: "history",
  } as const;
  const desktop = fixture(
    { history } as unknown as OwnerDatasetData,
    undefined,
    undefined,
    async () => ({ apps: { heldDatasetApp } }) as unknown as LocalDatasetHost,
    undefined,
    {
      readShareLinkPublication,
      historyPeople: (caller) => {
        expect(caller).toBe("window");
        return {
          ownerId: "owner-1",
          prepare: () => {},
          person: (userId) => (userId === "member-1" ? "dana@example.com" : "Someone"),
          agent: () => "Agent",
        };
      },
    },
  );
  const shown = await desktop.handler("window", request);
  expect(shown).toMatchObject({
    entries: [
      { revision: 3, by: { kind: "person", name: "dana@example.com", app: "roadmap-pm" } },
      { revision: 2, by: { kind: "link", name: "Link holder", app: "an app" } },
      { revision: 1, by: { kind: "person", name: "You", app: "an app" } },
    ],
  });
  expect(JSON.stringify(shown)).not.toMatch(/member-1|hidden-app|secret-folder|"actor"|a{64}/);
  const cli = fixture({ history } as unknown as OwnerDatasetData);
  expect(await cli.handler("cli", request)).toEqual({ kind: "history", ...page });
});
it("allows named Collection data actions without opening a local owner store or source controls", async () => {
  const named = {
    list: vi.fn(async () => ({ datasets: [], nextCursor: null })),
    describe: vi.fn(),
    invoke: vi.fn(),
    upload: vi.fn(),
    file: vi.fn(),
    approval: vi.fn(async () => {
      throw datasetOwnerOnlyError();
    }),
    governance() {
      throw datasetOwnerOnlyError();
    },
  };
  const f = fixture(undefined, named as unknown as NamedDatasetData);
  f.workspace.shareView = { shareId: "shared" };
  expect(await f.handler("window", { action: "list", workspaceId: "workspace" })).toMatchObject({
    kind: "list",
  });
  expect(named.list).toHaveBeenCalled();
  expect(f.host.list).not.toHaveBeenCalled();
  await expect(f.handler("window", f.createForm)).rejects.toThrow(/original workspace/);
  await expect(
    f.handler("window", {
      action: "prepare",
      workspaceId: "workspace",
      descriptorPath: "data/dataset.json",
    }),
  ).rejects.toThrow(/original workspace/);
  // A change card's Apply from a shared view: only the owner can take it, which the card says without Try again.
  const applied = f.handler("window", {
    action: "prepareMigration",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    migrationPath: "data/change.sql",
  });
  await expect(applied).rejects.toThrow("Open the original workspace to manage this Collection.");
  expect(isDatasetOwnerOnly(await applied.catch((error: unknown) => error))).toBe(true);
  expect(f.host.approvedArtifacts).not.toHaveBeenCalled();
});
it("routes owner reads and writes to shared authority without falling back locally", async () => {
  const remote = {
    list: vi.fn(async () => ({ datasets: [], nextCursor: null })),
    invoke: vi.fn(async () => {
      throw Error("shared server offline");
    }),
  } as unknown as OwnerDatasetData;
  const f = fixture(remote);
  expect(await f.handler("window", { action: "list", workspaceId: "workspace" })).toMatchObject({
    kind: "list",
  });
  expect(remote.list).toHaveBeenCalled();
  expect(f.host.list).not.toHaveBeenCalled();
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
  ).rejects.toThrow("shared server offline");
  expect(f.host.invoke).not.toHaveBeenCalled();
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
it("retains a remote operation refusal as a correction the owner can act on", async () => {
  const remote = {
    invoke: vi.fn(async () => {
      throw new AppBackendRuntimeError({
        code: "capacity_full",
        message: "Choose another session.",
      });
    }),
  } as unknown as OwnerDatasetData;
  const f = fixture(remote);
  expect(
    await f.handler("window", {
      action: "invoke",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      operationId: datasetId,
      revision: 1,
      revisionSha256: "a".repeat(64),
      input: {},
      idempotencyKey: "retry",
    }),
  ).toEqual({ kind: "refused", code: "capacity_full", message: "Choose another session." });
});
it("uses remote metadata and file operations after authority moves", async () => {
  const fieldId = "00000000-0000-4000-8000-000000000004";
  const remote = {
    describe: vi.fn(async () => ({
      tables: [{ fields: [{ fieldId, type: "attachment" }] }],
      operations: [{ readOnly: false, fieldIds: [fieldId] }],
    })),
    upload: vi.fn(async () => ({ file: { fileId: "f".repeat(32) }, replayed: false })),
    file: vi.fn(async () => ({ file: { fileId: "f".repeat(32) }, bytesBase64: "cA==" })),
  } as unknown as OwnerDatasetData;
  const f = fixture(remote),
    pinned = {
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      revision: 1,
      revisionSha256: "a".repeat(64),
    };
  expect(
    await f.handler("window", {
      ...pinned,
      action: "upload",
      fieldId,
      name: "receipt.png",
      contentType: "image/png",
      bytesBase64: "cA==",
      idempotencyKey: "upload",
    }),
  ).toMatchObject({ kind: "uploaded" });
  expect(remote.describe).toHaveBeenCalledWith(datasetId);
  expect(remote.upload).toHaveBeenCalled();
  expect(
    await f.handler("window", { ...pinned, action: "file", fileId: "f".repeat(32) }),
  ).toMatchObject({ kind: "file" });
  expect(remote.file).toHaveBeenCalled();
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

it("creates form source from host approval with a server-enforced create field subset", async () => {
  const f = fixture();
  const result = await f.handler("window", f.createForm);
  expect(result).toEqual({
    kind: "form-created",
    appRoot: "apps/form",
    paths: [
      "apps/form/frontend.js",
      "apps/form/frontend.css",
      "apps/form/dohc.json",
      "apps/form/app.publish.json",
    ],
  });
  const files = f.createSources.mock.calls[0]![1];
  expect(JSON.parse(files["apps/form/app.publish.json"]!).dataset.createFields).toEqual([
    { operationId: f.createForm.createOperationId, fieldIds: f.createForm.fieldIds },
  ]);
  expect(Object.values(files).join("\n")).not.toMatch(/SCHEMA|OPERATIONS/);
});
it("refuses stale form configuration before writing and guards a late source write", async () => {
  const f = fixture();
  await expect(
    f.handler("window", { ...f.createForm, revisionSha256: "0".repeat(64) }),
  ).rejects.toThrow(/rules changed/);
  expect(f.createSources).not.toHaveBeenCalled();
  f.createSources.mockImplementation(async () => {
    f.stale();
  });
  await expect(f.handler("window", f.createForm)).resolves.toMatchObject({
    kind: "partial",
    failedStage: "scope",
    retry: { mode: "resume" },
  });
});

it("reports scope when the workspace changes during the final form rules check", async () => {
  const f = fixture();
  const approved = f.host.approvedArtifacts();
  f.host.approvedArtifacts.mockReturnValueOnce(approved).mockImplementationOnce(() => {
    f.stale();
    return approved;
  });
  await expect(f.handler("window", f.createForm)).resolves.toMatchObject({
    kind: "partial",
    failedStage: "scope",
    reason: "stale workspace",
    retry: { mode: "resume" },
  });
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

it("routes deletion to current authority and rejects stale replies or another Collection cursor", async () => {
  const cursor = {
    workspaceId: "workspace",
    datasetId,
    hostEpoch: "epoch",
    approvedRevisionHash: "a".repeat(64),
    revision: 0,
    digest: "b".repeat(64),
  };
  const preview = {
    cursor,
    reviewToken: "c".repeat(64),
    name: "Responses",
    archived: false,
    generation: 0,
    reason: "",
    apps: [],
    nextCursor: null,
    irreversible: true,
  };
  const remote = {
    deletePreview: vi.fn(async () => preview),
    deleteDataset: vi.fn(async () => ({ deleted: true, datasetId })),
  } as unknown as OwnerDatasetData;
  const f = fixture(remote),
    request = {
      action: "delete",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      expected: cursor,
      reviewToken: preview.reviewToken,
      acknowledge: true,
    };
  expect(
    await f.handler("window", {
      action: "deletePreview",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
    }),
  ).toEqual({ kind: "delete-preview", ...preview });
  await expect(
    f.handler("window", { ...request, expected: { ...cursor, workspaceId: "other" } }),
  ).rejects.toThrow(/another Collection/);
  expect(remote.deleteDataset).not.toHaveBeenCalled();
  expect(await f.handler("window", request)).toEqual({ kind: "deleted", deleted: true, datasetId });
  vi.mocked(remote.deleteDataset!).mockImplementation(async () => {
    f.stale();
    return { deleted: true, datasetId };
  });
  await expect(f.handler("window", request)).rejects.toThrow("stale workspace");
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

it("refuses Collection schema and rule changes away from Main", async () => {
  const message =
    "Collection schema and rule changes can only be approved on Main. Merge this version into Main first.";
  for (const action of [
    "prepare",
    "prepareMigration",
    "prepareSchemaChange",
    "prepareRelationChoices",
    "prepareHistoryRestore",
  ] as const) {
    const f = fixture({
      historyRevision: vi.fn(),
      approvedArtifacts: vi.fn(),
    } as unknown as OwnerDatasetData);
    const active = vi
      .spyOn(VersionedLiveAdapter.prototype, "getActiveVersion")
      .mockResolvedValue({ id: "feature" } as Awaited<
        ReturnType<VersionedLiveAdapter["getActiveVersion"]>
      >);
    const request =
      action === "prepare"
        ? { workspaceId: "workspace", action, descriptorPath: "data/dataset.json" }
        : action === "prepareMigration"
          ? {
              workspaceId: "workspace",
              action,
              datasetPath: "data/dataset.json",
              migrationPath: "data/change.sql",
            }
          : action === "prepareSchemaChange"
            ? {
                workspaceId: "workspace",
                action,
                datasetPath: "data/dataset.json",
                revision: 1,
                revisionSha256: f.revision.revisionSha256,
                change: { kind: "renameCollection", name: "Renamed" },
              }
            : action === "prepareRelationChoices"
              ? {
                  workspaceId: "workspace",
                  action,
                  datasetPath: "data/dataset.json",
                  revision: 1,
                  revisionSha256: f.revision.revisionSha256,
                  tableId: "00000000-0000-4000-8000-000000000002",
                  fieldId: "00000000-0000-4000-8000-000000000004",
                  labelFieldId: "00000000-0000-4000-8000-000000000004",
                }
              : {
                  workspaceId: "workspace",
                  action,
                  datasetPath: "data/dataset.json",
                  revision: 1,
                  revisionSha256: f.revision.revisionSha256,
                  targetRevisionSha256: "b".repeat(64),
                  changedRevisionSha256: "c".repeat(64),
                };
    await expect(f.handler("window", request)).rejects.toThrow(message);
    expect(active).toHaveBeenCalled();
    expect(f.createSources).not.toHaveBeenCalled();
    active.mockRestore();
  }
});

it("refuses approve and approveMigration after switching away from Main without consuming the review", async () => {
  const message =
    "Collection schema and rule changes can only be approved on Main. Merge this version into Main first.";
  let currentVersion = "main";
  const active = vi
    .spyOn(VersionedLiveAdapter.prototype, "getActiveVersion")
    .mockImplementation(
      async () =>
        ({ id: currentVersion }) as Awaited<ReturnType<VersionedLiveAdapter["getActiveVersion"]>>,
    );
  const root = await createTestScratch("dohc-dataset-ipc-version-");
  await openedLocalState({ workspaceId: "workspace", rootPath: root });
  const localHost = await createLocalDatasetHost({
    workspaceId: "workspace",
    workspaceRoot: root,
    localPersonId: () => "person-local",
    holder: {
      here: () => ({ installId: "install-here", label: "Studio" }),
      required: () => false,
    },
  });
  try {
    const f = fixture(undefined, undefined, undefined, async () => localHost);
    const schema = generateDatasetSchema(f.revision.definition);
    const operations = generateDatasetOperations(f.revision.definition);
    f.sources.set("data/schema.sql", schema);
    f.sources.set("data/operations.js", operations);

    const prepared = await f.handler("window", {
      action: "prepare",
      workspaceId: "workspace",
      descriptorPath: "data/dataset.json",
    });
    expect(prepared.kind).toBe("prepared");
    if (prepared.kind !== "prepared") throw new Error("expected prepared");

    currentVersion = "feature";
    await expect(
      f.handler("window", {
        action: "approve",
        workspaceId: "workspace",
        preparationId: prepared.preparationId,
        revisionSha256: prepared.revision.revisionSha256,
      }),
    ).rejects.toThrow(message);

    currentVersion = "main";
    await expect(
      f.handler("window", {
        action: "approve",
        workspaceId: "workspace",
        preparationId: prepared.preparationId,
        revisionSha256: prepared.revision.revisionSha256,
      }),
    ).resolves.toMatchObject({ kind: "approved" });

    const renamed = { ...f.revision.definition, name: "Renamed Responses" };
    f.sources.set("data/dataset.json", JSON.stringify(renamed));
    f.sources.set("data/schema.sql", generateDatasetSchema(renamed));
    f.sources.set("data/operations.js", generateDatasetOperations(renamed));

    const migration = await f.handler("window", {
      action: "prepareMigration",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
    });
    expect(migration.kind).toBe("migration-prepared");
    if (migration.kind !== "migration-prepared") throw new Error("expected migration-prepared");

    currentVersion = "feature";
    await expect(
      f.handler("window", {
        action: "approveMigration",
        workspaceId: "workspace",
        preparationId: migration.preparationId,
        revisionSha256: migration.revision.revisionSha256,
        approvalDigest: migration.approvalDigest,
      }),
    ).rejects.toThrow(message);

    currentVersion = "main";
    await expect(
      f.handler("window", {
        action: "approveMigration",
        workspaceId: "workspace",
        preparationId: migration.preparationId,
        revisionSha256: migration.revision.revisionSha256,
        approvalDigest: migration.approvalDigest,
      }),
    ).resolves.toMatchObject({ kind: "migrated" });
    const lockCalls: string[] = [];
    const locked = fixture(undefined, undefined, undefined, async () => localHost, undefined, {
      withMainVersionLock: async (_workspace, work) => {
        lockCalls.push("enter");
        try {
          return await work();
        } finally {
          lockCalls.push("exit");
        }
      },
    });
    locked.sources.set("data/dataset.json", JSON.stringify(renamed));
    locked.sources.set("data/schema.sql", generateDatasetSchema(renamed));
    locked.sources.set("data/operations.js", generateDatasetOperations(renamed));
    await expect(
      locked.handler("window", {
        action: "prepareSchemaChange",
        workspaceId: "workspace",
        datasetPath: "data/dataset.json",
        revision: 2,
        revisionSha256: migration.revision.revisionSha256,
        change: { kind: "renameCollection", name: "Locked Rename" },
      }),
    ).resolves.toMatchObject({ kind: "migration-prepared" });
    expect(lockCalls).toEqual(["enter", "exit"]);
  } finally {
    await localHost.close();
    active.mockRestore();
  }
});

it("waits for source capture before preparing authored Collection changes", async () => {
  for (const action of ["prepare", "prepareMigration"] as const) {
    const f = fixture();
    let finish!: () => void;
    f.flushSourceCapture.mockImplementation(
      () =>
        new Promise<import("../workspaces/datasetSourceCapture").SourceCaptureStatus>((resolve) => {
          finish = () => resolve({ heldFiles: [], deferredWrites: [] });
        }),
    );
    f.withAdapter.mockRejectedValue(new Error("source capture reached"));
    const request =
      action === "prepare"
        ? { workspaceId: "workspace", action, descriptorPath: "data/dataset.json" }
        : {
            workspaceId: "workspace",
            action,
            datasetPath: "data/dataset.json",
            migrationPath: "data/change.sql",
          };
    const pending = f.handler("window", request);
    const checked = expect(pending).rejects.toThrow("source capture reached");
    await vi.waitFor(() => expect(f.flushSourceCapture).toHaveBeenCalledOnce());
    expect(f.withAdapter).not.toHaveBeenCalled();
    finish();
    await checked;
    expect(f.withAdapter).toHaveBeenCalledOnce();
  }
});

it.each(
  ["data/dataset.json", "data/schema.sql", "data/operations.js"].flatMap((path) => [
    { path, waiting: false },
    { path, waiting: true },
  ]),
)("refuses source review for $path (waiting=$waiting)", async ({ path, waiting }) => {
  const f = fixture();
  f.flushSourceCapture.mockResolvedValue({
    heldFiles: waiting ? [] : [{ path }],
    deferredWrites: waiting ? [path] : [],
  });
  Object.assign(f.host, {
    prepare: async ({ adapter }: { adapter: VersionedLiveAdapter }) => {
      await adapter.captureSourceMetadata({
        workspaceId: "workspace",
        versionId: "main",
        paths: ["data/dataset.json", "data/schema.sql", "data/operations.js"],
        bounds: { maxInputFiles: 3, maxInputBytes: 4096 },
        signal: f.abort.signal,
      });
      throw Error("review read held source");
    },
  });
  await expect(
    f.handler("window", {
      workspaceId: "workspace",
      action: "prepare",
      descriptorPath: "data/dataset.json",
    }),
  ).rejects.toThrow(
    waiting
      ? `"${path}" has an outside change waiting`
      : `dohc cannot use "${path}" for this change. dohc cannot read this file's Markdown.`,
  );
  expect(
    f.sourceRequests.filter((request) => request.method === "versionedText.captureSources"),
  ).toHaveLength(0);
});

it("reviews source when the only held file is unrelated", async () => {
  const f = fixture();
  const result = {
    deferredWrites: ["also-unrelated.md"],
    settled: true,
    running: true,
    degraded: false,
    heldFiles: [
      {
        workspaceId: "workspace",
        sourceVersionId: "main",
        objectId: "object",
        path: "unrelated.md",
        observedSha256: "digest",
        observedSize: 4,
        reason: "ydoc-resolution-not-representable" as const,
        observedAtMs: 1,
        attemptCount: 1,
        retryRequested: false,
      },
    ],
  };
  f.flushSourceCapture.mockImplementation((_workspace, signal) =>
    flushDatasetSourceCapture(
      { reconcileCapture: async () => result, flushCapture: async () => result },
      signal,
    ),
  );
  const reached = vi.fn(async ({ adapter }: { adapter: VersionedLiveAdapter }) => {
    await adapter.captureSourceMetadata({
      workspaceId: "workspace",
      versionId: "main",
      paths: ["data/dataset.json"],
      bounds: { maxInputFiles: 3, maxInputBytes: 4096 },
      signal: f.abort.signal,
    });
    throw Error("review reached source");
  });
  Object.assign(f.host, { prepare: reached });
  await expect(
    f.handler("window", {
      workspaceId: "workspace",
      action: "prepare",
      descriptorPath: "data/dataset.json",
    }),
  ).rejects.toThrow("review reached source");
  expect(reached).toHaveBeenCalledOnce();
});

it("refuses source review after failed settlement or changed workspace authority", async () => {
  const request = {
    workspaceId: "workspace",
    action: "prepareMigration",
    datasetPath: "data/dataset.json",
    migrationPath: "data/change.sql",
  };
  const failed = fixture();
  failed.flushSourceCapture.mockRejectedValue(new Error("capture not settled"));
  await expect(failed.handler("window", request)).rejects.toThrow("capture not settled");
  expect(failed.withAdapter).not.toHaveBeenCalled();
  const stale = fixture();
  stale.flushSourceCapture.mockImplementation(async () => {
    stale.stale();
    return { heldFiles: [], deferredWrites: [] };
  });
  await expect(stale.handler("window", request)).rejects.toThrow("stale workspace");
  expect(stale.withAdapter).not.toHaveBeenCalled();
  const aborted = fixture();
  aborted.flushSourceCapture.mockImplementation(async () => {
    aborted.abort.abort(new Error("review cancelled"));
    return { heldFiles: [], deferredWrites: [] };
  });
  await expect(aborted.handler("window", request)).rejects.toThrow("review cancelled");
  expect(aborted.withAdapter).not.toHaveBeenCalled();
});

it.each(["write", "register", "capture", "verify", "revision"] as const)(
  "returns the saved paths and safely retries a form after %s fails",
  async (stage) => {
    const f = fixture();
    const root = await createTestScratch("dohc-form-retry-");
    let fail = true;
    let expected: Record<string, string> = {};
    f.createSources.mockImplementation(async (_workspace, files, signal, progress) => {
      expected = files;
      await createDatasetSources(
        root,
        files,
        signal,
        {
          register: async () => {
            if (fail && stage === "register") throw Error("register failed");
          },
          capture: async () => {
            if (fail && stage === "capture") throw Error("capture failed");
          },
          verify: async () => {
            if (fail && stage === "verify") throw Error("verify failed");
          },
        },
        (at, paths) => {
          progress?.(at, paths);
          if (fail && stage === "write" && paths.length === 1) throw Error("write failed");
        },
      );
    });
    const approved = f.host.approvedArtifacts();
    f.host.approvedArtifacts.mockImplementation(() => {
      if (fail && stage === "revision" && f.createSources.mock.calls.length)
        throw Error("authority unavailable");
      return approved;
    });
    const partial = await f.handler("window", f.createForm);
    expect(partial).toMatchObject({
      kind: "partial",
      failedStage: stage,
      retry: { mode: "resume" },
    });
    if (partial.kind !== "partial") throw Error("expected partial");
    expect(partial.created).toEqual(Object.keys(expected).slice(0, stage === "write" ? 1 : 4));
    fail = false;
    await expect(f.handler("window", f.createForm)).resolves.toMatchObject({
      kind: "form-created",
    });
    await expect(f.handler("window", f.createForm)).resolves.toMatchObject({
      kind: "form-created",
    });
    expect((await readdir(join(root, "apps/form"))).sort()).toEqual([
      "app.publish.json",
      "dohc.json",
      "frontend.css",
      "frontend.js",
    ]);
    for (const [path, source] of Object.entries(expected))
      expect(await readFile(join(root, path), "utf8")).toBe(source);
  },
);

it("names saved files when rules change and supports remove-and-retry", async () => {
  const f = fixture();
  const root = await createTestScratch("dohc-form-rules-");
  const approved = f.host.approvedArtifacts();
  f.host.approvedArtifacts
    .mockReturnValueOnce(approved)
    .mockReturnValueOnce({ ...approved, active: false });
  f.createSources.mockImplementation(async (_workspace, files, signal, progress) =>
    createDatasetSources(
      root,
      files,
      signal,
      { register: async () => {}, capture: async () => {}, verify: async () => {} },
      progress,
    ),
  );
  const partial = await f.handler("window", f.createForm);
  expect(partial).toMatchObject({
    kind: "partial",
    failedStage: "revision",
    retry: { mode: "remove-and-retry" },
  });
  if (partial.kind !== "partial") throw Error("expected partial");
  for (const path of partial.created) await unlink(join(root, path));
  await expect(f.handler("window", f.createForm)).resolves.toMatchObject({ kind: "form-created" });
  expect(await readdir(join(root, "apps/form"))).toHaveLength(4);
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

it("flushes and retries a missing address once after an agent moves its folder", async () => {
  const f = fixture();
  const request = {
    action: "invoke",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    operationId: datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    input: {},
    idempotencyKey: "move",
  };
  await f.handler("agent", request);
  f.flushSourceCapture.mockImplementationOnce(async () => {
    f.sources.set("moved/dataset.json", f.sources.get("data/dataset.json")!);
    f.sources.delete("data/dataset.json");
    return { heldFiles: [], deferredWrites: [] };
  });
  await f.handler("agent", { ...request, datasetPath: "moved/dataset.json" });
  expect(f.flushSourceCapture).toHaveBeenCalledTimes(1);
  expect(f.host.invoke).toHaveBeenCalledTimes(2);
  await expect(
    f.handler("agent", { ...request, datasetPath: "absent/dataset.json" }),
  ).rejects.toThrow("Collection reference broken");
  expect(f.flushSourceCapture).toHaveBeenCalledTimes(2);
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

it("gives a person access to a Collection on the server, and refuses one only on this computer", async () => {
  const setGrant = vi.fn(async () => undefined);
  let place: DatasetPlace = { kind: "here" };
  const f = fixture(
    { setGrant } as unknown as OwnerDatasetData,
    undefined,
    undefined,
    undefined,
    async () => place,
  );
  const grant = {
    action: "setGrant",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    grantId: "grant",
    grant: {
      revision: 1,
      revisionSha256: f.revision.revisionSha256,
      operationIds: ["00000000-0000-4000-8000-000000000005"],
      discover: true,
    },
  };
  await expect(f.handler("agent", grant, { depth: 0 })).rejects.toThrow(
    "Sync this workspace with a server before giving a person access.",
  );
  expect(setGrant).not.toHaveBeenCalled();
  place = { kind: "server", host: "sync.example.test" };
  await expect(f.handler("agent", grant, { depth: 0 })).resolves.toEqual({
    kind: "grant-updated",
  });
  expect(setGrant).toHaveBeenCalledOnce();
});

it.each([2, 3])("recovers revision %s to the base address", async (number) => {
  const f = fixture();
  f.sources.clear();
  const directory = `data/revisions/${number}-00000000-0000-4000-8000-000000000099`;
  const definition = {
    ...f.revision.definition,
    schemaPath: `${directory}/schema.sql`,
    operationsPath: `${directory}/operations.js`,
  };
  const revision = describeDatasetRevision({
    definition,
    revision: number,
    schemaSql: "SCHEMA",
    operationSource: "OPERATIONS",
  });
  const sourceCursor = {
    workspaceId: "workspace",
    datasetId,
    hostEpoch: "old",
    approvedRevisionHash: revision.revisionSha256,
    revision: number,
    digest: "b".repeat(64),
  };
  f.host.claimRecovery.mockResolvedValue({
    transferId: datasetId,
    manifestSha256: "a".repeat(64),
    sourceCursor,
    targetCursor: { ...sourceCursor, hostEpoch: "new" },
  });
  f.host.approvedArtifacts.mockResolvedValue({
    active: true,
    revision,
    schemaSql: "SCHEMA",
    operationSource: "OPERATIONS",
  });
  expect(
    await f.handler("window", {
      action: "claimRecovery",
      workspaceId: "workspace",
      transferId: datasetId,
      manifestSha256: "a".repeat(64),
      sourceCursor,
      oldHostStopped: true,
    }),
  ).toMatchObject({ datasetPath: "data/dataset.json" });
  expect(JSON.parse(f.sources.get("data/dataset.json")!)).toEqual(definition);
  expect(f.sources.get(definition.schemaPath)).toBe("SCHEMA");
  expect(f.sources.get(definition.operationsPath)).toBe("OPERATIONS");
  expect(f.sources.has(`${directory}/dataset.json`)).toBe(false);
});

const unclaimed =
  "dohc does not know which computer keeps this workspace's Collections. To keep them on this computer, choose Use this computer in dohc.";

it("returns an unclaimed Collections list refusal as data on every refresh (#3016)", async () => {
  const root = await createTestScratch("dohc-dataset-ipc-unclaimed-");
  await mkdir(join(root, ".dohc"));
  const localHost = vi.fn(() =>
    createLocalDatasetHost({
      workspaceId: "workspace",
      workspaceRoot: root,
      localPersonId: () => "person-local",
      holder: {
        here: () => ({ installId: "install-here", label: "Studio" }),
        required: () => true,
      },
    }),
  );
  const f = fixture(undefined, undefined, undefined, localHost);
  const refusal = { kind: "collections-refused", refusal: { kind: "unclaimed", words: unclaimed } };

  // main registers this handler directly for desktop:dataset. A rejection
  // reaches Electron's handler error log before the renderer can read it.
  for (let refresh = 0; refresh < 2; refresh++) {
    const result = f.handler("window", { action: "list", workspaceId: "workspace", limit: 50 });
    await expect(result).resolves.toEqual(refusal);
    expect(DatasetResult.parse(await result)).toEqual(refusal);
  }
  expect(await readdir(join(root, ".dohc"))).toEqual([]);
  expect(f.host.list).not.toHaveBeenCalled();
  expect(f.withAdapter).not.toHaveBeenCalled();
});

const storeIn =
  (...folder: string[]) =>
  async (root: string) => {
    await mkdir(join(root, ...folder), { recursive: true });
    await writeFile(join(root, ...folder, "state.sqlite"), "");
  };
const holderRecord = (installId: string, label: string, storeId: string | null) => (root: string) =>
  writeFile(
    join(root, ".dohc", "collections.json"),
    JSON.stringify({ version: 1, workspaceId: "workspace", installId, label, storeId }),
  );
// A name the record takes: 64 characters outside the BMP, 128 UTF-16 units.
const turtles = "🐢".repeat(64);
it.each([
  [
    "another computer keeps them",
    {
      kind: "elsewhere",
      computer: "Laptop",
      words:
        "These Collections are on Laptop. Open this workspace there to use them, or to move them to a server.",
    },
    holderRecord("install-laptop", "Laptop", null),
    ["collections.json"],
    null,
  ],
  [
    "no record names a computer for a store already here",
    { kind: "unclaimed", words: unclaimed },
    storeIn(".dohc", "local", "datasets"),
    ["local"],
    [".dohc", "local", "datasets"],
  ],
  // A copy iCloud Drive has not removed from where stores were before .dohc/local.
  [
    "no record names a computer for an old copy of a store",
    { kind: "unclaimed", words: unclaimed },
    storeIn(".dohc", "datasets"),
    ["datasets"],
    [".dohc", "datasets"],
  ],
  [
    "this computer keeps them but their store is not there",
    { kind: "missing", words: new CollectionsRefusalError({ kind: "missing" }).message },
    holderRecord("install-here", "Studio", "00000000-0000-4000-8000-0000000000aa"),
    ["collections.json"],
    null,
  ],
  [
    "another computer whose name is outside the BMP keeps them",
    {
      kind: "elsewhere",
      computer: turtles,
      words: new CollectionsRefusalError({
        kind: "elsewhere",
        computer: { installId: "install-turtles", label: turtles },
        sameName: false,
      }).message,
    },
    holderRecord("install-turtles", turtles, null),
    ["collections.json"],
    null,
  ],
] as const)(
  "refuses every local Collection action, from a window or the CLI, when %s, and opens no store",
  async (_case, refusal, arrange, left, folder) => {
    const root = await createTestScratch("dohc-dataset-ipc-holder-");
    await mkdir(join(root, ".dohc"));
    await arrange(root);
    const localHost = () =>
      createLocalDatasetHost({
        workspaceId: "workspace",
        workspaceRoot: root,
        localPersonId: () => "person-local",
        holder: {
          here: () => ({ installId: "install-here", label: "Studio" }),
          required: () => true,
        },
      });
    const f = fixture(undefined, undefined, undefined, localHost);
    const selected = { workspaceId: "workspace", datasetPath: "data/dataset.json" };
    const pinned = { ...selected, revision: 1, revisionSha256: f.revision.revisionSha256 };
    for (const request of [
      { workspaceId: "workspace", action: "list" },
      { ...selected, action: "describe" },
      { ...selected, action: "history" },
      { ...selected, action: "permissions" },
      { ...selected, action: "lifecycle" },
      { ...selected, action: "archive" },
      { ...selected, action: "export", savePath: join(root, "out.dohc-recovery") },
      { ...pinned, action: "invoke", operationId: datasetId, input: {}, idempotencyKey: "k" },
      { ...pinned, action: "file", fileId: "f".repeat(16) },
      {
        workspaceId: "workspace",
        action: "prepareRecovery",
        sourcePath: join(root, "in.dohc-recovery"),
      },
      { workspaceId: "workspace", action: "discardRecovery", transferId: datasetId },
      { workspaceId: "workspace", action: "prepare", descriptorPath: "data/dataset.json" },
      {
        workspaceId: "workspace",
        action: "approve",
        preparationId: datasetId,
        revisionSha256: f.revision.revisionSha256,
      },
    ]) {
      for (const caller of ["window", "cli"]) {
        const answer = f.handler(caller, request);
        // A list returns its refusal, as the CLI reads it.
        if (request.action === "list")
          expect(DatasetResult.parse(await answer)).toEqual({
            kind: "collections-refused",
            refusal,
          });
        else await expect(answer, request.action).rejects.toThrow(refusal.words);
      }
    }
    expect(await readdir(join(root, ".dohc"))).toEqual(left);
    if (folder)
      expect(await readdir(join(root, ...folder)), "not opened").toEqual(["state.sqlite"]);
  },
);

it("reads a received share's Collections through its server, never the local store, whoever keeps the local one", async () => {
  const named = {
    list: vi.fn(async () => ({ datasets: [], nextCursor: null })),
    describe: vi.fn(),
    invoke: vi.fn(),
    upload: vi.fn(),
    file: vi.fn(),
  };
  const localHost = vi.fn(async (): Promise<LocalDatasetHost> => {
    throw new Error("Unexpected local store.");
  });
  const f = fixture(undefined, named as unknown as NamedDatasetData, undefined, localHost);
  f.workspace.shareView = { shareId: "s" };
  expect(await f.handler("window", { workspaceId: "workspace", action: "list" })).toEqual({
    kind: "list",
    datasets: [],
    nextCursor: null,
  });
  expect(localHost).not.toHaveBeenCalled();
});

it("sends an Admin's grants and defaults in a received workspace to its server, which checks their role", async () => {
  const page = { grants: [], nextCursor: null, defaults: null };
  const named = {
    permissions: vi.fn(async () => page),
    setGrant: vi.fn(async () => undefined),
    setDefaults: vi.fn(async () => undefined),
  };
  const localHost = vi.fn(async (): Promise<LocalDatasetHost> => {
    throw new Error("Unexpected local store.");
  });
  const f = fixture(undefined, named as unknown as NamedDatasetData, undefined, localHost);
  f.workspace.shareView = { shareId: "s" };
  const selection = { workspaceId: "workspace", datasetPath: "data/dataset.json" };
  const defaults = {
    view: [],
    comment: [],
    edit: [],
    revision: 1,
    revisionSha256: f.revision.revisionSha256,
  };
  expect(await f.handler("cli", { ...selection, action: "setDefaults", defaults })).toEqual({
    kind: "grant-updated",
  });
  expect(named.setDefaults).toHaveBeenCalledWith(
    expect.objectContaining({ datasetId: f.revision.datasetId, defaults }),
  );
  expect(await f.handler("cli", { ...selection, action: "permissions" })).toMatchObject({
    kind: "permissions",
  });
  expect(localHost).not.toHaveBeenCalled();
});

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

it("warns, without refusing, when a created Collection has a table no read operation covers", async () => {
  const activate = vi.fn(async ({ revision }: { revision: DatasetRevision }) => revision);
  const named = { governance: () => ({ workspaceId: "owner-workspace", data: { activate } }) };
  const f = fixture(
    undefined,
    named as unknown as NamedDatasetData,
    undefined,
    undefined,
    undefined,
    {
      writeSharedSources: vi.fn(async () => undefined),
    },
  );
  f.workspace.shareView = { shareId: "s" };
  const definition = {
    ...f.revision.definition,
    datasetId: "00000000-0000-4000-8000-000000000043",
  };
  const created = await f.handler("cli", {
    workspaceId: "workspace",
    action: "create",
    definition,
  });
  expect(DatasetResult.parse(created)).toMatchObject({
    kind: "approved",
    warnings: [
      `The table "Responses" has no read operation, so dohc can't open it as a table. Add a "read" operation for it that takes and returns the generated read shape.`,
    ],
  });
  const table = definition.tables[0]!;
  const withRead = {
    ...definition,
    operations: [
      ...definition.operations,
      {
        operationId: "00000000-0000-4000-8000-000000000044",
        name: "list",
        label: "Read",
        tableId: table.tableId,
        kind: "read" as const,
        access: "owner" as const,
        readOnly: true,
        fieldIds: table.fields.map((field) => field.fieldId),
      },
    ],
  };
  expect(
    await f.handler("cli", { workspaceId: "workspace", action: "create", definition: withRead }),
  ).not.toHaveProperty("warnings");
});

it("creates an Admin's Collection on the joined workspace's server from the rule files it sends", async () => {
  const activate = vi.fn(async ({ revision }: { revision: DatasetRevision }) => revision);
  const localHost = vi.fn(async (): Promise<LocalDatasetHost> => {
    throw new Error("Unexpected local store.");
  });
  const withMainVersionLock = vi.fn(async () => {
    throw new Error("Unexpected version lock.");
  });
  const sent = new Map<string, string>();
  const writeSharedSources = vi.fn(async (_workspace: unknown, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) sent.set(path, text);
  });
  const named = { governance: () => ({ workspaceId: "owner-workspace", data: { activate } }) };
  const f = fixture(
    undefined,
    named as unknown as NamedDatasetData,
    undefined,
    localHost,
    undefined,
    {
      withMainVersionLock: withMainVersionLock as never,
      writeSharedSources,
    },
  );
  f.workspace.shareView = { shareId: "s" };
  const definition = {
    ...f.revision.definition,
    datasetId: "00000000-0000-4000-8000-000000000042",
    name: "Guests",
    schemaPath: "guests/schema.sql",
    operationsPath: "guests/operations.js",
  };
  const create = { workspaceId: "workspace", action: "create", definition };
  expect(await f.handler("cli", create)).toMatchObject({
    kind: "approved",
    revision: { datasetId: definition.datasetId, revision: 1 },
  });
  const [[{ schemaSql, operationSource }]] = activate.mock.calls as unknown as [
    [{ schemaSql: string; operationSource: string }],
  ];
  expect(sent.get("guests/schema.sql")).toBe(schemaSql);
  expect(sent.get("guests/operations.js")).toBe(operationSource);
  expect(sent.has("guests/dataset.json")).toBe(true);
  expect(writeSharedSources).toHaveBeenCalledWith(
    f.workspace,
    expect.any(Object),
    "create",
    expect.any(AbortSignal),
  );
  expect(f.createSources).not.toHaveBeenCalled();
  expect(withMainVersionLock).not.toHaveBeenCalled();
  expect(localHost).not.toHaveBeenCalled();

  writeSharedSources.mockRejectedValueOnce(
    new Error(
      "The server refused guests/dataset.json: Only the Owner or an Admin can change this Collection's rules. The Collection's rules didn't change. Fix the file, then try again.",
    ),
  );
  await expect(f.handler("cli", create)).rejects.toThrow("Only the Owner or an Admin");
  expect(activate).toHaveBeenCalledOnce();

  await expect(
    f.handler(
      "agent",
      {
        action: "approveMigration",
        workspaceId: "workspace",
        preparationId: datasetId,
        revisionSha256: f.revision.revisionSha256,
        approvalDigest: "a".repeat(64),
      },
      { depth: 1 },
    ),
  ).rejects.toThrow("Automations cannot approve");
  await expect(f.handler("agent", create, { depth: 1 })).rejects.toThrow(
    "Automations cannot approve",
  );
  expect(writeSharedSources).toHaveBeenCalledTimes(2);

  const unwired = fixture(undefined, named as unknown as NamedDatasetData, undefined, localHost);
  unwired.workspace.shareView = { shareId: "s" };
  await expect(unwired.handler("cli", create)).rejects.toThrow(
    "Open the original workspace to manage this Collection.",
  );
  expect(activate).toHaveBeenCalledOnce();
});

it("refuses an Admin's field change while the joined copy holds rule edits that aren't approved, and puts back the approved files when the change stops", async () => {
  const localHost = vi.fn(async (): Promise<LocalDatasetHost> => {
    throw new Error("Unexpected local store.");
  });
  const writeSharedSources = vi.fn(async (_workspace: unknown, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) f.sources.set(path, text);
  });
  const data = { approvedArtifacts: async () => f.host.approvedArtifacts() };
  const named = { governance: () => ({ workspaceId: "owner-workspace", data }) };
  const f = fixture(
    undefined,
    named as unknown as NamedDatasetData,
    undefined,
    localHost,
    undefined,
    { writeSharedSources },
  );
  f.workspace.shareView = { shareId: "s" };
  f.sources.set("data/schema.sql", "SCHEMA\nCREATE TABLE drafts(id TEXT);");
  f.sources.set("data/operations.js", "﻿OPERATIONS");
  const change = {
    action: "prepareSchemaChange",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    revision: 1,
    revisionSha256: f.revision.revisionSha256,
    change: { kind: "renameCollection", name: "Guests" },
  };
  await expect(f.handler("window", change)).rejects.toThrow(
    "This Collection's rule files have edits that aren't approved yet.",
  );
  expect(writeSharedSources).not.toHaveBeenCalled();
  f.sources.set("data/schema.sql", "SCHEMA");
  const original = Object.fromEntries(f.sources);
  await expect(f.handler("window", change)).rejects.toThrow();
  expect(writeSharedSources).toHaveBeenCalledTimes(2);
  expect(writeSharedSources.mock.calls[0]![1]["data/dataset.json"]).toContain('"name": "Guests"');
  expect(writeSharedSources.mock.calls[1]![1]).toEqual(original);
  expect(Object.fromEntries(f.sources)).toMatchObject(original);
});

it("computes generatedSources on historyRevision from both schemaSql and operationSource", async () => {
  const f = fixture();
  const definition = f.revision.definition;
  const generatedSchemaSql = generateDatasetSchema(definition);
  const generatedOperations = generateDatasetOperations(definition);
  const generatedRevision = describeDatasetRevision({
    definition,
    revision: 1,
    schemaSql: generatedSchemaSql,
    operationSource: generatedOperations,
  });
  const triggeredSchemaSql = `${generatedSchemaSql}\nCREATE TRIGGER audit_insert AFTER INSERT ON responses BEGIN SELECT 1; END;`;
  const triggeredRevision = describeDatasetRevision({
    definition,
    revision: 2,
    schemaSql: triggeredSchemaSql,
    operationSource: generatedOperations,
  });
  const historyRevision = vi.fn(async ({ revisionSha256 }: { revisionSha256: string }) =>
    revisionSha256 === generatedRevision.revisionSha256
      ? {
          revision: generatedRevision,
          schemaSql: generatedSchemaSql,
          operationSource: generatedOperations,
        }
      : {
          revision: triggeredRevision,
          schemaSql: triggeredSchemaSql,
          operationSource: generatedOperations,
          generatedSources: true,
        },
  );
  const fWithHistory = fixture({
    ...(f.host as unknown as OwnerDatasetData),
    historyRevision,
  });
  const plain = DatasetResult.parse(
    await fWithHistory.handler("window", {
      workspaceId: "workspace",
      action: "historyRevision",
      datasetPath: "data/dataset.json",
      revisionSha256: generatedRevision.revisionSha256,
    }),
  );
  expect(plain).toMatchObject({ kind: "history-revision", generatedSources: true });
  const triggered = DatasetResult.parse(
    await fWithHistory.handler("window", {
      workspaceId: "workspace",
      action: "historyRevision",
      datasetPath: "data/dataset.json",
      revisionSha256: triggeredRevision.revisionSha256,
    }),
  );
  expect(triggered).toMatchObject({ kind: "history-revision", generatedSources: false });
});

it("surfaces local and share-link boundApps on permissions and migration previews without opening a missing local store", async () => {
  const emptyRoot = await createTestScratch("dataset-ipc-bound-apps-");
  const f = fixture();
  const def = f.revision.definition;
  const rev1 = describeDatasetRevision({
    definition: def,
    revision: 1,
    schemaSql: generateDatasetSchema(def),
    operationSource: generateDatasetOperations(def),
  });
  const linkPubId = createHash("sha256").update("share-link-pub").digest("hex");
  const linkCap = resolveAppDatasetCapability(
    {
      kind: "dataset",
      datasetId: rev1.datasetId,
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationIds: [def.operations[0]!.operationId],
    },
    rev1,
  );
  const localHost = vi.fn(async (): Promise<LocalDatasetHost> => {
    throw new Error("Should not open local store when no SQLite file exists.");
  });
  const readShareLinkPublication = vi.fn(
    async (
      _workspace: { workspaceId: string },
      publicationId: string,
    ): Promise<ShareLinkPublication | null> =>
      publicationId === linkPubId
        ? {
            publicationId: linkPubId,
            active: true,
            authorityRevision: 2,
            shareId: "share-1",
            grantId: "grant-1",
            candidate: {
              appRoot: "apps/signup",
              versionId: "main",
              sourceRevision: "a".repeat(64),
              sourceDigest: "d".repeat(64),
              dependencyLockDigest: "e".repeat(64),
              bundleDigest: "f".repeat(64),
              buildDigest: "1".repeat(64),
              entryPath: "apps/signup/index.html",
              inputs: [{ path: "apps/signup/index.html", sha256: "b".repeat(64), byteLength: 10 }],
              packageMap: {},
              dependencies: ["apps/signup/index.html"],
              compilerIdentity: { recipe: "test", version: "1", binarySha256: "2".repeat(64) },
              files: [
                {
                  path: "bundle.js",
                  sha256: "c".repeat(64),
                  byteLength: 10,
                  contentType: "text/javascript; charset=utf-8",
                },
              ],
              capabilities: [linkCap],
            },
          }
        : null,
  );
  const abort = new AbortController();
  const workspace = { workspaceId: "workspace", rootPath: emptyRoot };
  const sources = new Map([["data/dataset.json", JSON.stringify(def)]]);
  const adapter = sourceCaptureAdapter(sources, { workspaceId: "workspace" });
  const remote = {
    list: vi.fn(async () => ({ datasets: [], nextCursor: null })),
    describe: vi.fn(async () => describeApprovedDataset(rev1, def.operations)),
    approvedArtifacts: vi.fn(async () => ({
      active: true,
      revision: rev1,
      schemaSql: generateDatasetSchema(def),
      operationSource: generateDatasetOperations(def),
      cursor: {
        workspaceId: "workspace",
        datasetId: rev1.datasetId,
        hostEpoch: "epoch",
        approvedRevisionHash: rev1.revisionSha256,
        revision: 1,
        digest: "d".repeat(64),
      },
    })),
    permissions: vi.fn(async () => ({
      permissions: [
        {
          kind: "app" as const,
          principal: linkPubId,
          current: true,
          metadata: {
            kind: "dataset" as const,
            datasetId: rev1.datasetId,
            revision: 1,
            revisionSha256: rev1.revisionSha256,
            operationIds: [def.operations[0]!.operationId],
          },
        },
      ],
      nextCursor: null,
    })),
  };
  const handler = createDatasetHandler({
    flushSourceCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
    withWorkspaceOperation: async (_caller: string, _id, work) =>
      work({ workspace, signal: abort.signal, assertCurrent() {} }),
    hostForWorkspace: localHost,
    dataForWorkspace: async () => remote as unknown as OwnerDatasetData,
    withAdapter: async (_ws, work) => work(adapter),
    createSources: async () => {},
    readShareLinkPublication,
  });
  const perms = DatasetResult.parse(
    await handler("window", {
      workspaceId: "workspace",
      action: "permissions",
      datasetPath: "data/dataset.json",
    }),
  );
  expect(localHost).not.toHaveBeenCalled();
  expect(readShareLinkPublication).toHaveBeenCalledTimes(1);
  expect(perms).toMatchObject({
    kind: "permissions",
    boundApps: [
      {
        scope: "link",
        publicationId: linkPubId,
        authorityRevision: 2,
        appRoot: "apps/signup",
        shareId: "share-1",
        grantId: "grant-1",
        status: "compatible",
      },
    ],
  });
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
