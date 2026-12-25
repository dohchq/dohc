import { describe, expect, it } from "vitest";
import {
  MAX_AUTOMATIONS_FILE_BYTES,
  automationTextParts,
  parseAutomationsFile,
  writeAutomationsFile,
  type Automation,
  type AutomationDiagnostic,
  type AutomationEntry,
} from "./automations";

function dedent(text: string): string {
  const lines = text.replace(/^\n/u, "").trimEnd().split("\n");
  const margin = Math.min(
    ...lines.filter((line) => line.trim().length > 0).map((line) => /^ */u.exec(line)![0].length),
  );
  return lines.map((line) => line.slice(margin)).join("\n");
}

function automationsFile(...items: string[]): string {
  const list = items.map((item) =>
    dedent(item)
      .split("\n")
      .map((line, index) => `${index === 0 ? "  - " : "    "}${line}`)
      .join("\n"),
  );
  return `version: 1\nautomations:\n${list.join("\n")}\n`;
}

function withStep(step: string, when = "record-added"): string {
  const stepLines = dedent(step)
    .split("\n")
    .map((line, index) => `${index === 0 ? "  - " : "    "}${line}`)
    .join("\n");
  return `id: a\nname: A\nwhen: ${when}\ndo:\n${stepLines}`;
}

function entries(text: string): AutomationEntry[] {
  const result = parseAutomationsFile(text);
  if (result.status !== "read") throw new Error(`unreadable: ${JSON.stringify(result.diagnostic)}`);
  return result.entries;
}

function diagnosticsOf(item: string): AutomationDiagnostic[] {
  const [entry] = entries(automationsFile(item));
  return entry?.status === "invalid" ? entry.diagnostics : [];
}

function validAutomations(text: string): Automation[] {
  return entries(text).map((entry) => {
    if (entry.status !== "valid") throw new Error(JSON.stringify(entry.diagnostics));
    return entry.automation;
  });
}

function written(list: readonly AutomationEntry[]): string {
  const result = writeAutomationsFile(list);
  if (result.status !== "ok") throw new Error(`refused: ${JSON.stringify(result.diagnostics)}`);
  return result.text;
}

function refusal(list: readonly AutomationEntry[]): AutomationDiagnostic[] {
  const result = writeAutomationsFile(list);
  if (result.status !== "refused") throw new Error("expected the writer to refuse");
  return result.diagnostics;
}

function valid(automation: Partial<Automation>): AutomationEntry {
  return {
    status: "valid",
    automation: {
      id: "a",
      name: "A",
      enabled: true,
      when: { kind: "record-added", table: null },
      if: null,
      do: [
        {
          kind: "set",
          values: [{ field: "X", value: { kind: "literal", value: 1 } }],
          records: null,
          operation: null,
        },
      ],
      ...automation,
    },
  };
}

// Rebuilds every object with its keys in reverse order, so the writer is
// checked against models built in any property order.

const EVERY_KIND = `version: 1
automations:
  - id: stamp-finish-date
    name: Stamp the finish date
    when:
      field-changed: Status
      to: Done
    do:
      - set:
          Finished on: '=today()'

  - id: welcome
    name: Welcome new sign-ups
    when: record-added
    do:
      - notify: New sign-up {record.Name}
        to:
          - '=record.Owner'
          - user_ana

  - id: review-changes
    name: Review changed estimates
    when:
      record-changed:
        - Estimate
        - Due
    if: record.Estimate > 8
    do:
      - notify: '{record.Name} grew to {record.Estimate} hours'
        to:
          - '=record.Owner'

  - id: archive
    name: Log removed tasks
    when: record-removed
    do:
      - add-record:
          Task: '=record.Name'
          Removed on: '=today()'
        collection: Archive/Removed tasks
        as: logged
      - set:
          Logged: true
        records: logged

  - id: late
    name: Flag late tasks
    when:
      starts-matching: record.Due < today() && record.Status != "Done"
    do:
      - set:
          Late: true

  - id: standup
    name: Weekday stand-up
    enabled: false
    when:
      schedule: weekday
      at: '09:00'
      timezone: Europe/London
    do:
      - find: record.Status == "Doing"
        as: doing
      - if: doing.length > 0
        do:
          - set:
              Nudged: true
            records: doing
          - post: '{doing.length} tasks in progress'
            group: Team
        otherwise:
          - post: Nothing in progress
            group: Team

  - id: monthly-invoice
    name: Monthly invoice
    when:
      schedule: month
      at: '08:30'
      days:
        - 1
        - 15
        - 31
      timezone: America/New_York
    do:
      - add-record:
          Name: Invoice
          Amount: 100
          Sent: false
          Notes: null
          Tags:
            - billing
            - monthly
          Total cell: '==SUM(A1:A3)'

  - id: mark-paid
    name: Mark paid
    when:
      button: Mark paid
    do:
      - set:
          Paid: true
          Paid on: '=today()'
      - run: |
          return { total: record.Amount * 2 };
        as: totals

  - id: task-from-chat
    name: Tasks from chat
    when:
      group-message: Trip
      starts-with: /task
    do:
      - add-record:
          Name: '=message.text.slice(6)'
      - wake-agent: Plan {message.text}
        person: user_ana
      - run-file: scripts/summarize.js
`;

