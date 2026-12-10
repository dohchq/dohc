import { describe, expect, it } from "vitest";
import {
  type AutomationFormula,
  type AutomationOutcome,
  type JsonValue,
} from "@dohc/app-backend-runtime/automation";
import { parseAutomationsFile, type Automation } from "@dohc/workspace-contracts/automations";
import type { AutomationClaim } from "@dohc/workspace-engine-client";
import { createAutomationFormulaEvaluator } from "./automationEvaluatorHost";
import {
  answersOf,
  bindingsIn,
  codeChangesOf,
  collectionAutomationId,
  evaluateRequest,
  formulaProblems,
  findQueryOf,
  localIsoTime,
  MAX_CODE_RECORD_CHANGES,
  orderSteps,
  operationsOf,
  parseCollectionAutomationId,
  planStep,
  stepRequest,
  unavailableTo,
  unsupportedReason,
  type Bound,
  type EvaluationRequest,
  type OrderedStep,
  type RunContext,
  type RunRecord,
  type StepInputs,
} from "./automationPlan";
import { chatDirectoryOf } from "./automationChat";

type RecordChange = Exclude<AutomationClaim["change"], { kind: "message" }>;

function automation(yaml: string): Automation {
  const [first, ...rest] = yaml.split("\n");
  const item = [`  - ${first}`, ...rest.map((line) => `    ${line}`)].join("\n");
  const parsed = parseAutomationsFile(`version: 1\nautomations:\n${item}\n`);
  if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid") {
    throw new Error(`Not a valid automation: ${JSON.stringify(parsed)}`);
  }
  return parsed.entries[0].automation;
}

const formulasOf = (request: EvaluationRequest) =>
  request.items.filter((item): item is AutomationFormula => item.kind !== "code");

function claim(change: Partial<RecordChange> = {}): AutomationClaim & { collectionPath: string } {
  return {
    claimId: "atc_one",
    automationId: "collection:Tasks#stamp",
    trigger: { historyId: 7 },
    recordId: "rec_task",
    collectionPath: "Tasks",
    depth: 0,
    change: {
      kind: "changed",
      authorOriginId: null,
      actorKind: "human",
      onBehalfOf: null,
      sharedAuthor: null,
      liveCursor: null,
      fields: [
        { field: "Status", historyId: 7, previous: { value: "Doing" }, next: { value: "Done" } },
      ],
      fieldsOmitted: 0,
      ...change,
    },
    state: "running",
    attempts: 1,
    run: 1,
    createdAtMs: Date.UTC(2026, 8, 25, 1, 30),
    updatedAtMs: 0,
  };
}

const task = { id: "rec_task", path: "Tasks/one.md", values: { Status: "Done", Count: 2 } };

describe("automation ids", () => {
  it("names a Collection automation by its Collection id, never a path, and its own id", () => {
    const id = collectionAutomationId("object-3f9a", "stamp");
    expect(id).toBe("collection:object-3f9a#stamp");
    expect(parseCollectionAutomationId(id)).toEqual({ collectionId: "object-3f9a", id: "stamp" });
    expect(parseCollectionAutomationId("other:tools/stamp")).toBeNull();
    expect(
      parseCollectionAutomationId("collection:Plans/Tasks#stamp"),
      "a path is not a Collection id",
    ).toBeNull();
    expect(parseCollectionAutomationId("collection:#stamp")).toBeNull();
    expect(parseCollectionAutomationId("collection:object-3f9a#")).toBeNull();
  });
});

describe("find conditions", () => {
  it("reads one field test as the query's one filter", () => {
    expect(findQueryOf('record.Status == "Doing"')).toEqual({
      match: "field",
      field: "Status",
      operator: "equals",
      value: { kind: "literal", value: "Doing" },
    });
    expect(findQueryOf('"Doing" === record["Due date"]')).toMatchObject({
      field: "Due date",
      operator: "equals",
    });
    expect(findQueryOf("record.Points == -3")).toMatchObject({
      value: { kind: "literal", value: -3 },
    });
    expect(findQueryOf('contains(record.Tags, "urgent")')).toMatchObject({
      field: "Tags",
      operator: "contains",
    });
    expect(findQueryOf("record.Project == trigger.record.Project")).toMatchObject({
      field: "Project",
      value: { kind: "trigger-field", field: "Project" },
    });
    expect(findQueryOf("(true)")).toEqual({ match: "all" });
  });

  it("refuses a condition the query cannot run, instead of scanning the Collection", () => {
    for (const condition of [
      'record.Status == "Doing" && record.Points > 3',
      "record.Points > 3",
      'record?.Status == "Doing"',
      'record.Status == "a"), ("b"',
    ]) {
      expect(findQueryOf(condition)).toEqual({
        problem: expect.stringContaining("A Find can check one field"),
      });
    }
  });
});

