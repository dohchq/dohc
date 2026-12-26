import { describe, expect, it } from "vitest";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import type { DatasetInvocation } from "./datasetAutomationRun";
import { AppBackendRuntimeError, type JsonValue } from "@dohc/app-backend-runtime";
import type { DatasetInvocationResult } from "@dohc/app-backend-runtime/supervisor";
import type { ReachDatasetGrants, ReachRoster } from "./automationReach";
import type { RunWrite, StoredRun } from "./automationRunStore";
import { datasetUndoDeletes } from "./datasetAutomationPlan";
import {
  datasetUndoRulesChanged,
  planDatasetUndo,
  undoDatasetAutomationRuns,
  type DatasetUndoHost,
  type DatasetUndoPreview,
  type DatasetUndoReach,
} from "./datasetAutomationUndo";

const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const TABLE = id(2),
  STATUS = id(4),
  NOTE = id(5),
  EDIT = id(11),
  LOOSE = id(12),
  READ = id(13),
  CREATE = id(14),
  REMOVE = id(15),
  ARCHIVE = id(16);
const OTHER_TABLE = id(20),
  OTHER_REMOVE = id(21);
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Budget",
  schemaPath: "Budget/schema.sql",
  operationsPath: "Budget/operations.js",
  tables: [
    {
      tableId: TABLE,
      name: "Invoices",
      sqlName: "invoices",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: STATUS,
          name: "Status",
          sqlColumn: "status",
          type: "text",
          required: true,
          unique: false,
        },
        {
          fieldId: NOTE,
          name: "Note",
          sqlColumn: "note",
          type: "text",
          required: false,
          unique: false,
        },
      ],
    },
    {
      tableId: OTHER_TABLE,
      name: "Payments",
      sqlName: "payments",
      primaryKey: "id",
      fields: [
        {
          fieldId: id(22),
          name: "ID",
          sqlColumn: "id",
          type: "text",
          required: true,
          unique: true,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: EDIT,
      name: "invoices.edit",
      label: "Edit",
      tableId: TABLE,
      kind: "edit",
      access: "owner",
      readOnly: false,
      fieldIds: [STATUS, NOTE],
      reversible: true,
    },
    {
      operationId: LOOSE,
      name: "invoices.loose",
      label: "Loose",
      tableId: TABLE,
      kind: "edit",
      access: "owner",
      readOnly: false,
      fieldIds: [STATUS],
    },
    {
      operationId: READ,
      name: "invoices.list",
      label: "View",
      tableId: TABLE,
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [STATUS, NOTE],
    },
    {
      operationId: CREATE,
      name: "invoices.create",
      label: "Add",
      tableId: TABLE,
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [STATUS, NOTE],
    },
    {
      operationId: REMOVE,
      name: "invoices.delete",
      label: "Delete invoice",
      tableId: TABLE,
      kind: "delete",
      access: "helper",
      readOnly: false,
      fieldIds: [],
    },
    {
      operationId: OTHER_REMOVE,
      name: "payments.delete",
      label: "Delete payment",
      tableId: OTHER_TABLE,
      kind: "delete",
      access: "helper",
      readOnly: false,
      fieldIds: [],
    },
  ],
};
const rules = { datasetId: definition.datasetId, revision: 2, revisionSha256: "r".repeat(64) };
const revisionOf = (rulesNow: DatasetDefinition) =>
  ({
    ...rules,
    definitionSha256: "",
    schemaSha256: "",
    operationsSha256: "",
    definition: rulesNow,
  }) satisfies DatasetRevision;
const revision = revisionOf(definition);
const NO_GRANTS: ReachDatasetGrants = { workspaceId: "workspace", grants: [] };
const OWNER: ReachRoster = { kind: "owner", ownerUserId: "user-owner", grants: [] };
const collection = { path: "Budget", name: "Budget" };
const alone: DatasetUndoReach = { roster: OWNER, collection };
// Ana can edit the Collection, so she edits its automations too.
const ANA = {
  grantId: "grant-ana",
  recipientUserId: "user-ana",
  recipientEmail: "ana@example.com",
  files: { paths: ["Budget"], versionId: null, access: "edit" as const },
  chat: null,
};
const withAna: DatasetUndoReach = { roster: { ...OWNER, grants: [ANA] }, collection };
const anaMayDelete: ReachDatasetGrants = {
  workspaceId: "workspace",
  grants: [
    {
      principalKey: datasetPrincipalKey("workspace", ANA.grantId, ANA.recipientUserId),
      operationIds: [REMOVE],
    },
  ],
};

