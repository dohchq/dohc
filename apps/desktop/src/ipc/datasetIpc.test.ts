import { createHash } from "node:crypto";
import { join } from "node:path";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { invalidateDatasetAddresses } from "../workspaces/datasetAddress";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { describe, expect, it, vi } from "vitest";
import { CollectionServerUnreachableError, isDatasetOwnerOnly, readError } from "./errorWords";
import { createDatasetHandler, type HeldDatasetCall } from "./datasetIpc";
import { type LocalDatasetHost, type LocalDatasetInvocation } from "../workspaces/localDatasetHost";
import type { SentAction } from "../workspaces/actionApprovals";
import { generateDatasetSources } from "../workspaces/datasetGenerator";
import { datasetDefinitionFromDrafts } from "../renderer/collections/datasetDefinitionFromDrafts";
import {
  DATASET_METADATA_MAX_BYTES,
  parseDatasetDefinition,
  type AppDatasetCapability,
  type DatasetDefinition,
} from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { onServer, reachingServer, type OwnerDatasetData } from "../workspaces/remoteDataset";
import type { NamedDatasetData } from "../workspaces/namedDataset";
import { DatasetResult } from "@dohc/cli/dataset";
import { AppBackendRuntimeError, type AppOperationRefusal } from "@dohc/app-backend-runtime";
import { LET_GO, NothingSent } from "./changeAccount";
import { PersistentRuntimeError } from "@dohc/app-backend-runtime/persistent";

const datasetId = "00000000-0000-4000-8000-000000000001";

type Overrides = Pick<
  Parameters<typeof createDatasetHandler>[0],
  | "readShareLinkPublication"
  | "signedInAccount"
  | "dataForWorkspace"
  | "collectionRulesChanged"
  | "collectionPlace"
  | "approvals"
  | "recorded"
>;
function fixture({
  remote,
  named,
  localHost,
  ...extra
}: Overrides & {
  remote?: OwnerDatasetData;
  named?: NamedDatasetData;
  localHost?: () => Promise<LocalDatasetHost>;
} = {}) {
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
  const sources = new Map([["data/dataset.json", JSON.stringify(definition)]]);
  const createSources = vi.fn(async (target: typeof workspace, files: Record<string, string>) => {
    for (const [path, source] of Object.entries(files)) sources.set(path, source);
    invalidateDatasetAddresses(target);
  });
  const adapter = sourceCaptureAdapter(sources, { workspaceId: "workspace" });
  // Production reads null as an unavailable engine.
  const withAdapter = vi.fn(async (_workspace, work) => {
    const result = await work(adapter);
    if (result === null) throw Error("The workspace engine is unavailable. Reopen the workspace.");
    return result;
  });
  const handler = createDatasetHandler({
    flushSourceCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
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
    ...extra,
  });
  return {
    revision,
    sources,
    handler,
    host,
    workspace,
    createSources,
    stale() {
      current = false;
    },
  };
}

it("writes no file of a new Collection until a new home's files are recorded", async () => {
  let settle!: PromiseWithResolvers<void>;
  const recorded = vi.fn(() => (settle = Promise.withResolvers<void>()).promise);
  const f = fixture({ recorded });
  const definition = datasetDefinitionFromDrafts({
    name: "Tasks",
    schemaPath: "Tasks/schema.sql",
    operationsPath: "Tasks/operations.js",
    fields: [{ name: "Name", type: "text", required: true, unique: false }],
  });
  const create = () =>
    f.handler("person", { action: "create", workspaceId: "workspace", definition });
  const refused = create();
  await vi.waitFor(() => expect(recorded).toHaveBeenCalledOnce());
  settle.reject(new Error("Workspace is still updating. Try again."));
  await expect(refused).rejects.toThrow("Workspace is still updating. Try again.");
  const left = create();
  await vi.waitFor(() => expect(recorded).toHaveBeenCalledTimes(2));
  f.stale();
  settle.resolve();
  await expect(left).rejects.toThrow("stale workspace");
  expect(f.createSources).not.toHaveBeenCalled();
});