describe("what the executor can run", () => {
  it("runs a document Collection's button, and names the dataset operations a button's steps invoke", () => {
    expect(
      unsupportedReason(
        automation("id: a\nname: A\nwhen: {button: Mark paid}\ndo: [{set: {Paid: true}}]"),
      ),
    ).toBeNull();
    expect(
      unsupportedReason(
        automation(
          "id: a\nname: A\nwhen: {button: Mark paid, table: Invoices}\ndo: [{set: {Paid: true}}]",
        ),
      ),
    ).toMatch(/table/);
    const steps = automation(
      [
        "id: a",
        "name: A",
        "when: {button: Mark paid, table: Invoices}",
        "do:",
        "  - set: {Paid: true}",
        "    operation: invoices.markPaid",
        "  - if: record.Total > 100",
        "    do: [{add-record: {Note: large}, collection: Log, operation: log.add}]",
        "  - set: {Paid: true}",
        "    operation: invoices.markPaid",
        "  - invoke: invoices.send",
      ].join("\n"),
    );
    expect(operationsOf(steps)).toEqual(["invoices.markPaid", "log.add", "invoices.send"]);
  });
});

describe("a formula's syntax, for the builder", () => {
  const syntax = (automation: Partial<Automation>) =>
    formulaProblems({
      id: "a",
      name: "A",
      enabled: true,
      when: { kind: "record-added", table: null },
      if: null,
      do: [],
      ...automation,
    });

  it("parses without running, so a loop costs nothing, and names what is wrong", () => {
    expect(syntax({ if: 'record.Status == "Done"' })).toEqual([]);
    expect(syntax({ if: "(() => { while (true) {} })()" })).toEqual([]);
    expect(syntax({ if: "record.Status ==" })).toEqual([
      { path: "/if", problem: "Unexpected token." },
    ]);
    expect(syntax({ if: "1 2" })).toEqual([
      { path: "/if", problem: "Unexpected text at character 3." },
    ]);
  });
});

const key = { claimId: "atc_one", hash: "0123456789abcdef" };

function context(definition: Automation, overrides: Partial<RunContext> = {}): RunContext {
  return {
    automation: definition,
    claim: claim(),
    person: null,
    message: null,
    chat: null,
    nowMs: 0,
    key,
    ...overrides,
  };
}

const inputsOf = (
  record: RunRecord | null = task,
  bound: ReadonlyMap<string, Bound> = new Map(),
): StepInputs => ({ record, bound, unavailable: {} });

function entryAt(definition: Automation, ordinal: number): OrderedStep {
  const walk = (entries: readonly OrderedStep[]): OrderedStep | undefined => {
    for (const entry of entries) {
      if (entry.ordinal === ordinal) return entry;
      const inner = "then" in entry ? walk([...entry.then, ...entry.otherwise]) : undefined;
      if (inner) return inner;
    }
    return undefined;
  };
  const found = walk(orderSteps(definition.do));
  if (!found) throw new Error(`No step ${ordinal}.`);
  return found;
}

const ok = (...values: JsonValue[]): AutomationOutcome<JsonValue>[] =>
  values.map((value) => ({ ok: true, value }));

function planAt(
  ctx: RunContext,
  ordinal: number,
  inputs: StepInputs,
  results: readonly AutomationOutcome<JsonValue>[],
  extra: { codeRecords?: ReadonlyMap<string, RunRecord> } = {},
) {
  const entry = entryAt(ctx.automation, ordinal);
  const request = stepRequest(ctx, entry, inputs);
  const answers = answersOf(request, results);
  if ("error" in answers) return answers;
  const codeChanges = codeChangesOf(request, results, ctx.claim.collectionPath);
  if ("problem" in codeChanges) return codeChanges;
  return planStep(ctx, entry, inputs, answers, {
    chat: ctx.chat,
    codeChanges,
    codeRecords: extra.codeRecords ?? new Map(),
  });
}

