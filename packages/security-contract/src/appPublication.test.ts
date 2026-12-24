import { describe, expect, it } from "vitest";
import {
  diffAppCapabilities,
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
} from "./appPublication";
import { APP_DATASET_MAX_BINDINGS, parseDatasetAlias, type AppDatasetCapability } from "./dataset";
import { parseAppBackendInvokeRequest, parseAppBackendUploadMeta } from "./appBackend";
import type { AppExternalOperation } from "./appExternal";

const limits = { maxFiles: 512, maxMetadataBytes: 256 * 1024, maxBundleBytes: 32 * 1024 * 1024 };
const hash = "a".repeat(64);
const identity = (path: string) => ({ path, sha256: hash, byteLength: 1 });
function candidate(): AppPublicationCandidate {
  return {
    versionId: "main",
    appRoot: "app",
    entryPath: "app/main.ts",
    packageMap: {},
    sourceRevision: hash,
    sourceDigest: hash,
    dependencyLockDigest: hash,
    bundleDigest: hash,
    buildDigest: hash,
    compilerIdentity: { recipe: "dohc-closed-app-v3", version: "0.28.1", binarySha256: hash },
    inputs: [identity("app/main.ts")],
    dependencies: ["app/main.ts"],
    files: [{ ...identity("bundle.js"), contentType: "text/javascript; charset=utf-8" }],
    capabilities: [],
  };
}

describe("app capability diff", () => {
  const datasetId = "00000000-0000-4000-8000-000000000001";
  const operationId = "00000000-0000-4000-8000-000000000002";
  const fieldId = "00000000-0000-4000-8000-000000000003";
  const addedId = "00000000-0000-4000-8000-000000000004";
  const operation = {
    operationId,
    name: "submit",
    access: "owner" as const,
    readOnly: false,
    fields: [{ fieldId, name: "Name" }],
    display: { kind: "create" as const, label: "Sign up", fields: ["Name"], table: "People" },
  };
  const capability: AppDatasetCapability = {
    kind: "dataset",
    datasetId,
    revision: 1,
    revisionSha256: hash,
    name: "Orders",
    alias: "orders",
    operationIds: [operationId],
    operations: [operation],
    createFields: [{ operationId, fieldIds: [fieldId] }],
  };
  const previous = { capabilities: [capability] };
  const unchanged = {
    unchanged: true,
    addedDatasetIds: [],
    changedDatasetIds: [],
    addedOperationNames: {},
  };

  it.each([
    ["link reads", { linkReads: [{ operationId, fieldIds: [fieldId] }] }],
    ["operation access", { operations: [{ ...operation, access: "helper" }] }],
  ] satisfies Array<[string, Partial<AppDatasetCapability>]>)(
    "counts a change in %s",
    (_name, change) => {
      expect(
        diffAppCapabilities(previous, { capabilities: [{ ...capability, ...change }] }),
      ).toEqual({
        ...unchanged,
        unchanged: false,
        changedDatasetIds: [datasetId],
      });
    },
  );

  it("names newly added Collections and operations by their IDs", () => {
    expect(
      diffAppCapabilities(previous, {
        capabilities: [
          {
            ...capability,
            operationIds: [operationId, addedId],
            operations: [
              ...capability.operations,
              { ...operation, operationId: addedId, name: "list" },
            ],
          },
          { ...capability, datasetId: addedId },
        ],
      }),
    ).toEqual({
      unchanged: false,
      addedDatasetIds: [addedId],
      changedDatasetIds: [datasetId],
      addedOperationNames: { [datasetId]: ["list"], [addedId]: ["submit"] },
    });
  });

  it("compares the entire external request declaration", () => {
    const external: AppExternalOperation = {
      name: "notify",
      method: "POST",
      host: "example.com",
      path: "/send",
      query: {},
      headers: {},
      body: { message: "{{message}}", format: "text" },
      params: { message: { type: "string", maxLength: 80 } },
      secret: { name: "TOKEN", header: "authorization", prefix: "Bearer " },
      response: { maxBytes: 1024 },
      access: "owner",
    };
    const declared = { ...previous, external: [external] };
    expect(
      diffAppCapabilities(declared, {
        ...previous,
        external: [{ ...external, body: { format: "text", message: "{{message}}" } }],
      }),
    ).toEqual(unchanged);
    expect(diffAppCapabilities(declared, previous).unchanged).toBe(false);
    for (const change of [
      { body: { format: "html" } },
      { secret: { ...external.secret, name: "OTHER" } },
      { response: { maxBytes: 2048 } },
    ]) {
      expect(
        diffAppCapabilities(declared, { ...previous, external: [{ ...external, ...change }] })
          .unchanged,
      ).toBe(false);
    }
  });
});

