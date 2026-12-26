import { budget, id, TABLE, STATUS } from "./testInvoices";
import { describe, expect, it } from "vitest";
import type { DatasetDefinition, DatasetOperation } from "@dohc/security-contract/dataset";
import { parseAutomationsFile, type Automation } from "@dohc/workspace-contracts/automations";
import { datasetFindOf, reachByStep } from "./automationPlan";
import type { AutomationTarget } from "./automationTargets";
import { reachStepId } from "./automationReach";
import {
  datasetEffectKey,
  datasetFieldWritesOf,
  datasetIrreversibleActions,
  datasetReachSteps as resolvedReach,
  datasetStepsOf,
  pinDatasetOperations,
  type DatasetRules,
} from "./datasetAutomationPlan";

import { automationInventory } from "./automationInventory";
import { datasetBaseFolder } from "@dohc/security-contract/dataset";
function datasetReachSteps(
  automation: Automation,
  collection: Parameters<typeof resolvedReach>[1],
  rules: DatasetRules,
  grants: Parameters<typeof resolvedReach>[3],
) {
  return resolvedReach(automation, collection, rules, grants, datasetStepsOf(automation, rules));
}
function datasetOperationsOf(automation: Automation, rules: DatasetRules) {
  return datasetReachSteps(automation, { name: "Budget", path: "Budget" }, rules, {
    workspaceId: "workspace",
    grants: [],
  }).flatMap((step) => (step.kind === "dataset-operation" ? [step.operation.name] : []));
}
function datasetTarget({ definition, generated }: DatasetRules): AutomationTarget {
  const path = datasetBaseFolder(definition);
  return {
    kind: "dataset",
    collection: { path, name: definition.name },
    generated,
    approved: {
      datasetId: definition.datasetId,
      definition,
      revision: 1,
      revisionSha256: "",
      definitionSha256: "",
      schemaSha256: "",
      operationsSha256: "",
    },
    grants: { workspaceId: "workspace", grants: [] },
  };
}
function datasetAutomationProblem(automation: Automation, rules: DatasetRules) {
  const target = datasetTarget(rules);
  try {
    automationInventory(automation, target.collection.path, () => target, null);
    return null;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error.message;
  }
}

const NOTES = id(5),
  FINISHED = id(6);
const operation = (
  number: number,
  name: string,
  kind: DatasetOperation["kind"],
  fieldIds: string[],
  reversible = false,
): DatasetOperation => ({
  operationId: id(number),
  name,
  label: name,
  tableId: TABLE,
  kind,
  access: "owner",
  readOnly: kind === "read",
  fieldIds,
  ...(reversible ? { reversible: true as const } : {}),
});
const definition: DatasetDefinition = {
  ...budget(
    {
      fieldId: NOTES,
      name: "Notes",
      sqlColumn: "notes",
      type: "text",
      required: false,
      unique: false,
    },
    {
      fieldId: FINISHED,
      name: "Finished on",
      sqlColumn: "finished",
      type: "date",
      required: false,
      unique: false,
    },
  ),
  operations: [
    operation(10, "invoices.list", "read", [STATUS, NOTES, FINISHED]),
    operation(11, "invoices.status", "edit", [STATUS]),
    operation(12, "invoices.edit", "edit", [STATUS, NOTES], true),
    operation(13, "invoices.create", "create", [STATUS, NOTES]),
    operation(14, "invoices.markPaid", "action", [STATUS]),
  ],
};
const generated = { definition, generated: true };
const authored = { definition, generated: false };
const REFUNDS = id(20),
  REFUND_STATUS = id(21);
