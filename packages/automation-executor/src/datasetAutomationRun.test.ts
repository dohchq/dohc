import { afterAll, describe, expect, it } from "vitest";
import { type JsonValue } from "@dohc/app-backend-runtime";
import type {
  DatasetAutomationClaim,
  DatasetChangeClaimFact,
} from "@dohc/app-backend-runtime/dataset-automation-claims";
import type { DatasetInvocationResult } from "@dohc/app-backend-runtime/supervisor";
import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import type { AutomationScope } from "@dohc/app-backend-runtime/automation";
import { createTestScratch, testStoreFolder } from "./testScratch";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import {
  chatDirectoryOf,
  type AutomationChatMessage,
  type AutomationNotice,
  type ChatDirectoryChannel,
} from "./automationChat";
import { definitionHash } from "./automationPlan";
import { datasetFieldKey, type ReachRoster, type RosterGrant } from "./automationReach";
import { datasetRunClaim } from "./datasetAutomationPlan";
import { createAutomationFormulaEvaluator } from "./automationEvaluatorHost";
import { createAutomationRunStore } from "./automationRunStore";
import { RULES_CHANGED_ERROR } from "./collectionAutomationRun";
import { datasetEffectKey } from "./datasetAutomationPlan";
import {
  type DatasetAutomationRunDependencies,
  type DatasetAutomationRunInput,
  runDatasetAutomation,
  type DatasetAutomationContext,
  type DatasetInvocation,
  type DatasetRunClaim,
  type DatasetRunHost,
} from "./datasetAutomationRun";

// A run checks reach again before each record effect, against the roster
// last read. Unless a test changes it, that is the roster the run began with.
function runWithRoster(
  dependencies: Omit<DatasetAutomationRunDependencies, "cachedRoster" | "targets"> &
    Partial<Pick<DatasetAutomationRunDependencies, "cachedRoster" | "targets">>,
  input: DatasetAutomationRunInput,
) {
  return runDatasetAutomation(
    {
      cachedRoster: async () => input.roster,
      collectionPathOf: () => input.collection.path,
      targets: {
        validate: async (target) => target,
        resolve: async () =>
          (await dependencies.withHost((host) => ({
            kind: "dataset" as const,
            collection: input.collection,
            approved: host.revision(definition.datasetId),
            generated: host.generated(definition.datasetId),
            grants: host.dataGrants(definition.datasetId),
          }))) ?? { kind: "problem", code: "host-unavailable", problem: "Unavailable" },
      },
      ...dependencies,
    },
    input,
  );
}

const noCode = async (): Promise<never> => {
  throw new Error("This automation has no code step.");
};

const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const TABLE = id(2),
  STATUS = id(4),
  LIST = id(10),
  EDIT = id(11);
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
      ],
    },
  ],
  operations: [
    {
      operationId: LIST,
      name: "invoices.list",
      label: "View",
      tableId: TABLE,
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [STATUS],
    },
    {
      operationId: EDIT,
      name: "invoices.edit",
      label: "Edit",
      tableId: TABLE,
      kind: "edit",
      access: "owner",
      readOnly: false,
      fieldIds: [STATUS],
      reversible: true,
    },
  ],
};
const revision = {
  datasetId: definition.datasetId,
  revision: 3,
  revisionSha256: "r".repeat(64),
  definitionSha256: "",
  schemaSha256: "",
  operationsSha256: "",
  definition,
} satisfies DatasetRevision;
const parsed = parseAutomationsFile(`version: 1
automations:
  - id: close
    name: Close
    when: record-added
    do:
      - set:
          Status: Closed
        operation: invoices.edit
`);
if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid") throw new Error("fixture");
const automation = parsed.entries[0].automation;
const added: DatasetChangeClaimFact = {
  kind: "added",
  datasetId: definition.datasetId,
  tableId: TABLE,
  recordId: "a",
  version: 1,
  fields: [{ fieldId: STATUS, previous: null, next: "Open" }],
};
const claim: DatasetAutomationClaim = {
  claimId: "claim-1",
  workspaceId: "workspace",
  datasetId: definition.datasetId,
  automationId: `collection:${definition.datasetId}#close`,
  hostEpoch: "epoch",
  revision: 7,
  fact: added,
  actor: { kind: "owner" },
  depth: 0,
  state: "running",
  attempts: 1,
  run: 1,
  error: null,
  createdAtMs: 1_000,
  updatedAtMs: 1_000,
};
const fromLedger = (claimed: DatasetAutomationClaim): DatasetRunClaim => ({
  source: "dataset",
  claim: claimed,
});
const sendsNothing = {
  makeDurable: async () => {},
  chat: {
    hasMessage: async () => false,
    directory: async () => {
      throw new Error("This automation sends no messages.");
    },
    write: async () => {
      throw new Error("This automation sends no messages.");
    },
  },
  postNotice: async () => {
    throw new Error("This automation notifies nobody.");
  },
  recipientVerdicts: async () => {
    throw new Error("This automation names nobody by formula.");
  },
  readMessageBody: async () => {
    throw new Error("No Group message starts this automation.");
  },
  readCode: async () => {
    throw new Error("This automation runs no code file.");
  },
};

