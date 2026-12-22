import { describe, expect, it } from "vitest";
import type { DatasetAutomationClaim } from "@dohc/app-backend-runtime/dataset-automation-claims";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import { chatDirectoryOf, type AutomationNotice } from "./automationChat";
import { automationInventory } from "./automationInventory";
import {
  checkAutomationReach,
  type ReachNoticeList,
  type ReachRoster,
  type RosterGrant,
} from "./automationReach";
import { createAutomationRunStore } from "./automationRunStore";
import type { AutomationTarget } from "./automationTargets";
import { runDatasetAutomation, type DatasetRunHost } from "./datasetAutomationRun";
import { createTestScratch, testStoreFolder } from "./testScratch";

// Ben has the canvas Stock is in. Its share includes Stock through operations,
// never through its folder (ADR 0023), so a notice reaches Ben only when those
// operations read everything it can say.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const stock = { path: `${CANVAS}/Stock`, name: "Stock" };
const [DATASET, ITEMS, ITEM, COST, LOG, LINE] = [id(1), id(2), id(4), id(5), id(6), id(8)];
const [READ, READ_ITEM, EDIT, READ_OWN, READ_LOG, READ_OWNER] = [
  id(10),
  id(11),
  id(12),
  id(13),
  id(14),
  id(15),
];
const text = (n: string, name: string, sqlColumn: string, unique = false) => ({
  fieldId: n,
  name,
  sqlColumn,
  type: "text" as const,
  required: true,
  unique,
});
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: DATASET,
  name: "Stock",
  schemaPath: `${stock.path}/schema.sql`,
  operationsPath: `${stock.path}/operations.js`,
  tables: [
    {
      tableId: ITEMS,
      name: "Items",
      sqlName: "items",
      primaryKey: "id",
      fields: [
        text(id(3), "ID", "id", true),
        text(ITEM, "Item", "item"),
        text(COST, "Cost", "cost"),
      ],
    },
    {
      tableId: LOG,
      name: "Log",
      sqlName: "log",
      primaryKey: "id",
      fields: [text(id(7), "ID", "id", true), text(LINE, "Line", "line")],
    },
  ],
  operations: [
    // No read lists the ID field: a generated read answers it all the same.
    ...(
      [
        [READ, "items.read", ITEMS, "helper", [ITEM, COST]],
        [READ_ITEM, "items.names", ITEMS, "helper", [ITEM]],
        [READ_LOG, "log.read", LOG, "link", [LINE]],
        [READ_OWNER, "items.all", ITEMS, "owner", [ITEM, COST]],
      ] as const
    ).map(([operationId, name, tableId, access, fieldIds]) => ({
      operationId,
      name,
      label: name,
      tableId,
      kind: "read" as const,
      access,
      readOnly: true,
      fieldIds: [...fieldIds],
    })),
    {
      operationId: READ_OWN,
      name: "items.mine",
      label: "Mine",
      tableId: ITEMS,
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [ITEM, COST],
      rowFilter: { fieldId: ITEM, equals: "caller.id" },
    },
    {
      operationId: EDIT,
      name: "items.edit",
      label: "Edit",
      tableId: ITEMS,
      kind: "edit",
      access: "helper",
      readOnly: false,
      fieldIds: [ITEM],
      reversible: true,
    },
  ],
};
const revision = {
  datasetId: DATASET,
  revision: 3,
  revisionSha256: "r".repeat(64),
  definitionSha256: "",
  schemaSha256: "",
  operationsSha256: "",
  definition,
} satisfies DatasetRevision;
const granted = (operationIds: string[], grantId = "g-canvas") => ({
  workspaceId: "workspace",
  grants: [{ principalKey: datasetPrincipalKey("workspace", grantId, "u-ben"), operationIds }],
});
const target = (
  operationIds: string[],
  more: Partial<Extract<AutomationTarget, { kind: "dataset" }>> = {},
): AutomationTarget => ({
  kind: "dataset",
  collection: stock,
  approved: revision,
  generated: true,
  grants: granted(operationIds),
  ...more,
});
const canvasShare = (files: Partial<NonNullable<RosterGrant["files"]>> = {}): RosterGrant => ({
  grantId: "g-canvas",
  recipientUserId: "u-ben",
  recipientEmail: "ben@dohc.test",
  files: { paths: [CANVAS], versionId: null, access: "view", ...files },
  chat: null,
});
const member = (rules: NonNullable<NonNullable<RosterGrant["files"]>["memberReach"]>["rules"]) =>
  canvasShare({ memberReach: { role: "member", level: "view", rules } });