describe("automations.yaml round trip", () => {
  it("reads every trigger and step kind and writes the same text back", () => {
    const parsed = entries(EVERY_KIND);
    expect(parsed.map((entry) => entry.status)).toEqual(parsed.map(() => "valid"));
    expect(written(parsed)).toBe(EVERY_KIND);
  });
});

describe("the checked writer", () => {
  it("refuses an automation the parser would turn off or read differently", () => {
    expect(refusal([valid({ id: "a" }), valid({ id: "a" })])).toEqual([
      { code: "duplicate-value", path: "/automations/1/id" },
    ]);
    expect(refusal([valid({ name: "=Budget" })])).toEqual([
      { code: "unexpected-formula-marker", path: "/automations/0/name" },
    ]);
    expect(
      refusal([
        valid({
          when: {
            kind: "schedule",
            every: "week",
            at: "09:00",
            days: ["fri", "mon"],
            timezone: "UTC",
          },
          do: [{ kind: "post", text: "Hi", group: "Team" }],
        }),
      ]),
    ).toEqual([{ code: "changed-on-reread", path: "/automations/0" }]);
    expect(
      refusal([
        valid({
          do: [
            {
              kind: "set",
              values: [{ field: "X", value: { kind: "formula", expression: "=x" } }],
              records: null,
              operation: null,
            },
          ],
        }),
      ]),
    ).toEqual([{ code: "changed-on-reread", path: "/automations/0" }]);
  });
});

describe("values, conditions, and templates", () => {
  it("reads text that starts with = as a formula, however the YAML quotes it", () => {
    const [automation] = validAutomations(
      automationsFile(
        withStep(`set: {A: =x, B: "=y", C: '= z ', D: x, E: 1.5, F: true, G: null, H: ""}`),
      ),
    );
    expect(automation?.do[0]).toMatchObject({
      values: [
        { field: "A", value: { kind: "formula", expression: "x" } },
        { field: "B", value: { kind: "formula", expression: "y" } },
        { field: "C", value: { kind: "formula", expression: " z " } },
        { field: "D", value: { kind: "literal", value: "x" } },
        { field: "E", value: { kind: "literal", value: 1.5 } },
        { field: "F", value: { kind: "literal", value: true } },
        { field: "G", value: { kind: "literal", value: null } },
        { field: "H", value: { kind: "literal", value: "" } },
      ],
    });
  });

  it("splits message templates into text and expressions", () => {
    expect(automationTextParts("Hi {record.Name}, {{literal}} }} done")).toEqual([
      { kind: "text", text: "Hi " },
      { kind: "expression", expression: "record.Name" },
      { kind: "text", text: ", {literal} } done" },
    ]);
    expect(automationTextParts("{ ({a: 1}).a }")).toEqual([
      { kind: "expression", expression: " ({a: 1}).a " },
    ]);
    for (const broken of [
      "{unclosed",
      "stray }",
      "{}",
      "{  }",
      "{a}}",
      "{a // }",
      "{'}",
      "{/* } */",
    ]) {
      expect(automationTextParts(broken)).toBeNull();
    }
  });
});

