import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AppBackendJson } from "./appBackend";
import {
  datasetDefinitionDigestContent,
  datasetRevisionDigestContent,
  datasetRevisionsPreserveAccess,
  describeApprovedDataset,
  parseDatasetDefinition,
  type DatasetContractType,
  type DatasetDefinition,
  type DatasetOperationContract,
  type DatasetRevision,
} from "./dataset";
import { assessAppDatasetDrift, resolveAppDatasetCapability } from "./datasetAuthorization";
import { contractRefusal } from "./datasetContract";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const datasetId = "11111111-1111-4111-8111-111111111101";

function draft(contract?: unknown, kind = "action") {
  return {
    formatVersion: 2,
    datasetId,
    name: "Tasks",
    tables: [
      {
        sqlName: "tasks",
        primaryKey: "id",
        fields: [
          { sqlColumn: "id", type: "text" },
          { sqlColumn: "status", type: "text", required: true },
        ],
      },
    ],
    operations: [
      { name: "listTasks", table: "tasks", kind: "read", fields: ["id", "status"] },
      {
        name: "setStatus",
        label: "Set status",
        table: "tasks",
        kind,
        ...(kind === "read" ? {} : { readOnly: false }),
        ...(contract === undefined ? {} : { contract }),
      },
    ],
  };
}
const parse = (contract?: unknown, kind?: string) =>
  parseDatasetDefinition(draft(contract, kind), { descriptorPath: "tasks/dataset.json" });
const nested = (depth: number): unknown => (depth === 1 ? "string" : { array: nested(depth - 1) });
const objectOf = (count: number, member: unknown = "string") => ({
  object: Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, member])),
});

describe("action contracts", () => {
  it("accepts a contract on an action and stores it in canonical order", () => {
    const parsed = parse({
      output: { object: { status: { enum: ["open", 2, true, "done"] }, id: "string" } },
      input: {
        optional: ["note", "id"],
        object: { note: { nullable: "string" }, id: "string", tags: { array: "string" } },
      },
    });
    expect(parsed.operations[1]!.contract).toEqual({
      input: {
        object: { id: "string", note: { nullable: "string" }, tags: { array: "string" } },
        optional: ["id", "note"],
      },
      output: { object: { id: "string", status: { enum: ["done", "open", 2, true] } } },
    });
    expect(JSON.stringify(parsed.operations[1]!.contract)).toBe(
      '{"input":{"object":{"id":"string","note":{"nullable":"string"},"tags":{"array":"string"}},"optional":["id","note"]},"output":{"object":{"id":"string","status":{"enum":["done","open",2,true]}}}}',
    );
  });

  it("keeps the digest of a Collection without contracts", () => {
    const accounting = parseDatasetDefinition(
      JSON.parse(
        readFileSync(new URL("../../../examples/accounting/dataset.json", import.meta.url), "utf8"),
      ),
      { descriptorPath: "accounting/dataset.json" },
    );
    expect(hash(datasetDefinitionDigestContent(accounting))).toBe(
      "2a82c12c4685c28bc537efe2c23ad9b3e7329676cd6b62d8cd0044b63bde35f3",
    );
  });

  it.each([
    [{ input: nested(9) }, "is nested 9 levels deep, over the 8-level limit"],
    [
      { input: objectOf(64, { array: "string" }), output: objectOf(64, { array: "string" }) },
      "has 258 types, over the 256-type limit",
    ],
    [{ input: "string", checked: false }, "contract.checked must be true, or left out"],
  ])("refuses %j", (contract, message) => {
    expect(() => parse(contract)).toThrow(message);
  });
});