const run = (operationId: string): StoredRun => ({
  durableEffects: 1,
  version: 13,
  claimId: "claim",
  automationId: "collection:Budget#close",
  definitionHash: "h",
  keySeed: "h-1",
  startedAtMs: 1,
  finishedAtMs: 1,
  steps: [],
  created: [],
  replans: [],
  undoRequests: [],
  undoCalls: [],
  undoCovers: [],
  readableFields: null,
  collections: [],
  rules: null,
  superseded: false,
  undo: null,
  undoKept: [],
  settled: true,
  outcome: { state: "done" },
  applied: [
    {
      ordinal: 0,
      writes: [
        {
          kind: "dataset-edit",
          rules,
          operationId,
          tableId: TABLE,
          recordId: "a",
          expectedVersion: 1,
          version: 2,
          fields: [{ fieldId: STATUS, field: "Status", before: "Open", after: "Closed" }],
        },
        {
          kind: "dataset-created",
          rules,
          operationId: CREATE,
          tableId: TABLE,
          recordId: "b",
          version: 1,
          deletes: [],
        },
      ],
    },
  ],
});

// An Undo as the executor makes it: a request sent again is saved with the claim's newest run.
// It reads who can edit before each delete, as `reach` says then.
const undo = async (
  host: DatasetUndoHost,
  runs: StoredRun[],
  reach: DatasetUndoReach | (() => DatasetUndoReach) = alone,
) =>
  (
    await undoDatasetAutomationRuns(
      host,
      collection,
      async () => (typeof reach === "function" ? reach() : reach).roster,
      "claim",
      runs,
      async (request) => {
        runs.at(-1)!.undoRequests.push(request);
      },
      new AbortController().signal,
    )
  ).undone;
const preview = async (host: DatasetUndoHost, runs: StoredRun[], reach = alone) =>
  (await planDatasetUndo(host, reach, "claim", runs, runs, new AbortController().signal)).preview;
const shown = (counts: Partial<DatasetUndoPreview>) => ({
  deletes: 0,
  unchecked: 0,
  kept: 0,
  keptChanged: 0,
  gone: 0,
  reverts: 0,
  irreversible: 0,
  reverses: 0,
  actions: 0,
  choices: [],
  token: expect.stringMatching(/^[0-9a-f]{64}$/),
  ...counts,
});

const none = {
  reverted: 0,
  removed: 0,
  deleted: 0,
  kept: 0,
  keptChanged: 0,
  gone: 0,
  changedSince: 0,
  missing: 0,
  irreversible: 0,
  actions: 0,
  actionsReversed: 0,
};