function host(script: {
  resolves: () => boolean;
  edit: (input: DatasetInvocation) => Promise<JsonValue>;
}) {
  const sent: DatasetInvocation[] = [];
  const surface: DatasetRunHost = {
    context: (input) => Object.freeze({ ...input }) satisfies DatasetAutomationContext,
    revision: () => revision,
    generated: () => true,
    dataGrants: () => ({ workspaceId: "workspace", grants: [] }),
    resolves: script.resolves,
    invoke: async (_context, input) => {
      sent.push(input);
      if (input.operationId === LIST)
        return {
          result: {
            rows: [{ id: "a", version: 1, values: { [STATUS]: "Open" } }],
            nextCursor: null,
          },
          revision: 7,
          replayed: false,
        };
      return { result: await script.edit(input), revision: 8, replayed: false };
    },
  };
  return { surface, sent };
}

function automationFrom(text: string) {
  const read = parseAutomationsFile(`version: 1\nautomations:\n${text}`);
  if (read.status !== "read" || read.entries[0]?.status !== "valid")
    throw new Error(JSON.stringify(read));
  return read.entries[0].automation;
}

const TEAM: ChatDirectoryChannel = {
  id: "team",
  name: "Team",
  slug: "team",
  kind: "channel",
  type: "posts",
  wireId: "team-wire",
};

function chatSpy(
  script: {
    write?: (message: AutomationChatMessage) => void;
    notice?: (notice: AutomationNotice) => void;
  } = {},
) {
  const messages: AutomationChatMessage[] = [];
  const notices: AutomationNotice[] = [];
  const dependencies = {
    makeDurable: async () => {},
    chat: {
      hasMessage: async () => false,
      directory: async (roster: Exclude<ReachRoster, { kind: "unknown" }>) =>
        chatDirectoryOf([TEAM], roster),
      write: async (_signal: AbortSignal, message: AutomationChatMessage) => {
        messages.push(message);
        script.write?.(message);
      },
    },
    postNotice: async (notice: AutomationNotice) => {
      notices.push(notice);
      script.notice?.(notice);
    },
    recipientVerdicts: async (input: { recipients: readonly unknown[] }) =>
      input.recipients.map(() => "allowed" as const),
    readMessageBody: async () => {
      throw new Error("No Group message starts this automation.");
    },
    readCode: async () => {
      throw new Error("This automation runs no code file.");
    },
  };
  return { messages, notices, dependencies };
}