describe("checked contracts", () => {
  const contract = {
    input: {
      object: {
        id: "string",
        status: { enum: ["open", "done", 3] },
        note: { nullable: "string" },
        lines: { array: { object: { count: "number" } } },
        extra: "unknown",
      },
      optional: ["note", "lines", "extra"],
    },
    output: { object: { id: "string" } },
    checked: true,
  };
  const action = parse(contract).operations[1]!;
  const good = { id: "a", status: "done", note: null, lines: [{ count: 1 }], extra: [{}] };
  const takes = `setStatus takes { "extra"?: unknown; "id": string; "lines"?: Array<{ "count": number; }>; "note"?: string | null; "status": "done" | "open" | 3; }.`;

  it("names the first thing in an action's input that does not fit, and what the action takes", () => {
    const refused = (input: AppBackendJson) => contractRefusal(action, "input", input, "owner");
    expect(refused(good)).toBeNull();
    for (const [input, problem] of [
      [{ ...good, id: 1 }, '"id" must be string. '],
      [{ ...good, id: null }, '"id" must be string. '],
      [{ ...good, note: 1 }, '"note" must be string | null. '],
      [{ ...good, status: "3" }, '"status" must be "done" | "open" | 3. '],
      [{ ...good, lines: [{ count: 1 }, { count: "2" }] }, '"lines[1].count" must be number. '],
      [{ ...good, lines: {} }, '"lines" must be Array<{ "count": number; }>. '],
      [{ id: "a", stauts: "done" }, 'It has no "stauts". '],
      [{ id: "a" }, '"status" is missing. '],
      [null, ""],
      [[good], ""],
    ] as const)
      expect(refused(input as AppBackendJson)).toEqual({
        code: "invalid_input",
        message: `${problem}${takes}`,
      });
  });

  it("lets a result hold more than the contract names, and tells only the owner what is wrong", () => {
    expect(contractRefusal(action, "output", { id: "a", more: 1 }, "owner")).toBeNull();
    expect(contractRefusal(action, "output", { more: 1 }, "owner")).toEqual({
      code: "invalid_result",
      message:
        'setStatus returned something its contract does not allow. "id" is missing. It must return { "id": string; }.',
    });
    expect(contractRefusal(action, "output", {}, "link")?.message).toBe(
      "Set status did not work. Tell the app's owner.",
    );
    expect(contractRefusal(action, "input", {}, "link")).toEqual({
      code: "invalid_input",
      message: "Set status can't take that input.",
    });
  });

  it("checks nothing unless the contract says so, and keeps each message within the host's limit", () => {
    const { checked: _checked, ...unchecked } = contract;
    expect(contractRefusal(parse(unchecked).operations[1]!, "input", 1, "owner")).toBeNull();
    const long = parse({
      input: { enum: Array.from({ length: 64 }, (_, index) => `${index}${"é".repeat(60)}`) },
      checked: true,
    }).operations[1]!;
    const { message } = contractRefusal(long, "input", "x", "owner")!;
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(1024);
    expect(message).toMatch(/^setStatus takes "0é+" \| .*…$/);
  });
});

function revision(definition: DatasetDefinition, number: number): DatasetRevision {
  const value: DatasetRevision = {
    datasetId: definition.datasetId,
    revision: number,
    revisionSha256: "0".repeat(64),
    definitionSha256: hash(datasetDefinitionDigestContent(definition)),
    schemaSha256: hash("schema"),
    operationsSha256: hash("custom"),
    definition,
  };
  value.revisionSha256 = hash(datasetRevisionDigestContent(value));
  return value;
}