type OwnerRoster = Extract<ReachRoster, { kind: "owner" }>;
const roster = (...grants: RosterGrant[]): OwnerRoster => ({
  kind: "owner",
  ownerUserId: "u-owner",
  canvasListFolders: [stock.path],
  grants,
});

function automationFrom(yaml: string) {
  const read = parseAutomationsFile(`version: 1\nautomations:\n${yaml}`);
  if (read.status !== "read" || read.entries[0]?.status !== "valid")
    throw new Error(JSON.stringify(read));
  return read.entries[0].automation;
}
const rule = (body: string) => automationFrom(`  - id: tell\n    name: Tell Ben\n${body}`);
const tells = (message: string, before = "") =>
  rule(`    when: { record-added: , table: Items }
${before}    do:
      - notify: ${JSON.stringify(message)}
        to: [u-ben]
`);
const TELL = tells("{record.Item} came in");

/** What the reach check says about Ben's notice, through the inventory a run uses. */
function verdict(
  automation: ReturnType<typeof automationFrom>,
  source: AutomationTarget,
  people: OwnerRoster = roster(canvasShare()),
  serverSends = true,
) {
  const { collection } = source;
  const inventory = automationInventory(
    automation,
    collection.path,
    (path) =>
      path === collection.path
        ? source
        : ({
            ...source,
            collection: { path, name: "Other" },
            approved: { ...revision, datasetId: id(99) },
          } as AutomationTarget),
    chatDirectoryOf([], people),
    serverSends,
  );
  const steps = inventory.reach.filter((step) => step.kind === "notify");
  expect(steps).toHaveLength(1);
  const [answer] = checkAutomationReach(people, {
    id: "a",
    collection,
    codeFiles: [],
    steps,
  });
  return answer!.allowed ? "sends" : answer!.reason;
}

