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
  codeChangesOf,
  evaluateRequest,
  findQueryOf,
  filterValues,
  fieldsNamedBy,
  shapeProblem,
  localIsoTime,
  MAX_CODE_RECORD_CHANGES,
  orderSteps,
  planStep,
  stepRequest,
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

describe("find conditions", () => {
  it("uses the trigger identity, including a numeric dataset key, without requiring an id field", () => {
    const query = findQueryOf("record.Project == trigger.record.id");
    if (!("match" in query) || query.match !== "field") throw new Error("Expected a field filter");
    expect(filterValues([query.value], task, new Map())).toEqual(["rec_task"]);
    expect(filterValues([query.value], { ...task, key: 0 }, new Map())).toEqual([0]);
    const find = automation(`id: related
name: Related
when: record-added
do:
  - find: record.Project == trigger.record.id
    as: related`);
    expect(fieldsNamedBy(find, "Tasks")).toEqual([{ collection: "Tasks", field: "Project" }]);
    expect(
      shapeProblem({ ...find, when: { kind: "record-removed", table: null } }, () => [query.value]),
    ).toContain("a Find cannot compare");
  });
  it("checks trigger references in scheduled text webhook templates", () => {
    const scheduled = automation(`id: daily
name: Daily
when:
  schedule: day
  timezone: UTC
do:
  - http:
      secret: ALERTS
    body: 'Task {trigger.record.Title}'`);
    expect(shapeProblem(scheduled, () => [])).toContain("a webhook step cannot use trigger.record");
  });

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