describe("work summary", () => {
  it("counts adding or dropping it as changed reach", () => {
    const plain = candidate();
    const asking = { ...plain, workSummary: true as const };
    expect(diffAppCapabilities(plain, asking).unchanged).toBe(false);
    expect(diffAppCapabilities(asking, plain).unchanged).toBe(false);
    expect(diffAppCapabilities(asking, { ...asking }).unchanged).toBe(true);
  });
});

describe("agent messages", () => {
  it("counts adding or dropping it as changed reach", () => {
    const plain = candidate();
    const asking = { ...plain, agent: true as const };
    expect(diffAppCapabilities(plain, asking).unchanged).toBe(false);
    expect(diffAppCapabilities(asking, plain).unchanged).toBe(false);
    expect(diffAppCapabilities(asking, { ...asking }).unchanged).toBe(true);
  });
});

describe("visitor sign-in", () => {
  it("accepts only true, binds it into the candidate, and counts a change as changed reach", () => {
    expect(parseAppPublicationCandidate({ ...candidate(), signIn: true }, limits)).toEqual({
      ...candidate(),
      signIn: true,
    });
    for (const value of [false, 1, "true", null])
      expect(() =>
        parseAppPublicationCandidate({ ...candidate(), signIn: value }, limits),
      ).toThrow();
    const asking = { ...candidate(), signIn: true as const };
    expect(diffAppCapabilities(candidate(), asking).unchanged).toBe(false);
    expect(diffAppCapabilities(asking, candidate()).unchanged).toBe(false);
  });
});

describe("bundle files", () => {
  it.each([
    [
      "another bundle file",
      [{ ...identity("page.html"), contentType: "text/html; charset=utf-8" }],
    ],
  ])("rejects %s", (_name, extra) => {
    const value = candidate();
    value.files = [...value.files, ...extra];
    expect(() => parseAppPublicationCandidate(value, limits)).toThrow();
  });
});