const twoTables: DatasetDefinition = {
  ...definition,
  tables: [
    ...definition.tables,
    {
      tableId: REFUNDS,
      name: "Refunds",
      sqlName: "refunds",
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
        {
          fieldId: REFUND_STATUS,
          name: "Status",
          sqlColumn: "status",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    },
  ],
  // refunds.create fits Status with no extra field; invoices.create has Notes too.
  operations: [
    ...definition.operations,
    { ...operation(23, "refunds.create", "create", [REFUND_STATUS]), tableId: REFUNDS },
  ],
};

function automation(steps: string, when = "field-changed: Status"): Automation {
  const parsed = parseAutomationsFile(
    `version: 1\nautomations:\n  - id: a\n    name: A\n    when:\n      ${when}\n    do:\n${steps}`,
  );
  if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid")
    throw new Error(JSON.stringify(parsed));
  return parsed.entries[0].automation;
}

describe("dataset automation steps", () => {
  const resolve = (path: string): AutomationTarget =>
    path === "Budget"
      ? datasetTarget(generated)
      : { kind: "document", collection: { path, name: path }, fields: null };

  it("labels repeated operations and both branches without moving or renaming checks", () => {
    const mixed = automation(`      - set: {Status: Open}
        operation: invoices.status
      - if: 'true'
        do:
          - post: Hi
            group: Team
        otherwise:
          - add-record: {Title: Seen}
            collection: Log
      - set: {Status: Closed}
        operation: invoices.status
      - post: Bye
        group: Team
`);
    const { reach } = automationInventory(mixed, "Budget", resolve, null);
    expect(reach.slice(0, 5).map(reachStepId)).toEqual([
      "0",
      "1",
      "document:0",
      JSON.stringify(["operation", definition.datasetId, id(10)]),
      JSON.stringify(["operation", definition.datasetId, id(11)]),
    ]);
    expect(reachByStep(mixed, reach)).toEqual([[3, 4], [], [0], [2], [3, 4], [1]]);
  });

  it("keeps a document's Post separate from a Find in another dataset", () => {
    const mixed = automation(`      - set: {Status: Open}
      - find: 'true'
        collection: Budget
        as: found
        operation: invoices.list
      - post: Done
        group: Team
`);
    const { reach } = automationInventory(mixed, "Tasks", resolve, null);
    expect(reach.slice(0, 3).map(reachStepId)).toEqual([
      "0",
      "2",
      JSON.stringify(["operation", definition.datasetId, id(10)]),
    ]);
    expect(reachByStep(mixed, reach)).toEqual([[0], [2], [1]]);
  });

  it("keeps only fields read by destination Find and reread operations, with stable verdict identities", () => {
    const narrow: DatasetRules = {
      definition: {
        ...definition,
        operations: definition.operations.map((operation) =>
          operation.kind === "read" ? { ...operation, fieldIds: [STATUS] } : operation,
        ),
      },
      generated: true,
      sourceCollection: "Source",
    };
    const found = automation(
      "      - invoke: invoices.markPaid\n        collection: Budget\n      - find: 'true'\n        collection: Budget\n        as: found\n        operation: invoices.list\n",
    );
    const added = automation(
      "      - add-record: {Status: Open}\n        collection: Budget\n        as: added\n        operation: invoices.create\n",
    );
    for (const automation of [found, added]) {
      const steps = datasetReachSteps(automation, { path: "Budget", name: "Budget" }, narrow, {
        workspaceId: "workspace",
        grants: [],
      });
      expect(steps.filter((step) => step.kind === "dataset-field")).toMatchObject([
        { field: { fieldId: STATUS } },
      ]);
      const ownSteps = datasetReachSteps(
        automation,
        { path: "Budget", name: "Budget" },
        { ...narrow, sourceCollection: "Budget" },
        { workspaceId: "workspace", grants: [] },
      );
      expect(ownSteps.map(reachStepId)).toEqual(expect.arrayContaining(steps.map(reachStepId)));
    }
  });

  it("does not borrow a read from another table with the same field ID", () => {
    const other = {
      ...twoTables,
      tables: twoTables.tables.map((table) =>
        table.tableId === REFUNDS
          ? {
              ...table,
              fields: table.fields.map((field) =>
                field.fieldId === REFUND_STATUS ? { ...field, fieldId: STATUS } : field,
              ),
            }
          : table,
      ),
      operations: twoTables.operations.map((operation) =>
        operation.tableId === REFUNDS ? { ...operation, fieldIds: [STATUS] } : operation,
      ),
    };
    const add = automation(
      "      - add-record:\n          Status: Open\n        operation: refunds.create\n",
      "field-changed: Status\n      table: Invoices",
    );
    const steps = datasetReachSteps(
      add,
      { path: "Budget", name: "Budget" },
      { definition: other, generated: true },
      { workspaceId: "workspace", grants: [] },
    );
    expect(
      steps.find(
        (step) =>
          step.kind === "dataset-field" &&
          step.tableId === REFUNDS &&
          step.field.fieldId === STATUS,
      ),
    ).toMatchObject({ reads: [] });
  });

  it("counts every edit, create, and read on the watched table among what a code step can call, for presses and the share warning", () => {
    const code = automation("      - run: \"return { set: { Status: 'Done' } }\"\n");
    const all = ["invoices.list", "invoices.status", "invoices.edit", "invoices.create"];
    expect(datasetOperationsOf(code, generated).sort()).toEqual([...all].sort());
    const reached = datasetReachSteps(code, { path: "Budget", name: "Budget" }, generated, {
      workspaceId: "workspace",
      grants: [],
    }).flatMap((step) => (step.kind === "dataset-operation" ? [step.operation.name] : []));
    expect(reached.sort()).toEqual([...all].sort());
    const set = automation(
      "      - set:\n          Status: Done\n        operation: invoices.status\n",
    );
    expect(datasetOperationsOf(set, generated).sort()).toEqual([
      "invoices.list",
      "invoices.status",
    ]);
    // On operations someone wrote, code changes no record, so it can call none.
    expect(datasetOperationsOf(code, { definition, generated: false })).toEqual([]);
    // A schedule watches no table: its code reads and changes the only one, so every editor must be able to read its fields.
    const nightly = automation('      - run: "return {}"\n', "schedule: day\n      timezone: UTC");
    expect(
      datasetReachSteps(nightly, { path: "Budget", name: "Budget" }, generated, {
        workspaceId: "workspace",
        grants: [],
      }).flatMap((step) => (step.kind === "dataset-field" ? [step.field.name] : [])),
    ).toEqual(["ID", "Status", "Notes", "Finished on"]);
    expect(
      reachByStep(nightly, automationInventory(nightly, "Budget", resolve, null).reach),
    ).toEqual([[0, 1, 2, 3]]);
    // Code never picks an action, so a press of its button has none to warn about.
    expect(datasetIrreversibleActions(code, definition)).toEqual([]);
  });

  it("says which approved operation a step lacks, in the words the step card shows", () => {
    expect(
      datasetAutomationProblem(
        automation(
          "      - set:\n          Finished on: '=today()'\n        operation: invoices.edit\n",
        ),
        generated,
      ),
    ).toBe("Budget has no approved edit that changes Finished on.");
    expect(
      datasetAutomationProblem(automation("      - set:\n          Status: Done\n"), generated),
    ).toBe("Name the approved operation step 1 uses, such as invoices.edit.");
    expect(
      datasetAutomationProblem(
        automation("      - set:\n          Status: Done\n        operation: invoices.gone\n"),
        generated,
      ),
    ).toBe("Budget has no approved operation named invoices.gone.");
    expect(
      datasetAutomationProblem(
        automation("      - set:\n          Notes: x\n        operation: invoices.status\n"),
        generated,
      ),
    ).toBe("invoices.status is not an approved edit that changes Notes.");
    expect(
      datasetAutomationProblem(
        automation(
          "      - add-record:\n          Finished on: '2026-09-25'\n        operation: invoices.create\n",
        ),
        generated,
      ),
    ).toBe("Budget has no approved way to add records with Finished on.");
    expect(
      datasetAutomationProblem(
        automation(
          '      - find: contains(record.Notes, "late")\n        as: late\n        operation: invoices.list\n',
        ),
        generated,
      ),
    ).toMatch(/^This Collection needs a Find that checks fields with ==/);
    expect(
      datasetAutomationProblem(
        automation("      - set:\n          Status: Done\n        operation: invoices.status\n"),
        generated,
      ),
    ).toBeNull();
  });

  it("runs only steps that touch no record on a dataset whose operations someone wrote", () => {
    const refusal =
      "Budget's operations were written or changed outside dohc, so Set fields, Add record, and Find steps cannot use them.";
    expect(
      datasetAutomationProblem(
        automation("      - set:\n          Status: Done\n        operation: invoices.status\n"),
        authored,
      ),
    ).toBe(refusal);
    expect(
      datasetAutomationProblem(
        automation(
          "      - if: 'true'\n        do:\n          - post: Hi\n            group: Team\n        otherwise:\n          - add-record:\n              Status: New\n            operation: invoices.create\n",
        ),
        authored,
      ),
    ).toBe(refusal);
    expect(
      datasetAutomationProblem(
        automation("      - post: 'Invoice {record.id} changed'\n        group: Team\n"),
        authored,
      ),
    ).toBeNull();
    expect(
      datasetAutomationProblem(
        automation(
          "      - notify: '{previous.Status} is gone'\n        to: [user_ana]\n",
          "button: Ask",
        ),
        authored,
      ),
    ).toBeNull();
    expect(
      datasetAutomationProblem(
        automation(
          "      - post: Done\n        group: Team\n",
          'starts-matching: record.id == "a"',
        ),
        authored,
      ),
    ).toBe(
      "Budget's operations were written or changed outside dohc, so dohc cannot read a record to check a condition. Choose a record change or a button as the trigger.",
    );
  });

  it("names each action a run can't undo once, by name, and tells apart two that share a label", () => {
    const shared: DatasetDefinition = {
      ...definition,
      operations: [
        ...definition.operations,
        operation(15, "invoices.send", "action", [STATUS]),
        operation(16, "reminders.send", "action", [STATUS]),
      ].map((entry) => (entry.kind === "action" ? { ...entry, label: "Send" } : entry)),
    };
    const both = automation(
      "      - invoke: invoices.send\n      - if: 'true'\n        do:\n          - invoke: reminders.send\n          - invoke: invoices.send\n",
      "button: Send",
    );
    expect(datasetIrreversibleActions(both, shared)).toEqual([
      { name: "invoices.send", label: "Send (invoices.send)" },
      { name: "reminders.send", label: "Send (reminders.send)" },
    ]);
    expect(
      datasetIrreversibleActions(
        automation("      - invoke: invoices.markPaid\n", "button: Send"),
        definition,
      ),
    ).toEqual([{ name: "invoices.markPaid", label: "invoices.markPaid" }]);
  });

  it("runs an action a step names, on any dataset, and says why a name is not one", () => {
    const invoking = automation(
      "      - invoke: invoices.markPaid\n        input:\n          id: '=record.id'\n",
      "button: Mark paid",
    );
    expect(datasetAutomationProblem(invoking, generated)).toBeNull();
    expect(datasetAutomationProblem(invoking, authored)).toBeNull();
    expect(datasetAutomationProblem(automation("      - invoke: invoices.gone\n"), authored)).toBe(
      "Budget has no approved action named invoices.gone.",
    );
    expect(datasetAutomationProblem(automation("      - invoke: invoices.edit\n"), authored)).toBe(
      "invoices.edit is an approved edit, not an action. Use a step that changes fields for it.",
    );
    // The action is an operation the run calls: reach checks it, and a presser must hold it.
    expect(datasetOperationsOf(invoking, authored)).toEqual(["invoices.markPaid"]);
    const steps = datasetReachSteps(invoking, { path: "Budget", name: "Budget" }, authored, {
      workspaceId: "workspace",
      grants: [],
    });
    expect(
      steps.flatMap((step) => (step.kind === "dataset-operation" ? [step.operation.name] : [])),
    ).toEqual(["invoices.markPaid"]);
    expect(datasetStepsOf(invoking, authored).steps.get(0)?.operation.name).toBe(
      "invoices.markPaid",
    );
  });

  it("pins a reversible edit first, then the one with the fewest fields beyond the step's", () => {
    const pinned = pinDatasetOperations(
      automation(`      - set:
          Status: Done
      - if: record.Notes == ""
        do:
          - set:
              Notes: seen
            operation: invoices.status
      - set:
          Finished on: '2026-09-25'
`),
      generated,
    );
    const names = (steps: Automation["do"]): Array<string | null> =>
      steps.flatMap((step) =>
        step.kind === "if" ? names(step.do) : "operation" in step ? [step.operation] : [],
      );
    // invoices.edit is reversible and wins over the narrower invoices.status.
    expect(names(pinned.do)).toEqual(["invoices.edit", "invoices.edit", null]);
  });

  it("pins an Add record only to a create in its own table, and names another table's that fits", () => {
    const add = (table: string, step = "Status: New", operationName = "") =>
      automation(
        `      - add-record:\n          ${step}\n${operationName ? `        operation: ${operationName}\n` : ""}`,
        `field-changed: Status\n      table: ${table}`,
      );
    const pinnedOf = (built: Automation) =>
      pinDatasetOperations(built, { definition: twoTables, generated: true }).do[0];
    const problemOf = (built: Automation) =>
      datasetAutomationProblem(built, { definition: twoTables, generated: true });
    expect(pinnedOf(add("Invoices"))).toMatchObject({
      kind: "add-record",
      operation: "invoices.create",
    });
    expect(pinnedOf(add("Refunds"))).toMatchObject({
      kind: "add-record",
      operation: "refunds.create",
    });
    // Refunds has no Notes: a save does not move the step to Invoices, and
    // the step names the create that would fit, for a person to choose.
    const notes = add("Refunds", "Notes: seen");
    expect(pinnedOf(notes)).toMatchObject({ kind: "add-record", operation: null });
    expect(problemOf(pinDatasetOperations(notes, { definition: twoTables, generated: true }))).toBe(
      "Name the approved operation step 1 uses, such as invoices.create.",
    );
    // A step that names another table's create adds records there, and keeps it.
    const named = add("Invoices", "Status: New", "refunds.create");
    expect(pinnedOf(named)).toMatchObject({ operation: "refunds.create" });
    expect(problemOf(named)).toBeNull();
    // One whose create stopped fitting is pinned only within that create's table.
    const stale = add("Invoices", "Notes: seen", "refunds.create");
    expect(pinnedOf(stale)).toMatchObject({ operation: "refunds.create" });
    expect(problemOf(stale)).toBe(
      "refunds.create is not an approved way to add records with Notes.",
    );
  });

  it("reads a Find as equality filters joined by &&, and offers no contains", () => {
    expect(datasetFindOf("true")).toEqual([]);
    expect(
      datasetFindOf('record.Status == "Open" && (record.Notes === trigger.record.Notes)'),
    ).toEqual([
      { field: "Status", value: { kind: "literal", value: "Open" } },
      { field: "Notes", value: { kind: "trigger-field", field: "Notes" } },
    ]);
    expect(
      datasetFindOf('record.Notes == message.body.slice(6) && record.Status == "Open"'),
    ).toEqual([
      { field: "Notes", value: { kind: "formula", expression: "message.body.slice(6)" } },
      { field: "Status", value: { kind: "literal", value: "Open" } },
    ]);
    expect(datasetFindOf("record.Notes == record.Status")).toHaveProperty("problem");
    expect(datasetFindOf('record.Status == "Open" || record.Notes == ""')).toHaveProperty(
      "problem",
    );
    expect(datasetFindOf('contains(record.Notes, "x")')).toHaveProperty("problem");
  });

  it("keys each effect in 66 characters, apart for each record, each added record, and each replan", () => {
    const key = datasetEffectKey("claim", "hash-1", 2, 0, "rec/1", 0);
    expect(key).toMatch(/^a\.[0-9a-f]{64}$/);
    expect(
      new Set([
        key,
        datasetEffectKey("claim", "hash-1", 2, 0, "rec/1", 1),
        datasetEffectKey("claim", "hash-1", 2, 0, 5, 0),
        datasetEffectKey("claim", "hash-1", 2, 0, null, 0),
        datasetEffectKey("claim", "hash-1", 2, 1, null, 0),
        datasetEffectKey("claim", "hash-2", 2, 0, "rec/1", 0),
      ]).size,
    ).toBe(6);
    expect(datasetEffectKey("claim", "hash-1", 2, 0, "rec/1", 0)).toBe(key);
  });

  it("checks every operation a run can call, the read a stale record needs included, and every field its formulas could see", () => {
    const addThenSet = automation(
      `      - add-record:
          Status: New
        as: added
        operation: invoices.create
      - set:
          Notes: seen
        records: added
        operation: invoices.edit
`,
      "record-removed: null",
    );
    const steps = datasetReachSteps(addThenSet, { path: "Budget", name: "Budget" }, generated, {
      workspaceId: "workspace",
      grants: [],
    });
    // No trigger record to read: the create, the edit, and the read that checks the added record again.
    expect(
      steps.flatMap((step) => (step.kind === "dataset-operation" ? [step.operation.name] : [])),
    ).toEqual(["invoices.create", "invoices.edit", "invoices.list"]);
    expect(
      steps.flatMap((step) => (step.kind === "dataset-field" ? [step.field.name] : [])),
    ).toEqual(["ID", "Status", "Notes", "Finished on"]);
  });
});

describe("dataset automations with no trigger record", () => {
  const SCHEDULE = "{schedule: day, timezone: UTC}";
  const grants = { workspaceId: "workspace", grants: [] };
  const budget = { path: "Budget", name: "Budget" };
  // A two-table dataset whose Refunds can be read and changed too.
  const refunds: DatasetDefinition = {
    ...twoTables,
    operations: [
      ...twoTables.operations,
      { ...operation(24, "refunds.list", "read", [REFUND_STATUS]), tableId: REFUNDS },
      { ...operation(25, "refunds.edit", "edit", [REFUND_STATUS], true), tableId: REFUNDS },
    ],
  };
  const closeRefunds = `      - find: record.Status == "Open"
        as: open
        operation: refunds.list
      - set:
          Status: Closed
        records: open
        operation: refunds.edit
`;

  it("resolves each step's table from its operation, and reaches only those tables", () => {
    const sweep = automation(closeRefunds, SCHEDULE);
    expect(datasetAutomationProblem(sweep, { definition: refunds, generated: true })).toBeNull();
    expect(datasetFieldWritesOf(sweep, { definition: refunds, generated: true })).toEqual([
      { table: "Refunds", field: "Status" },
    ]);
    const steps = datasetReachSteps(
      sweep,
      budget,
      { definition: refunds, generated: true },
      grants,
    );
    expect(
      steps.flatMap((step) => (step.kind === "dataset-operation" ? [step.operation.name] : [])),
    ).toEqual(["refunds.list", "refunds.edit"]);
    expect(
      steps.flatMap((step) => (step.kind === "dataset-field" ? [step.field.fieldId] : [])),
    ).toEqual([id(22), REFUND_STATUS]);
  });

  it("refuses a Find that compares with the trigger record, joined terms included", () => {
    const find = (condition: string) =>
      automation(
        `      - find: '${condition}'\n        as: same\n        operation: invoices.list\n`,
        SCHEDULE,
      );
    expect(
      datasetAutomationProblem(find('record.Status == "Open" && record.Notes == ""'), generated),
    ).toBeNull();
    for (const condition of [
      "record.Status == trigger.record.Status",
      'record.Notes == "" && record.Status == trigger.record.Status',
    ]) {
      expect(datasetAutomationProblem(find(condition), generated)).toMatch(
        /starts this automation, so a Find cannot compare with trigger.record./,
      );
    }
    // A record change has one to compare with.
    expect(
      datasetAutomationProblem(
        {
          ...find("record.Status == trigger.record.Status"),
          when: { kind: "record-added", table: null },
        },
        generated,
      ),
    ).toBeNull();
  });
});