describe("a dataset automation run", () => {
  it("resends a stopped effect under the same key with the same content, and fails once the saved rules no longer resolve", async () => {
    const store = createAutomationRunStore(
      testStoreFolder(await createTestScratch("dohc-dataset-run-")),
    );
    const input = (stopped: AbortSignal) => ({
      held: fromLedger(claim),
      automation,
      collection: { path: "Budget", name: "Budget" },
      roster: { kind: "owner" as const, ownerUserId: null, grants: [] },
      signal: new AbortController().signal,
      stopped,
    });
    const dependencies = (surface: DatasetRunHost) => ({
      withHost: async <T>(work: (value: DatasetRunHost) => T | Promise<T>) => await work(surface),
      evaluator: { runCode: noCode, evaluate: async () => "busy" as const },
      store,
      nowMs: () => 2_000,
      personName: (userId: string) => userId,
      ...sendsNothing,
    });

    // The first attempt stops while its edit is in flight: the plan is saved, the effect is not.
    const stop = new AbortController();
    const first = host({
      resolves: () => true,
      edit: async () => {
        stop.abort();
        throw new Error("The host closed.");
      },
    });
    expect(await runWithRoster(dependencies(first.surface), input(stop.signal))).toEqual({
      kind: "wait",
      reason: "stopped",
    });
    const edit = first.sent.find((sent) => sent.operationId === EDIT)!;
    expect(edit).toMatchObject({
      datasetId: definition.datasetId,
      revision: 3,
      revisionSha256: revision.revisionSha256,
      input: { id: "a", expectedVersion: 1, values: { [STATUS]: "Closed" } },
      idempotencyKey: datasetEffectKey("claim-1", `${definitionHash(automation)}-1`, 0, 0, "a", 0),
    });

    const second = host({
      resolves: () => true,
      edit: async () => ({ id: "a", version: 2, priorValues: { [STATUS]: "Open" } }),
    });
    const resumed = new AbortController();
    const resumedRun = runWithRoster(dependencies(second.surface), input(resumed.signal));
    expect(await resumedRun).toEqual({ kind: "done" });
    expect(second.sent).toEqual([{ ...edit, signal: expect.any(AbortSignal) }]);

    const third = host({
      resolves: () => false,
      edit: async () => {
        throw new Error("unreachable");
      },
    });
    const later = { ...claim, claimId: "claim-2" };
    const stopAgain = new AbortController();
    const again = host({
      resolves: () => true,
      edit: async () => {
        stopAgain.abort();
        throw new Error("The host closed.");
      },
    });
    expect(
      await runWithRoster(dependencies(again.surface), {
        ...input(stopAgain.signal),
        held: fromLedger(later),
      }),
    ).toEqual({ kind: "wait", reason: "stopped" });
    expect(
      await runWithRoster(dependencies(third.surface), {
        ...input(new AbortController().signal),
        held: fromLedger(later),
      }),
    ).toEqual({ kind: "failed", error: RULES_CHANGED_ERROR, timedOut: false });
    expect(third.sent).toEqual([]);
  });
});

describe("the rules a dataset run uses", () => {
  it("exposes trigger facts only through their dataset and table field keys", () => {
    const table = definition.tables[0]!;
    const fields = (datasetId: string, tableId: string) =>
      datasetRunClaim(
        claim,
        "Budget",
        table,
        new Set([datasetFieldKey(datasetId, tableId, STATUS)]),
      ).change.fields;
    expect(fields(definition.datasetId, TABLE)).toEqual([
      { field: "Status", previous: null, next: { value: "Open" } },
    ]);
    expect(fields("other-dataset", TABLE)).toEqual([]);
    expect(fields(definition.datasetId, "other-table")).toEqual([]);
  });
});

