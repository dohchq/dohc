import { generateDatasetOperations } from "./datasetOperations";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  datasetBaseFolder,
  datasetRevisionsPreserveAccess,
  DATASET_METADATA_MAX_BYTES,
  datasetDefinitionDigestContent,
  datasetRevisionDigestContent,
  parseDatasetDefinition,
  parseDatasetDescription,
  parseDatasetRevision,
  parseDatasetBindingReference,
  parseAppDatasetReference,
  resolveAppDatasetReferenceBinding,
  parseAppDatasetCapability,
  datasetColumnFields,
  describeApprovedDataset,
  DATASET_WEB_ADDRESS,
  isDatasetWebAddress,
  type AppDatasetBinding,
  type DatasetColumnField,
  type DatasetDefinition,
  type DatasetField,
  type DatasetRevision,
} from "./dataset";
import { uuidv5 } from "./uuidv5";
import { parseAppBackendCaller } from "./appBackend";
import { describeDatasetRevision } from "./datasetArtifacts";
import {
  displayAppDatasetCapability,
  effectiveDatasetOperations,
  hasGeneratedDatasetRevision,
  parseDatasetBinding,
  resolveAppDatasetCapability,
  verifyAppDatasetCapability,
} from "./datasetAuthorization";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function column(field: DatasetField | undefined): DatasetColumnField {
  if (!field || field.type === "button") throw new Error("Expected a column field.");
  return field;
}
function definition(): DatasetDefinition {
  return {
    formatVersion: 1,
    datasetId: id(1),
    name: "Registrations",
    schemaPath: "data/schema.sql",
    operationsPath: "data/operations.js",
    tables: [
      {
        tableId: id(2),
        name: "People",
        sqlName: "people",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(3),
            name: "Record ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          {
            fieldId: id(4),
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(5),
        name: "submit",
        label: "Submit",
        tableId: id(2),
        kind: "create",
        access: "link",
        readOnly: false,
        fieldIds: [id(4)],
      },
      {
        operationId: id(6),
        name: "list",
        label: "View responses",
        tableId: id(2),
        kind: "read",
        access: "helper",
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
      {
        operationId: id(7),
        name: "remove",
        label: "Delete response",
        tableId: id(2),
        kind: "delete",
        access: "owner",
        readOnly: false,
        fieldIds: [],
      },
    ],
  };
}
function revision(): DatasetRevision {
  const result: DatasetRevision = {
    datasetId: id(1),
    revision: 1,
    revisionSha256: "0".repeat(64),
    definitionSha256: hash(datasetDefinitionDigestContent(definition())),
    schemaSha256: "b".repeat(64),
    operationsSha256: "c".repeat(64),
    definition: definition(),
  };
  result.revisionSha256 = hash(datasetRevisionDigestContent(result));
  return result;
}
function binding(rev = revision()): AppDatasetBinding {
  return {
    kind: "dataset",
    datasetId: rev.datasetId,
    revision: rev.revision,
    revisionSha256: rev.revisionSha256,
    operationIds: rev.definition.operations.map((operation) => operation.operationId),
  };
}

it.each([false, true])(
  "does not let a forged digest plant a generated verdict (generated: %s)",
  (generated) => {
    const approved = revision();
    approved.definition.name = `Cache poisoning ${generated}`;
    if (generated) approved.operationsSha256 = hash(generateDatasetOperations(approved.definition));
    approved.definitionSha256 = hash(datasetDefinitionDigestContent(approved.definition));
    approved.revisionSha256 = hash(datasetRevisionDigestContent(approved));
    const forged = {
      ...approved,
      operationsSha256: generated
        ? "f".repeat(64)
        : hash(generateDatasetOperations(approved.definition)),
    };
    expect(hasGeneratedDatasetRevision(forged)).toBe(!generated);
    expect(hasGeneratedDatasetRevision(approved)).toBe(generated);
    expect(hasGeneratedDatasetRevision(forged)).toBe(!generated);
    expect(hasGeneratedDatasetRevision(approved)).toBe(generated);
  },
);

it("does not trust a definition carrying another definition's digest", () => {
  const approved = revision();
  approved.definition.name = "Definition cache poisoning";
  approved.operationsSha256 = hash(generateDatasetOperations(approved.definition));
  approved.definitionSha256 = hash(datasetDefinitionDigestContent(approved.definition));
  approved.revisionSha256 = hash(datasetRevisionDigestContent(approved));
  const forged = structuredClone(approved);
  forged.definition.operations[1]!.access = "owner";
  expect(hasGeneratedDatasetRevision(forged)).toBe(false);
  expect(hasGeneratedDatasetRevision(approved)).toBe(true);
  expect(hasGeneratedDatasetRevision(forged)).toBe(false);
});

it("keeps generated verdicts separate when inventory order shares a revision digest", () => {
  const approved = revision();
  approved.definition.name = "Inventory ordering";
  approved.operationsSha256 = hash(generateDatasetOperations(approved.definition));
  approved.definitionSha256 = hash(datasetDefinitionDigestContent(approved.definition));
  approved.revisionSha256 = hash(datasetRevisionDigestContent(approved));
  const reordered = structuredClone(approved);
  reordered.definition.operations.reverse();
  expect(hash(datasetDefinitionDigestContent(reordered.definition))).toBe(
    approved.definitionSha256,
  );
  expect(hasGeneratedDatasetRevision(reordered)).toBe(false);
  expect(hasGeneratedDatasetRevision(approved)).toBe(true);
  expect(hasGeneratedDatasetRevision(reordered)).toBe(false);
});

describe("dataset publication binding", () => {
  it("accepts explicit reversible edits and rejects reversal on other operation kinds", () => {
    const value = definition();
    value.operations[0] = { ...value.operations[0]!, kind: "edit", reversible: true };
    expect(parseDatasetDefinition(value).operations[0]!.reversible).toBe(true);
    for (const kind of ["read", "create", "delete", "action"] as const) {
      expect(() =>
        parseDatasetDefinition({ ...value, operations: [{ ...value.operations[0], kind }] }),
      ).toThrow();
    }
    expect(() =>
      parseDatasetDefinition({
        ...value,
        operations: [{ ...value.operations[0], reversible: false }],
      }),
    ).toThrow();
  });
  it("allows webhook access only on writable actions, and keeps webhook actions out of every binding", () => {
    const hook = {
      operationId: id(8),
      name: "hook",
      label: "Hook",
      tableId: id(2),
      kind: "action" as const,
      access: "webhook" as const,
      readOnly: false,
      fieldIds: [],
    };
    const value = { ...definition(), operations: [...definition().operations, hook] };
    expect(parseDatasetDefinition(value).operations[3]!.access).toBe("webhook");
    for (const refused of [
      { ...hook, readOnly: true },
      { ...hook, kind: "read" as const, readOnly: true },
      { ...hook, kind: "create" as const },
      { ...hook, profile: "bulk" as const },
    ])
      expect(() =>
        parseDatasetDefinition({ ...value, operations: [...definition().operations, refused] }),
      ).toThrow(/webhook|bulk/);
    const approved: DatasetRevision = {
      ...revision(),
      definition: value,
      definitionSha256: hash(datasetDefinitionDigestContent(value)),
    };
    approved.revisionSha256 = hash(datasetRevisionDigestContent(approved));
    expect(() => parseDatasetBinding(binding(approved), approved)).toThrow("webhook action");
    expect(
      parseDatasetBinding({ ...binding(approved), operationIds: [id(5)] }, approved).operationIds,
    ).toEqual([id(5)]);
  });
  it("accepts an action whose reverse is an action that changes records, in the same dataset", () => {
    const value = definition();
    const settle = {
      operationId: id(8),
      name: "settle",
      label: "Settle",
      tableId: id(2),
      kind: "action" as const,
      access: "owner" as const,
      readOnly: false,
      fieldIds: [id(4)],
    };
    const unsettle = { ...settle, operationId: id(9), name: "unsettle", label: "Unsettle" };
    const withActions = (...operations: DatasetDefinition["operations"]) => ({
      ...value,
      operations: [...value.operations, ...operations],
    });
    expect(
      parseDatasetDefinition(withActions({ ...settle, reversedBy: "unsettle" }, unsettle))
        .operations[3]!.reversedBy,
    ).toBe("unsettle");
    expect(
      parseDatasetDefinition(withActions({ ...settle, reversedBy: "settle" })).operations[3]!
        .reversedBy,
    ).toBe("settle");
    for (const refused of [
      withActions({ ...settle, reversedBy: "gone" }),
      withActions({ ...settle, reversedBy: "list" }),
      withActions({ ...settle, reversedBy: "unsettle" }, { ...unsettle, readOnly: true }),
      withActions({ ...settle, readOnly: true, reversedBy: "settle" }),
      withActions({ ...settle, reversedBy: "a.__proto__" }),
      {
        ...value,
        operations: [
          { ...value.operations[0]!, reversedBy: "submit" },
          ...value.operations.slice(1),
        ],
      },
    ])
      expect(() => parseDatasetDefinition(refused)).toThrow();
    const before = revision(),
      after = revision();
    before.definition = withActions({ ...settle, reversedBy: "unsettle" }, unsettle);
    after.definition = withActions(settle, unsettle);
    expect(datasetRevisionsPreserveAccess(before, after)).toBe(false);
  });
  it("accepts archived owner metadata with no runnable actions but still validates its fields", () => {
    const approved = revision();
    const archived = {
      datasetId: approved.datasetId,
      name: approved.definition.name,
      revision: 1,
      revisionSha256: approved.revisionSha256,
      archived: true,
      operations: [],
      tables: approved.definition.tables.map((table) => ({
        tableId: table.tableId,
        name: table.name,
        fields: datasetColumnFields(table).map(({ sqlColumn: _column, ...field }) => field),
      })),
    };
    expect(parseDatasetDescription(archived)).toEqual(archived);
    expect(() => parseDatasetDescription({ ...archived, archived: false })).toThrow();
    const invalid = structuredClone(archived);
    invalid.tables[0]!.fields[0]!.fieldId = "invalid";
    expect(() => parseDatasetDescription(invalid)).toThrow();
  });
  it("derives only selected dispatch metadata from the approved revision", () => {
    const approved = revision();
    const requested = { ...binding(approved), operationIds: [id(6), id(5)] };
    const capability = resolveAppDatasetCapability(requested, approved);
    expect(capability.operations).toEqual([
      { operationId: id(5), name: "submit", access: "link", readOnly: false },
      { operationId: id(6), name: "list", access: "helper", readOnly: true },
    ]);
    expect(capability.name).toBe(approved.definition.name);
    expect(() =>
      verifyAppDatasetCapability({ ...capability, name: "Another Collection" }, approved),
    ).toThrow();
    expect(capability).not.toHaveProperty("definition");
    expect(verifyAppDatasetCapability(capability, approved)).toEqual(capability);
    requested.operationIds.push(id(7));
    expect(capability.operationIds).toEqual([id(5), id(6)]);
  });

  it("shows what each operation does beside the capability, and keeps it out of what an approval verifies", () => {
    const approved = revision();
    const capability = resolveAppDatasetCapability(binding(approved), approved);
    const shown = displayAppDatasetCapability(capability, approved, true);
    expect(shown.operations.map((operation) => operation.display)).toEqual([
      { kind: "create", label: "Submit", fields: ["Name"] },
      { kind: "read", label: "View responses", fields: ["Record ID", "Name"] },
      { kind: "delete", label: "Delete response", fields: [] },
    ]);
    expect(parseAppDatasetCapability(shown)).toEqual(shown);
    expect(capability.operations.some((operation) => "display" in operation)).toBe(false);
    expect(verifyAppDatasetCapability(capability, approved)).toEqual(capability);
    expect(() => verifyAppDatasetCapability(shown, approved)).toThrow();
    expect(() =>
      displayAppDatasetCapability(capability, { ...approved, revision: 2 }, true),
    ).toThrow();
    const narrowed = resolveAppDatasetCapability(
      { ...binding(approved), createFields: [{ operationId: id(5), fieldIds: [] }] },
      approved,
    );
    expect(displayAppDatasetCapability(narrowed, approved, true).operations[0]!.display).toEqual({
      kind: "create",
      label: "Submit",
      fields: [],
    });
  });

  it("shows custom code by each operation's label, because it may do more than it declares", () => {
    const approved = revision();
    const shown = displayAppDatasetCapability(
      resolveAppDatasetCapability(binding(approved), approved),
      approved,
      false,
    );
    expect(shown.operations.map((operation) => operation.display)).toEqual([
      { kind: "action", label: "Submit", fields: [] },
      { kind: "action", label: "View responses", fields: [] },
      { kind: "action", label: "Delete response", fields: [] },
    ]);
  });

  it("drops only the field names when the words would pass the capability's byte bound", () => {
    const approved = revision();
    const table = approved.definition.tables[0]!;
    // 128 fields with 128-byte names, each read by 20 operations, is about 330 KB of words.
    table.fields = Array.from({ length: 128 }, (_, n): DatasetField => ({
      fieldId: id(100 + n),
      name: `${String(n).padStart(3, "0")}${"x".repeat(125)}`,
      sqlColumn: `c${n}`,
      type: "text",
      required: false,
      unique: false,
    }));
    approved.definition.operations = [
      ...Array.from({ length: 20 }, (_, n) => ({
        operationId: id(300 + n),
        name: `read${n}`,
        label: `Read ${n}`,
        tableId: table.tableId,
        kind: "read" as const,
        access: "helper" as const,
        readOnly: true,
        fieldIds: table.fields.map((field) => field.fieldId),
      })),
      {
        operationId: id(320),
        name: "remove",
        label: "Remove response",
        tableId: table.tableId,
        kind: "delete" as const,
        access: "helper" as const,
        readOnly: false,
        fieldIds: [],
      },
      {
        operationId: id(321),
        name: "archive",
        label: "Archive responses",
        tableId: table.tableId,
        kind: "action" as const,
        access: "owner" as const,
        readOnly: false,
        fieldIds: [],
      },
    ];
    const capability = parseAppDatasetCapability({
      ...binding(approved),
      name: approved.definition.name,
      operations: approved.definition.operations.map(({ operationId, name, access, readOnly }) => ({
        operationId,
        name,
        access,
        readOnly,
      })),
    });
    const shown = displayAppDatasetCapability(capability, approved, true);
    expect(shown.operations.map((operation) => operation.display)).toEqual([
      ...Array.from({ length: 20 }, (_, n) => ({ kind: "read", label: `Read ${n}`, fields: [] })),
      { kind: "delete", label: "Remove response", fields: [] },
      { kind: "action", label: "Archive responses", fields: [] },
    ]);
    expect({
      ...shown,
      operations: shown.operations.map(({ display: _, ...operation }) => operation),
    }).toEqual(capability);
  });

  it("includes display.table for multi-table Collections and keeps it when dropping field names", () => {
    const approved = revision();
    const secondTableId = id(90);
    const secondPkId = id(91);
    const secondNameId = id(92);
    const secondDeleteId = id(93);
    approved.definition.tables.push({
      tableId: secondTableId,
      name: "Expenses",
      sqlName: "expenses",
      primaryKey: "id",
      fields: [
        {
          fieldId: secondPkId,
          name: "ID",
          sqlColumn: "id",
          type: "text",
          required: true,
          unique: true,
        },
        {
          fieldId: secondNameId,
          name: "Title",
          sqlColumn: "title",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    });
    approved.definition.operations.push({
      operationId: secondDeleteId,
      name: "deleteExpense",
      label: "Delete expense",
      tableId: secondTableId,
      kind: "delete",
      access: "helper",
      readOnly: false,
      fieldIds: [],
    });
    const capability = resolveAppDatasetCapability(binding(approved), approved);
    const generated = displayAppDatasetCapability(capability, approved, true);
    expect(generated.operations.map((op) => op.display)).toEqual([
      { kind: "create", label: "Submit", fields: ["Name"], table: "People" },
      { kind: "read", label: "View responses", fields: ["Record ID", "Name"], table: "People" },
      { kind: "delete", label: "Delete response", fields: [], table: "People" },
      { kind: "delete", label: "Delete expense", fields: [], table: "Expenses" },
    ]);
    expect(parseAppDatasetCapability(generated)).toEqual(generated);
    expect(() => verifyAppDatasetCapability(generated, approved)).toThrow();

    const custom = displayAppDatasetCapability(capability, approved, false);
    expect(custom.operations.map((op) => op.display)).toEqual([
      { kind: "action", label: "Submit", fields: [], table: "People" },
      { kind: "action", label: "View responses", fields: [], table: "People" },
      { kind: "action", label: "Delete response", fields: [], table: "People" },
      { kind: "action", label: "Delete expense", fields: [], table: "Expenses" },
    ]);
  });

  it.each(["source", "schemaSql", "operations", "dataPath"])(
    "refuses %s supplied by a consumer binding",
    (key) => {
      expect(() => parseDatasetBindingReference({ ...binding(), [key]: "replacement" })).toThrow();
    },
  );

  it.each(["source", "schemaSql", "dataPath"])(
    "refuses embedded %s in publication metadata",
    (key) => {
      const approved = revision();
      expect(() =>
        parseAppDatasetCapability({
          ...resolveAppDatasetCapability(binding(), approved),
          [key]: "replacement",
        }),
      ).toThrow();
    },
  );

  it.each(["name", "access", "readOnly"])(
    "rejects forged %s metadata even when transport syntax is valid",
    (key) => {
      const approved = revision();
      const capability = resolveAppDatasetCapability(binding(approved), approved);
      const operation = capability.operations[1]!;
      if (key === "name") operation.name = "replace";
      if (key === "access") operation.access = "link";
      if (key === "readOnly") operation.readOnly = false;
      expect(parseAppDatasetCapability(capability)).toEqual(capability);
      expect(() => verifyAppDatasetCapability(capability, approved)).toThrow();
    },
  );

  it("rejects stale revisions, unknown operations, duplicate metadata and an expanded operation set", () => {
    const approved = revision();
    expect(() => resolveAppDatasetCapability({ ...binding(), revision: 2 }, approved)).toThrow();
    expect(() =>
      resolveAppDatasetCapability({ ...binding(), revisionSha256: "e".repeat(64) }, approved),
    ).toThrow();
    expect(() =>
      resolveAppDatasetCapability({ ...binding(), operationIds: [id(99)] }, approved),
    ).toThrow();
    const capability = resolveAppDatasetCapability(
      { ...binding(), operationIds: [id(5)] },
      approved,
    );
    expect(() =>
      parseAppDatasetCapability({
        ...capability,
        operations: [...capability.operations, capability.operations[0]],
      }),
    ).toThrow();
    expect(() =>
      parseAppDatasetCapability({ ...capability, operationIds: [id(5), id(6)] }),
    ).toThrow();
  });
});

describe("dataset definition", () => {
  it("narrows create fields in approved app bindings and preserves them in publication verification", () => {
    const approved = revision(),
      base = binding(approved);
    const restricted = { ...base, createFields: [{ operationId: id(5), fieldIds: [id(4)] }] };
    expect(parseDatasetBinding(restricted, approved)).toEqual(restricted);
    const capability = resolveAppDatasetCapability(restricted, approved);
    expect(verifyAppDatasetCapability(capability, approved).createFields).toEqual(
      restricted.createFields,
    );
    expect(() =>
      parseDatasetBinding(
        { ...base, createFields: [{ operationId: id(6), fieldIds: [id(4)] }] },
        approved,
      ),
    ).toThrow();
    expect(() =>
      parseDatasetBinding(
        { ...base, createFields: [{ operationId: id(5), fieldIds: [id(3)] }] },
        approved,
      ),
    ).toThrow();
    expect(() =>
      parseDatasetBindingReference({
        ...base,
        createFields: [{ operationId: id(5), fieldIds: [id(4), id(4)] }],
      }),
    ).toThrow();
    expect(() =>
      parseDatasetBindingReference({
        ...base,
        operationIds: [id(6)],
        createFields: [{ operationId: id(5), fieldIds: [id(4)] }],
      }),
    ).toThrow();
  });
  it("parses grant-filtered descriptions without accepting SQL columns or hidden fields", () => {
    const rev = revision(),
      op = rev.definition.operations[1]!;
    const description = {
      datasetId: rev.datasetId,
      name: rev.definition.name,
      revision: rev.revision,
      revisionSha256: rev.revisionSha256,
      tables: [
        {
          tableId: rev.definition.tables[0]!.tableId,
          name: "People",
          fields: [
            { fieldId: id(3), name: "Record ID", type: "text", required: true, unique: true },
            { fieldId: id(4), name: "Name", type: "text", required: true, unique: false },
          ],
        },
      ],
      operations: [op],
    };
    expect(parseDatasetDescription(description).tables[0]!.fields[0]).not.toHaveProperty(
      "sqlColumn",
    );
    expect(() =>
      parseDatasetDescription({
        ...description,
        tables: [
          {
            ...description.tables[0],
            fields: [{ ...description.tables[0]!.fields[0], sqlColumn: "id" }],
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      parseDatasetDescription({ ...description, operations: [{ ...op, fieldIds: [id(5)] }] }),
    ).toThrow();
  });
  it("accepts withheld relation targets but validates any disclosed target", () => {
    const rev = revision();
    const relationField = {
      fieldId: id(8),
      name: "Friends",
      type: "relation",
      required: false,
      unique: false,
      default: [],
    };
    const description = {
      datasetId: rev.datasetId,
      name: rev.definition.name,
      revision: rev.revision,
      revisionSha256: rev.revisionSha256,
      tables: [{ tableId: id(2), name: "People", fields: [relationField] }],
      operations: [{ ...rev.definition.operations[1]!, fieldIds: [id(8)] }],
    };
    expect(parseDatasetDescription(description).tables[0]!.fields[0]).toEqual(relationField);
    const exposed = {
      ...relationField,
      relation: { datasetId: id(1), tableId: id(2), fieldId: id(3), many: true },
    };
    expect(() =>
      parseDatasetDescription({
        ...description,
        tables: [{ ...description.tables[0], fields: [exposed] }],
      }),
    ).toThrow();
    const draft = definition();
    draft.tables[0]!.fields.push({ ...relationField, sqlColumn: "friends" } as DatasetField);
    expect(() => parseDatasetDefinition(draft)).toThrow();
  });
  it("creates an independent draft with stable identities across display renames", () => {
    const input = definition();
    const parsed = parseDatasetDefinition(input);
    input.name = "Fundraiser";
    input.tables[0]!.name = "Participants";
    input.tables[0]!.fields[1]!.name = "Full name";
    const renamed = parseDatasetDefinition(input);
    expect(renamed.datasetId).toBe(parsed.datasetId);
    expect(renamed.tables[0]!.tableId).toBe(parsed.tables[0]!.tableId);
    expect(renamed.tables[0]!.fields[1]!.fieldId).toBe(parsed.tables[0]!.fields[1]!.fieldId);
    expect(column(renamed.tables[0]!.fields[1]).sqlColumn).toBe("name");
    expect(parsed.tables[0]!.fields[1]!.name).toBe("Name");
    expect(parsed).not.toHaveProperty("appRoot");
  });

  it("hashes a canonical detached definition independent of object and inventory ordering", () => {
    const first = definition();
    const second = Object.fromEntries(
      Object.entries(first).reverse(),
    ) as unknown as DatasetDefinition;
    second.tables = structuredClone(second.tables);
    second.tables[0]!.fields.reverse();
    second.operations = structuredClone(second.operations).reverse();
    second.operations.forEach((operation) => operation.fieldIds.reverse());
    expect(datasetDefinitionDigestContent(first)).toBe(datasetDefinitionDigestContent(second));
    expect(second.tables[0]!.fields[0]!.name).toBe("Name");
  });

  it("accepts authored text or numeric record keys and TypeScript operation source", () => {
    const value = definition();
    value.operationsPath = "data/operations.ts";
    value.tables[0]!.fields[0]!.type = "number";
    value.operations[0]!.fieldIds = [id(3), id(4)];
    expect(parseDatasetDefinition(value).tables[0]!.fields[0]!.type).toBe("number");
    value.tables[0]!.fields[0]!.type = "checkbox";
    expect(() => parseDatasetDefinition(value)).toThrow();
    value.tables[0]!.fields[0]!.type = "text";
    value.operationsPath = "data/operations.txt";
    expect(() => parseDatasetDefinition(value)).toThrow();
  });

  it.each([
    "../schema.sql",
    "/schema.sql",
    "C:\\schema.sql",
    "data/./schema.sql",
    "data//schema.sql",
    ".dohc/schema.sql",
    ".env/schema.sql",
    "shared-with-me/schema.sql",
    "data/schema.json",
  ])("rejects unsafe schema path %s", (schemaPath) => {
    expect(() => parseDatasetDefinition({ ...definition(), schemaPath })).toThrow();
  });

  it("rejects hostile shapes without executing getters or coercions", () => {
    let calls = 0;
    const getter = Object.defineProperty({}, "formatVersion", {
      enumerable: true,
      get() {
        calls++;
        return 1;
      },
    });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const symbol = { ...definition(), [Symbol("secret")]: 1 };
    const sparse = definition();
    sparse.tables = new Array(1);
    const ownToJSON = {
      ...definition(),
      toJSON() {
        calls++;
        return definition();
      },
    };
    const inputs = [
      getter,
      circular,
      symbol,
      sparse,
      ownToJSON,
      Object.create(definition()),
      JSON.parse('{"__proto__":{}}'),
      { ...definition(), permission: "owner" },
      { ...definition(), name: "x".repeat(DATASET_METADATA_MAX_BYTES + 1) },
    ];
    for (const input of inputs) expect(() => parseDatasetDefinition(input)).toThrow();
    expect(calls).toBe(0);
  });

  it("rejects duplicate identities, SQL collisions, missing references, and forged action kinds", () => {
    const variants: Array<(value: DatasetDefinition) => void> = [
      (value) => {
        value.datasetId += "\n";
      },
      (value) => {
        value.tables[0]!.tableId = value.datasetId;
      },
      (value) => {
        value.tables[0]!.fields[1]!.fieldId = id(3);
      },
      (value) => {
        column(value.tables[0]!.fields[1]).sqlColumn = "ID";
      },
      (value) => {
        value.tables[0]!.sqlName = "dohc_history";
      },
      (value) => {
        column(value.tables[0]!.fields[0]).required = false;
      },
      (value) => {
        value.tables[0]!.primaryKey = "missing";
      },
      (value) => {
        value.operations[0]!.fieldIds = [id(100)];
      },
      (value) => {
        value.operations[0]!.kind = "edit";
        value.operations[0]!.fieldIds = [id(3)];
      },
      (value) => {
        value.operations[0]!.readOnly = true;
      },
      (value) => {
        value.operations[1]!.readOnly = false;
      },
      (value) => {
        value.operations[2]!.fieldIds = [id(4)];
      },
      (value) => {
        value.operations[0]!.tableId = id(100);
      },
      (value) => {
        value.operations[0]!.name = "constructor.call";
      },
    ];
    for (const change of variants) {
      const value = definition();
      change(value);
      expect(() => parseDatasetDefinition(value)).toThrow();
    }
  });

  it("validates typed defaults and rejects metadata from another field type", () => {
    const cases: Array<[Partial<DatasetField>, boolean]> = [
      [{ type: "number", default: 12 }, true],
      [{ type: "number", default: "12" }, false],
      [{ type: "number", default: Infinity }, false],
      [{ type: "checkbox", default: false }, true],
      [{ type: "checkbox", default: 0 }, false],
      [{ type: "date", default: "2024-02-29" }, true],
      [{ type: "date", default: "2025-02-29" }, false],
      [{ type: "url", default: "https://example.test" }, true],
      [{ type: "url", default: "javascript:alert(1)" }, false],
      [{ type: "select", options: ["A", "B"], default: "B" }, true],
      [{ type: "select", options: ["A", "A"] }, false],
      [{ type: "select", options: ["A"], default: "B" }, false],
      [{ type: "multi-select", options: ["A"], default: ["A"] }, true],
      [{ type: "multi-select", options: ["A"], default: ["A", "A"] }, false],
      [{ type: "text", options: ["A"] }, false],
      [{ type: "text", default: null }, false],
      [{ type: "text", required: false, default: null }, true],
      [{ type: "attachment", default: "file-from-another-app" }, false],
    ];
    for (const [patch, valid] of cases) {
      const value = definition();
      Object.assign(value.tables[0]!.fields[1]!, patch);
      if (valid) expect(() => parseDatasetDefinition(value)).not.toThrow();
      else expect(() => parseDatasetDefinition(value)).toThrow();
    }
  });

  it("requires same-dataset relations to declared required unique scalar fields", () => {
    const value = definition();
    value.tables[0]!.fields.push({
      fieldId: id(8),
      name: "Parent",
      sqlColumn: "parent_id",
      type: "relation",
      required: false,
      unique: false,
      relation: { datasetId: id(1), tableId: id(2), fieldId: id(3), many: false },
    });
    expect(column(parseDatasetDefinition(value).tables[0]!.fields[2]).relation!.fieldId).toBe(
      id(3),
    );
    for (const patch of [
      { datasetId: id(100) },
      { tableId: id(100) },
      { fieldId: id(100) },
      { fieldId: id(4) },
    ]) {
      const changed = structuredClone(value);
      Object.assign(column(changed.tables[0]!.fields[2]).relation!, patch);
      expect(() => parseDatasetDefinition(changed)).toThrow();
    }
  });
});

describe("dataset buttons", () => {
  const button = { fieldId: id(20), name: "Send receipt", type: "button" as const };
  function withButton(): DatasetDefinition {
    const value = definition();
    value.tables[0]!.fields.push({ ...button });
    value.tables.push({
      tableId: id(30),
      name: "Notes",
      sqlName: "notes",
      primaryKey: "id",
      fields: [
        {
          fieldId: id(31),
          name: "ID",
          sqlColumn: "id",
          type: "text",
          required: true,
          unique: true,
        },
        { fieldId: id(32), name: "Archive", type: "button" },
      ],
    });
    return value;
  }
  function approvedWithButton(): DatasetRevision {
    const result = revision();
    result.definition = withButton();
    result.definitionSha256 = hash(datasetDefinitionDigestContent(result.definition));
    result.revisionSha256 = hash(datasetRevisionDigestContent(result));
    return result;
  }

  it("parses a button as an id, a name and its type, with no column", () => {
    expect(parseDatasetDefinition(withButton()).tables[0]!.fields[2]).toEqual(button);
    for (const extra of [
      { sqlColumn: "send_receipt" },
      { required: false },
      { unique: false },
      { default: null },
      { options: ["Now"] },
      { relation: { datasetId: id(1), tableId: id(2), fieldId: id(3), many: false } },
    ]) {
      const value = withButton();
      Object.assign(value.tables[0]!.fields[2]!, extra);
      expect(() => parseDatasetDefinition(value)).toThrow();
    }
    for (const patch of [
      { name: "Name" },
      { fieldId: id(4) },
      { fieldId: id(2) },
      { fieldId: "button" },
      { name: "" },
    ]) {
      const value = withButton();
      Object.assign(value.tables[0]!.fields[2]!, patch);
      expect(() => parseDatasetDefinition(value)).toThrow();
    }
  });

  it("refuses an operation that lists a button, in a definition, an approval, a binding, and a description", () => {
    const approved = approvedWithButton();
    expect(parseDatasetRevision(approved)).toEqual(approved);
    for (const kind of ["create", "read", "edit", "action"] as const) {
      const allowed = withButton();
      allowed.operations[0] = {
        ...allowed.operations[0]!,
        kind,
        readOnly: kind === "read",
        fieldIds: [id(4)],
      };
      expect(parseDatasetDefinition(allowed).operations[0]!.fieldIds).toEqual([id(4)]);
      const listed = structuredClone(allowed);
      listed.operations[0]!.fieldIds.push(id(20));
      expect(() => parseDatasetDefinition(listed)).toThrow();
      expect(() => parseDatasetRevision({ ...approved, definition: listed })).toThrow();
    }
    expect(() =>
      parseDatasetBinding(
        { ...binding(approved), createFields: [{ operationId: id(5), fieldIds: [id(20)] }] },
        approved,
      ),
    ).toThrow();
    const description = describeApprovedDataset(approved, approved.definition.operations);
    expect(() =>
      parseDatasetDescription({
        ...description,
        operations: [{ ...description.operations[1]!, fieldIds: [id(3), id(20)] }],
      }),
    ).toThrow();
  });

  it("refuses a relation to a button", () => {
    const value = withButton();
    value.tables[0]!.fields.push({
      fieldId: id(8),
      name: "Parent",
      sqlColumn: "parent_id",
      type: "relation",
      required: false,
      unique: false,
      relation: { datasetId: id(1), tableId: id(2), fieldId: id(3), many: false },
    });
    expect(parseDatasetDefinition(value)).toBeTruthy();
    column(value.tables[0]!.fields[3]).relation!.fieldId = id(20);
    expect(() => parseDatasetDefinition(value)).toThrow();
  });

  it("describes a visible table's buttons, though no operation lists them", () => {
    const approved = approvedWithButton(),
      [submit, list] = approved.definition.operations;
    const helper = describeApprovedDataset(approved, [list!]);
    expect(helper.tables).toEqual([
      {
        tableId: id(2),
        name: "People",
        primaryKeyFieldId: id(3),
        fields: [
          { fieldId: id(3), name: "Record ID", type: "text", required: true, unique: true },
          { fieldId: id(4), name: "Name", type: "text", required: true, unique: false },
          button,
        ],
      },
    ]);
    expect(parseDatasetDescription(helper)).toEqual(helper);
    for (const primaryKeyFieldId of [id(4), id(20), id(99)]) {
      expect(() =>
        parseDatasetDescription({
          ...helper,
          tables: [{ ...helper.tables[0]!, primaryKeyFieldId }],
        }),
      ).toThrow();
    }
    const link = describeApprovedDataset(approved, [submit!]);
    expect(link.tables[0]!.fields.map((field) => field.fieldId)).toEqual([id(4), id(20)]);
    expect(parseDatasetDescription(link)).toEqual(link);
    expect(JSON.stringify(link)).not.toContain("Archive");
    expect(describeApprovedDataset(approved, []).tables).toEqual([]);
    expect(() =>
      parseDatasetDescription({
        ...link,
        tables: [
          {
            ...link.tables[0]!,
            fields: [link.tables[0]!.fields[0]!, { ...button, sqlColumn: "send_receipt" }],
          },
        ],
      }),
    ).toThrow();
  });

  it("keeps access when a revision adds, renames or removes a button", () => {
    const before = revision(),
      after = approvedWithButton();
    after.revision = 2;
    after.definition.tables.pop();
    expect(datasetRevisionsPreserveAccess(before, after)).toBe(true);
    const renamed = structuredClone(after);
    renamed.definition.tables[0]!.fields[2]!.name = "Email receipt";
    expect(datasetRevisionsPreserveAccess(after, renamed)).toBe(true);
    expect(datasetRevisionsPreserveAccess(after, before)).toBe(true);
    const changedSource = structuredClone(after);
    changedSource.operationsSha256 = "e".repeat(64);
    expect(datasetRevisionsPreserveAccess(before, changedSource)).toBe(false);
  });

  it("supports directional additive evolution only when generatedSources is verified", () => {
    const base = revision();
    const table = base.definition.tables[0]!;
    table.fields.push({
      fieldId: id(30),
      name: "Stage",
      sqlColumn: "stage",
      type: "select",
      required: true,
      unique: false,
      default: "Open",
      options: ["Open", "Closed"],
    });
    const ownerRead = {
      operationId: id(31),
      name: "owner_read",
      label: "Owner read",
      tableId: table.tableId,
      kind: "read" as const,
      access: "owner" as const,
      readOnly: true,
      fieldIds: [id(3), id(4), id(30)],
    };
    base.definition.operations.push(ownerRead);

    const added = structuredClone(base);
    added.revision = 2;
    added.schemaSha256 = "1".repeat(64);
    added.operationsSha256 = "2".repeat(64);
    const addedField = {
      fieldId: id(32),
      name: "Notes",
      sqlColumn: "notes",
      type: "text" as const,
      required: false,
      unique: false,
    };
    added.definition.tables[0]!.fields.push(addedField);
    added.definition.operations.find((op) => op.operationId === id(31))!.fieldIds.push(id(32));
    // Without host-verified generatedSources, schema/operations changes remain strict.
    expect(datasetRevisionsPreserveAccess(base, added)).toBe(false);
    // With verified generatedSources, adding an optional column is directional: forward true, reverse false.
    expect(datasetRevisionsPreserveAccess(base, added, { generatedSources: true })).toBe(true);
    expect(datasetRevisionsPreserveAccess(added, base, { generatedSources: true })).toBe(false);

    // Adding a required column with default, relaxing required, and adding select options preserve access.
    const relaxed = structuredClone(added);
    relaxed.definition.tables[0]!.fields.push({
      fieldId: id(33),
      name: "Priority",
      sqlColumn: "priority",
      type: "text",
      required: true,
      unique: false,
      default: "Normal",
    });
    const stageField = datasetColumnFields(relaxed.definition.tables[0]!).find(
      (field) => field.fieldId === id(30),
    )!;
    stageField.required = false;
    stageField.options = ["Open", "Pending", "Closed"];
    expect(datasetRevisionsPreserveAccess(base, relaxed, { generatedSources: true })).toBe(true);

    // Rejects adding a required column without default.
    const requiredNoDefault = structuredClone(added);
    requiredNoDefault.definition.tables[0]!.fields.push({
      fieldId: id(34),
      name: "Code",
      sqlColumn: "code",
      type: "text",
      required: true,
      unique: false,
    });
    expect(
      datasetRevisionsPreserveAccess(base, requiredNoDefault, { generatedSources: true }),
    ).toBe(false);

    // Rejects adding a unique column with a non-null default (second pinned create would hit UNIQUE).
    const uniqueWithDefault = structuredClone(added);
    uniqueWithDefault.definition.tables[0]!.fields.push({
      fieldId: id(36),
      name: "Sku",
      sqlColumn: "sku",
      type: "text",
      required: false,
      unique: true,
      default: "SKU-0",
    });
    expect(
      datasetRevisionsPreserveAccess(base, uniqueWithDefault, { generatedSources: true }),
    ).toBe(false);

    // Rejects adding a non-null default onto an existing unique column.
    const existingUniqueBase = structuredClone(base);
    existingUniqueBase.definition.tables[0]!.fields.push({
      fieldId: id(37),
      name: "Code",
      sqlColumn: "code",
      type: "text",
      required: false,
      unique: true,
    });
    const existingUniqueDefaulted = structuredClone(existingUniqueBase);
    existingUniqueDefaulted.revision = 2;
    existingUniqueDefaulted.schemaSha256 = "1".repeat(64);
    existingUniqueDefaulted.operationsSha256 = "2".repeat(64);
    datasetColumnFields(existingUniqueDefaulted.definition.tables[0]!).find(
      (field) => field.fieldId === id(37),
    )!.default = "CODE-0";
    expect(
      datasetRevisionsPreserveAccess(existingUniqueBase, existingUniqueDefaulted, {
        generatedSources: true,
      }),
    ).toBe(false);

    // Rejects removing a select option.
    const removedOption = structuredClone(added);
    datasetColumnFields(removedOption.definition.tables[0]!).find(
      (field) => field.fieldId === id(30),
    )!.options = ["Open"];
    expect(datasetRevisionsPreserveAccess(base, removedOption, { generatedSources: true })).toBe(
      false,
    );

    // Rejects tightening required false -> true.
    const optionalBase = structuredClone(base);
    optionalBase.definition.tables[0]!.fields.push({
      fieldId: id(35),
      name: "Subtitle",
      sqlColumn: "subtitle",
      type: "text",
      required: false,
      unique: false,
    });
    const tightened = structuredClone(optionalBase);
    tightened.revision = 2;
    tightened.schemaSha256 = "1".repeat(64);
    tightened.operationsSha256 = "2".repeat(64);
    datasetColumnFields(tightened.definition.tables[0]!).find(
      (field) => field.fieldId === id(35),
    )!.required = true;
    expect(
      datasetRevisionsPreserveAccess(optionalBase, tightened, { generatedSources: true }),
    ).toBe(false);

    // Rejects widening non-owner (link/helper) operation fieldIds.
    const widenedLink = structuredClone(added);
    widenedLink.definition.operations.find((op) => op.operationId === id(5))!.fieldIds.push(id(32));
    expect(datasetRevisionsPreserveAccess(base, widenedLink, { generatedSources: true })).toBe(
      false,
    );
  });
});

describe("approved dataset consumer bindings", () => {
  it("pins exact dataset, revision, digest and declared operation subset", () => {
    const approved = revision();
    const request = binding(approved);
    request.operationIds = [id(5)];
    expect(parseDatasetBinding(request, approved)).toEqual(request);
    for (const patch of [
      { datasetId: id(100) },
      { revision: 2 },
      { revisionSha256: "d".repeat(64) },
      { operationIds: [id(100)] },
      { operationIds: [id(5), id(5)] },
      { schemaSql: "DROP TABLE people" },
      { operationIds: [] },
    ]) {
      expect(() => parseDatasetBinding({ ...request, ...patch }, approved)).toThrow();
    }
    const competitor = { ...approved, schemaSha256: "e".repeat(64) };
    competitor.revisionSha256 = hash(datasetRevisionDigestContent(competitor));
    expect(() => parseDatasetBinding(request, competitor)).toThrow();
  });

  it("intersects binding and trusted caller policy without granting helper source editing", () => {
    const approved = revision();
    const request = binding(approved);
    expect(
      effectiveDatasetOperations(request, approved, {
        kind: "link",
        grantId: "g",
        principalId: "p",
      }).map((operation) => operation.name),
    ).toEqual(["submit"]);
    expect(
      effectiveDatasetOperations(request, approved, {
        kind: "named",
        userId: "u",
        grantId: "g",
        access: "view",
        helper: true,
      }).map((operation) => operation.name),
    ).toEqual(["submit", "list"]);
    expect(
      effectiveDatasetOperations(request, approved, {
        kind: "named",
        userId: "u",
        grantId: "g",
        access: "edit",
        helper: false,
      }).map((operation) => operation.name),
    ).toEqual(["submit"]);
    request.operationIds = [id(5)];
    expect(
      effectiveDatasetOperations(request, approved, { kind: "owner", userId: "u" }).map(
        (operation) => operation.name,
      ),
    ).toEqual(["submit"]);
  });

  it("validates the revision envelope but never mistakes a digest for owner approval", () => {
    const approved = revision();
    expect(parseDatasetRevision(approved)).toEqual(approved);
    for (const patch of [
      { datasetId: id(100) },
      { revision: 0 },
      { revision: 1.5 },
      { revisionSha256: "a".repeat(64) + "\n" },
      { approved: true },
    ]) {
      expect(() => parseDatasetRevision({ ...approved, ...patch })).toThrow();
    }
    expect(datasetRevisionDigestContent({ ...approved, revisionSha256: "d".repeat(64) })).toBe(
      datasetRevisionDigestContent(approved),
    );
  });
});

it("permits only display names and source locations in access-preserving revisions", () => {
  const before = revision(),
    after = structuredClone(before);
  after.revision = 2;
  after.revisionSha256 = "a".repeat(64);
  after.definitionSha256 = "d".repeat(64);
  after.definition.name = "Fundraiser";
  after.definition.tables[0].name = "Registrations";
  after.definition.tables[0].fields[1].name = "Full name";
  after.definition.schemaPath = "revision-2/schema.sql";
  after.definition.operationsPath = "revision-2/operations.js";
  expect(datasetRevisionsPreserveAccess(before, after)).toBe(true);
  const changes: Array<(value: DatasetRevision) => void> = [
    (value) => {
      value.schemaSha256 = "e".repeat(64);
    },
    (value) => {
      value.operationsSha256 = "e".repeat(64);
    },
    (value) => {
      column(value.definition.tables[0].fields[1]).required = false;
    },
    (value) => {
      column(value.definition.tables[0].fields[1]).unique = true;
    },
    (value) => {
      column(value.definition.tables[0].fields[1]).default = "changed";
    },
    (value) => {
      value.definition.tables[0].fields[1].type = "number";
    },
    (value) => {
      column(value.definition.tables[0].fields[1]).sqlColumn = "other";
    },
    (value) => {
      value.definition.operations[0].fieldIds.push(id(3));
    },
    (value) => {
      value.definition.operations[0].access = "owner";
    },
    (value) => {
      value.definition.operations[0].name = "other";
    },
    (value) => {
      value.definition.operations[0].label = "Other";
    },
    (value) => {
      value.definition.operations[0].readOnly = true;
      value.definition.operations[0].kind = "read";
    },
  ];
  for (const change of changes) {
    const changed = structuredClone(after);
    change(changed);
    expect(datasetRevisionsPreserveAccess(before, changed)).toBe(false);
  }
});

it("allows only the explicitly approved link reads and their exact fields", () => {
  const approved = revision();
  approved.operationsSha256 = hash(generateDatasetOperations(approved.definition));
  approved.definitionSha256 = hash(datasetDefinitionDigestContent(approved.definition));
  approved.revisionSha256 = hash(datasetRevisionDigestContent(approved));
  const request = binding(approved);
  request.linkReads = [{ operationId: id(6), fieldIds: [id(3), id(4)] }];
  const caller = { kind: "link" as const, grantId: "g", principalId: "p" };
  expect(effectiveDatasetOperations(request, approved, caller)).toEqual([
    approved.definition.operations[0],
    { ...approved.definition.operations[1], access: "link" },
  ]);
  const capability = resolveAppDatasetCapability(request, approved);
  expect(verifyAppDatasetCapability(capability, approved)).toEqual(capability);
  expect(
    capability.operations.find((operation) => operation.operationId === id(6))?.fields,
  ).toEqual([
    { fieldId: id(3), name: "Record ID" },
    { fieldId: id(4), name: "Name" },
  ]);
  for (const linkReads of [
    [{ operationId: id(5), fieldIds: [id(4)] }],
    [{ operationId: id(7), fieldIds: [] }],
    [{ operationId: id(99), fieldIds: [] }],
    [{ operationId: id(6), fieldIds: [id(3), id(4), id(99)] }],
    [{ operationId: id(6), fieldIds: [id(4)] }],
  ])
    expect(() => parseDatasetBinding({ ...request, linkReads }, approved)).toThrow();
  expect(() => parseDatasetBinding({ ...request, operationIds: [id(5)] }, approved)).toThrow();
  expect(
    effectiveDatasetOperations({ ...request, linkReads: [] }, approved, caller).map(
      (operation) => operation.name,
    ),
  ).toEqual(["submit"]);
});

it("rejects authored reads and reads omitting the primary key even with exact field approval", () => {
  const approved = revision(),
    request = binding(approved);
  request.linkReads = [{ operationId: id(6), fieldIds: [id(3), id(4)] }];
  expect(() => parseDatasetBinding(request, approved)).toThrow();
  approved.definition.operations[1]!.fieldIds = [id(4)];
  approved.operationsSha256 = hash(generateDatasetOperations(approved.definition));
  approved.definitionSha256 = hash(datasetDefinitionDigestContent(approved.definition));
  approved.revisionSha256 = hash(datasetRevisionDigestContent(approved));
  request.revisionSha256 = approved.revisionSha256;
  request.linkReads[0]!.fieldIds = [id(4)];
  expect(() => parseDatasetBinding(request, approved)).toThrow();
});
it("gives named app recipients approved reads alongside link creates without helper access", () => {
  const approved = revision();
  approved.operationsSha256 = hash(generateDatasetOperations(approved.definition));
  approved.definitionSha256 = hash(datasetDefinitionDigestContent(approved.definition));
  approved.revisionSha256 = hash(datasetRevisionDigestContent(approved));
  const request = {
    ...binding(approved),
    linkReads: [{ operationId: id(6), fieldIds: [id(3), id(4)] }],
  };
  expect(
    effectiveDatasetOperations(request, approved, {
      kind: "named",
      userId: "u",
      grantId: "g",
      access: "view",
      helper: false,
    }).map((operation) => operation.name),
  ).toEqual(["submit", "list"]);
});

it("preserves the generator marker through filtered descriptions and includes it in revision identity", () => {
  const approved = revision();
  const unmarkedDefinition = approved.definitionSha256;
  const unmarkedRevision = approved.revisionSha256;
  column(approved.definition.tables[0]!.fields[0]).generated = "record-id";
  approved.definitionSha256 = hash(datasetDefinitionDigestContent(approved.definition));
  approved.revisionSha256 = hash(datasetRevisionDigestContent(approved));
  expect(approved.definitionSha256).not.toBe(unmarkedDefinition);
  expect(approved.revisionSha256).not.toBe(unmarkedRevision);
  const reads = approved.definition.operations.filter((operation) => operation.kind === "read");
  const described = parseDatasetDescription(describeApprovedDataset(approved, reads));
  expect(datasetColumnFields(described.tables[0]!)[0]!.generated).toBe("record-id");
  const hidden = parseDatasetDescription(
    describeApprovedDataset(approved, [{ ...reads[0]!, fieldIds: [id(4)] }]),
  );
  expect(hidden.tables[0]!.primaryKeyFieldId).toBeUndefined();
  expect(datasetColumnFields(hidden.tables[0]!).every((field) => !field.generated)).toBe(true);
  const malformed = structuredClone(described);
  delete malformed.tables[0]!.primaryKeyFieldId;
  expect(() => parseDatasetDescription(malformed)).toThrow();
});

it("rejects generated identity markers on other fields and user-supplied keys", () => {
  const value = definition();
  const primary = column(value.tables[0]!.fields[0]);
  primary.generated = "record-id";
  expect(parseDatasetDefinition(value)).toEqual(value);
  for (const patch of [
    { type: "number" },
    { required: false },
    { unique: false },
    { default: "fixed" },
    { generated: false },
  ]) {
    const invalid = structuredClone(value);
    Object.assign(invalid.tables[0]!.fields[0]!, patch);
    expect(() => parseDatasetDefinition(invalid)).toThrow();
  }
  const invalid = structuredClone(value);
  column(invalid.tables[0]!.fields[1]).generated = "record-id";
  column(invalid.tables[0]!.fields[1]).unique = true;
  expect(() => parseDatasetDefinition(invalid)).toThrow();
  value.operations[0]!.fieldIds.push(primary.fieldId);
  expect(() => parseDatasetDefinition(value)).toThrow();
});

it("does not grant an automation the app's approved link reads", () => {
  const approved = revision();
  approved.operationsSha256 = hash(generateDatasetOperations(approved.definition));
  approved.revisionSha256 = hash(datasetRevisionDigestContent(approved));
  const request = {
    ...binding(approved),
    linkReads: [{ operationId: id(6), fieldIds: [id(3), id(4)] }],
  };
  expect(
    effectiveDatasetOperations(request, approved, {
      kind: "automation",
      automationId: "collection:people#notify",
    }).map((operation) => operation.name),
  ).toEqual(["submit"]);
});

it.each([
  ["schema.sql", "."],
  ["revisions/2-original/schema.sql", "revisions/2-original"],
  ["revisions/2-paris/schema.sql", "revisions/2-paris"],
  ["Budget/revisions/3-reviewed/schema.sql", "Budget/revisions/3-reviewed"],
  ["Budget/schema.sql", "Budget"],
  ["trip/Budget/schema.sql", "trip/Budget"],
  ["trip/Budget/revisions/2-00000000-0000-4000-8000-000000000099/schema.sql", "trip/Budget"],
  ["trip/Budget/revisions/3-00000000-0000-4000-8000-000000000098/schema.sql", "trip/Budget"],
  ["revisions/Budget/schema.sql", "revisions/Budget"],
  [
    "trip/revisions/Budget/revisions/3-00000000-0000-4000-8000-000000000098/schema.sql",
    "trip/revisions/Budget",
  ],
  ["revisions/2-00000000-0000-4000-8000-000000000099/schema.sql", "."],
])("locates the base folder of %s", (schemaPath, folder) => {
  expect(datasetBaseFolder({ schemaPath })).toBe(folder);
});

describe("self-remedying dataset validation errors", () => {
  it("names the exact broken field and rule in dataset definitions and bindings", () => {
    const readOnlyCreate = definition();
    readOnlyCreate.operations[0]!.readOnly = true;
    expect(() => parseDatasetDefinition(readOnlyCreate)).toThrow(
      /operations\[0\] \(submit\): readOnly must be false when kind is "create"/,
    );

    const editPrimary = definition();
    editPrimary.operations[0]!.kind = "edit";
    editPrimary.operations[0]!.fieldIds = [id(3)];
    expect(() => parseDatasetDefinition(editPrimary)).toThrow(
      /operations\[0\] \(submit\)\.fieldIds must not include primaryKey column "id" on an "edit" operation/,
    );

    const createGenerated = definition();
    column(createGenerated.tables[0]!.fields[0]).generated = "record-id";
    createGenerated.operations[0]!.fieldIds = [id(3), id(4)];
    expect(() => parseDatasetDefinition(createGenerated)).toThrow(
      /operations\[0\] \(submit\)\.fieldIds must not include generated record-id field "Record ID" on a "create" operation/,
    );

    expect(() => parseDatasetDefinition({ ...definition(), unexpectedKey: true })).toThrow(
      /unknown field\(s\): "unexpectedKey".*Allowed fields:/,
    );

    const approved = revision();
    expect(() => parseDatasetBinding({ ...binding(approved), revision: 2 }, approved)).toThrow(
      /dataset binding revision \(2\) or revisionSha256 does not match the approved revision \(1\)/,
    );
    expect(() =>
      parseDatasetBinding({ ...binding(approved), operationIds: [id(99)] }, approved),
    ).toThrow(/operationId that is not in the approved revision/);
  });
});

it("computes RFC 4122 UUIDv5 deterministically in pure TypeScript", () => {
  const DNS_NAMESPACE = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
  expect(uuidv5(DNS_NAMESPACE, "www.widgets.com")).toBe("21f7f8de-8051-5b89-8680-0195ef798b6a");
  expect(uuidv5(DNS_NAMESPACE, "python.org")).toBe("886313e1-3b8a-5372-9b90-0c9aee199e5d");
  expect(() => uuidv5("not-a-uuid", "x")).toThrow();
});

it("normalizes formatVersion 2 slug-based dataset definitions deterministically", () => {
  const v2 = {
    formatVersion: 2,
    datasetId: id(1),
    name: "Expenses",
    tables: [
      {
        sqlName: "categories",
        primaryKey: "id",
        fields: [
          { sqlColumn: "id", type: "text" },
          { sqlColumn: "title", name: "Title", type: "text", required: true },
        ],
      },
      {
        name: "Expense rows",
        sqlName: "expenses",
        primaryKey: "id",
        fields: [
          { sqlColumn: "id", type: "text" },
          { sqlColumn: "amount", name: "Amount", type: "number", required: true },
          {
            sqlColumn: "category_id",
            type: "relation",
            relation: { table: "categories", field: "id" },
          },
          { name: "Approve", type: "button" },
        ],
      },
    ],
    operations: [
      {
        name: "listExpenses",
        table: "expenses",
        kind: "read",
        fields: ["id", "amount", "category_id"],
      },
      {
        name: "addExpense",
        label: "Add expense",
        table: "expenses",
        kind: "create",
        access: "link",
        fields: ["id", "amount"],
      },
      { name: "deleteExpense", table: "expenses", kind: "delete" },
    ],
  };

  const canonical = parseDatasetDefinition(v2, { descriptorPath: "budget/expenses/dataset.json" });
  for (const access of ["owner", "link", "helper"]) {
    const input = { ...v2, operations: [{ ...v2.operations[0], profile: "bulk", access }] };
    if (access === "owner") {
      expect(parseDatasetDefinition(input).operations[0]!.profile).toBe("bulk");
    } else {
      expect(() => parseDatasetDefinition(input)).toThrow(/bulk.*owner/i);
    }
  }
  expect(canonical.formatVersion).toBe(1);
  expect(canonical.schemaPath).toBe("budget/expenses/schema.sql");
  expect(canonical.operationsPath).toBe("budget/expenses/operations.js");
  expect(canonical.tables[0]!.tableId).toBe(uuidv5(id(1), "table:categories"));
  expect(canonical.tables[1]!.fields[0]).toMatchObject({
    fieldId: uuidv5(id(1), "field:expenses:id"),
    required: true,
    unique: true,
  });
  expect(column(canonical.tables[1]!.fields[2]).relation).toEqual({
    datasetId: id(1),
    tableId: uuidv5(id(1), "table:categories"),
    fieldId: uuidv5(id(1), "field:categories:id"),
    many: false,
  });
  expect(canonical.operations[0]).toMatchObject({
    operationId: uuidv5(id(1), "op:listExpenses"),
    access: "owner",
    readOnly: true,
    label: "listExpenses",
  });
  expect(canonical.operations[1]).toMatchObject({
    access: "link",
    readOnly: false,
    label: "Add expense",
  });
  expect(canonical.operations[2]!.fieldIds).toEqual([]);

  // Display-name edits and field reordering preserve stable derived UUIDv5 IDs.
  const renamed = structuredClone(v2);
  renamed.tables[1]!.fields[1]!.name = "Total USD";
  renamed.tables[1]!.fields.push({ sqlColumn: "note", type: "text" } as never);
  const canonicalRenamed = parseDatasetDefinition(renamed, {
    descriptorPath: "budget/expenses/dataset.json",
  });
  expect(canonicalRenamed.tables[1]!.fields[1]!.fieldId).toBe(
    canonical.tables[1]!.fields[1]!.fieldId,
  );
  expect(canonicalRenamed.operations[0]!.operationId).toBe(canonical.operations[0]!.operationId);

  // Refuses traversal, nested schema folder, wildcards, missing datasetId, and mixed table/fields selectors.
  expect(
    parseDatasetDefinition(
      { ...v2, schemaPath: `revisions/2-${id(99)}/schema.sql` },
      { descriptorPath: "budget/expenses/dataset.json" },
    ).schemaPath,
  ).toBe(`budget/expenses/revisions/2-${id(99)}/schema.sql`);

  for (const broken of [
    { ...v2, datasetId: undefined },
    { ...v2, schemaPath: "../escape.sql" },
    { ...v2, schemaPath: "sql/schema.sql" },
    { ...v2, operationsPath: "/abs.js" },
    {
      ...v2,
      operations: [{ name: "bad", table: "expenses", kind: "read", fields: ["*"] }],
    },
    {
      ...v2,
      operations: [{ name: "bad", table: "missing", kind: "read", fields: ["id"] }],
    },
    {
      ...v2,
      operations: [{ name: "bad", table: "expenses", kind: "read", fields: ["Approve"] }],
    },
    {
      ...v2,
      operations: [
        { name: "bad", table: "expenses", tableId: id(9), kind: "read", fields: ["id"] },
      ],
    },
    {
      ...v2,
      tables: [
        {
          sqlName: "t",
          primaryKey: "id",
          fields: [{ sqlColumn: "id", type: "text", required: false }],
        },
      ],
      operations: [{ name: "r", table: "t", kind: "read", fields: ["id"] }],
    },
  ]) {
    expect(() =>
      parseDatasetDefinition(broken, { descriptorPath: "budget/expenses/dataset.json" }),
    ).toThrow();
  }

  // Enforces the canonical 256 KB metadata budget even when the compact v2 input is smaller.
  const manyFields = Array.from({ length: 120 }, (_, i) => ({
    sqlColumn: `c_${i}`,
    type: "text",
  }));
  const bloatedV2 = {
    formatVersion: 2,
    datasetId: id(1),
    name: "Large",
    tables: [{ sqlName: "t", primaryKey: "c_0", fields: manyFields }],
    operations: Array.from({ length: 80 }, (_, i) => ({
      name: `read_${i}`,
      table: "t",
      kind: "read",
      fields: manyFields.map((f) => f.sqlColumn),
    })),
  };
  expect(Buffer.byteLength(JSON.stringify(bloatedV2), "utf8")).toBeLessThan(
    DATASET_METADATA_MAX_BYTES,
  );
  expect(() => parseDatasetDefinition(bloatedV2, { descriptorPath: "large/dataset.json" })).toThrow(
    /exceeding the 262144 byte limit/,
  );
});

it("resolves named operations and auto-pinned revisions from app.publish.json dataset references", () => {
  const approved = revision();
  const ref = parseAppDatasetReference({
    kind: "dataset",
    datasetPath: "budget/dataset.json",
    operations: ["submit", "list"],
    createFields: [{ operation: "submit", fields: ["name"] }],
  });
  const pinned = resolveAppDatasetReferenceBinding(ref, approved.datasetId, approved);
  expect(pinned).toEqual({
    kind: "dataset",
    datasetId: approved.datasetId,
    revision: approved.revision,
    revisionSha256: approved.revisionSha256,
    operationIds: [id(5), id(6)],
    createFields: [{ operationId: id(5), fieldIds: [id(4)] }],
  });

  // Unknown operation or field names and ambiguous field names produce clear errors.
  expect(() =>
    resolveAppDatasetReferenceBinding(
      parseAppDatasetReference({
        kind: "dataset",
        datasetPath: "budget/dataset.json",
        operations: ["doesNotExist"],
      }),
      approved.datasetId,
      approved,
    ),
  ).toThrow(/has no operation named "doesNotExist"/);

  const ambiguousApproved = structuredClone(approved);
  column(ambiguousApproved.definition.tables[0]!.fields[0]).name = "name";
  ambiguousApproved.definitionSha256 = hash(
    datasetDefinitionDigestContent(ambiguousApproved.definition),
  );
  ambiguousApproved.revisionSha256 = hash(datasetRevisionDigestContent(ambiguousApproved));
  expect(() =>
    resolveAppDatasetReferenceBinding(
      parseAppDatasetReference({
        kind: "dataset",
        datasetPath: "budget/dataset.json",
        operations: ["submit"],
        createFields: [{ operation: "submit", fields: ["name"] }],
      }),
      ambiguousApproved.datasetId,
      ambiguousApproved,
    ),
  ).toThrow(/ambiguous field name "name"/);

  // Invalid combinations are refused at parse time.
  for (const invalid of [
    { kind: "dataset", datasetPath: "budget/dataset.json", revision: 1, operations: ["submit"] },
    {
      kind: "dataset",
      datasetPath: "budget/dataset.json",
      revisionSha256: approved.revisionSha256,
      operations: ["submit"],
    },
    {
      kind: "dataset",
      datasetPath: "budget/dataset.json",
      operations: ["submit"],
      operationIds: [id(5)],
    },
    {
      kind: "dataset",
      datasetPath: "budget/dataset.json",
      operations: ["submit"],
      linkReads: [{ operationId: id(6), fieldIds: [id(3)] }],
    },
    {
      kind: "dataset",
      datasetPath: "budget/dataset.json",
      operations: ["submit"],
      createFields: [{ operation: "submit", fields: ["*"] }],
    },
  ]) {
    expect(() => parseAppDatasetReference(invalid)).toThrow();
  }
});

it("names a list by its id or its path, never both or neither", () => {
  expect(
    parseAppDatasetReference({ kind: "dataset", datasetId: id(1), operationIds: [id(5)] }),
  ).toEqual({ kind: "dataset", datasetId: id(1), operationIds: [id(5)] });
  for (const invalid of [
    { kind: "dataset", operationIds: [id(5)] },
    {
      kind: "dataset",
      datasetId: id(1),
      datasetPath: "budget/dataset.json",
      operationIds: [id(5)],
    },
  ]) {
    expect(() => parseAppDatasetReference(invalid)).toThrow(/either datasetPath or datasetId/);
  }
  expect(() =>
    parseAppDatasetReference({ kind: "dataset", datasetId: "not-an-id", operationIds: [id(5)] }),
  ).toThrow();
});

describe("row rules", () => {
  // Orders each visitor places and sees for themselves, kept by the optional "placed_by" column.
  function orders(changes: (draft: Record<string, unknown>[]) => void = () => {}) {
    const operations: Record<string, unknown>[] = [
      {
        name: "myOrders",
        table: "orders",
        kind: "read",
        access: "link",
        fields: ["id", "item"],
        rowFilter: { field: "placed_by", equals: "caller.id" },
      },
      {
        name: "placeOrder",
        table: "orders",
        kind: "create",
        access: "link",
        fields: ["item"],
        rowStamp: { field: "placed_by", value: "caller.id" },
      },
      {
        name: "cancelOrder",
        table: "orders",
        kind: "delete",
        access: "link",
        rowFilter: { field: "placed_by", equals: "caller.id" },
      },
      { name: "allOrders", table: "orders", kind: "read", fields: ["id", "item", "placed_by"] },
      { name: "reassign", table: "orders", kind: "edit", fields: ["placed_by"] },
    ];
    changes(operations);
    return {
      formatVersion: 2,
      datasetId: id(1),
      name: "Orders",
      tables: [
        {
          sqlName: "orders",
          primaryKey: "id",
          fields: [
            { sqlColumn: "id", type: "text" },
            { sqlColumn: "item", type: "text", required: true },
            { sqlColumn: "placed_by", type: "text" },
            { sqlColumn: "quantity", type: "number" },
          ],
        },
      ],
      operations,
    };
  }
  const owner = uuidv5(id(1), "field:orders:placed_by");

  it("resolves a rule's column to its field and keeps the rule in the definition", () => {
    const parsed = parseDatasetDefinition(orders());
    expect(parsed.operations[0]!.rowFilter).toEqual({ fieldId: owner, equals: "caller.id" });
    expect(parsed.operations[1]!.rowStamp).toEqual({ fieldId: owner, value: "caller.id" });
    expect(parseDatasetDefinition(parsed)).toEqual(parsed);
    const byId = parseDatasetDefinition(
      orders((ops) => {
        ops[0]!.rowFilter = { fieldId: owner, equals: "caller.grantId" };
      }),
    );
    expect(byId.operations[0]!.rowFilter).toEqual({ fieldId: owner, equals: "caller.grantId" });
  });

  it.each<[string, (ops: Record<string, unknown>[]) => void, RegExp]>([
    [
      "a filter on a create",
      (ops) => (ops[1]!.rowFilter = { field: "placed_by", equals: "caller.id" }),
      /rowFilter is only allowed/,
    ],
    [
      "a stamp on a read",
      (ops) => (ops[0]!.rowStamp = { field: "placed_by", value: "caller.id" }),
      /rowStamp is only allowed/,
    ],
    [
      "a caller value dohc doesn't know",
      (ops) => (ops[0]!.rowFilter = { field: "placed_by", equals: "caller.email" }),
      /"caller.id" or "caller.grantId"/,
    ],
    [
      "a number field",
      (ops) => (ops[0]!.rowFilter = { field: "quantity", equals: "caller.id" }),
      /optional text field/,
    ],
    [
      "a required field",
      (ops) => (ops[0]!.rowFilter = { field: "item", equals: "caller.id" }),
      /optional text field/,
    ],
    [
      "the record ID",
      (ops) => (ops[0]!.rowFilter = { field: "id", equals: "caller.id" }),
      /optional text field/,
    ],
    [
      "a public edit that writes the owner field",
      (ops) => (ops[4]!.access = "link"),
      /reassign.*must not include the field "myOrders" keeps/,
    ],
    [
      "a public create that writes the owner field",
      (ops) => {
        delete ops[1]!.rowStamp;
        ops[1]!.fields = ["item", "placed_by"];
      },
      /placeOrder.*Only owner operations can write it/,
    ],
    [
      "a create that also lists the field it stamps",
      (ops) => {
        ops[1]!.access = "owner";
        ops[1]!.fields = ["item", "placed_by"];
      },
      /must not include its rowStamp field/,
    ],
  ])("refuses %s", (_name, change, message) => {
    expect(() => parseDatasetDefinition(orders(change))).toThrow(message);
  });

  it("describes a rule only beside its field, so a caller never learns a field it can't see", () => {
    const parsed = parseDatasetDefinition(orders());
    const approved = { ...revision(), definition: parsed, datasetId: parsed.datasetId };
    const visitor = describeApprovedDataset(approved, parsed.operations.slice(0, 3));
    expect(
      visitor.operations.map((operation) => [operation.rowFilter, operation.rowStamp]),
    ).toEqual([
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
    ]);
    expect(parseDatasetDescription(visitor)).toEqual(visitor);
    // The owner sees every rule, so the Collection page can tell which creates need sign-in.
    const ownerView = describeApprovedDataset(approved, parsed.operations.slice(0, 3), {
      owner: true,
    });
    expect(
      ownerView.operations.map((operation) => operation.rowFilter ?? operation.rowStamp),
    ).toEqual(
      parsed.operations.slice(0, 3).map((operation) => operation.rowFilter ?? operation.rowStamp),
    );
    expect(ownerView.operations[1]!.rowStamp).toEqual({ fieldId: owner, value: "caller.id" });
    const all = describeApprovedDataset(approved, parsed.operations);
    expect(all.operations[0]!.rowFilter).toEqual({ fieldId: owner, equals: "caller.id" });
    expect(all.operations[1]!.rowStamp).toEqual({ fieldId: owner, value: "caller.id" });
    expect(parseDatasetDescription(all)).toEqual(all);
  });

  it("checks a web address before saving by the pattern the generated rules check", () => {
    // The rules' text is pinned by hash, so the shared pattern follows it, not the reverse.
    expect(generateDatasetOperations(parseDatasetDefinition(orders()))).toContain(
      `case 'url': return typeof value === 'string' && /${DATASET_WEB_ADDRESS.source}/${DATASET_WEB_ADDRESS.flags}.test(value);`,
    );
    for (const value of ["https://dohc.dev", "http://dohc.dev/a?b#c", "HTTPS://dohc.dev"])
      expect(isDatasetWebAddress(value)).toBe(true);
    for (const value of [
      "https:dohc.dev",
      "https:/dohc.dev",
      "ftp://dohc.dev",
      "https://do hc.dev",
    ])
      expect(isDatasetWebAddress(value)).toBe(false);
  });

  it("adds rule lines to generated operations only where a definition has rules", () => {
    const ruled = parseDatasetDefinition(orders());
    const plain = parseDatasetDefinition(
      orders((ops) => {
        delete ops[0]!.rowFilter;
        delete ops[1]!.rowStamp;
        delete ops[2]!.rowFilter;
      }),
    );
    const plainSource = generateDatasetOperations(plain);
    expect(plainSource).not.toContain("rowOwner");
    expect(generateDatasetOperations(ruled)).toContain("function rowOwner(");
    // Each rule line lands once, so a template edit can't silently drop one.
    const ruledSource = generateDatasetOperations(ruled);
    expect(ruledSource.match(/const owner = rowOwner\(ctx, operation\);/g)).toHaveLength(1);
    expect(ruledSource.match(/terms\.push\(q\(ownerField\.sqlColumn\) \+ ' = \?'\)/g)).toHaveLength(
      1,
    );
    expect(ruledSource.match(/supplied\.push\(\{field:ownerField,value:owner\}\)/g)).toHaveLength(
      1,
    );
    expect(ruledSource.match(/' AND ' \+ q\(ownerField\.sqlColumn\) \+ ' = \?'/g)).toHaveLength(1);
  });

  it("refuses a revision whose rules would run in custom operation code", () => {
    const definition = parseDatasetDefinition(orders());
    const input = { definition, revision: 1, schemaSql: "CREATE TABLE orders(id TEXT);" };
    expect(
      describeDatasetRevision({ ...input, operationSource: generateDatasetOperations(definition) })
        .operationsSha256,
    ).toBe(hash(generateDatasetOperations(definition)));
    expect(() =>
      describeDatasetRevision({ ...input, operationSource: "globalThis.operations = {};" }),
    ).toThrow(/Row rules need dohc's generated operations/);
  });

  it("accepts an app sign-in only as an optional link caller field", () => {
    const link = { kind: "link", principalId: "visitor", grantId: "share" };
    expect(parseAppBackendCaller(link)).toEqual(link);
    expect(parseAppBackendCaller({ ...link, appUserId: "user-1" })).toEqual({
      ...link,
      appUserId: "user-1",
    });
    for (const appUserId of ["", "x".repeat(65), 7])
      expect(() => parseAppBackendCaller({ ...link, appUserId })).toThrow();
    expect(() =>
      parseAppBackendCaller({
        kind: "named",
        userId: "u",
        grantId: "g",
        access: "view",
        helper: false,
        appUserId: "user-1",
      }),
    ).toThrow();
  });
});