describe("a notice to someone who has an included list through its operations", () => {
  it("sends when their operations read every field, and only where the server sends it", () => {
    expect(verdict(TELL, target([READ]))).toBe("sends");
    expect(verdict(TELL, target([READ]), undefined, false)).toBe(
      "ben@dohc.test cannot view Stock.",
    );
  });

  it("sends about a list kept in the Library, outside the canvas folder", () => {
    const kept = {
      collection: { path: "Library/Stock", name: "Stock" },
      approved: {
        ...revision,
        definition: {
          ...definition,
          schemaPath: "Library/Stock/schema.sql",
          operationsPath: "Library/Stock/operations.js",
        },
      },
    };
    const people = { ...roster(canvasShare()), canvasListFolders: [] };
    expect(verdict(TELL, target([READ], kept), people)).toBe("sends");
    expect(verdict(TELL, target([READ_ITEM], kept), people)).toBe(
      "ben@dohc.test cannot read Cost in Stock.",
    );
  });

  it.each([
    ["no operation", [], "ben@dohc.test cannot view Stock."],
    ["only a write", [EDIT], "ben@dohc.test cannot read every record of Items in Stock."],
    ["a read that hides a field", [READ_ITEM, EDIT], "ben@dohc.test cannot read Cost in Stock."],
    [
      "only their own records",
      [READ_OWN],
      "ben@dohc.test cannot read every record of Items in Stock.",
    ],
    [
      "their own records and a narrow read",
      [READ_OWN, READ_ITEM],
      "ben@dohc.test cannot read Cost in Stock.",
    ],
    ["the owner's read", [READ_OWNER], "ben@dohc.test cannot read every record of Items in Stock."],
    [
      "another table's read",
      [READ_LOG],
      "ben@dohc.test cannot read every record of Items in Stock.",
    ],
  ])("waits for someone holding %s", (_name, operationIds, reason) => {
    expect(verdict(TELL, target(operationIds))).toBe(reason);
  });

  it("needs a read of every table the run touches", () => {
    const both = rule(`    when: { record-added: , table: Items }
    do:
      - find: record.Line == "in"
        operation: log.read
        as: lines
      - notify: "{record.Item} and {lines.length}"
        to: [u-ben]
`);
    expect(verdict(both, target([READ]))).toBe(
      "ben@dohc.test cannot read every record of Log in Stock.",
    );
    expect(verdict(both, target([READ, READ_LOG]))).toBe("sends");
  });

  it("counts only the canvas share that holds the operations", () => {
    const waits = "ben@dohc.test cannot view Stock.";
    const with_ = (share: RosterGrant, grantId = "g-canvas") =>
      verdict(TELL, target([], { grants: granted([READ], grantId) }), roster(share));
    expect(with_(canvasShare())).toBe("sends");
    // Another grant of theirs, or a grant that is gone.
    expect(with_(canvasShare(), "g-other")).toBe(waits);
    // One opened from a share link holds no data grant (#6026), so nothing matches it.
    expect(with_({ ...canvasShare(), grantId: "g-from-link" })).toBe(waits);
    // A file share, a saved version and a hidden member folder are no included list.
    expect(with_(canvasShare({ paths: ["Notes"] }))).toBe(waits);
    expect(with_(canvasShare({ versionId: "v1" }))).toBe(waits);
    const hidden = member([[stock.path, null]]);
    expect(with_(hidden)).toBe(waits);
    expect(with_(member([]))).toBe("sends");
  });

  it("does not add up two shares that each read part", () => {
    const second = { ...canvasShare(), grantId: "g-second" };
    const grants = {
      workspaceId: "workspace",
      grants: [...granted([READ_ITEM]).grants, ...granted([READ_LOG], "g-second").grants],
    };
    expect(verdict(TELL, target([], { grants }), roster(canvasShare(), second))).toBe(
      "ben@dohc.test cannot read Cost in Stock.",
    );
  });

  it("waits when someone wrote the list's operations themselves", () => {
    expect(verdict(TELL, target([READ], { generated: false }))).toBe(
      "ben@dohc.test sees only records in Stock, and this automation uses operations someone wrote.",
    );
  });

  const beyond = (what: string) =>
    `ben@dohc.test sees only records in Stock, and this automation ${what}.`;
  it.each([
    [
      "a removed record",
      "    when: { record-removed: , table: Items }\n    do:\n      - notify: gone\n        to: [u-ben]\n",
      "starts when a record is removed",
    ],
    [
      "code",
      "    when: { record-added: , table: Items }\n    do:\n      - run: 'return 1'\n        as: made\n      - notify: '{made}'\n        to: [u-ben]\n",
      "runs code",
    ],
    [
      "only a schedule",
      "    when: { schedule: day, at: '09:00', timezone: UTC }\n    do:\n      - notify: morning\n        to: [u-ben]\n",
      "reads no records",
    ],
  ])("waits for an automation with %s", (_name, body, what) => {
    expect(verdict(rule(body), target([READ]))).toBe(beyond(what));
  });

  it.each([
    "{record.Item} came in",
    "{upper(trim(record.Item))} at {formatDate(now(), 'yyyy')}",
    "{trigger.record.Item}",
    "{record['Item']}",
    "{[record.Item, record.Cost].map((part) => part.trim()).join(', ')}",
    "{record.Item === 'Ink' ? `Ink ${record.Cost}` : 'other'}",
  ])("sends %s", (message) => {
    expect(verdict(tells(message), target([READ]))).toBe("sends");
  });

  it.each([
    "{person.name} added {record.Item}",
    "{trigger.person.name}",
    "{trigger['person'].name}",
    "{previous.Item}",
    "{message.body}",
    "{globalThis.x}",
    "{this.x}",
    "{somethingNew}",
    "{record[record.Item]}",
    "{record.constructor}",
    "{record['constructor']}",
    "{record.__proto__}",
    "{(({ constructor: c }) => c)(record)}",
    "{(({ [record.Item]: c }) => c)(record)}",
    "{(function () { return this; })()}",
    "{((x = person) => x)()}",
  ])("waits for %s", (message) => {
    expect(verdict(tells(message), target([READ]))).toBe(
      beyond("has a formula that can read more than records"),
    );
  });

  it("waits when only a condition reads who made the change", () => {
    const quiet = tells("Something came in", '    if: person.name == "Ana"\n');
    expect(verdict(quiet, target([READ]))).toBe(
      beyond("has a formula that can read more than records"),
    );
  });
});