describe("dataset publication inventory", () => {
  const datasetId = "00000000-0000-4000-8000-000000000001";
  const operationId = "00000000-0000-4000-8000-000000000002";
  function datasetCandidate(): AppPublicationCandidate {
    const value = candidate();
    value.inputs = [identity("app/main.ts")];
    value.dependencies = ["app/main.ts"];
    value.files = value.files.filter((file) => file.path === "bundle.js");
    value.capabilities = [
      {
        kind: "dataset",
        name: "Orders",
        datasetId,
        revision: 1,
        revisionSha256: hash,
        operationIds: [operationId],
        operations: [{ operationId, name: "submit", access: "link", readOnly: false }],
      },
    ];
    return value;
  }

  it("refuses Review app's display words in a candidate, which is what an approval binds", () => {
    const value = datasetCandidate();
    const shown = {
      ...value,
      capabilities: value.capabilities.map((capability) =>
        capability.kind === "dataset"
          ? {
              ...capability,
              operations: capability.operations.map((operation) => ({
                ...operation,
                display: { kind: "create" as const, label: "Submit", fields: ["Name"] },
              })),
            }
          : capability,
      ),
    };
    expect(() => parseAppPublicationCandidate(shown, limits)).toThrow(/capability/);
  });

  it("rejects combined dataset and document collection authority", () => {
    const value = datasetCandidate();
    value.capabilities.push({
      kind: "collection-create",
      collectionPath: "app/responses",
      schemaSha256: hash,
      allowedFields: ["name"],
      requiredFields: [],
      readFields: [],
    });
    expect(() => parseAppPublicationCandidate(value, limits)).toThrow(/capabilities/);
  });

  it("supports up to 16 aliased dataset capabilities sorted deterministically by datasetId", () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const makeCap = (n: number, alias?: string) => ({
      kind: "dataset" as const,
      ...(alias === undefined ? {} : { alias }),
      name: `Collection ${n}`,
      datasetId: id(n),
      revision: 1,
      revisionSha256: hash,
      operationIds: [operationId],
      operations: [{ operationId, name: "submit", access: "owner" as const, readOnly: false }],
    });
    const value = datasetCandidate();
    value.capabilities = [makeCap(20, "workouts"), makeCap(10, "expenses")];
    const parsed = parseAppPublicationCandidate(value, limits);
    expect(
      parsed.capabilities.map((cap) => (cap.kind === "dataset" ? [cap.alias, cap.datasetId] : [])),
    ).toEqual([
      ["expenses", id(10)],
      ["workouts", id(20)],
    ]);

    // Missing alias on multi-dataset capability is refused.
    const missingAlias = datasetCandidate();
    missingAlias.capabilities = [makeCap(10, "expenses"), makeCap(20)];
    expect(() => parseAppPublicationCandidate(missingAlias, limits)).toThrow(/capabilities/);

    // Duplicate alias or duplicate datasetId is refused.
    const dupAlias = datasetCandidate();
    dupAlias.capabilities = [makeCap(10, "expenses"), makeCap(20, "expenses")];
    expect(() => parseAppPublicationCandidate(dupAlias, limits)).toThrow(/capabilities/);

    const dupDataset = datasetCandidate();
    dupDataset.capabilities = [makeCap(10, "a"), makeCap(10, "b")];
    expect(() => parseAppPublicationCandidate(dupDataset, limits)).toThrow(/capabilities/);

    // More than APP_DATASET_MAX_BINDINGS is refused.
    const tooMany = datasetCandidate();
    tooMany.capabilities = Array.from({ length: APP_DATASET_MAX_BINDINGS + 1 }, (_, index) =>
      makeCap(index + 1, `c${index + 1}`),
    );
    expect(() => parseAppPublicationCandidate(tooMany, limits)).toThrow(/capabilities/);

    // Alias validation rejects uppercase, leading digits, and prototype keys.
    expect(parseDatasetAlias("expenses_2026-q1")).toBe("expenses_2026-q1");
    for (const bad of ["Expenses", "1bad", "prototype", "constructor", "__proto__", "a.b"]) {
      expect(() => parseDatasetAlias(bad)).toThrow();
    }

    // Optional dataset alias on invoke & upload requests preserves omission when absent.
    const plainInvoke = parseAppBackendInvokeRequest({
      authorityRevision: 1,
      operation: "list",
      idempotencyKey: "k1",
      input: {},
    });
    expect("dataset" in plainInvoke).toBe(false);
    expect(
      parseAppBackendInvokeRequest({
        authorityRevision: 1,
        dataset: "expenses",
        operation: "list",
        idempotencyKey: "k1",
        input: {},
      }).dataset,
    ).toBe("expenses");
    expect(() =>
      parseAppBackendInvokeRequest({
        authorityRevision: 1,
        dataset: "BadAlias",
        operation: "list",
        idempotencyKey: "k1",
        input: {},
      }),
    ).toThrow(/alias/);
    expect(
      parseAppBackendUploadMeta({
        authorityRevision: 1,
        dataset: "expenses",
        idempotencyKey: "u1",
        name: "a.txt",
        contentType: "text/plain",
        byteLength: 1,
      }).dataset,
    ).toBe("expenses");
  });
});
