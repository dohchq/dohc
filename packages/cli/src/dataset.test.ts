import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import { parseCliResult } from "./protocol";
import {
  DatasetRequest,
  DatasetResult,
  DesktopDatasetRequest,
  DesktopDatasetResult,
  runDesktopDataset,
  type AnsweredDatasetRequest,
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
  it("keeps unused-field checks on the desktop window's existing migration requests", () => {
    for (const request of [
      {
        action: "prepareSchemaChange",
        workspaceId: "workspace",
        datasetPath: "equipment/dataset.json",
        revision: 1,
        revisionSha256: "a".repeat(64),
        change: { kind: "removeField", tableId: id(2), fieldId: id(3) },
        checkUnused: true,
      },
      {
        action: "approveMigration",
        workspaceId: "workspace",
        preparationId: id(5),
        revisionSha256: "a".repeat(64),
        approvalDigest: "b".repeat(64),
        onlyIfUnused: true,
      },
      {
        action: "prepareHistoryRestore",
        workspaceId: "workspace",
        datasetPath: "equipment/dataset.json",
        revision: 2,
        revisionSha256: "a".repeat(64),
        targetRevisionSha256: "b".repeat(64),
        changedRevisionSha256: "a".repeat(64),
        undoRemoval: id(5),
      },
      {
        action: "prepareHistoryRestore",
        workspaceId: "workspace",
        datasetPath: "equipment/dataset.json",
        revision: 2,
        revisionSha256: "a".repeat(64),
        targetRevisionSha256: "b".repeat(64),
        changedRevisionSha256: "a".repeat(64),
        reviewRemovedField: true,
      },
    ]) {
      expect(DesktopDatasetRequest.parse(request)).toEqual(request);
      expect(DatasetRequest.safeParse(request).success).toBe(false);
    }
  });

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

  it("sends a call by name as it was typed, with no input meaning an empty one", async () => {
    const send = vi.fn(async (_request: unknown) => ({
      kind: "invoked",
      result: { rows: [] },
      revision: 1,
      replayed: false,
    }));
    const call = {
      workspaceId: "workspace",
      datasetPath: "tasks/dataset.json",
      operation: "listTasks",
    };
    const run = (value: object) =>
      executeCli({ argv: ["dataset", "call", JSON.stringify(value)], request: send, env: {} });
    expect((await run(call)).exitCode).toBe(0);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        verb: "dataset",
        args: expect.objectContaining({ request: { action: "call", ...call, input: {} } }),
      }),
    );
    for (const refused of [
      { ...call, operation: undefined },
      { ...call, revision: 1 },
      { ...call, caller: { kind: "owner" } },
      { ...call, datasetId: id(1) },
      { ...call, idempotencyKey: "two words" },
    ])
      expect((await run(refused)).exitCode).toBe(1);
    expect(send).toHaveBeenCalledOnce();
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

describe("runDesktopDataset", () => {
  const digest = "a".repeat(64);
  const pinned = {
    workspaceId: "w",
    datasetPath: "equipment/dataset.json",
    revision: 1,
    revisionSha256: digest,
  };
  const ask = (request: object) => DatasetRequest.parse(request) as AnsweredDatasetRequest;
  it("hands the desktop a CLI upload's bytes, and returns a file's bytes to the CLI as base64", async () => {
    const bytes = Buffer.from("receipt");
    const seen: DesktopDatasetRequest[] = [];
    const upload = ask({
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
    const read = ask({ ...pinned, action: "file", fileId: file.fileId });
    expect(
      await runDesktopDataset(read, async (request) => {
        expect(request).toEqual(read);
        return { kind: "file", file, bytes: new Uint8Array(bytes) };
      }),
    ).toEqual({ kind: "file", file, bytesBase64: bytes.toString("base64") });
  });

  it("gives a Collection's description without where it is, which only the window reads", async () => {
    const dataset = {
      datasetId: id(1),
      name: "Equipment",
      revision: 1,
      revisionSha256: digest,
      tables: [],
      operations: [],
      datasetPath: pinned.datasetPath,
    };
    const request = ask({
      action: "describe",
      workspaceId: "w",
      datasetPath: pinned.datasetPath,
    });
    expect(
      await runDesktopDataset(request, async () => {
        const place = { kind: "server", host: "sync.example" };
        const answer = DesktopDatasetResult.parse({ kind: "description", dataset, place });
        expect(answer).toMatchObject({ place });
        return answer;
      }),
    ).toEqual({ kind: "description", dataset });
  });

  it("gives a refusal without whether dohc sent anything, which only the window reads", async () => {
    const request = ask({ ...pinned, action: "file", fileId: "f".repeat(32) }),
      refusal = { kind: "refused", code: "offline", message: "dohc did not save this change." };
    expect(
      await runDesktopDataset(request, async () => {
        const answer = DesktopDatasetResult.parse({ ...refusal, nothingSent: true });
        expect(answer).toHaveProperty("nothingSent", true);
        return answer;
      }),
    ).toEqual(refusal);
  });
});