describe("a run that notifies someone through an included list", () => {
  const claim: DatasetAutomationClaim = {
    claimId: "claim-1",
    workspaceId: "workspace",
    datasetId: DATASET,
    automationId: `collection:${DATASET}#tell`,
    hostEpoch: "epoch",
    revision: 7,
    fact: {
      kind: "added",
      datasetId: DATASET,
      tableId: ITEMS,
      recordId: "a",
      version: 1,
      fields: [
        { fieldId: ITEM, previous: null, next: "Ink" },
        { fieldId: COST, previous: null, next: "9" },
      ],
    },
    actor: { kind: "owner" },
    depth: 0,
    state: "running",
    attempts: 1,
    run: 1,
    error: null,
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
  };
  async function scene(automation = TELL) {
    const sent: Array<{ notice: AutomationNotice; list: ReachNoticeList | null }> = [];
    const live = {
      operationIds: [READ],
      people: roster(canvasShare()) as ReachRoster,
      // Who the run began with, when that is not who is there now.
      began: null as OwnerRoster | null,
      archived: false,
      // How often a run has read the grants, and the one read that finds none.
      reads: 0,
      missingAt: 0,
      onText: () => {},
      // What every formula answers.
      value: "Ink",
    };
    const host: DatasetRunHost = {
      context: (input) => Object.freeze({ ...input }),
      revision: () => revision,
      generated: () => true,
      resolves: () => true,
      active: () => !live.archived,
      dataGrants: () => {
        live.reads += 1;
        return granted(live.reads === live.missingAt ? [] : live.operationIds);
      },
      invoke: async () => {
        return {
          result: {
            rows: [{ id: "a", version: 1, values: { [ITEM]: "Ink", [COST]: "9" } }],
            nextCursor: null,
          },
          revision: 7,
          replayed: false,
        };
      },
    };
    const refuse = async (): Promise<never> => {
      throw new Error("This run does not do that.");
    };
    const store = createAutomationRunStore(
      testStoreFolder(await createTestScratch("dohc-notice-list-")),
    );
    let tries = 0;
    // Each call after the first is the owner's Try again.
    const run = (serverSends = true) => {
      tries += 1;
      return runDatasetAutomation(
        {
          serverSends,
          withHost: async (work) => await work(host),
          cachedRoster: async () => live.people,
          collectionPathOf: () => stock.path,
          targets: {
            validate: async (value) => value,
            resolve: async () => target(live.operationIds),
          },
          evaluator: {
            runCode: refuse,
            evaluate: async (_id, _scope, formulas) => {
              live.onText();
              return formulas.map(() => ({ ok: true as const, value: live.value }));
            },
          },
          store,
          nowMs: () => 1,
          personName: (userId) => userId,
          makeDurable: async () => {},
          chat: {
            hasMessage: async () => false,
            directory: async (people) => chatDirectoryOf([], people),
            write: refuse,
          },
          postNotice: async (notice, _signal, list) => {
            sent.push({ notice, list });
          },
          recipientVerdicts: async ({ recipients }) => recipients.map(() => "allowed" as const),
          readMessageBody: refuse,
          readCode: refuse,
        },
        {
          held: { source: "dataset", claim: { ...claim, run: tries } },
          automation,
          collection: stock,
          roster: live.began ?? (live.people as OwnerRoster),
          signal: new AbortController().signal,
          stopped: new AbortController().signal,
        },
      );
    };
    return { sent, live, run };
  }
  const waits = { kind: "failed", error: "ben@dohc.test cannot view Stock.", timedOut: false };

  it("sends it with what the sender must check again", async () => {
    const { sent, run } = await scene();
    expect(await run()).toEqual({ kind: "done" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.notice).toMatchObject({
      recipientUserId: "u-ben",
      body: "Ink",
      target: { path: stock.path, record: "a" },
    });
    expect(sent[0]!.list).toMatchObject({
      datasetId: DATASET,
      beyond: null,
      tables: [{ tableId: ITEMS }],
    });
  });

  it("waits, and writes nothing, where the server does not send it", async () => {
    const { sent, run } = await scene();
    expect(await run(false)).toEqual(waits);
    expect(sent).toEqual([]);
  });

  it("still sends to a member who can view the folder and holds no operation", async () => {
    const { sent, live, run } = await scene();
    live.people = roster(member([]));
    live.operationIds = [];
    expect(await run()).toEqual({ kind: "done" });
    expect(sent).toMatchObject([{ notice: { recipientUserId: "u-ben" } }]);
  });

  const early = {
    kind: "failed",
    error:
      "ben@dohc.test sees only records in Stock, and this automation wrote this notice before they could read all of it.",
    timedOut: false,
  };

  it("stops a notice already written when access ends before it goes", async () => {
    const { sent, live, run } = await scene();
    // Everything after the read that marks the text finds the grant gone.
    live.onText = () => {
      live.missingAt = live.reads + 2;
    };
    expect(await run()).toEqual(waits);
    expect(sent).toEqual([]);
    // Still gone when the owner tries again; back once the owner includes the list again.
    live.operationIds = [];
    expect(await run()).toEqual(waits);
    live.operationIds = [READ_ITEM];
    expect(await run()).toMatchObject({ error: "ben@dohc.test cannot read Cost in Stock." });
    expect(sent).toEqual([]);
    live.operationIds = [READ];
    expect(await run()).toEqual({ kind: "done" });
    expect(sent).toHaveLength(1);
  });

  it("never sends text written while access was being narrowed, whatever they get later", async () => {
    const { sent, live, run } = await scene();
    live.onText = () => {
      live.operationIds = [READ_ITEM];
    };
    // The owner reads what is missing first, not that the text came early.
    expect(await run()).toMatchObject({ error: "ben@dohc.test cannot read Cost in Stock." });
    live.operationIds = [READ];
    expect(await run()).toEqual(early);
    expect(await run()).toEqual(early);
    expect(sent).toEqual([]);
  });

  it("never sends text written while the list was archived, even once it is restored", async () => {
    const { sent, live, run } = await scene();
    live.onText = () => {
      live.archived = true;
    };
    expect(await run()).toEqual(waits);
    live.archived = false;
    expect(await run()).toEqual(early);
    expect(sent).toEqual([]);
  });

  it("says who cannot view the list when their share ends as the text is written", async () => {
    const { sent, live, run } = await scene();
    live.onText = () => {
      live.people = roster();
    };
    expect(await run()).toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/cannot view Stock\.$/),
    });
    expect(sent).toEqual([]);
  });

  it("fails, and sends once on Try again, when nobody can say who is there as the text is written", async () => {
    const { sent, live, run } = await scene();
    const people = live.people;
    live.onText = () => {
      live.people = { kind: "unknown", problem: { kind: "unchecked", next: "" } };
    };
    expect(await run()).toEqual({
      kind: "failed",
      error: "dohc could not check who this workspace is shared with.",
      timedOut: false,
    });
    expect(sent).toEqual([]);
    live.people = people;
    live.onText = () => {};
    expect(await run()).toEqual({ kind: "done" });
    expect(sent).toHaveLength(1);
  });

  it("tells the owner what a person a formula picked cannot read", async () => {
    const { sent, live, run } = await scene(
      rule(`    when: { record-added: , table: Items }
    do:
      - notify: "{record.Item}"
        to: ["=record.Item"]
`),
    );
    live.value = "u-ben";
    live.operationIds = [READ_ITEM];
    expect(await run()).toMatchObject({ error: "ben@dohc.test cannot read Cost in Stock." });
    // That text was written too early for them, and a later grant does not change it.
    live.operationIds = [READ];
    expect(await run()).toEqual(early);
    expect(sent).toEqual([]);
  });

  it("sends to a person a formula picked once their operations read the list", async () => {
    const { sent, live, run } = await scene(
      rule(`    when: { record-added: , table: Items }
    do:
      - notify: "{record.Item}"
        to: ["=record.Item"]
`),
    );
    live.value = "u-ben";
    // The grant arrives after the run began.
    live.missingAt = 1;
    expect(await run()).toEqual({ kind: "done" });
    expect(sent).toMatchObject([
      { notice: { recipientUserId: "u-ben" }, list: { datasetId: DATASET } },
    ]);
  });

  it("sends to a person a formula picked who got the canvas after the run began", async () => {
    const { sent, live, run } = await scene(
      rule(`    when: { record-added: , table: Items }
    do:
      - notify: "{record.Item}"
        to: ["=record.Item"]
`),
    );
    live.value = "u-ben";
    // Ben had one page of the workspace until then.
    live.began = roster({ ...canvasShare({ paths: ["Notes"] }), grantId: "g-page" });
    expect(await run()).toEqual({ kind: "done" });
    expect(sent).toHaveLength(1);
  });
});