describe("reach in a dataset run", () => {
  const SECRET = id(40);
  // The read shows Status only; Secret is in no read, but an added record's claim carries it.
  const wide: DatasetDefinition = {
    ...definition,
    tables: [
      {
        ...definition.tables[0]!,
        fields: [
          ...definition.tables[0]!.fields,
          {
            fieldId: SECRET,
            name: "Secret",
            sqlColumn: "secret",
            type: "text",
            required: false,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      { ...definition.operations[0]!, access: "helper" },
      { ...definition.operations[1]!, access: "helper" },
    ],
  };
  const parsedStamp = parseAutomationsFile(`version: 1
automations:
  - id: close
    name: Close
    when: record-added
    do:
      - set:
          Status: '=trigger.fields.join(",")'
        operation: invoices.edit
`);
  if (parsedStamp.status !== "read" || parsedStamp.entries[0]?.status !== "valid")
    throw new Error("fixture");
  const stamp = parsedStamp.entries[0].automation;
  const ana = {
    grantId: "g-ana",
    recipientUserId: "u-ana",
    recipientEmail: "ana@dohc.test",
    files: { paths: ["Budget"], versionId: null, access: "edit" as const },
    chat: null,
  };
  const anaKey = datasetPrincipalKey("workspace", "g-ana", "u-ana");

  async function run(editors: (typeof ana)[], operationIds: string[]) {
    const scopes: unknown[] = [];
    const surface: DatasetRunHost = {
      context: (input) => Object.freeze({ ...input }),
      revision: () => ({ ...revision, definition: wide }),
      generated: () => true,
      dataGrants: () => ({
        workspaceId: "workspace",
        grants: [{ principalKey: anaKey, operationIds }],
      }),
      resolves: () => true,
      invoke: async (_context, input): Promise<DatasetInvocationResult> => {
        if (input.operationId === LIST)
          return {
            result: {
              rows: [{ id: "a", version: 1, values: { [STATUS]: "Open" } }],
              nextCursor: null,
            },
            revision: 7,
            replayed: false,
          };
        return {
          result: { id: "a", version: 2, priorValues: { [STATUS]: "Open" } },
          revision: 8,
          replayed: false,
        };
      },
    };
    const outcome = await runWithRoster(
      {
        withHost: async (work) => await work(surface),
        evaluator: {
          runCode: noCode,
          evaluate: async (_id, scope) => {
            scopes.push(scope);
            return [{ ok: true, value: "x" }];
          },
        },
        store: createAutomationRunStore(
          testStoreFolder(await createTestScratch("dohc-dataset-reach-")),
        ),
        nowMs: () => 1,
        personName: (userId: string) => userId,
        ...sendsNothing,
      },
      {
        held: fromLedger({
          ...claim,
          fact: {
            ...added,
            fields: [
              { fieldId: STATUS, previous: null, next: "Open" },
              { fieldId: SECRET, previous: null, next: "s3cret" },
            ],
          },
        }),
        automation: stamp,
        collection: { path: "Budget", name: "Budget" },
        roster: { kind: "owner", ownerUserId: "u-owner", grants: editors },
        signal: new AbortController().signal,
        stopped: new AbortController().signal,
      },
    );
    return { outcome, scopes };
  }

  it("stops a run that uses an operation another editor holds no grant for", async () => {
    expect((await run([ana], [LIST])).outcome).toEqual({
      kind: "failed",
      error: "ana@dohc.test has no grant to use Edit in Budget.",
      timedOut: false,
    });
  });

  it("shows formulas only the fields every other editor can read through a granted read", async () => {
    const shared = await run([ana], [LIST, EDIT]);
    expect(shared.outcome).toEqual({ kind: "done" });
    expect(shared.scopes).toEqual([
      expect.objectContaining({ trigger: expect.objectContaining({ fields: ["Status"] }) }),
    ]);
    // Only the owner edits these automations: every field the claim carries.
    const own = await run([], []);
    expect(own.scopes).toEqual([
      expect.objectContaining({
        trigger: expect.objectContaining({ fields: ["Status", "Secret"] }),
      }),
    ]);
  });
});

describe("chat steps in a dataset run", () => {
  const BUDGET = { path: "Budget", name: "Budget" };
  // Ana can view Budget, so she can get notices and is no editor.
  const ANA: RosterGrant[] = [
    {
      grantId: "g-view",
      recipientUserId: "user-ana",
      recipientEmail: "ana@dohc.test",
      files: { paths: ["Budget"], versionId: null, access: "view" },
      chat: null,
    },
  ];
  const BOB: RosterGrant = {
    grantId: "g-bob",
    recipientUserId: "user-bob",
    recipientEmail: "bob@dohc.test",
    files: { paths: ["Budget"], versionId: null, access: "edit" },
    chat: null,
  };
  const owner = (grants: RosterGrant[]) => ({
    kind: "owner" as const,
    ownerUserId: "user-owner",
    grants,
  });
  const tell = automationFrom(`  - id: tell
    name: Tell the team
    when: record-added
    do:
      - set:
          Status: Closed
        operation: invoices.edit
      - post: 'Closed {record.Status}'
        group: Team
      - if: record.Status == "Open"
        do:
          - notify: 'Invoice {record.id} is closed'
            to: [user-ana]
`);
  const told = { ...claim, automationId: "collection:Budget#tell" };
  const evaluator = {
    runCode: noCode,
    evaluate: async (_id: string, _scope: AutomationScope, formulas: readonly { kind: string }[]) =>
      formulas.map((formula) => ({
        ok: true as const,
        value: formula.kind === "text" ? "Closed" : true,
      })),
  };

  it("stops before it reads anything when an editor cannot post in the Group", async () => {
    const script = host({
      resolves: () => true,
      edit: async () => {
        throw new Error("A stopped run writes nothing.");
      },
    });
    const spy = chatSpy();
    const store = createAutomationRunStore(
      testStoreFolder(await createTestScratch("dohc-dataset-chat-")),
    );
    expect(
      await runWithRoster(
        {
          withHost: async (work) => await work(script.surface),
          evaluator,
          store,
          nowMs: () => 1,
          personName: (userId) => userId,
          ...spy.dependencies,
        },
        {
          held: fromLedger(told),
          automation: tell,
          collection: BUDGET,
          roster: owner([...ANA, BOB]),
          signal: new AbortController().signal,
          stopped: new AbortController().signal,
        },
      ),
    ).toEqual({ kind: "failed", error: "bob@dohc.test cannot post in Team.", timedOut: false });
    expect(script.sent).toEqual([]);
    expect(spy.messages).toEqual([]);
    expect(spy.notices).toEqual([]);
  });
});

describe("a dataset action a run invokes", () => {
  const MARK_PAID = id(12);
  const withAction: DatasetDefinition = {
    ...definition,
    tables: [
      {
        ...definition.tables[0]!,
        primaryKey: "number",
        fields: [
          {
            fieldId: id(3),
            name: "Number",
            sqlColumn: "number",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: STATUS,
            name: "Status",
            sqlColumn: "status",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      ...definition.operations,
      {
        operationId: MARK_PAID,
        name: "invoices.markPaid",
        label: "Mark paid",
        tableId: TABLE,
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [STATUS],
      },
    ],
  };
  const actionRevision = { ...revision, definition: withAction } satisfies DatasetRevision;
  const markPaid = automationFrom(`  - id: mark
    name: Mark
    when: record-added
    do:
      - invoke: invoices.markPaid
        input:
          id: '=record.id'
          note: Paid by an automation
`);
  const numbered: DatasetAutomationClaim = {
    ...claim,
    automationId: "collection:Budget#mark",
    fact: { ...added, recordId: 12 },
  };
  // Operations someone wrote: the run reads nothing, and formulas see the record's id alone.
  function actionHost(invoke: (input: DatasetInvocation) => Promise<DatasetInvocationResult>) {
    const sent: DatasetInvocation[] = [];
    const surface: DatasetRunHost = {
      context: (input) => Object.freeze({ ...input }) satisfies DatasetAutomationContext,
      revision: () => actionRevision,
      generated: () => false,
      dataGrants: () => ({ workspaceId: "workspace", grants: [] }),
      resolves: () => true,
      invoke: async (_context, input) => {
        sent.push(input);
        return await invoke(input);
      },
    };
    return { surface, sent };
  }
  const scopes: AutomationScope[] = [];
  const evaluator = {
    runCode: noCode,
    evaluate: async (
      _automationId: string,
      scope: AutomationScope,
      formulas: readonly unknown[],
    ) => {
      scopes.push(scope);
      return formulas.map(() => ({
        ok: true as const,
        value: (scope.record?.id ?? null) as JsonValue,
      }));
    },
  };

  it("stops a planned action only you can use once someone else can edit the automation, before it commits", async () => {
    const store = createAutomationRunStore(
      testStoreFolder(await createTestScratch("dohc-dataset-action-")),
    );
    const alone = { kind: "owner" as const, ownerUserId: "u-owner", grants: [] };
    const ana = {
      grantId: "g-ana",
      recipientUserId: "u-ana",
      recipientEmail: "ana@dohc.test",
      files: { paths: ["Budget"], versionId: null, access: "edit" as const },
      chat: null,
    };
    let roster: ReachRoster = alone;
    // The owner shares Budget with Ana while the run evaluates its formulas, after reach passed for the plan.
    const sharing = {
      runCode: noCode,
      evaluate: async (
        automationId: string,
        scope: AutomationScope,
        formulas: readonly unknown[],
      ) => {
        roster = { ...alone, grants: [ana] };
        return await evaluator.evaluate(automationId, scope, formulas);
      },
    };
    const host = actionHost(async () => {
      throw new Error("The action must not run.");
    });
    expect(
      await runWithRoster(
        {
          withHost: async (work) => await work(host.surface),
          evaluator: sharing,
          store,
          nowMs: () => 2_000,
          personName: (userId: string) => userId,
          ...sendsNothing,
          cachedRoster: async () => roster,
        },
        {
          held: fromLedger(numbered),
          automation: markPaid,
          collection: { path: "Budget", name: "Budget" },
          roster: alone,
          signal: new AbortController().signal,
          stopped: new AbortController().signal,
        },
      ),
    ).toEqual({
      kind: "failed",
      error:
        "Only you can use Mark paid in Budget, and ana@dohc.test can also edit these automations.",
      timedOut: false,
    });
    expect(host.sent).toEqual([]);
  });

  describe("with a code step", () => {
    const shared = createAutomationFormulaEvaluator();
    afterAll(() => shared.close());
    const coded = (code: string) =>
      automationFrom(`  - id: mark
    name: Mark
    when: record-added
    do:
      - run: "${code}"
        as: note
      - invoke: invoices.markPaid
        input:
          id: '=record.id'
          note: '=note'
`);
    const run = async (automation: ReturnType<typeof coded>, host: ReturnType<typeof actionHost>) =>
      await runWithRoster(
        {
          withHost: async (work) => await work(host.surface),
          evaluator: shared.forWorkspace("workspace"),
          store: createAutomationRunStore(
            testStoreFolder(await createTestScratch("dohc-dataset-action-")),
          ),
          nowMs: () => 2_000,
          personName: (userId: string) => userId,
          ...sendsNothing,
          recipientVerdicts: async () => [],
        },
        {
          held: fromLedger(numbered),
          automation,
          collection: { path: "Budget", name: "Budget" },
          roster: { kind: "owner", ownerUserId: null, grants: [] },
          signal: new AbortController().signal,
          stopped: new AbortController().signal,
        },
      );

    it("stops code that reads a field the run could not read, before anything runs", async () => {
      const host = actionHost(async () => {
        throw new Error("The action must not run.");
      });
      expect(await run(coded("return { output: ctx.record.Status };"), host)).toMatchObject({
        kind: "failed",
        error: expect.stringMatching(
          /^The code in step 1 failed\. .*The code can read only this record's id, not Status\./,
        ),
      });
      expect(host.sent).toEqual([]);
    });

    it("refuses code that changes records, before anything runs, since only an action can change them", async () => {
      const host = actionHost(async () => {
        throw new Error("The action must not run.");
      });
      expect(await run(coded("return { set: { Status: 'Paid' } };"), host)).toEqual({
        kind: "failed",
        timedOut: false,
        error:
          "The code in step 1 changes records in Budget. Its operations were written or changed outside dohc, so only an action can change its records. Run one with an invoke step.",
      });
      expect(host.sent).toEqual([]);
    });
  });
});