describe("undo of a dataset run", () => {
  it("sends a reversible edit back with the values it replaced under the same key each time, and leaves an edit the rules do not let it undo", async () => {
    const sent: DatasetInvocation[] = [];
    const host = {
      invokeAsOwner: async (input: DatasetInvocation) => {
        sent.push(input);
        return {
          result: { id: "a", version: 3, priorValues: { [STATUS]: "Closed" } },
          revision: 9,
          replayed: false,
        };
      },
      revision: () => revision,
      resolves: () => true,
      dataGrants: () => NO_GRANTS,
    };
    // The added record's plan recorded no delete, so it stays.
    const undone = { ...none, reverted: 1, kept: 1 };
    expect(await undo(host, [run(EDIT)])).toEqual(undone);
    expect(sent).toEqual([
      expect.objectContaining({
        operationId: EDIT,
        input: { id: "a", expectedVersion: 2, values: { [STATUS]: "Open" } },
        idempotencyKey: expect.stringMatching(/^u\.[0-9a-f]{64}$/),
      }),
    ]);
    // An Undo that stopped part way sends the same content under the same key, so the dataset replays its receipt.
    expect(await undo(host, [run(EDIT)])).toEqual(undone);
    expect(sent[1]?.idempotencyKey).toBe(sent[0]?.idempotencyKey);
    expect(await undo(host, [run(LOOSE)])).toEqual({ ...undone, reverted: 0, irreversible: 1 });
    expect(sent).toHaveLength(2);
  });

  function recordsHost(
    records: Record<string, { version: number; values: Record<string, JsonValue> }>,
    options: { rules?: DatasetDefinition; grants?: ReachDatasetGrants } = {},
  ) {
    const receipts = new Map<string, DatasetInvocationResult>();
    const writes: Array<Record<string, JsonValue>> = [];
    const sent: DatasetInvocation[] = [];
    const invokeAsOwner = async (
      invocation: DatasetInvocation,
    ): Promise<DatasetInvocationResult> => {
      const { operationId, input, idempotencyKey } = invocation;
      if (operationId === READ) {
        const wanted = String((input as { after: { value: string } }).after.value);
        const found = records[wanted];
        return {
          result: {
            rows: found === undefined ? [] : [{ id: wanted, ...structuredClone(found) }],
            nextCursor: null,
          },
          revision: 9,
          replayed: false,
        };
      }
      sent.push(invocation);
      const replay = receipts.get(idempotencyKey);
      if (replay) return { ...replay, replayed: true };
      const change = input as {
        id: string;
        expectedVersion: number;
        values?: Record<string, JsonValue>;
      };
      const record = records[change.id];
      if (record === undefined)
        throw new AppBackendRuntimeError({ code: "not_found", message: "gone" });
      if (change.expectedVersion !== record.version)
        throw new AppBackendRuntimeError({ code: "stale_record", message: "stale" });
      let answer: DatasetInvocationResult;
      if (operationId === REMOVE || operationId === ARCHIVE) {
        delete records[change.id];
        answer = {
          result: { id: change.id, version: change.expectedVersion, deleted: true },
          revision: 9,
          replayed: false,
        };
      } else {
        Object.assign(record.values, change.values);
        record.version += 1;
        writes.push(change.values!);
        answer = {
          result: { id: change.id, version: record.version, priorValues: {} },
          revision: 9,
          replayed: false,
        };
      }
      receipts.set(idempotencyKey, answer);
      return answer;
    };
    const rulesNow = revisionOf(options.rules ?? definition);
    return {
      writes,
      sent,
      host: {
        invokeAsOwner,
        revision: () => rulesNow,
        resolves: () => true,
        dataGrants: () => options.grants ?? NO_GRANTS,
      },
    };
  }
  const edit = (
    operationId: string,
    recordId: string,
    fieldId: string,
    before: string,
    after: string,
    version: number,
    expectedVersion = version - 1,
  ): RunWrite => ({
    kind: "dataset-edit",
    rules,
    operationId,
    tableId: TABLE,
    recordId,
    expectedVersion,
    version,
    fields: [{ fieldId, field: "Field", before, after }],
  });
  const created = (recordId: string, deletes: string[] = [REMOVE], tableId = TABLE): RunWrite => ({
    kind: "dataset-created",
    rules,
    operationId: CREATE,
    tableId,
    recordId,
    version: 1,
    deletes,
  });
  const runOf = (keySeed: string, startedAtMs: number, writes: RunWrite[]): StoredRun => ({
    ...run(EDIT),
    keySeed,
    startedAtMs,
    applied: [{ ordinal: 0, writes }],
  });

  // The executor's order: the reverses and deletes of the confirmed preview are saved with the newest run before any is sent.
  const confirm = async (
    host: DatasetUndoHost,
    runs: StoredRun[],
    reach = alone,
    chosen: Array<{ key: string; operationId: string }> = [],
  ) => {
    const calls = (
      await planDatasetUndo(host, reach, "claim", runs, runs, new AbortController().signal)
    ).send(chosen);
    if (calls !== null) runs.at(-1)!.undoCalls.push(...calls);
    return calls;
  };

  it("replays a partial undo without counting a field already restored before confirmation as changed", async () => {
    const { writes, sent, host } = recordsHost({
      a: { version: 4, values: { [STATUS]: "Open", [NOTE]: "After" } },
    });
    const runs = [
      runOf("h-1", 1, [
        edit(EDIT, "a", STATUS, "Open", "Paid", 2),
        edit(EDIT, "a", NOTE, "Before", "After", 3),
      ]),
    ];
    const expected = { ...none, reverted: 1 };
    expect(await undo(host, runs)).toEqual(expected);
    expect(await undo(host, runs)).toEqual(expected);
    expect(writes).toEqual([{ [NOTE]: "Before" }]);
    // The first attempt was stale. Only the adjusted request is saved and replayed.
    expect(sent).toHaveLength(3);
    expect(sent[0]?.input).toMatchObject({ expectedVersion: 3 });
    expect(sent[1]?.input).toMatchObject({ expectedVersion: 4 });
    expect(sent[2]).toMatchObject({
      operationId: EDIT,
      input: sent[1]!.input,
      idempotencyKey: sent[1]!.idempotencyKey,
    });
  });

  it("keeps a field someone changed after the runs' last write to it, even where it matches an earlier write", async () => {
    const records = { a: { version: 4, values: { [STATUS]: "Paid" } } };
    const { writes, host } = recordsHost(records);
    const runs = [
      runOf("h-1", 1, [edit(EDIT, "a", STATUS, "Open", "Paid", 2)]),
      runOf("h-2", 2, [edit(EDIT, "a", STATUS, "Paid", "Closed", 3)]),
    ];
    const { undone, keptFields } = await undoDatasetAutomationRuns(
      host,
      collection,
      async () => OWNER,
      "claim",
      runs,
      async () => undefined,
      new AbortController().signal,
    );
    expect(undone).toEqual({ ...none, changedSince: 1 });
    // Named with its dataset and table, so another dataset's field with the same ids is another field.
    expect(keptFields).toEqual([
      {
        recordId: JSON.stringify([rules.datasetId, TABLE, "a"]),
        field: STATUS,
        path: collection.path,
        fieldName: "Field",
        datasetRecordId: "a",
      },
    ]);
    expect(records.a.values[STATUS]).toBe("Paid");
    expect(writes).toEqual([]);
  });

  it("undoes the edit a run may have landed just before it stopped, before recording it, whether or not it landed", async () => {
    const planned = {
      kind: "dataset-edit" as const,
      rules,
      operationId: EDIT,
      tableId: TABLE,
      target: { recordId: "a", version: 2 },
      fields: [{ fieldId: STATUS, field: "Status", before: "Paid", after: "Closed" }],
    };
    // The run recorded Open â†’ Paid at version 2, saved its next step, and stopped as that edit was sent.
    const stopped = (): StoredRun => ({
      ...runOf("h-1", 1, [edit(EDIT, "a", STATUS, "Open", "Paid", 2)]),
      outcome: null,
      steps: [
        {
          ordinal: 0,
          effects: [
            {
              kind: "dataset-edit",
              rules,
              operationId: EDIT,
              tableId: TABLE,
              target: { recordId: "a", version: 1 },
              fields: [{ fieldId: STATUS, field: "Status", before: "Open", after: "Paid" }],
            },
          ],
        },
        { ordinal: 1, effects: [planned] },
      ],
    });
    for (const landed of [true, false]) {
      const records = {
        a: landed
          ? { version: 3, values: { [STATUS]: "Closed" } }
          : { version: 2, values: { [STATUS]: "Paid" } },
      };
      const { host } = recordsHost(records);
      expect(datasetUndoRulesChanged(host, [stopped()]), `landed ${landed}`).toBe(false);
      expect(await undo(host, [stopped()]), `landed ${landed}`).toEqual({ ...none, reverted: 1 });
      expect(records.a.values[STATUS], `landed ${landed}`).toBe("Open");
    }
    const records = { a: { version: 5, values: { [STATUS]: "Mine" } } };
    const { writes, host } = recordsHost(records);
    expect(await undo(host, [stopped()])).toEqual({ ...none, changedSince: 1 });
    expect(writes).toEqual([]);
  });

  it("deletes a record a run added through the one delete that qualifies, at the version it left, and sends it again under the same key", async () => {
    const records = { b: { version: 1, values: { [STATUS]: "Open" } } };
    const { host, sent } = recordsHost(records);
    const runs = [runOf("h-1", 1, [created("b")])];
    expect(await preview(host, runs)).toEqual(shown({ deletes: 1 }));
    const deletes = await confirm(host, runs);
    expect(deletes).toEqual([
      {
        kind: "delete",
        rules,
        tableId: TABLE,
        recordId: "b",
        operationId: REMOVE,
        expectedVersion: 1,
        idempotencyKey: expect.stringMatching(/^u\.[0-9a-f]{64}$/),
      },
    ]);
    expect(await undo(host, runs)).toEqual({ ...none, deleted: 1 });
    expect(records).toEqual({});
    expect(sent).toEqual([
      expect.objectContaining({
        operationId: REMOVE,
        input: { id: "b", expectedVersion: 1 },
        idempotencyKey: deletes![0]!.idempotencyKey,
      }),
    ]);
    // dohc stopped after the delete committed and before the Undo was saved done: the same request replays its receipt.
    expect(await undo(host, runs)).toEqual({ ...none, deleted: 1 });
    const { signal: _first, ...first } = sent[0]!,
      { signal: _second, ...second } = sent[1]!;
    expect(second).toEqual(first);
  });

  it("keeps an added record someone changed after the runs' last write, saying so before and after, and never deletes it at its new version", async () => {
    const records = { b: { version: 1, values: { [STATUS]: "Open" } } };
    const { host, sent } = recordsHost(records);
    const runs = [runOf("h-1", 1, [created("b")])];
    records.b = { version: 2, values: { [STATUS]: "Theirs" } };
    expect(await preview(host, runs)).toEqual(shown({ keptChanged: 1 }));
    expect(await confirm(host, runs)).toEqual([]);
    expect(await undo(host, runs)).toEqual({ ...none, keptChanged: 1 });
    records.b = { version: 1, values: { [STATUS]: "Open" } };
    const later = [runOf("h-1", 1, [created("b")])];
    await confirm(host, later);
    records.b = { version: 2, values: { [STATUS]: "Theirs" } };
    expect(await undo(host, later)).toEqual({ ...none, keptChanged: 1 });
    expect(records.b).toEqual({ version: 2, values: { [STATUS]: "Theirs" } });
    expect(sent.filter((invocation) => invocation.operationId === REMOVE)).toHaveLength(1);
  });

  it("uses a delete only while every editor of the automation can, and checks again before each saved delete it sends", async () => {
    const records = { b: { version: 1, values: {} }, c: { version: 1, values: {} } };
    const denied = recordsHost(records);
    const runs = [runOf("h-1", 1, [created("b"), created("c")])];
    expect(await preview(denied.host, runs, withAna)).toMatchObject({ deletes: 0, kept: 2 });
    expect(await confirm(denied.host, runs, withAna)).toEqual([]);
    // With her grant, both deletes qualify and are saved. Then she gains Edit
    // on the Collection again, as someone new, while the first delete is sent.
    const granted = recordsHost(records, { grants: anaMayDelete });
    expect(await confirm(granted.host, runs, withAna)).toHaveLength(2);
    let reads = 0;
    const bob = {
      ...ANA,
      grantId: "grant-bob",
      recipientUserId: "user-bob",
      recipientEmail: "bob@example.com",
    };
    expect(
      await undo(granted.host, runs, () =>
        reads++ === 0 ? withAna : { roster: { ...OWNER, grants: [ANA, bob] }, collection },
      ),
    ).toEqual({ ...none, deleted: 1, kept: 1 });
    expect(Object.keys(records)).toEqual(["c"]);
    const unknown: DatasetUndoReach = {
      roster: { kind: "unknown", problem: { kind: "unusable-listing" } },
      collection,
    };
    expect(datasetUndoDeletes(unknown.roster, collection, definition, TABLE, anaMayDelete)).toEqual(
      [],
    );
  });

  it("checks code-file editors at preview and before sending a saved delete", async () => {
    const records = { b: { version: 1, values: {} } };
    const { host, sent } = recordsHost(records);
    const runs = [runOf("h-1", 1, [created("b")])];
    await confirm(host, runs);
    const reach: DatasetUndoReach = {
      collection,
      codeFiles: ["Budget/run.js"],
      roster: {
        ...OWNER,
        grants: [
          { ...ANA, files: { paths: ["Budget/run.js"], versionId: null, access: "edit" } },
          {
            ...ANA,
            grantId: "view",
            files: { paths: ["Budget"], versionId: null, access: "view" },
          },
        ],
      },
    };
    expect(await preview(host, runs, reach)).toMatchObject({ deletes: 0, kept: 1 });
    expect(
      await undoDatasetAutomationRuns(
        host,
        collection,
        async () => reach.roster,
        "claim",
        runs,
        async () => {},
        new AbortController().signal,
        undefined,
        undefined,
        reach.codeFiles,
      ),
    ).toMatchObject({ undone: { deleted: 0, kept: 1 } });
    expect(sent).toEqual([]);
    expect(records.b).toBeDefined();
  });
});