interface FileCase {
  name: string;
  text: string;
  expected: AutomationDiagnostic;
}

const FILE_CASES: FileCase[] = [
  {
    name: "broken YAML, with its line",
    text: "version: 1\nautomations:\n  - id: a\n   name: A\n",
    expected: { code: "invalid-yaml", path: "", line: 4 },
  },
  {
    name: "a file over the size bound",
    text: `version: 1\n# ${"x".repeat(MAX_AUTOMATIONS_FILE_BYTES)}\n`,
    expected: { code: "file-too-large", path: "" },
  },
  {
    name: "a newer version",
    text: "version: 2\nautomations: []\n",
    expected: { code: "unsupported-version", path: "/version" },
  },
];

const DATASET_KINDS = `version: 1
automations:
  - id: close-invoice
    name: Close paid invoices
    when:
      field-changed: Paid
      to: true
      table: Invoices
    do:
      - set:
          Status: Closed
        operation: invoices.edit
      - add-record:
          Invoice: '=record.Number'
        collection: Finance/Ledger
        as: entry
        operation: ledger.create
      - find: record.Customer == trigger.record.Customer
        collection: Finance/Ledger
        as: entries
        operation: ledger.read
      - set:
          Reconciled: true
        records: entries
        operation: ledger.edit

  - id: new-customer
    name: Welcome new customers
    when:
      record-added: null
      table: Customers
    do:
      - set:
          Welcomed: true
        operation: customers.edit

  - id: changed-customer
    name: Changed customers
    when:
      record-changed: null
      table: Customers
    do:
      - set:
          Reviewed: false
        operation: customers.edit

  - id: changed-address
    name: Changed addresses
    when:
      record-changed:
        - Address
      table: Customers
    do:
      - set:
          Verified: false
        operation: customers.edit

  - id: removed-customer
    name: Removed customers
    when:
      record-removed: null
      table: Customers
    do:
      - add-record:
          Name: '=record.Name'
        operation: archive.create

  - id: overdue
    name: Overdue invoices
    when:
      starts-matching: record.Due < today()
      table: Invoices
    do:
      - set:
          Overdue: true
        operation: invoices.edit

  - id: send
    name: Send invoice
    when:
      button: Send
      table: Invoices
    do:
      - set:
          Sent: true
        operation: invoices.edit

  - id: mark-paid
    name: Mark paid
    when:
      button: Mark paid
      table: Invoices
    do:
      - invoke: invoices.markPaid
        input:
          id: '=record.id'
          paidOn: '=today()'
          note: Paid from the table
          tags:
            - paid
            - manual
      - invoke: invoices.recount
`;

describe("dataset entries", () => {
  it("round trips invoke destinations, including an explicit source path", () => {
    for (const collection of [null, "Invoices", "Finance/Invoices"]) {
      const automation = valid({
        do: [{ kind: "invoke", collection, operation: "invoices.markPaid", input: [] }],
      });
      if (automation.status !== "valid") throw new Error("Expected a valid automation");
      const text = written([automation]);
      expect(validAutomations(text)[0]?.do).toEqual(automation.automation.do);
      expect(text.includes("collection:")).toBe(collection !== null);
    }
  });

  it("rejects invoke destination outside normalized workspace paths", () => {
    for (const collection of ["../Other", "/Other", "Other/../Invoices"]) {
      expect(
        diagnosticsOf(withStep(`{invoke: invoices.markPaid, collection: '${collection}'}`)),
      ).not.toEqual([]);
    }
  });

  it("reads every dataset trigger and step and writes the same text back", () => {
    const parsed = entries(DATASET_KINDS);
    expect(parsed.map((entry) => entry.status)).toEqual(parsed.map(() => "valid"));
    expect(written(parsed)).toBe(DATASET_KINDS);
  });
});

describe("automations.yaml diagnostics", () => {
  it.each(FILE_CASES)("turns every automation off for $name", ({ text, expected }) => {
    expect(parseAutomationsFile(text)).toEqual({ status: "unreadable", diagnostic: expected });
  });
});