describe("who a change came through", () => {
  it("names who the relay accepted a live change from as trigger.author, and never as the person", () => {
    const definition = automation(
      [
        "id: stamp",
        "name: Stamp",
        "when: {field-changed: Status}",
        "do: [{set: {Note: '=trigger.author.kind'}}]",
      ].join("\n"),
    );
    const scope = (change: Partial<RecordChange>) =>
      stepRequest(context(definition, { claim: claim(change) }), entryAt(definition, 0), inputsOf())
        .scope;
    const link = {
      kind: "link" as const,
      grantId: "grant-link",
      grantGeneration: 2,
      principalId: "holder-1",
    };
    expect(scope({ sharedAuthor: link }).trigger).toMatchObject({
      kind: "field-changed",
      author: link,
    });
    expect(scope({ sharedAuthor: link }).person).toBeNull();
    const named = {
      kind: "named" as const,
      userId: "user-ana",
      grantId: "grant-ana",
      grantGeneration: 1,
    };
    expect(scope({ sharedAuthor: named }).trigger).toMatchObject({ author: named });
    expect(scope({ sharedAuthor: named }).person).toBeNull();
    expect(scope({}).trigger).toMatchObject({ author: null });
  });
});

describe("steps", () => {
  it("evaluates one step's formulas against the record as the step read it, reading now as the time of the change", () => {
    const definition = automation(
      "id: stamp\nname: Stamp\nwhen: {field-changed: Status}\ndo:\n  - set: {Finished on: '=today()', Note: literal}",
    );
    const ctx = context(definition, { nowMs: Date.UTC(2026, 8, 25, 1, 30) });
    const request = stepRequest(ctx, entryAt(definition, 0), inputsOf());
    expect(formulasOf(request)).toEqual([{ kind: "expression", source: "today()" }]);
    expect(request.scope).toMatchObject({
      record: { Status: "Done", Count: 2, id: "rec_task" },
      previous: { Status: "Doing" },
      trigger: {
        kind: "field-changed",
        change: "changed",
        fields: ["Status"],
        record: { id: "rec_task" },
      },
      now: localIsoTime(Date.UTC(2026, 8, 25, 1, 30)),
    });
    expect(planAt(ctx, 0, inputsOf(), ok("2026-09-25"))).toEqual({
      step: {
        ordinal: 0,
        effects: [
          {
            kind: "set",
            target: { recordId: "rec_task", collectionPath: "Tasks", path: "Tasks/one.md" },
            fields: [
              { field: "Finished on", before: null, after: "2026-09-25" },
              { field: "Note", before: null, after: "literal" },
            ],
          },
        ],
      },
    });
  });

  it("decides an If's branch as its result, with no effects", () => {
    const definition = automation(
      "id: route\nname: Route\nwhen: record-added\ndo:\n  - if: record.Count > 5\n    do: [{set: {Size: big}}]\n    otherwise: [{set: {Size: small}}]",
    );
    const ctx = context(definition);
    expect(formulasOf(stepRequest(ctx, entryAt(definition, 0), inputsOf()))).toEqual([
      { kind: "expression", source: "record.Count > 5" },
    ]);
    expect(planAt(ctx, 0, inputsOf(), ok(false))).toEqual({
      step: { ordinal: 0, effects: [], output: { kind: "if", branch: false } },
    });
  });

  it("fails a step with the formula's own words, and marks a timeout", () => {
    const definition = automation(
      "id: a\nname: A\nwhen: record-added\ndo: [{set: {X: '=loop()'}}]",
    );
    expect(
      planAt(context(definition), 0, inputsOf(), [
        { ok: false, error: { code: "timeout", message: "It ran too long." } },
      ]),
    ).toEqual({ error: 'The formula for "X" in step 1 failed. It ran too long.', timedOut: true });
  });
});