it("does not treat a descriptor's ID as a grant", async () => {
  const remote = {
    invoke: vi.fn(async () => {
      throw Error("Dataset access denied");
    }),
  } as unknown as OwnerDatasetData;
  const f = fixture({ remote });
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
  for (const f of [fixture(), fixture({ localHost: exportHost })]) {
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
  const f = fixture({ remote });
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
it("validates and forwards a History Undo only for the owner's window", async () => {
  const f = fixture();
  const historyUndo = { revision: 7, digest: "d".repeat(64) };
  const guarded = {
    action: "invoke",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    operationId: datasetId,
    revision: 1,
    revisionSha256: f.revision.revisionSha256,
    input: {},
    idempotencyKey: "undo",
    historyUndo,
  };
  for (const invalid of [null, {}, { ...historyUndo, digest: "" }, { ...historyUndo, extra: true }])
    await expect(f.handler("window", { ...guarded, historyUndo: invalid })).rejects.toThrow();
  await expect(f.handler("window", guarded, { depth: 0 })).rejects.toThrow();
  expect(f.host.invoke).not.toHaveBeenCalled();
  await f.handler("window", guarded);
  expect(f.host.invoke).toHaveBeenCalledWith(
    expect.objectContaining({ historyUndo, input: {}, revision: 1 }),
  );
  f.workspace.shareView = { shareId: "share-1", grantId: "grant-1" };
  await expect(f.handler("window", guarded)).rejects.toThrow();
  expect(f.host.invoke).toHaveBeenCalledOnce();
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

describe("a call by name", () => {
  const { definition: generatedDefinition, files } = generateDatasetSources({
    formatVersion: 1,
    datasetId,
    name: "Tasks",
    schemaPath: "data/schema.sql",
    operationsPath: "data/operations.js",
    tables: [
      {
        tableId: "00000000-0000-4000-8000-000000000002",
        name: "Tasks",
        sqlName: "tasks",
        primaryKey: "id",
        fields: [
          { name: "Record ID", sqlColumn: "id", required: true, unique: true },
          { name: "Title", sqlColumn: "title", required: true, unique: false },
          { name: "constructor", sqlColumn: "maker", required: false, unique: false },
        ].map((field, index) => ({
          ...field,
          fieldId: `00000000-0000-4000-8000-00000000001${index}`,
          type: "text" as const,
        })),
      },
    ],
    operations: [
      { name: "createTask", kind: "create" as const },
      { name: "listTasks", kind: "read" as const },
      { name: "editTask", kind: "edit" as const },
    ].map((operation, index) => ({
      ...operation,
      operationId: `00000000-0000-4000-8000-00000000002${index}`,
      label: operation.name,
      tableId: "00000000-0000-4000-8000-000000000002",
      access: "owner" as const,
      readOnly: operation.kind === "read",
      fieldIds: [1, 2].map((n) => `00000000-0000-4000-8000-00000000001${n}`),
    })),
  });
  const schemaSql = files["data/schema.sql"]!;
  const rulesOf = (
    definition: DatasetDefinition,
    revision: number,
    operationSource = files["data/operations.js"]!,
  ) => ({
    revision: describeDatasetRevision({ definition, revision, schemaSql, operationSource }),
    schemaSql,
    operationSource,
  });
  const approved = rulesOf(generatedDefinition, 3);
  const title = "00000000-0000-4000-8000-000000000011";
  const maker = "00000000-0000-4000-8000-000000000012";
  const request = {
    action: "call",
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    operation: "createTask",
    input: { values: { Title: "Ship" } },
    idempotencyKey: "ship-1",
  };
  const answer = { result: { id: "a", version: 1 }, revision: 7, replayed: false };
  function calls(
    invoke: (input: LocalDatasetInvocation) => Promise<unknown>,
    rules = approved,
    extra: Overrides = {},
  ) {
    const remote = {
      approvedRules: vi.fn(async () => rules),
      describe: vi.fn(async () => rules.revision.definition),
      approvedArtifacts: vi.fn(async () => rules),
      deleteDataset: vi.fn(async () => ({ deleted: true, datasetId })),
      invoke: vi.fn(invoke),
    };
    const data = remote as unknown as OwnerDatasetData;
    return { remote, f: fixture({ remote: data, ...extra }) };
  }

  it("runs the approved operation with ids and answers with names", async () => {
    const { remote, f } = calls(async () => ({
      ...answer,
      result: { id: "a", version: 2, priorValues: { [title]: "Draft" } },
    }));
    expect(
      await f.handler(
        "agent",
        {
          ...request,
          operation: "editTask",
          input: { id: "a", expectedVersion: 1, values: { Title: "Ship" } },
        },
        { depth: 1 },
      ),
    ).toEqual({
      kind: "invoked",
      revision: 7,
      replayed: false,
      result: { id: "a", version: 2, priorValues: { Title: "Draft" } },
    });
    expect(remote.invoke.mock.calls[0]![0]).toMatchObject({
      datasetId,
      operationId: "00000000-0000-4000-8000-000000000022",
      revision: 3,
      revisionSha256: approved.revision.revisionSha256,
      input: { id: "a", expectedVersion: 1, values: { [title]: "Ship" } },
      idempotencyKey: "ship-1",
      agent: { depth: 1 },
    });
    // The owner's data answers, never this computer's own store.
    expect(f.host.invoke).not.toHaveBeenCalled();
  });

  describe("of an action that needs a person's yes", () => {
    const [create, ...others] = generatedDefinition.operations;
    const rules = rulesOf(
      {
        ...generatedDefinition,
        operations: [{ ...create!, kind: "action", needsApproval: true }, ...others],
      },
      3,
      'globalThis.operations = { createTask: () => "saved" };',
    );
    const refuses = new AppBackendRuntimeError({ code: "needs_approval", message: "Ask Ana." });
    const saves = async ({ approved }: LocalDatasetInvocation) => {
      if (approved) return { ...answer, result: "saved" };
      throw refuses;
    };
    const yes = (mock: { calls: Array<[LocalDatasetInvocation]> }) =>
      mock.calls.map(([{ approved }]) => approved);
    const door = () => ({
      declined: vi.fn((_call: SentAction): AppOperationRefusal | null => null),
      saved: vi.fn((_call: SentAction) => {}),
      ask: vi.fn(async (_call: HeldDatasetCall) => ({
        code: "needs_approval",
        message: "Asking.",
      })),
    });

    it("asks a person about a command's call, and runs the same call once they said yes", async () => {
      const approvals = door();
      const { remote, f } = calls(saves, rules, { approvals });
      const agent = { depth: 0, agentId: "codex" };
      const asking = { kind: "refused", code: "needs_approval", message: "Asking." };
      expect(await f.handler("agent", request, agent)).toEqual(asking);
      const held = approvals.ask.mock.calls[0]![0];
      expect(held).toMatchObject({
        ...{ collection: "Tasks", action: "createTask", agent, agentId: "codex" },
        ...{ operation: "createTask", datasetPath: request.datasetPath },
        rulesSha256: rules.revision.revisionSha256,
      });
      // A caller can't say yes for a person.
      await expect(f.handler("agent", { ...held.request, approved: true }, agent)).rejects.toThrow(
        /Unrecognized key/,
      );
      expect(await f.handler("agent", held.request, agent)).toEqual(asking);
      expect(approvals.ask.mock.calls[1]![0]).toEqual(held);
      // A yes under other rules is no yes to these, so nothing is sent.
      expect(await f.handler("agent", held.request, agent, "0".repeat(64))).toMatchObject({
        ...{ kind: "refused", code: "rules_changed" },
      });
      expect(yes(remote.invoke.mock)).toEqual([undefined, undefined]);

      expect(await f.handler("agent", held.request, held.agent, held.rulesSha256)).toMatchObject({
        ...{ kind: "invoked", result: "saved" },
      });
      expect(remote.invoke.mock.lastCall![0]).toMatchObject({
        ...{ approved: true, agent, input: request.input, idempotencyKey: "ship-1" },
      });
      expect(approvals.ask).toHaveBeenCalledTimes(2);
    });

    it("tells a command what a person decided, before the action can say anything else", async () => {
      const approvals = door();
      const { remote, f } = calls(async () => answer, rules, { approvals });
      expect(await f.handler("agent", request)).toMatchObject({ kind: "invoked" });
      expect(approvals.saved).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ agentId: null, idempotencyKey: "ship-1" }),
      );
      approvals.declined.mockReturnValue({ code: "declined", message: "No." });
      expect(await f.handler("agent", request)).toEqual({
        ...{ kind: "refused", code: "declined", message: "No." },
      });
      expect(remote.invoke).toHaveBeenCalledOnce();
    });

    it("takes a person's own click in the window as their yes", async () => {
      const { remote, f } = calls(saves, rules);
      expect(await f.handler("window", request)).toMatchObject({ kind: "invoked" });
      expect(yes(remote.invoke.mock)).toEqual([undefined, true]);
    });

    it("never asks for approval or retries a grid Undo as an approved action", async () => {
      const approvals = door();
      const undo = {
        action: "invoke",
        workspaceId: request.workspaceId,
        datasetPath: request.datasetPath,
        revision: rules.revision.revision,
        revisionSha256: rules.revision.revisionSha256,
        operationId: create!.operationId,
        input: request.input,
        idempotencyKey: "undo",
        undoOf: datasetId,
      };
      for (const extra of [{ approvals }, {}]) {
        const { remote, f } = calls(saves, rules, extra);
        await expect(f.handler("agent", undo, { depth: 0 })).rejects.toThrow();
        await expect(f.handler("window", undo, null, undo.revisionSha256)).rejects.toThrow();
        expect(await f.handler("window", undo)).toEqual({
          kind: "refused",
          code: "needs_approval",
          message: "Ask Ana.",
        });
        expect(yes(remote.invoke.mock)).toEqual([undefined]);
        expect(remote.invoke.mock.calls[0]![0]).toMatchObject({ undoOf: datasetId });
      }
      expect(approvals.ask).not.toHaveBeenCalled();
    });

    it("leaves an action's own refusal alone when it uses the same code", async () => {
      const approvals = door();
      for (const extra of [{ approvals }, {}]) {
        const { remote, f } = calls(saves, approved, extra);
        expect(await f.handler("anyone", request)).toEqual({
          ...{ kind: "refused", code: "needs_approval", message: "Ask Ana." },
        });
        expect(yes(remote.invoke.mock)).toEqual([undefined]);
      }
      expect(approvals.ask).not.toHaveBeenCalled();
    });

    it("lets only the window delete its Collection", async () => {
      const cursor = {
        ...{ workspaceId: "workspace", datasetId, hostEpoch: "epoch", revision: 7 },
        ...{ approvedRevisionHash: rules.revision.revisionSha256, digest: "b".repeat(64) },
      };
      const remove = {
        ...{ action: "delete", workspaceId: "workspace", datasetPath: "data/dataset.json" },
        ...{ expected: cursor, reviewToken: "c".repeat(64), acknowledge: true },
      };
      const command = calls(saves, rules, { approvals: door() });
      await expect(command.f.handler("agent", remove)).rejects.toThrow(/only a person can change/);
      expect(command.remote.deleteDataset).not.toHaveBeenCalled();
      const inWindow = calls(saves, rules);
      expect(await inWindow.f.handler("window", remove)).toMatchObject({ kind: "deleted" });
    });
  });

  it("takes names for what dohc wrote beside someone's own code, which gets its input as sent", async () => {
    const own = `${files["data/operations.js"]!}
globalThis.operations.editTask = (ctx, input) => input;`;
    const { remote, f } = calls(
      async () => ({ ...answer, result: { rows: [{ id: "a", values: { [title]: "Ship" } }] } }),
      rulesOf(generatedDefinition, 3, own),
    );
    const input = { sort: { field: "Title", direction: "asc" } };
    expect(await f.handler("agent", { ...request, operation: "listTasks", input })).toMatchObject({
      result: { rows: [{ values: { Title: "Ship" } }] },
    });
    expect(remote.invoke.mock.calls[0]![0].input).toEqual({
      sort: { fieldId: title, direction: "asc" },
    });
    await f.handler("agent", { ...request, operation: "editTask" });
    expect(remote.invoke.mock.calls[1]![0].input).toEqual(request.input);
  });

  it("asks for a key before a change and makes one for a read", async () => {
    const { remote, f } = calls(async () => ({ ...answer, result: { rows: [] } }));
    const { idempotencyKey: _, ...keyless } = request;
    expect(await f.handler("agent", keyless)).toEqual({
      kind: "refused",
      code: "idempotency_key_required",
      message: expect.stringContaining("createTask changes records"),
    });
    expect(remote.invoke).not.toHaveBeenCalled();
    expect(
      await f.handler("agent", { ...keyless, operation: "listTasks", input: undefined }),
    ).toMatchObject({ kind: "invoked" });
    expect(remote.invoke.mock.calls[0]![0].idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("answers a wrong name or value with what the Collection takes", async () => {
    const { remote, f } = calls(async () => {
      throw new AppBackendRuntimeError({
        code: "invalid_input",
        message: "Check the fields and try again.",
      });
    });
    expect(await f.handler("agent", { ...request, operation: "addTask" })).toMatchObject({
      kind: "refused",
      code: "unknown_operation",
      message: expect.stringContaining("createTask (create)"),
    });
    expect(remote.invoke).not.toHaveBeenCalled();
    expect(await f.handler("agent", request)).toMatchObject({
      kind: "refused",
      code: "invalid_input",
      message: expect.stringContaining("Title (text, required)"),
    });
  });

  it("never reports a saved change as failed when its answer cannot carry the names", async () => {
    const result = { id: "a", version: 2, priorValues: { [maker]: "Ana" } };
    const { f } = calls(async () => ({ ...answer, result }));
    expect(await f.handler("agent", { ...request, operation: "editTask" })).toMatchObject({
      kind: "invoked",
      result,
    });
  });

  describe("when the copy on this computer is behind its server", () => {
    // Someone swapped the two names on the server, which still accepts a change made under the old rules.
    const swapped = structuredClone(generatedDefinition);
    const fields = swapped.tables[0]!.fields;
    const [first, second] = [title, maker].map((fieldId) =>
      fields.find((field) => field.fieldId === fieldId)!,
    );
    [first!.name, second!.name] = [second!.name, first!.name];
    const onServer = rulesOf(swapped, 4);
    function behind(server: () => Promise<typeof approved>) {
      const made = calls(async () => ({ ...answer, result: { rows: [], nextCursor: null } }));
      const asked = vi.fn(server);
      made.remote.approvedRules.mockImplementation((async (
        _id: string,
        options?: { current?: boolean },
      ) => (options?.current ? asked() : approved)) as never);
      return { ...made, asked };
    }

    it("saves a change in the field that has the name now", async () => {
      const { remote, f, asked } = behind(async () => onServer);
      await f.handler("agent", request);
      expect(asked).toHaveBeenCalledOnce();
      expect(remote.invoke.mock.calls[0]![0]).toMatchObject({
        revision: 4,
        revisionSha256: onServer.revision.revisionSha256,
        input: { values: { [maker]: "Ship" } },
      });
    });

    it("reads from the copy, and asks the server about a name it lacks", async () => {
      const { remote, f, asked } = behind(async () => {
        const later = structuredClone(swapped);
        later.tables[0]!.fields.find(({ fieldId }) => fieldId === title)!.name = "Owner";
        return rulesOf(later, 5);
      });
      const read = (field: string) =>
        f.handler("agent", {
          ...request,
          operation: "listTasks",
          input: { sort: { field, direction: "asc" } },
        });
      await read("Title");
      expect(asked).not.toHaveBeenCalled();
      expect(remote.invoke.mock.calls[0]![0]).toMatchObject({ revision: 3 });
      await read("Owner");
      expect(asked).toHaveBeenCalledOnce();
      expect(remote.invoke.mock.calls[1]![0]).toMatchObject({
        revision: 5,
        input: { sort: { fieldId: title, direction: "asc" } },
      });
    });

    it("sends no change, and still explains a wrong name, while the server is out of reach", async () => {
      const { remote, f } = behind(async () => {
        throw new CollectionServerUnreachableError("dohc could not reach example.com.");
      });
      await expect(f.handler("agent", request)).rejects.toThrow(
        /^dohc could not reach example\.com\. To try again, send the same call/,
      );
      expect(
        await f.handler("agent", { ...request, input: { values: { Titel: "Ship" } } }),
      ).toMatchObject({ kind: "refused", code: "unknown_field" });
      expect(remote.invoke).not.toHaveBeenCalled();
    });
  });

  // A lost answer, a busy Collection and a used key can look the same here, so one text is true for all.
  it.each(["dohc could not reach example.com.", "This Collection is being updated.", "conflict"])(
    "says how to send a change again safely after: %s",
    async (problem) => {
      const { f } = calls(async () => {
        throw new Error(problem);
      });
      await expect(f.handler("agent", request)).rejects.toThrow(
        `${problem.replace(/\.$/, "")}. To try again, send the same call with idempotencyKey "ship-1" and expectedDatasetId "${datasetId}", which never saves twice. Before you use a new key, read the records, because an earlier try may be saved.`,
      );
      const read = f.handler("agent", { ...request, operation: "listTasks", input: {} });
      await expect(read).rejects.toThrow(new Error(problem));
    },
  );

  it("takes no authority, and runs nothing in a received share", async () => {
    const { f, remote } = calls(async () => answer);
    for (const refused of [
      { ...request, caller: { kind: "owner" } },
      { ...request, revision: 1 },
      { ...request, agent: { depth: 0 } },
    ])
      await expect(f.handler("agent", refused)).rejects.toThrow();
    f.workspace.shareView = { shareId: "shared" };
    await expect(f.handler("agent", request)).rejects.toThrow(/original workspace/);
    expect(remote.invoke).not.toHaveBeenCalled();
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

it("keeps a recovered Collection addressable when indentation would put its descriptor over the limit", async () => {
  const f = fixture();
  f.sources.clear();
  const original = f.revision.definition;
  const [id, text] = original.tables[0]!.fields;
  let next = 10;
  const uuid = () => "00000000-0000-4000-8000-" + String(next++).padStart(12, "0");
  const tables = Array.from({ length: 10 }, (_, i) => ({
    tableId: uuid(),
    name: "List " + i,
    sqlName: "list_" + i,
    primaryKey: "id",
    fields: [
      { ...id!, fieldId: uuid() },
      ...Array.from({ length: 120 }, (_, j) => ({
        ...text!,
        fieldId: uuid(),
        name: "Field " + j,
        sqlColumn: "field_" + j,
      })),
    ],
  }));
  const definition = parseDatasetDefinition({
    ...original,
    tables: [...original.tables, ...tables],
  });
  expect(Buffer.byteLength(JSON.stringify(definition, null, 2))).toBeGreaterThan(
    DATASET_METADATA_MAX_BYTES,
  );
  const prepared = await f.handler("window", {
    workspaceId: "workspace",
    action: "prepareRecovery",
    sourcePath: "C:/private/backup.dohc-recovery",
  });
  if (prepared.kind !== "recovery-prepared" || !prepared.recovery)
    throw Error("missing preparation");
  const { revision: _, ...claim } = prepared.recovery;
  f.host.claimRecovery.mockResolvedValueOnce({ targetCursor: claim.sourceCursor });
  f.host.approvedArtifacts.mockReturnValueOnce({
    active: true,
    revision: { ...f.revision, definition },
    schemaSql: "SCHEMA",
    operationSource: "OPERATIONS",
  });
  await expect(
    f.handler("window", {
      workspaceId: "workspace",
      action: "claimRecovery",
      ...claim,
      oldHostStopped: true,
    }),
  ).resolves.toMatchObject({ datasetPath: "data/dataset.json" });
  const saved = f.sources.get("data/dataset.json")!;
  expect(Buffer.byteLength(saved)).toBeLessThanOrEqual(DATASET_METADATA_MAX_BYTES);
  expect(JSON.parse(saved)).toEqual(definition);
});

it("says a Collection changed when a recovery brings back an earlier one", async () => {
  const collectionRulesChanged = vi.fn();
  const f = fixture({
    collectionRulesChanged,
  });
  const prepared = await f.handler("window", {
    workspaceId: "workspace",
    action: "prepareRecovery",
    sourcePath: "C:/private/backup.dohc-recovery",
  });
  if (prepared.kind !== "recovery-prepared" || !prepared.recovery)
    throw Error("missing preparation");
  const { revision: _, ...claim } = prepared.recovery;
  expect(collectionRulesChanged).not.toHaveBeenCalled();
  f.host.claimRecovery.mockResolvedValueOnce({ targetCursor: claim.sourceCursor });
  await f.handler("window", {
    workspaceId: "workspace",
    action: "claimRecovery",
    ...claim,
    oldHostStopped: true,
  });
  expect(collectionRulesChanged).toHaveBeenCalledExactlyOnceWith("workspace", datasetId);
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
  const f = fixture({ named: named as unknown as NamedDatasetData });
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
  const undo = { ...invoke, undoOf: datasetId };
  await expect(f.handler("agent", undo, { depth: 0 })).rejects.toThrow();
  await expect(f.handler("window", undo)).resolves.toMatchObject({ kind: "invoked" });
  expect(named.invoke).toHaveBeenCalledTimes(2);
  expect(named.invoke).toHaveBeenLastCalledWith(expect.objectContaining(undo));
  const savedPage = {
    result: [],
    revision: 2,
    replayed: false,
    copy: { offline: true, savedAtMs: 1, coverage: "saved-pages" },
  };
  named.invoke.mockResolvedValueOnce(savedPage);
  await expect(f.handler("window", undo)).rejects.toThrow(/confirm Undo/);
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

it("checks a local form against the saved operation code when showing Collection access", async () => {
  const f = fixture({ collectionPlace: async () => ({ kind: "here" }) });
  const { definition, files } = generateDatasetSources(f.revision.definition);
  const schemaSql = files[definition.schemaPath]!;
  const operationSource = files[definition.operationsPath]!;
  const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
  const local = {
    kind: "dataset",
    datasetId,
    revision: 1,
    revisionSha256: revision.revisionSha256,
    operationIds: [definition.operations[0]!.operationId],
  };
  const form = {
    deploymentId: "form",
    appRoot: "apps/responses",
    phase: "live",
    local,
    fields: [{ fieldId: definition.tables[0]!.fields[1]!.fieldId, name: "Name", required: true }],
  };
  Object.assign(f.host, {
    intakes: { list: () => [form] },
    permissions: async () => ({
      permissions: [{ kind: "app", principal: "intake:form", current: true, metadata: local }],
      nextCursor: null,
    }),
  });
  const read = (source: string) => {
    f.host.approvedArtifacts.mockReturnValue({
      active: true,
      revision,
      schemaSql,
      operationSource: source,
    });
    return f.handler("window", {
      action: "permissions",
      workspaceId: "workspace",
      datasetPath: "data/dataset.json",
      limit: 1,
    });
  };
  await expect(read(operationSource)).resolves.toMatchObject({
    boundApps: [{ scope: "form", status: "compatible" }],
  });
  await expect(read(operationSource + "\n// edited")).resolves.toMatchObject({
    boundApps: [
      { scope: "form", status: "incompatible", reasons: [expect.stringContaining("custom rules")] },
    ],
  });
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
  const f = fixture({
    remote: {
      permissions,
      approvedArtifacts: vi.fn(async () => ({
        active: true,
        revision,
        schemaSql: "SCHEMA",
        operationSource: "OPERATIONS",
      })),
    } as unknown as OwnerDatasetData,
    readShareLinkPublication,
  });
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
    const f = fixture({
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

  it("marks only its own answers as ones that sent nothing, whatever code a list refuses with", async () => {
    expect(await home("ben").handler("window", { ...change, account: "ana" })).toHaveProperty(
      "nothingSent",
      true,
    );
    const refusing = (error: Error) => async () =>
      ({ invoke: vi.fn(async () => Promise.reject(error)) }) as unknown as OwnerDatasetData;
    const refusal = { code: "let_go", message: "Not today.", nothingSent: true };
    expect(
      await home("ana", refusing(new AppBackendRuntimeError(refusal))).handler("window", {
        ...change,
        account: "ana",
      }),
    ).toEqual({ kind: "refused", code: "let_go", message: "Not today." });
    expect(
      await home("ana", refusing(new NothingSent(LET_GO))).handler("window", {
        ...change,
        account: "ana",
      }),
    ).toEqual({ kind: "refused", ...LET_GO, nothingSent: true });
  });

  it("sends the account's own change, and never its name", async () => {
    const f = home("ana");
    expect(await f.handler("window", { ...change, account: "ana" })).toMatchObject({
      kind: "invoked",
    });
    expect(f.invoke.mock.calls[0]![0]).not.toHaveProperty("account");
    // The data for a server refuses one the window took for this computer's alone, so it hears of it.
    await f.handler("window", { ...change, onlyHere: true });
    expect(f.invoke.mock.calls[1]![0]).toHaveProperty("onlyHere", true);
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
      nothingSent: true,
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
      ).toMatchObject({ kind: "refused", code: "moved", nothingSent: true });
    },
  );

  const field = "00000000-0000-4000-8000-000000000004";
  const { operationId: _, input: __, idempotencyKey: ___, ...asked } = change;
  const uploads = {
    ...asked,
    action: "upload",
    name: "ticket.txt",
    contentType: "text/plain",
    bytes: new Uint8Array([1]),
    idempotencyKey: "file",
    fieldId: field,
  };
  const imports = {
    ...asked,
    action: "invokeMany",
    operationId: datasetId,
    rows: [{ input: {}, idempotencyKey: "row" }],
  };
  /** The list, with a field for files. */
  const withFiles = async () => ({
    tables: [{ fields: [{ fieldId: field, type: "attachment" }] }],
    operations: [{ fieldIds: [field], readOnly: false }],
  });

  it.each([
    ["a file, nobody signed in", uploads, null, null],
    ["a file, the session run out", uploads, "ana", null],
    ["a file, someone else signed in", uploads, "ana", "ben"],
    ["an import, nobody signed in", imports, null, null],
    ["an import, the session run out", imports, "ana", null],
    ["an import, someone else signed in", imports, "ana", "ben"],
  ])("a list on this computer takes %s", async (_what, request, account, signedIn) => {
    const upload = vi.fn(async (_input: object) => ({ file: {}, replayed: false })),
      invokeMany = vi.fn(async (_input: object) => ({ rows: [] })),
      invoke = vi.fn();
    const f = home(
      signedIn,
      async () =>
        ({ upload, invokeMany, invoke, describe: withFiles }) as unknown as OwnerDatasetData,
    );
    const send = request === uploads ? upload : invokeMany;
    await f.handler("window", { ...request, account, onlyHere: true });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).not.toHaveProperty("account");
    // Once the list is on a server, neither goes there unseen.
    const there = home(signedIn, async () =>
      onServer(
        { upload, invokeMany, invoke, describe: withFiles } as unknown as OwnerDatasetData,
        "relay.example",
      ),
    );
    await expect(there.handler("window", { ...request, account, onlyHere: true })).rejects.toThrow(
      "on relay.example now",
    );
    await expect(there.handler("window", { ...request, account })).rejects.toThrow(
      "another account",
    );
    expect(send).toHaveBeenCalledOnce();
  });
});
