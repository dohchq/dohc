import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import { CLI_PROTOCOL_VERSION, cliRequestSchema, parseCliResult } from "./protocol";
import {
  DATASET_CLI_FILE_BYTES,
  DatasetRequest,
  DatasetResult,
  DesktopDatasetRequest,
  type DesktopDatasetResult,
  runDesktopDataset,
} from "./dataset";
import { createHash } from "node:crypto";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const definition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Equipment",
  schemaPath: "equipment/schema.sql",
  operationsPath: "equipment/actions.ts",
  tables: [
    {
      tableId: id(2),
      name: "Equipment",
      sqlName: "equipment",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
      ],
    },
  ],
  operations: [
    {
      operationId: id(4),
      name: "list",
      label: "List equipment",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3)],
    },
  ],
};
const cursor = {
  workspaceId: "workspace",
  datasetId: id(1),
  hostEpoch: "epoch",
  approvedRevisionHash: "a".repeat(64),
  revision: 0,
  digest: "b".repeat(64),
};
const requests: unknown[] = [
  { action: "cancelInvoke", workspaceId: "workspace", invocationId: id(99) },
  {
    action: "deletePreview",
    workspaceId: "workspace",
    datasetPath: "equipment/dataset.json",
    limit: 10,
  },
  {
    action: "delete",
    workspaceId: "workspace",
    datasetPath: "equipment/dataset.json",
    expected: cursor,
    reviewToken: "c".repeat(64),
    acknowledge: true,
  },
  {
    action: "cancelAttempt",
    workspaceId: "workspace",
    datasetPath: "equipment/dataset.json",
    reference: "b".repeat(64),
    acknowledge: true,
  },
  {
    action: "pendingAttempts",
    workspaceId: "workspace",
    datasetPath: "equipment/dataset.json",
    after: 0,
    limit: 10,
  },
  {
    action: "reconcileAttempt",
    workspaceId: "workspace",
    datasetPath: "equipment/dataset.json",
    reference: "b".repeat(64),
    acknowledge: true,
  },
  { action: "archive", workspaceId: "workspace", datasetPath: "equipment/dataset.json" },
  { action: "restore", workspaceId: "workspace", datasetPath: "equipment/dataset.json" },
  {
    action: "lifecycle",
    workspaceId: "workspace",
    datasetPath: "equipment/dataset.json",
    limit: 50,
  },
  { action: "list", workspaceId: "workspace", includeArchived: true },
  { action: "list", workspaceId: "workspace" },
  { action: "describe", workspaceId: "workspace", datasetPath: "equipment/dataset.json" },
  {
    action: "export",
    workspaceId: "workspace",
    datasetPath: "equipment/dataset.json",
    savePath: "C:/private/fundraiser.dohc-recovery",
  },
  { action: "create", workspaceId: "workspace", definition },
  { action: "prepare", workspaceId: "workspace", descriptorPath: "equipment/dataset.json" },
  {
    action: "approve",
    workspaceId: "workspace",
    preparationId: id(5),
    revisionSha256: "a".repeat(64),
  },
  { action: "discard", workspaceId: "workspace", preparationId: id(5) },
  {
    action: "invoke",
    workspaceId: "workspace",
    datasetPath: "equipment/dataset.json",
    operationId: id(4),
    revision: 1,
    revisionSha256: "a".repeat(64),
    input: { limit: 10 },
    idempotencyKey: "read-1",
  },
];
describe("dataset CLI", () => {
  it("accepts caller-relative result addresses without accepting request traversal", () => {
    const dataset = {
      datasetId: id(1),
      name: "Equipment",
      revision: 1,
      revisionSha256: "a".repeat(64),
      tables: [],
      operations: [],
      datasetPath: "../equipment/dataset.json",
    };
    expect(DatasetResult.parse({ kind: "description", dataset })).toEqual({
      kind: "description",
      dataset,
    });
    const refused = DatasetRequest.safeParse({
      action: "describe",
      workspaceId: "workspace",
      datasetPath: dataset.datasetPath,
    });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]?.message).toBe(
      "This Collection sits outside the MCP folder. Run the MCP server from the workspace root or a folder containing the Collection.",
    );
    expect(
      DatasetResult.safeParse({
        kind: "description",
        dataset: { ...dataset, datasetPath: "../equipment/../dataset.json" },
      }).success,
    ).toBe(false);
    const unreadable = {
      ...dataset,
      datasetPath: null,
      datasetAddressStatus: "unreadable",
      datasetPaths: ["../equipment/dataset.json"],
    };
    expect(DatasetResult.parse({ kind: "list", datasets: [unreadable], nextCursor: null })).toEqual(
      { kind: "list", datasets: [unreadable], nextCursor: null },
    );
    expect(
      DatasetResult.safeParse({
        kind: "list",
        datasets: [{ ...unreadable, datasetPaths: ["../equipment/../dataset.json"] }],
        nextCursor: null,
      }).success,
    ).toBe(false);
    const revision = {
      datasetId: id(1),
      revision: 1,
      revisionSha256: "d".repeat(64),
      definition: {
        ...definition,
        schemaPath: "../equipment/schema.sql",
        operationsPath: "../equipment/actions.ts",
      },
      definitionSha256: "a".repeat(64),
      schemaSha256: "b".repeat(64),
      operationsSha256: "c".repeat(64),
    };
    expect(DatasetResult.parse({ kind: "approved", revision })).toEqual({
      kind: "approved",
      revision,
    });
  });

  it.each([false, true])("exits 1 on a refused request (JSON: %s)", async (json) => {
    const refused = {
      kind: "refused",
      code: "path_rejected",
      message: "savePath must be absolute",
    };
    expect(
      await executeCli({
        argv: [
          "dataset",
          "list",
          JSON.stringify({ workspaceId: "workspace" }),
          ...(json ? ["--json"] : []),
        ],
        env: {},
        request: async () => refused,
      }),
    ).toEqual({
      exitCode: 1,
      stdout: json ? `${JSON.stringify({ schemaVersion: 3, ...refused }, null, 2)}\n` : "",
      stderr: json ? "" : "dohc: savePath must be absolute\n",
    });
  });

  it("requires a dataset.json address instead of an ID or folder", async () => {
    const send = vi.fn();
    for (const selection of [
      { datasetId: id(1) },
      { datasetPath: id(1) },
      { datasetPath: "equipment" },
      { datasetPath: "../equipment/dataset.json" },
    ]) {
      const result = await executeCli({
        argv: ["dataset", "describe", JSON.stringify({ workspaceId: "workspace", ...selection })],
        request: send,
      });
      expect(result.exitCode).toBe(1);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["describe", "invoke", "helper", "export", "restore"])(
    "rejects the retired private app %s command before transport",
    async (action) => {
      const send = vi.fn();
      const result = await executeCli({
        argv: [
          "app",
          action,
          JSON.stringify({ workspaceId: "workspace", publicationId: "a".repeat(64) }),
        ],
        request: send,
      });
      expect(result.exitCode).toBe(1);
      expect(send).not.toHaveBeenCalled();
      expect(() =>
        cliRequestSchema.parse({
          token: "a".repeat(64),
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "appBackend",
          args: {
            cwd: "/workspace",
            actor: "agent",
            request: { action, workspaceId: "workspace", publicationId: "a".repeat(64) },
          },
        }),
      ).toThrow();
    },
  );

  it("refuses direct SQL, caller authority, wrong revisions and unsupported actions before transport", async () => {
    const valid = requests.at(-1) as Record<string, unknown>;
    const send = vi.fn();
    for (const request of [
      { ...valid, sql: "DROP TABLE equipment" },
      { ...valid, caller: { kind: "owner" } },
      { ...valid, revision: 0 },
      { ...valid, input: undefined },
      { ...valid, action: "sql" },
    ]) {
      const result = await executeCli({
        argv: ["dataset", "invoke", JSON.stringify(request)],
        request: send,
        env: {},
      });
      expect(result.exitCode).toBe(1);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("requires a chosen export destination and returns no private archive bytes", async () => {
    const send = vi.fn(async () => ({
      kind: "exported",
      savedPath: "C:/private/backup.dohc-recovery",
    }));
    const missing = await executeCli({
      argv: [
        "dataset",
        "export",
        JSON.stringify({ workspaceId: "workspace", datasetPath: "equipment/dataset.json" }),
      ],
      request: send,
    });
    expect(missing.exitCode).toBe(1);
    expect(send).not.toHaveBeenCalled();
    const saved = await executeCli({
      argv: [
        "dataset",
        "export",
        JSON.stringify({
          workspaceId: "workspace",
          datasetPath: "equipment/dataset.json",
          savePath: "C:/private/backup.dohc-recovery",
        }),
      ],
      request: send,
    });
    expect(saved.exitCode).toBe(0);
    expect(saved.stdout).toContain("savedPath");
  });
});

it("requires an exact deletion review and explicit acknowledgment before transport", async () => {
  const request = {
    workspaceId: "workspace",
    datasetPath: "equipment/dataset.json",
    expected: cursor,
    reviewToken: "c".repeat(64),
    acknowledge: true,
  };
  const send = vi.fn(async () => ({ kind: "deleted", deleted: true, datasetId: id(1) }));
  for (const invalid of [
    { ...request, acknowledge: false },
    { ...request, acknowledge: undefined },
    { ...request, expected: undefined },
    { ...request, expected: { ...cursor, digest: "invalid" } },
    { ...request, reviewToken: undefined },
    { ...request, force: true },
  ]) {
    expect(
      (await executeCli({ argv: ["dataset", "delete", JSON.stringify(invalid)], request: send }))
        .exitCode,
    ).toBe(1);
  }
  expect(send).not.toHaveBeenCalled();
  expect(
    (await executeCli({ argv: ["dataset", "delete", JSON.stringify(request)], request: send }))
      .exitCode,
  ).toBe(0);
  expect(() =>
    parseCliResult("dataset", { kind: "deleted", deleted: true, datasetId: id(1), records: [] }),
  ).toThrow();
});

it("accepts formatVersion 2 Collection definitions in dataset create and mints datasetId when omitted", () => {
  const parsed = DatasetRequest.parse({
    action: "create",
    workspaceId: "workspace",
    definition: {
      formatVersion: 2,
      name: "Expenses",
      schemaPath: "expenses/schema.sql",
      operationsPath: "expenses/operations.js",
      tables: [
        {
          sqlName: "expenses",
          primaryKey: "id",
          fields: [
            { sqlColumn: "id", type: "text" },
            { sqlColumn: "amount", type: "number", required: true },
          ],
        },
      ],
      operations: [
        { name: "listExpenses", table: "expenses", kind: "read", fields: ["id", "amount"] },
      ],
    },
  });
  expect(parsed.action).toBe("create");
  if (parsed.action === "create") {
    expect(parsed.definition.formatVersion).toBe(1);
    expect(parsed.definition.datasetId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(parsed.definition.operations[0]?.access).toBe("owner");
    expect(parsed.definition.operations[0]?.readOnly).toBe(true);
  }

  // Refuses v2 create without explicit schemaPath and operationsPath so it cannot dump files at workspace root.
  expect(() =>
    DatasetRequest.parse({
      action: "create",
      workspaceId: "workspace",
      definition: {
        formatVersion: 2,
        name: "Expenses",
        tables: [
          { sqlName: "expenses", primaryKey: "id", fields: [{ sqlColumn: "id", type: "text" }] },
        ],
        operations: [{ name: "listExpenses", table: "expenses", kind: "read", fields: ["id"] }],
      },
    }),
  ).toThrow(/explicit schemaPath and operationsPath/);
});

describe("runDesktopDataset", () => {
  const digest = "a".repeat(64);
  const pinned = {
    workspaceId: "w",
    datasetPath: "equipment/dataset.json",
    revision: 1,
    revisionSha256: digest,
  };
  it("hands the desktop a CLI upload's bytes, and returns a file's bytes to the CLI as base64", async () => {
    const bytes = Buffer.from("receipt");
    const seen: DesktopDatasetRequest[] = [];
    const upload = DatasetRequest.parse({
      ...pinned,
      action: "upload",
      fieldId: "00000000-0000-4000-8000-000000000003",
      idempotencyKey: "cli-upload",
      name: "receipt.png",
      contentType: "image/png",
      bytesBase64: bytes.toString("base64"),
    });
    const file = {
      fileId: "f".repeat(32),
      name: "receipt.png",
      contentType: "image/png",
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    await runDesktopDataset(upload, async (request) => {
      seen.push(request);
      return { kind: "uploaded", file, replayed: false } as DesktopDatasetResult;
    });
    expect(seen[0]).not.toHaveProperty("bytesBase64");
    expect(Buffer.from((seen[0] as { bytes: Uint8Array }).bytes)).toEqual(bytes);
    const read = DatasetRequest.parse({ ...pinned, action: "file", fileId: file.fileId });
    expect(
      await runDesktopDataset(read, async (request) => {
        expect(request).toEqual(read);
        return { kind: "file", file, bytes: new Uint8Array(bytes) };
      }),
    ).toEqual({ kind: "file", file, bytesBase64: bytes.toString("base64") });
  });

  it("keeps the CLI's base64 files at 20 MiB while the desktop window takes them up to 100 MiB", async () => {
    const over = DATASET_CLI_FILE_BYTES + 1;
    const upload = {
      ...pinned,
      action: "upload",
      fieldId: "00000000-0000-4000-8000-000000000003",
      idempotencyKey: "cli-upload",
      name: "scan.pdf",
      contentType: "application/pdf",
    };
    const refused = DatasetRequest.safeParse({
      ...upload,
      bytesBase64: "A".repeat((over / 3) * 4),
    });
    expect(refused.error?.issues[0]?.message).toBe(
      `Collection file exceeded its limit of 20971520 bytes. It used ${over} bytes.`,
    );
    const tooLong = DatasetRequest.safeParse({
      ...upload,
      bytesBase64: "A".repeat(((over + 3) / 3) * 4),
    });
    expect(tooLong.error?.issues.map(({ message }) => message)).toEqual([
      `Collection file exceeded its limit of 20971520 bytes. It used at least ${over + 3} bytes.`,
    ]);
    for (const bytesBase64 of ["A", "AA==\n", "AB==", "AAB=", "-_==", "===="])
      expect(DatasetRequest.safeParse({ ...upload, bytesBase64 }).success).toBe(false);
    const bytes = new Uint8Array(over);
    expect(DesktopDatasetRequest.parse({ ...upload, bytes }).action).toBe("upload");
    const file = {
      fileId: "f".repeat(32),
      name: "scan.pdf",
      contentType: "application/pdf",
      byteLength: over,
      sha256: "a".repeat(64),
    };
    await expect(
      runDesktopDataset(
        DatasetRequest.parse({ ...pinned, action: "file", fileId: file.fileId }),
        async () => ({
          kind: "file",
          file,
          bytes,
        }),
      ),
    ).rejects.toThrow(
      `Collection file exceeded its limit of 20971520 bytes. It used ${over} bytes.`,
    );
  });
});
