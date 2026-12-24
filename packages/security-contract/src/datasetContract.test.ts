import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  datasetDefinitionDigestContent,
  datasetRevisionDigestContent,
  parseDatasetDefinition,
  type DatasetContractType,
  type DatasetDefinition,
  type DatasetOperationContract,
  type DatasetRevision,
} from "./dataset";
import { assessAppDatasetDrift, resolveAppDatasetCapability } from "./datasetAuthorization";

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
  ])("refuses %j", (contract, message) => {
    expect(() => parse(contract)).toThrow(message);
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

describe("contract drift", () => {
  const drift = (
    before: DatasetOperationContract,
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