it("lets only an owner's action that changes records need a yes", () => {
  const needing = (more: object) => {
    const rules = draft();
    Object.assign(rules.operations[1]!, { needsApproval: true }, more);
    return parseDatasetDefinition(rules, { descriptorPath: "tasks/dataset.json" });
  };
  const rules = needing({});
  expect(rules.operations[1]).toMatchObject({ access: "owner", needsApproval: true });
  for (const more of [
    { needsApproval: false },
    { access: "link" },
    { readOnly: true },
    { profile: "bulk" },
    { kind: "edit", fields: ["status"] },
  ])
    expect(() => needing(more)).toThrow("needsApproval: true is only allowed on");

  // An app bound to the rules before keeps its access, and the host reads the ones approved now.
  const before = revision(parse(), 1);
  const after = revision(rules, 2);
  expect(datasetRevisionsPreserveAccess(before, after)).toBe(true);
  const drift = (pinned: DatasetRevision) => {
    const { datasetId, revision, revisionSha256, definition } = pinned;
    const operationIds = [definition.operations[1]!.operationId];
    const bound = { kind: "dataset", datasetId, revision, revisionSha256, operationIds } as const;
    return assessAppDatasetDrift(resolveAppDatasetCapability(bound, pinned), after, {
      ...{ scope: "local", bindingCurrent: true, preservesAccess: true, pinnedRevision: pinned },
    }).reasons;
  };
  expect([before, after].map(drift)).toEqual([
    [`Action "Set status" now needs a person's yes each time, so no app can run it.`],
    [],
  ]);
  expect(describeApprovedDataset(revision(rules, 2), rules.operations).operations).toEqual(
    describeApprovedDataset(before, before.definition.operations).operations,
  );
});

// dohc 0.4.0 refuses a whole list of Collections when it meets a key it does not know in one of them.
it("describes a checked contract without saying that it is checked", () => {
  const input: DatasetContractType = { object: { id: "string" } };
  const approved = revision(parse({ input, checked: true }), 1);
  const [, action] = describeApprovedDataset(approved, approved.definition.operations).operations;
  expect(action!.contract).toEqual({ input });
});

describe("contract drift", () => {
  const drift = (
    before: DatasetOperationContract | undefined,
    after: DatasetOperationContract | undefined,
    options: { bindingCurrent?: boolean; preservesAccess?: boolean } = {},
  ) => {
    const pinned = revision(parse(before), 1);
    const target = revision(parse(after), 2);
    const action = pinned.definition.operations[1]!;
    const capability = resolveAppDatasetCapability(
      {
        kind: "dataset",
        datasetId,
        revision: 1,
        revisionSha256: pinned.revisionSha256,
        operationIds: [action.operationId],
      },
      pinned,
    );
    return assessAppDatasetDrift(capability, target, {
      scope: "local",
      bindingCurrent: options.bindingCurrent ?? false,
      preservesAccess: options.preservesAccess ?? false,
      pinnedRevision: pinned,
    });
  };
  const object = (
    members: Record<string, DatasetContractType>,
    optional?: string[],
  ): DatasetContractType => ({ object: members, ...(optional ? { optional } : {}) });
  const inputBreak = (path: string) => ({
    status: "incompatible",
    reasons: [`Action "Set status" no longer accepts the input it took before${path}.`],
  });
  const outputBreak = (path: string) => ({
    status: "incompatible",
    reasons: [`Action "Set status" can return output the app does not expect${path}.`],
  });
  const quiet = { status: "needs-refresh", reasons: [] };

  it.each<[string, DatasetContractType, DatasetContractType, object]>([
    [
      "a new required field",
      object({ id: "string" }),
      object({ id: "string", note: "string" }),
      inputBreak(" at note"),
    ],
    [
      "a new optional field",
      object({ id: "string" }),
      object({ id: "string", note: "string" }, ["note"]),
      quiet,
    ],
  ])("input: %s", (_name, before, after, expected) => {
    expect(drift({ input: before }, { input: after })).toEqual(expected);
  });

  it("tells an app when an action that took anything starts to check its input", () => {
    const after = { input: object({ id: "string" }) };
    expect(drift(undefined, after)).toEqual(quiet);
    expect(drift(undefined, { ...after, checked: true })).toEqual(inputBreak(""));
    expect(drift(after, { ...after, checked: true })).toEqual(quiet);
  });

  it.each<[string, DatasetContractType, DatasetContractType, object]>([
    [
      "a removed required field",
      object({ id: "string", status: "string" }),
      object({ id: "string" }),
      outputBreak(" at status"),
    ],
    ["a new field", object({ id: "string" }), object({ id: "string", note: "string" }), quiet],
  ])("output: %s", (_name, before, after, expected) => {
    expect(drift({ output: before }, { output: after })).toEqual(expected);
  });
});
