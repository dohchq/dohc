import { afterAll, describe, expect, it, vi } from "vitest";
import { isDeepStrictEqual } from "node:util";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import type { JsonValue } from "@dohc/app-backend-runtime/automation";
import type { DatasetInvocationResult } from "@dohc/app-backend-runtime/supervisor";
import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import { parseAutomationsFile, type Automation } from "@dohc/workspace-contracts/automations";
import type { CollectionRecord } from "@dohc/workspace-contracts/collection";
import { createAutomationFormulaEvaluator } from "./automationEvaluatorHost";
import { createAutomationRunStore } from "./automationRunStore";
import {
  type CollectionAutomationReads,
  type CollectionRecordWrites,
  RECORD_NOT_FOUND,
} from "./collectionAutomationRun";
import { type DatasetInvocation, type DatasetRunHost } from "./datasetAutomationRun";
import {
  runCollectionAutomation,
  type CollectionAutomationRunDependencies,
} from "./collectionAutomationRun";
import {
  runDatasetAutomation,
  type DatasetRunClaim,
  type DatasetAutomationRunDependencies,
} from "./datasetAutomationRun";
import type { AutomationClaim } from "@dohc/workspace-engine-client";
import { undoAutomationRuns, automationUndoReach } from "./automationUndo";
import { planDatasetUndo, type DatasetUndoHost } from "./datasetAutomationUndo";
import { createTestScratch, testStoreFolder } from "./testScratch";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import type { ReachRoster } from "./automationReach";
import type { AutomationTarget } from "./automationTargets";