describe("what a step can read", () => {
  const definition = automation(
    [
      "id: a",
      "name: A",
      "when: record-added",
      "do:",
      "  - set: {Note: '=later.length'}",
      "  - if: record.Count > 5",
      "    do: [{find: 'true', as: big}]",
      "  - set: {Note: '=big.length'}",
      "  - find: 'true'",
      "    as: later",
      "  - run: 'return {}'",
    ].join("\n"),
  );
  const bindings = bindingsIn(definition);

  it("says why a step cannot read a result a later step makes, or one a branch the run did not take makes", () => {
    expect(unavailableTo(0, bindings, new Set(), "all")).toEqual({
      big: "big is step 3's result, and step 3 comes after step 1.",
      later: "later is step 5's result, and step 5 comes after step 1.",
    });
    expect(unavailableTo(3, bindings, new Set(["later"]), new Set(["later"]))).toEqual({
      big: "big is step 3's result, and step 3 did not run.",
    });
    // The evaluator stops a formula that reads one with that text.
    const inputs = { ...inputsOf(), unavailable: unavailableTo(0, bindings, new Set(), "all") };
    expect(
      stepRequest(context(definition), entryAt(definition, 0), inputs).scope.unavailable,
    ).toEqual(inputs.unavailable);
  });
});

describe("messages", () => {
  const tell = automation(
    "id: t\nname: T\nwhen: record-added\ndo: [{post: 'Hi {record.Status}', group: Trip}]",
  );

  it("refuses to post in a Group this computer may only read", () => {
    const readOnly = chatDirectoryOf(
      [
        {
          id: "trip",
          name: "Trip",
          slug: "trip",
          kind: "channel",
          type: "both",
          wireId: "trip",
          readOnly: true,
        },
      ],
      { kind: "owner", ownerUserId: null, grants: [] },
    );
    const ctx = context(tell, { chat: readOnly, key: { claimId: "atc_1", hash: "h" } });
    expect(planAt(ctx, 0, inputsOf(), ok("Hi Done"))).toEqual({
      problem: "This computer can only read this Group, so an automation cannot post in it.",
    });
  });
});

describe("code steps", () => {
  it("runs code alone in its step, and gives later steps the value it returned", async () => {
    const definition = automation(
      "id: total\nname: Total\nwhen: record-added\ndo:\n  - run: 'return { output: ctx.record.Count * 10 }'\n    as: total",
    );
    const ctx = context(definition);
    const request = stepRequest(ctx, entryAt(definition, 0), inputsOf());
    expect(request.slots.map((slot) => slot.kind)).toEqual(["code"]);
    const shared = createAutomationFormulaEvaluator();
    try {
      // The run's one budget carries earlier steps' time and adds this step's,
      // which a short step on a coarse clock may measure as 0 ms.
      const spent = { prepareMs: 0, runMs: 5 };
      const results = await evaluateRequest(
        shared.forWorkspace("trip"),
        "collection:Tasks#total",
        request,
        spent,
      );
      expect(results).toEqual(ok({ output: 20 }));
      expect(spent.runMs).toBeGreaterThanOrEqual(5);
      expect(planAt(ctx, 0, inputsOf(), results as AutomationOutcome<JsonValue>[])).toEqual({
        step: { ordinal: 0, effects: [], output: { kind: "code", value: 20 } },
      });
    } finally {
      await shared.close();
    }
  });

  it("fails a step whose code changes a record it cannot find, sets fields with no record, or breaks the contract", () => {
    const definition = automation(
      "id: c\nname: C\nwhen: record-added\ndo: [{set: {Seen: true}}, {run: 'return {}'}]",
    );
    const plan = (answer: JsonValue) => planAt(context(definition), 1, inputsOf(), ok(answer));
    expect(
      plan({
        records: [{ action: "change", collection: "Tasks", id: "rec_gone", fields: { Count: 1 } }],
      }),
    ).toEqual({ problem: "The code in step 2 changes record rec_gone, which is not in Tasks." });
    const scheduled = automation(
      "id: c\nname: C\nwhen: {schedule: day, timezone: UTC}\ndo: [{run: 'return {}'}]",
    );
    expect(planAt(context(scheduled), 0, inputsOf(null), ok({ set: { Count: 1 } }))).toEqual({
      problem:
        'The code in step 1 returned "set", but a schedule starts this automation, so it has no record to set fields on. Change records by id in "records" instead.',
    });
    expect(plan({ set: { id: "rec_new" } })).toEqual({
      problem: "The code in step 2 sets id. A record's id cannot change.",
    });
    const many = Array.from({ length: MAX_CODE_RECORD_CHANGES + 1 }, () => ({
      action: "add",
      collection: "Log",
      fields: {},
    }));
    expect(plan({ records: many })).toEqual({
      problem: expect.stringMatching(/^The code in step 2 changes more than 50 records/),
    });
  });
});