describe("undo of a dataset run's actions", () => {
  const HOLD = id(20),
    RELEASE = id(21),
    SETTLE = id(22);
  const withActions: DatasetDefinition = {
    ...definition,
    operations: [
      ...definition.operations,
      {
        operationId: HOLD,
        name: "invoices.hold",
        label: "Hold",
        tableId: TABLE,
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [STATUS],
        reversedBy: "invoices.release",
      },
      {
        operationId: RELEASE,
        name: "invoices.release",
        label: "Release",
        tableId: TABLE,
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [STATUS],
      },
      {
        operationId: SETTLE,
        name: "invoices.settle",
        label: "Settle",
        tableId: TABLE,
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [STATUS],
      },
    ],
  };
  const action = (
    operationId: string,
    name: string,
    forward: number,
    undo?: JsonValue,
    under = rules,
  ): RunWrite => ({
    kind: "dataset-action",
    rules: under,
    operationId,
    tableId: TABLE,
    name,
    revision: forward,
    ...(undo === undefined ? {} : { undo, reverseOperationId: RELEASE }),
  });
  const runOf = (startedAtMs: number, writes: RunWrite[]): StoredRun => ({
    ...run(EDIT),
    startedAtMs,
    applied: [{ ordinal: 0, writes }],
  });
  // As the executor does it: the reverses are saved once, before any is sent, then Undo sends what was saved.
  const undoActions = async (host: DatasetUndoHost, runs: StoredRun[]) => {
    if (runs.every((stored) => stored.undoCalls.length === 0)) {
      runs
        .at(-1)!
        .undoCalls.push(
          ...(
            await planDatasetUndo(host, alone, "claim", runs, runs, new AbortController().signal)
          ).send([])!,
        );
    }
    return await undo(host, runs);
  };

  it("reverses the newest commit first even when a later run's clock read earlier, and keeps each reverse's key", async () => {
    const sent: DatasetInvocation[] = [];
    const host: DatasetUndoHost = {
      invokeAsOwner: async (input) => {
        sent.push(input);
        return { result: { ok: true }, revision: 30, replayed: false };
      },
      revision: () => ({ ...revision, definition: withActions }),
      resolves: () => true,
      dataGrants: () => NO_GRANTS,
    };
    const runs = [
      runOf(5, [action(HOLD, "Hold", 10, { id: "a", status: "Open" })]),
      runOf(1, [
        action(HOLD, "Hold", 11, { id: "b", status: "Open" }),
        action(SETTLE, "Settle", 12),
      ]),
    ];
    expect(await undoActions(host, runs)).toMatchObject({ actionsReversed: 2, actions: 1 });
    expect(sent.map((input) => input.input)).toEqual([
      { id: "b", status: "Open" },
      { id: "a", status: "Open" },
    ]);
    expect(sent.every((input) => input.operationId === RELEASE)).toBe(true);
    const keys = sent.map((input) => input.idempotencyKey);
    sent.length = 0;
    await undoActions(host, runs);
    expect(sent.map((input) => input.idempotencyKey)).toEqual(keys);
  });

  it("refuses to start when the rules now name another reverse than the one an action ran with", async () => {
    const OTHER = id(23);
    const repointed: DatasetDefinition = {
      ...withActions,
      operations: withActions.operations.map((operation) =>
        operation.operationId === RELEASE ? { ...operation, operationId: OTHER } : operation,
      ),
    };
    const sent: DatasetInvocation[] = [];
    const host: DatasetUndoHost = {
      invokeAsOwner: async (input) => {
        sent.push(input);
        return { result: { ok: true }, revision: 30, replayed: false };
      },
      revision: () => ({ ...revision, definition: repointed }),
      resolves: () => true,
      dataGrants: () => NO_GRANTS,
    };
    const runs = [runOf(1, [action(HOLD, "Hold", 10, { id: "a" })])];
    expect(datasetUndoRulesChanged(host, runs)).toBe(true);
    await expect(undoActions(host, runs)).rejects.toThrow(
      "Collection rules changed after this run, so dohc cannot undo it.",
    );
    expect(sent).toEqual([]);
    expect(
      datasetUndoRulesChanged(
        { ...host, revision: () => ({ ...revision, definition: withActions }) },
        runs,
      ),
    ).toBe(false);
  });
});