const evaluator = createAutomationFormulaEvaluator();
afterAll(async () => {
  await evaluator.close();
});
const roster = { kind: "owner" as const, ownerUserId: null, grants: [] };
const signal = new AbortController().signal;
type Row = { id: string | number; version: number; values: Record<string, JsonValue> };
function definition(path: string): DatasetRevision {
  const datasetId = path + "-dataset";
  const definition: DatasetDefinition = {
    formatVersion: 1,
    datasetId,
    name: path,
    schemaPath: path + "/schema.sql",
    operationsPath: path + "/operations.js",
    tables: [
      {
        tableId: "table",
        name: "Rows",
        sqlName: "rows",
        primaryKey: "id",
        fields: [
          {
            fieldId: "id",
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          {
            fieldId: "status",
            name: "Status",
            sqlColumn: "status",
            type: "text",
            required: false,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: "read",
        name: "rows.read",
        label: "Read",
        tableId: "table",
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: ["id", "status"],
      },
      {
        operationId: "create",
        name: "rows.create",
        label: "Create",
        tableId: "table",
        kind: "create",
        access: "owner",
        readOnly: false,
        fieldIds: ["status"],
      },
      {
        operationId: "edit",
        name: "rows.edit",
        label: "Edit",
        tableId: "table",
        kind: "edit",
        access: "owner",
        readOnly: false,
        fieldIds: ["status"],
        reversible: true,
      },
      {
        operationId: "delete",
        name: "rows.delete",
        label: "Delete",
        tableId: "table",
        kind: "delete",
        access: "owner",
        readOnly: false,
        fieldIds: [],
      },
    ],
  };
  return {
    datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    definitionSha256: "",
    schemaSha256: "",
    operationsSha256: "",
    definition,
  };
}
function automation(source: string): Automation {
  const parsed = parseAutomationsFile(
    "version: 1\nautomations:\n  - id: test\n    name: Test\n    when: record-added\n    do:\n" +
      source,
  );
  if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid")
    throw new Error(JSON.stringify(parsed));
  return parsed.entries[0].automation;
}
const find = (path: string, dataset: boolean, as = "found") =>
  '      - find: record.Status == "Open"\n        collection: ' +
  path +
  "\n        as: " +
  as +
  "\n" +
  (dataset ? "        operation: rows.read\n" : "");
const add = (path: string, dataset: boolean, as = "added") =>
  "      - add-record:\n          Status: Open\n        collection: " +
  path +
  "\n        as: " +
  as +
  "\n" +
  (dataset ? "        operation: rows.create\n" : "");
const set = (dataset: boolean, records: string, value = "Closed") =>
  "      - set:\n          Status: " +
  value +
  "\n        records: " +
  records +
  "\n" +
  (dataset ? "        operation: rows.edit\n" : "");

async function fixture(sourceDataset = false, targetDataset = true) {
  const scratch = await createTestScratch("static-automation-");
  const store = createAutomationRunStore(testStoreFolder(scratch));
  let currentRoster: Exclude<ReachRoster, { kind: "unknown" }> = roster;
  const targets = new Map<string, AutomationTarget>();
  const rows = new Map<string, Map<string | number, Row>>();
  const docs = new Map<
    string,
    { path: string; id: string; collection: string; status: JsonValue }
  >();
  const collectionIds = new Map<string, string>();
  const receipts = new Map<string, { payload: string; result: DatasetInvocationResult }>();
  const calls: DatasetInvocation[] = [];
  const keys = new Set<string>();
  const hooks: {
    hideDatasetLocations?: boolean;
    beforeRead?: () => void;
    afterEffect?: () => void;
    beforeEffect?: () => void;
    hostDown: boolean;
    crashAppend: boolean;
  } = { hostDown: false, crashAppend: false };
  for (const [path, dataset] of [
    ["Source", sourceDataset],
    ["Target", targetDataset],
    ["Other", true],
  ] as const) {
    collectionIds.set(path, dataset ? path + "-dataset" : path);
    if (dataset) {
      const approved = definition(path);
      targets.set(path, {
        kind: "dataset",
        collection: { path, name: path },
        approved,
        generated: true,
        grants: { workspaceId: "workspace", grants: [] },
      });
      rows.set(
        approved.datasetId,
        new Map([["same", { id: "same", version: 1, values: { id: "same", status: "Open" } }]]),
      );
    } else {
      targets.set(path, {
        kind: "document",
        collection: { path, name: path },
        fields: new Set(["Status"]),
      });
      docs.set(path + "/same", {
        path: path + "/same.md",
        id: path + "-same",
        collection: path,
        status: "Open",
      });
    }
  }
  const record = (doc: { path: string; id: string; status: JsonValue }): CollectionRecord => ({
    id: doc.id,
    path: doc.path,
    conflicted: false,
    values: [
      {
        field: "Status",
        value: doc.status as string,
        validation: { status: "untyped" },
        resolvedRelations: [],
      },
    ],
  });
  const reads: CollectionAutomationReads = {
    async getCollectionRecord({ collectionPath, recordId }) {
      const doc = [...docs.values()].find(
        (doc) => doc.collection === collectionPath && doc.id === recordId,
      );
      if (!doc) throw new Error(RECORD_NOT_FOUND);
      return {
        collection: {
          objectId: collectionPath,
          path: collectionPath,
          status: "valid",
          reasons: [],
        },
        record: record(doc),
        history: [],
        nextBeforeHistoryId: null,
      };
    },
    async queryCollectionRecords({ collectionPath, filter }) {
      const found = [...docs.values()].filter(
        (doc) =>
          doc.collection === collectionPath &&
          (!filter || isDeepStrictEqual(filter.value, doc.status)),
      );
      return {
        collection: {
          objectId: collectionPath,
          path: collectionPath,
          status: "valid",
          reasons: [],
        },
        records: found.map(record),
        groups: null,
        nextCursor: null,
      };
    },
  };
  const writes: CollectionRecordWrites = {
    async create({ collectionPath, recordId, name }) {
      const key = collectionPath + "/" + recordId;
      if (!docs.has(key))
        docs.set(key, {
          id: recordId,
          path: collectionPath + "/" + name + ".md",
          collection: collectionPath,
          status: null,
        });
      return { recordId, path: docs.get(key)!.path };
    },
    async setFields({ recordPath, fields, expectedBefore, idempotencyKeyPrefix }) {
      hooks.beforeEffect?.();
      const doc = [...docs.values()].find((doc) => doc.path === recordPath)!;
      const key = idempotencyKeyPrefix + "/Status";
      if (idempotencyKeyPrefix && keys.has(key)) return { replaced: {}, kept: {} };
      if (expectedBefore && !isDeepStrictEqual(doc.status, expectedBefore.Status))
        return { replaced: {}, kept: { Status: doc.status } };
      if (idempotencyKeyPrefix) keys.add(key);
      const before = doc.status;
      doc.status = fields.Status as JsonValue;
      hooks.afterEffect?.();
      return {
        replaced: isDeepStrictEqual(before, doc.status) ? {} : { Status: before },
        kept: {},
      };
    },
  };
  const invoke = async (
    request: DatasetInvocation,
    caller: unknown = { kind: "owner" },
  ): Promise<DatasetInvocationResult> => {
    calls.push(structuredClone({ ...request, signal: undefined }));
    const key = JSON.stringify([request.datasetId, caller, request.idempotencyKey]);
    const payload = JSON.stringify([
      request.revision,
      request.revisionSha256,
      request.operationId,
      request.input,
    ]);
    const saved = receipts.get(key);
    if (saved !== undefined) {
      if (saved.payload !== payload)
        throw new Error("A receipt key was reused with another payload.");
      return { ...saved.result, replayed: true };
    }
    const input = request.input;
    if (input === null || typeof input !== "object" || Array.isArray(input))
      throw new Error("input");
    const destination = [...targets.values()].find(
      (target) => target.kind === "dataset" && target.approved.datasetId === request.datasetId,
    );
    const operation =
      destination?.kind === "dataset"
        ? destination.approved.definition.operations.find(
            (operation) => operation.operationId === request.operationId,
          )
        : undefined;
    const own =
      rows.get(`${request.datasetId}/${operation?.tableId}`) ?? rows.get(request.datasetId)!;
    if (operation?.kind === "read") {
      hooks.beforeRead?.();
      const filters = Array.isArray(input.filters) ? input.filters : [];
      const found = [...own.values()].filter((row) =>
        filters.every(
          (filter) =>
            filter !== null &&
            typeof filter === "object" &&
            !Array.isArray(filter) &&
            isDeepStrictEqual(row.values[String(filter.fieldId)], filter.value),
        ),
      );
      return {
        result: { rows: structuredClone(found), nextCursor: null },
        revision: 1,
        replayed: false,
      };
    }
    hooks.beforeEffect?.();
    let result: JsonValue;
    if (operation?.kind === "create") {
      const id = "new-" + own.size;
      const values = input.values as Record<string, JsonValue>;
      own.set(id, { id, version: 1, values: { id, ...values } });
      result = { id, version: 1 };
    } else if (request.operationId === "action" || request.operationId === "reverse") {
      const row = own.get(input.id as string | number)!;
      const before = row.values.status;
      row.values.status = input.status ?? "Acted";
      row.version += 1;
      result = { undo: { id: row.id, status: before ?? null } };
    } else {
      const row = own.get(input.id as string | number);
      if (!row) throw new AppBackendRuntimeError({ code: "not_found", message: "Gone" });
      if (row.version !== input.expectedVersion)
        throw new AppBackendRuntimeError({ code: "stale_record", message: "Changed" });
      if (operation?.kind === "delete") {
        own.delete(row.id);
        result = { id: row.id };
      } else {
        const priorValues = structuredClone(row.values);
        Object.assign(row.values, input.values);
        row.version += 1;
        result = { id: row.id, version: row.version, priorValues };
      }
    }
    const receipt = { result, revision: 2, replayed: false };
    receipts.set(key, { payload, result: receipt });
    hooks.afterEffect?.();
    return receipt;
  };
  const host: DatasetRunHost & DatasetUndoHost = {
    context: (input) => input,
    invoke: async (context, input) => invoke(input, context),
    invokeAsOwner: invoke,
    revision: (id) => {
      const target = [...targets.values()].find(
        (target) => target.kind === "dataset" && target.approved.datasetId === id,
      );
      if (target?.kind !== "dataset") throw new Error("missing");
      return target.approved;
    },
    generated: () => true,
    active: () => true,
    resolves: (rules) =>
      [...targets.values()].some(
        (target) =>
          target.kind === "dataset" &&
          target.approved.datasetId === rules.datasetId &&
          target.approved.revisionSha256 === rules.revisionSha256,
      ),
    dataGrants: (id) => {
      const target = [...targets.values()].find(
        (target) => target.kind === "dataset" && target.approved.datasetId === id,
      );
      if (target?.kind !== "dataset") throw new Error("missing");
      return target.grants;
    },
  };
  const dependencies: CollectionAutomationRunDependencies & DatasetAutomationRunDependencies = {
    makeDurable: async () => {},
    isButtonField: async () => true,
    collectionIdOf: (path) => collectionIds.get(path) ?? null,
    collectionPathOf: (id) =>
      hooks.hideDatasetLocations && id.endsWith("-dataset")
        ? null
        : ([...collectionIds].find(([, known]) => known === id)?.[0] ?? null),
    targets: {
      resolve: async (path) =>
        hooks.hostDown && targets.get(path)?.kind === "dataset"
          ? { kind: "problem", code: "host-unavailable", problem: "Unavailable" }
          : (targets.get(path) ?? { kind: "problem", code: "missing", problem: "Missing" }),
    },
    withReads: async (work) => work(reads),
    withRecordWrites: async (_signal, work) => work(writes),
    withHost: async (work) => (hooks.hostDown ? null : work(host)),
    cachedRoster: async () => currentRoster,
    checkReach: async () => false,
    evaluator: evaluator.forWorkspace("workspace"),
    store: {
      ...store,
      appendEffect: async (run, applied) => {
        if (hooks.crashAppend) {
          hooks.crashAppend = false;
          throw new Error("crash before journal append");
        }
        await store.appendEffect(run, applied);
      },
    },
    nowMs: () => 1000,
    personName: (id) => id,
    readCode: async () => null,
    readMessageBody: async () => null,
    chat: { hasMessage: async () => false, directory: async () => null, write: async () => {} },
    postNotice: async () => {},
    recipientVerdicts: async () => [],
  };
  const claim = {
    automationId: sourceDataset ? "collection:Source-dataset#test" : "collection:Source#test",
    claimId: "claim",
    createdAtMs: 1000,
    run: 1,
    depth: 0,
  };
  const held: DatasetRunClaim | { source: "document"; claim: AutomationClaim } = sourceDataset
    ? {
        source: "dataset",
        claim: {
          ...claim,
          workspaceId: "workspace",
          datasetId: "Source-dataset",
          hostEpoch: "epoch",
          revision: 1,
          fact: {
            kind: "added",
            datasetId: "Source-dataset",
            tableId: "table",
            recordId: "same",
            version: 1,
            fields: [],
          },
          actor: { kind: "owner" },
          state: "running",
          attempts: 1,
          error: null,
          updatedAtMs: 1000,
        },
      }
    : {
        source: "document",
        claim: {
          ...claim,
          collectionPath: "Source",
          recordId: "Source-same",
          state: "running",
          attempts: 1,
          updatedAtMs: 1000,
          trigger: { historyId: 1 },
          change: {
            kind: "added",
            authorOriginId: null,
            actorKind: "human",
            onBehalfOf: null,
            sharedAuthor: null,
            liveCursor: null,
            fields: [],
            fieldsOmitted: 0,
          },
        },
      };
  const run = (automation: Automation, runSignal: AbortSignal = signal) => {
    const input = {
      automation,
      collection: { path: "Source", name: "Source" },
      roster: currentRoster,
      signal: runSignal,
      stopped: signal,
    };
    return held.source === "document"
      ? runCollectionAutomation(dependencies, { ...input, claim: held.claim })
      : runDatasetAutomation(dependencies, { ...input, held });
  };
  const runs = async () => (await store.runsOf(claim.automationId, claim.claimId)).runs;
  const undo = async () => {
    const restored = await runs();
    const planned = await planDatasetUndo(
      host,
      { roster: currentRoster, collection: { path: "Source", name: "Source" } },
      claim.claimId,
      restored,
      restored,
      signal,
    );
    const holder = restored.at(-1)!;
    holder.undoCalls.push(...planned.send([])!);
    return undoAutomationRuns(
      {
        collectionPathOf: dependencies.collectionPathOf,
        withReads: dependencies.withReads,
        withRecordWrites: dependencies.withRecordWrites,
        trash: async (path) => {
          for (const [key, doc] of docs) if (doc.path === path) docs.delete(key);
        },
      },
      host,
      { path: "Source", name: "Source" },
      async () => currentRoster,
      claim.claimId,
      restored,
      async (request) => {
        const run = restored.at(-1)!;
        await store.recordUndoRequest(run, request);
        run.undoRequests.push(request);
      },
      signal,
    );
  };
  const move = (from: string, to: string) => {
    const target = targets.get(from)!;
    targets.delete(from);
    targets.set(to, { ...target, collection: { path: to, name: to } });
    collectionIds.set(to, collectionIds.get(from)!);
    collectionIds.delete(from);
    if (target.kind === "dataset") {
      target.approved.definition.schemaPath = to + "/schema.sql";
      target.approved.definition.operationsPath = to + "/operations.js";
    }
    for (const doc of docs.values())
      if (doc.collection === from) {
        doc.collection = to;
        doc.path = to + doc.path.slice(from.length);
      }
  };
  return {
    run,
    runs,
    undo,
    move,
    targets,
    rows,
    docs,
    hooks,
    host,
    calls,
    dependencies,
    held,
    setRoster: (roster: Exclude<ReachRoster, { kind: "unknown" }>) => {
      currentRoster = roster;
    },
  };
}

function authored(f: Awaited<ReturnType<typeof fixture>>, path: string, reversible = true) {
  const target = f.targets.get(path);
  if (target?.kind !== "dataset") throw new Error("Expected a dataset");
  target.generated = false;
  target.approved.definition.operations.push(
    {
      operationId: "action",
      name: "rows.act",
      label: "Act",
      kind: "action",
      tableId: "table",
      access: "owner",
      readOnly: false,
      fieldIds: ["status"],
      ...(reversible ? { reversedBy: "rows.reverse" } : {}),
    },
    {
      operationId: "reverse",
      name: "rows.reverse",
      label: "Reverse",
      kind: "action",
      tableId: "table",
      access: "owner",
      readOnly: false,
      fieldIds: ["status"],
    },
  );
  return target;
}
const actionStep = (path: string) =>
  `      - invoke: rows.act\n        collection: ${path}\n        input: {id: same}\n`;

const codeStep = (source: string) => automation(`      - run: ${JSON.stringify(source)}\n`);
const changes = (
  ...records: Array<{
    action: "add" | "change";
    collection: string;
    table?: string;
    id?: string;
    fields: Record<string, JsonValue>;
  }>
) => codeStep(`return ${JSON.stringify({ records })};`);

describe("cross-Collection code changes", () => {
  it.each([true])(
    "denies a dynamic destination generically between steps, grant revoked=%s",
    async (grantRevoked) => {
      const f = await fixture();
      f.move("Target", "HR");
      const target = f.targets.get("HR");
      if (target?.kind !== "dataset") throw new Error("target");
      target.approved.definition.operations.forEach((operation) => {
        operation.access = "helper";
      });
      target.approved.definition.operations.find(
        (operation) => operation.operationId === "edit",
      )!.name = "Update Status";
      const editor: Exclude<ReachRoster, { kind: "unknown" }> = {
        kind: "owner",
        ownerUserId: "owner",
        grants: [
          {
            grantId: "editor",
            recipientUserId: "editor",
            recipientEmail: "E",
            files: { paths: ["Source"], versionId: null, access: "edit" },
            chat: null,
          },
        ],
      };
      if (grantRevoked) {
        f.setRoster(editor);
        target.grants.grants = [
          {
            principalKey: datasetPrincipalKey("workspace", "editor", "editor"),
            operationIds: ["read", "edit"],
          },
        ];
      }
      f.hooks.afterEffect = () => {
        f.hooks.afterEffect = undefined;
        f.setRoster(editor);
        target.grants.grants = [];
      };
      const a = automation(
        '      - run: \'return { records: [{ action: "change", collection: "HR", id: "same", fields: { Status: "First" } }] };\'\n' +
          '      - run: \'return { records: [{ action: "change", collection: "HR", id: "same", fields: { Status: "Second" } }] };\'\n',
      );
      expect(await f.run(a)).toMatchObject({
        kind: "failed",
        error: "This automation cannot use the requested Collection or fields.",
      });
      expect(f.rows.get("Target-dataset")!.get("same")!.values.status).toBe("First");
      expect(f.calls.filter((call) => call.operationId === "edit")).toHaveLength(1);
      expect((await f.runs())[0]!.steps).toHaveLength(1);
    },
  );

  it.each(["document", "dataset"])(
    "does not disclose HR's Salary field with a %s destination",
    async (kind) => {
      const answers: unknown[] = [];
      for (const salary of [false, true]) {
        const f = await fixture(false, kind !== "document");
        f.move("Target", "HR");
        const target = f.targets.get("HR")!;
        if (kind === "missing") f.targets.delete("HR");
        if (target.kind === "document" && salary) target.fields = new Set(["Status", "Salary"]);
        if (target.kind === "dataset") {
          if (salary) {
            target.approved.definition.tables[0]!.fields[1]!.name = "Salary";
          }
          if (kind === "authored") target.generated = false;
          if (kind === "ambiguous")
            target.approved.definition.tables.push({
              ...target.approved.definition.tables[0]!,
              tableId: "other",
              name: "Other",
            });
        }
        f.setRoster({
          kind: "owner",
          ownerUserId: "owner",
          grants: [
            {
              grantId: "editor",
              recipientUserId: "editor",
              recipientEmail: "editor@example.com",
              files: { paths: ["Source"], versionId: null, access: "edit" },
              chat: null,
            },
          ],
        });
        answers.push(
          await f.run(
            changes({
              action: "add",
              collection: "HR",
              ...(kind === "missing-table" ? { table: "Missing" } : {}),
              fields: { Salary: "secret" },
            }),
          ),
        );
        expect(f.calls).toEqual([]);
      }
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[0]).toMatchObject({
        kind: "failed",
        error:
          "The code in step 1 changes records. This automation cannot use the requested Collection or fields.",
      });
    },
  );

  it.each([null, "local-fallback"])(
    "checks button caller %s independently of the owner account",
    async (person) => {
      const f = await fixture();
      if (f.held.source !== "document") throw new Error("claim");
      f.held.claim.change.kind = "button";
      f.held.claim.change.onBehalfOf = person;
      f.dependencies.localPersonId = () => "local-fallback";
      f.setRoster({ kind: "owner", ownerUserId: person === null ? null : "owner", grants: [] });
      const a = changes({
        action: "change",
        collection: "Target",
        id: "same",
        fields: { Status: "Closed" },
      });
      a.when = { kind: "button", field: "Run", table: null };
      expect(await f.run(a)).toMatchObject({ kind: person === null ? "failed" : "done" });
      expect(f.rows.get("Target-dataset")!.get("same")!.values.status).toBe(
        person === null ? "Open" : "Closed",
      );
    },
  );

  it("replays a mixed saved code step after a lost receipt append without evaluating its file again", async () => {
    const f = await fixture();
    const readCode = vi.fn(async () => ({
      text: "return { records: [{ action: 'add', collection: 'Target', fields: { Status: 'Added' } }, { action: 'change', collection: 'Source', id: 'Source-same', fields: { Status: 'Closed' } }] };",
      truncated: false,
    }));
    f.dependencies.readCode = readCode;
    const definition = automation("      - run-file: run.js\n");
    f.hooks.crashAppend = true;
    await expect(f.run(definition)).rejects.toThrow("crash before journal append");
    f.dependencies.readCode = async () => {
      throw new Error("code was read again");
    };
    f.dependencies.evaluator = {
      evaluate: async () => {
        throw new Error("evaluated again");
      },
      runCode: async () => {
        throw new Error("evaluated again");
      },
    };
    expect(await f.run(definition)).toMatchObject({ kind: "done" });
    expect(readCode).toHaveBeenCalledTimes(1);
    expect(f.rows.get("Target-dataset")!.size).toBe(2);
    expect(f.docs.get("Source/same")!.status).toBe("Closed");
    const calls = f.calls.filter((call) => call.operationId === "create");
    expect(calls[1]!.idempotencyKey).toBe(calls[0]!.idempotencyKey);
  });

  it("rejects a replaced saved target without replaying code or redirecting the effect", async () => {
    const f = await fixture();
    const definition = changes({
      action: "add",
      collection: "Target",
      fields: { Status: "Added" },
    });
    f.hooks.crashAppend = true;
    await expect(f.run(definition)).rejects.toThrow("crash before journal append");
    const target = f.targets.get("Target");
    if (target?.kind !== "dataset") throw new Error("target");
    target.approved.datasetId = "replacement";
    const before = f.calls.length;
    expect(await f.run(definition)).toMatchObject({ kind: "failed" });
    expect(f.calls).toHaveLength(before);
  });

  it("requires the button caller's destination grants even when the caller is not an editor", async () => {
    const f = await fixture();
    if (f.held.source !== "document") throw new Error("claim");
    f.held.claim.change.kind = "button";
    f.held.claim.change.onBehalfOf = "visitor";
    f.setRoster({ kind: "owner", ownerUserId: "owner", grants: [] });
    const definition = changes({
      action: "change",
      collection: "Target",
      id: "same",
      fields: { Status: "Closed" },
    });
    definition.when = { kind: "button", field: "Run", table: null };
    expect(await f.run(definition)).toMatchObject({
      kind: "failed",
      error: expect.stringContaining("person who pressed"),
    });
    expect(f.calls).toEqual([]);
  });

  it("rechecks grants before each effect and retains earlier writes", async () => {
    const f = await fixture();
    f.hooks.afterEffect = () =>
      f.setRoster({
        kind: "owner",
        ownerUserId: "owner",
        grants: [
          {
            grantId: "editor",
            recipientUserId: "editor",
            recipientEmail: "editor@example.com",
            files: { paths: ["Source"], versionId: null, access: "edit" },
            chat: null,
          },
        ],
      });
    expect(
      await f.run(
        changes(
          { action: "add", collection: "Target", fields: { Status: "First" } },
          { action: "add", collection: "Other", fields: { Status: "Denied" } },
        ),
      ),
    ).toMatchObject({ kind: "failed" });
    expect(f.rows.get("Target-dataset")!.size).toBe(2);
    expect(f.rows.get("Other-dataset")!.size).toBe(1);
    expect((await f.runs())[0]!.applied).toHaveLength(1);
  });

  it("rejects a path outside the workspace before resolving it", async () => {
    const f = await fixture();
    const resolve = vi.spyOn(f.dependencies.targets, "resolve");
    expect(
      await f.run(
        changes({ action: "add", collection: "../Private", fields: { Status: "Denied" } }),
      ),
    ).toMatchObject({ kind: "failed" });
    expect(resolve.mock.calls.every(([path]) => path === "Source")).toBe(true);
    expect(f.calls).toEqual([]);
  });
});

describe("cross-Collection authored actions", () => {
  it("keeps authored source fields unreadable while allowing a document add and a destination action", async () => {
    const f = await fixture(true, false);
    authored(f, "Source");
    authored(f, "Other");
    expect(await f.run(automation(add("Target", false) + actionStep("Other")))).toMatchObject({
      kind: "done",
    });
    expect(f.calls.every((call) => call.datasetId !== "Source-dataset")).toBe(true);
    const blocked = await fixture(true);
    authored(blocked, "Source");
    authored(blocked, "Target");
    expect(
      await blocked.run(
        automation(actionStep("Target").replace("{id: same}", "{id: '=record.Status'}")),
      ),
    ).toMatchObject({ kind: "failed" });
    expect(blocked.calls).toEqual([]);
  });

  it("rechecks action grants immediately before invocation", async () => {
    const f = await fixture();
    authored(f, "Target");
    const save = f.dependencies.store.save;
    f.dependencies.store.save = async (run) => {
      await save(run);
      f.setRoster({
        kind: "owner",
        ownerUserId: "owner",
        grants: [
          {
            grantId: "editor",
            recipientUserId: "person",
            recipientEmail: "person@example.com",
            files: { paths: ["Source"], access: "edit", versionId: null },
            chat: null,
          },
        ],
      });
    };
    expect(await f.run(automation(actionStep("Target")))).toMatchObject({ kind: "failed" });
    expect(f.calls).toEqual([]);
  });
});

it("does not reuse another destination's grants for matching operation and field IDs", async () => {
  const f = await fixture();
  const grant = {
    grantId: "editor",
    recipientUserId: "person",
    recipientEmail: "person@example.com",
    files: { paths: ["Source", "Target", "Other"], versionId: null, access: "edit" as const },
    chat: null,
  };
  f.setRoster({ kind: "owner", ownerUserId: "owner", grants: [grant] });
  const principalKey = datasetPrincipalKey("workspace", "editor", "person");
  for (const path of ["Target", "Other"]) {
    const target = f.targets.get(path)!;
    if (target.kind !== "dataset") throw new Error("fixture");
    target.approved.definition.operations = target.approved.definition.operations.map(
      (operation) => ({ ...operation, access: "helper" }),
    );
    target.grants = {
      workspaceId: "workspace",
      grants: path === "Target" ? [{ principalKey, operationIds: ["read", "edit", "create"] }] : [],
    };
  }
  expect(
    await f.run(
      automation(
        find("Target", true) +
          set(true, "found") +
          find("Other", true, "other") +
          set(true, "other"),
      ),
    ),
  ).toMatchObject({ kind: "failed" });
  expect(f.calls).toEqual([]);
});

it.each(["revision"])("Undo refuses changed destination %s before any reversal", async (change) => {
  const f = await fixture();
  expect(await f.run(automation(find("Target", true) + set(true, "found")))).toEqual({
    kind: "done",
  });
  const target = f.targets.get("Target")!;
  if (target.kind !== "dataset") throw new Error("fixture");
  if (change === "descriptor") target.approved = { ...target.approved, datasetId: "replacement" };
  if (change === "revision")
    target.approved = { ...target.approved, revision: 2, revisionSha256: "b".repeat(64) };
  await expect(
    automationUndoReach(
      await f.runs(),
      f.dependencies.targets,
      f.dependencies.collectionPathOf,
      { roster, collection: { path: "Source", name: "Source" } },
      f.host,
    ),
  ).rejects.toThrow();
  expect(f.rows.get("Target-dataset")!.get("same")!.values.status).toBe("Closed");
});

it("reads document bound refs with bounded concurrency, preserves order and missing records, and drains in-flight reads on error", async () => {
  const f = await fixture(true, false);
  const collectionMeta = {
    objectId: "Target",
    path: "Target",
    status: "valid" as const,
    reasons: [],
  };
  const docs = new Map<string, CollectionRecord>();
  for (let i = 0; i < 20; i += 1) {
    const id = `doc-${String(i).padStart(2, "0")}`;
    docs.set(id, {
      id,
      path: `Target/${id}.md`,
      conflicted: false,
      values: [
        {
          field: "Status",
          value: `S${i}`,
          validation: { status: "untyped" },
          resolvedRelations: [],
        },
      ],
    });
  }
  let inFlight = 0;
  let maxInFlight = 0;
  let withReadsCalls = 0;
  const origWithReads = f.dependencies.withReads;
  f.dependencies.withReads = async (work) => {
    withReadsCalls += 1;
    return work({
      queryCollectionRecords: async () => ({
        collection: collectionMeta,
        records: [...docs.values()],
        groups: [],
        nextCursor: null,
      }),
      getCollectionRecord: async ({ recordId }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        if (recordId === "doc-05") throw new Error(RECORD_NOT_FOUND);
        const found = docs.get(recordId);
        if (!found) throw new Error(RECORD_NOT_FOUND);
        return {
          collection: collectionMeta,
          record: found,
          history: [],
          nextBeforeHistoryId: null,
        };
      },
    });
  };
  const outcome = await f.run(
    automation(
      find("Target", false) +
        "      - set:\n          Status: \"=found.length + ':' + found[0].Status + ':' + found[found.length - 1].Status\"\n        operation: rows.edit\n",
    ),
  );
  expect(outcome).toEqual({ kind: "done" });
  expect(f.rows.get("Source-dataset")!.get("same")!.values.status).toBe("19:S0:S19");
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(8);
  // One withReads per step (trigger/find/bound) rather than one per document record.
  expect(withReadsCalls).toBeLessThanOrEqual(3);

  // Verify lowest-index error propagation and full in-flight drain before withReads exits.
  const f2 = await fixture(true, false);
  let active = 0;
  let activeAtThrow = -1;
  f2.dependencies.withReads = async (work) => {
    try {
      return await work({
        queryCollectionRecords: async () => ({
          collection: collectionMeta,
          records: [...docs.values()],
          groups: [],
          nextCursor: null,
        }),
        getCollectionRecord: async ({ recordId }) => {
          active += 1;
          try {
            await new Promise((resolve) => setTimeout(resolve, recordId === "doc-02" ? 5 : 15));
            if (recordId === "doc-02") throw new Error("second-error");
            if (recordId === "doc-01") throw new Error("first-error");
            return {
              collection: collectionMeta,
              record: docs.get(recordId)!,
              history: [],
              nextBeforeHistoryId: null,
            };
          } finally {
            active -= 1;
          }
        },
      });
    } catch (error) {
      activeAtThrow = active;
      throw error;
    }
  };
  const failed = await f2.run(
    automation(
      find("Target", false) +
        '      - set:\n          Status: "=found.length"\n        operation: rows.edit\n',
    ),
  );
  expect(failed).toEqual({ kind: "failed", error: "first-error", timedOut: false });
  expect(activeAtThrow).toBe(0);
  f.dependencies.withReads = origWithReads;

  // Verify aborting mid-batch throws instead of returning a silently truncated record set.
  const f3 = await fixture(true, false);
  const controller = new AbortController();
  let readsStarted = 0;
  f3.dependencies.withReads = async (work) =>
    work({
      queryCollectionRecords: async () => ({
        collection: collectionMeta,
        records: [...docs.values()],
        groups: [],
        nextCursor: null,
      }),
      getCollectionRecord: async ({ recordId }) => {
        readsStarted += 1;
        if (readsStarted === 3) controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 2));
        return {
          collection: collectionMeta,
          record: docs.get(recordId)!,
          history: [],
          nextBeforeHistoryId: null,
        };
      },
    });
  const aborted = await f3.run(
    automation(
      find("Target", false) +
        '      - set:\n          Status: "=found.length"\n        operation: rows.edit\n',
    ),
    controller.signal,
  );
  expect(aborted).toMatchObject({ kind: "failed", timedOut: true });
});
