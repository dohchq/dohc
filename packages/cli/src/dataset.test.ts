import { describe, expect, it, vi } from "vitest";
import { parseCliArguments } from "./args";
import { executeCli } from "./index";
import { CLI_PROTOCOL_VERSION, cliRequestSchema, parseCliResult } from "./protocol";
import { DatasetRequest, DatasetResult } from "./dataset";
import { DohcCliError } from "./errors";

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
  it("leaves bulk admission to the host and uses its result profile", () => {
    const bulkInput = "x".repeat(400_000);
    const call = { ...(requests.at(-1) as object), input: bulkInput };
    expect(DatasetRequest.parse(call)).toMatchObject({ input: bulkInput });
    expect(DatasetRequest.safeParse({ ...call, profile: "bulk" }).success).toBe(false);
    const result = { kind: "invoked", result: bulkInput, revision: 1, replayed: false };
    expect(DatasetResult.safeParse(result).success).toBe(false);
    expect(DatasetResult.parse({ ...result, profile: "bulk" })).toMatchObject(result);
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
  it.each([false, true])(
    "fails a Collections list this computer can't give (JSON: %s)",
    async (json) => {
      const list = (refusal: unknown) =>
        executeCli({
          argv: [
            "dataset",
            "list",
            JSON.stringify({ workspaceId: "workspace" }),
            ...(json ? ["--json"] : []),
          ],
          env: {},
          request: async () => ({ kind: "collections-refused", refusal }),
        });
      const words = "Choose which computer keeps this workspace's Collections.";
      const refusal = { kind: "unclaimed", words };
      const reply = { schemaVersion: 3, kind: "collections-refused", refusal };
      expect(await list(refusal)).toEqual({
        exitCode: 1,
        stdout: json ? `${JSON.stringify(reply, null, 2)}\n` : "",
        stderr: json ? "" : `dohc: ${words}\n`,
      });
    },
  );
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
  it("counts a computer's name in characters, as its record does, and takes a refusal's words at any length", () => {
    // 64 characters outside the BMP: 128 UTF-16 units.
    const name = "🐢".repeat(64),
      longer = `${name}🐢`;
    const refused = (computer: string) => ({
      kind: "collections-refused",
      refusal: { kind: "elsewhere", words: `These Collections are on ${computer}.`, computer },
    });
    expect(DatasetResult.safeParse(refused(name)).success).toBe(true);
    expect(DatasetResult.safeParse(refused(longer)).success).toBe(false);
    const words = `EACCES: permission denied, realpath '${"C:\\Users\\person\\".repeat(200)}'`;
    expect(
      DatasetResult.safeParse({
        kind: "collections-refused",
        refusal: { kind: "unreadable", words },
      }).success,
    ).toBe(true);
  });
  it.each([false, true])(
    "exits nonzero and preserves partial form facts (JSON: %s)",
    async (json) => {
      const partial = {
        kind: "partial",
        created: ["form/frontend.js"],
        failedStage: "capture",
        reason: "capture failed",
        retry: { mode: "resume", instruction: "Try again with the same form settings and folder." },
      };
      const fields = {
        workspaceId: "workspace",
        datasetPath: "equipment/dataset.json",
        revision: 1,
        revisionSha256: "a".repeat(64),
        tableId: id(2),
        createOperationId: id(4),
        appRoot: "form",
        fieldIds: [id(3)],
      };
      const result = await executeCli({
        argv: ["dataset", "createForm", JSON.stringify(fields), ...(json ? ["--json"] : [])],
        env: {},
        request: async () => partial,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject(partial);
    },
  );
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
  it("uses the dataset field envelope for forms and parses explicit relation preparation", () => {
    const form = {
      action: "createForm",
      workspaceId: "workspace",
      datasetPath: "equipment/dataset.json",
      revision: 1,
      revisionSha256: "a".repeat(64),
      tableId: id(2),
      createOperationId: id(4),
      appRoot: "form",
      fieldIds: Array.from({ length: 128 }, (_, index) => id(index + 10)),
      relationChoices: [{ fieldId: id(10), operationId: id(5), labelFieldId: id(3) }],
    };
    expect(DatasetRequest.parse(form)).toEqual(form);
    expect(() =>
      DatasetRequest.parse({ ...form, fieldIds: [...form.fieldIds, id(999)] }),
    ).toThrow();
    const prepare = {
      action: "prepareRelationChoices",
      workspaceId: "workspace",
      datasetPath: "equipment/dataset.json",
      revision: 1,
      revisionSha256: "a".repeat(64),
      tableId: id(2),
      fieldId: id(3),
      labelFieldId: id(4),
    };
    expect(DatasetRequest.parse(prepare)).toEqual(prepare);
    expect(() => DatasetRequest.parse({ ...prepare, access: "owner" })).toThrow();
  });
  it("prepares a button as a name on a table, with no column, type or operation", () => {
    const request = {
      action: "prepareSchemaChange",
      workspaceId: "workspace",
      datasetPath: "equipment/dataset.json",
      revision: 1,
      revisionSha256: "a".repeat(64),
      change: { kind: "addButton", tableId: id(2), name: "Send receipt" },
    };
    expect(DatasetRequest.parse(request)).toEqual(request);
    for (const extra of [
      { sqlColumn: "send_receipt" },
      { type: "button" },
      { fieldIds: [id(3)] },
      { operationId: id(4) },
    ]) {
      expect(() =>
        DatasetRequest.parse({ ...request, change: { ...request.change, ...extra } }),
      ).toThrow();
    }
    expect(() =>
      DatasetRequest.parse({ ...request, change: { ...request.change, name: " " } }),
    ).toThrow();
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
  it.each(requests)("routes the supported request unchanged: $action", async (raw) => {
    const request = raw as DatasetRequest;
    const { action, ...fields } = request;
    expect(
      parseCliArguments(["--as-agent", "dataset", action, JSON.stringify(fields)], {}),
    ).toMatchObject({ actor: "agent", verb: "dataset", request });
    const wire = {
      token: "a".repeat(64),
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "dataset",
      args: { cwd: "/workspace", actor: "agent", request },
    };
    expect(cliRequestSchema.parse(wire)).toEqual(wire);
  });
  it("invokes the same operation identity and retry key, preserving structured output", async () => {
    const request = requests.at(-1) as DatasetRequest;
    const result = {
      kind: "invoked",
      result: { records: [{ id: "one" }] },
      revision: 2,
      replayed: true,
    };
    const send = vi.fn(async () => result);
    const executed = await executeCli({
      argv: ["--as-agent", "dataset", "invoke", JSON.stringify(request), "--json"],
      request: send,
      env: {},
    });
    expect(executed.exitCode).toBe(0);
    expect(JSON.parse(executed.stdout)).toEqual({ schemaVersion: 3, ...result });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        verb: "dataset",
        args: expect.objectContaining({ actor: "agent", request }),
      }),
    );
    expect(parseCliResult("dataset", result)).toEqual(result);
  });
  it("prints what a failed operation threw from the owner's trace, up to 300 characters", async () => {
    const entry = {
      atMs: 1,
      operation: "addEntry",
      durationMs: 2,
      statementCount: 0,
      rowsRead: 0,
      changesetBytes: 0,
      callerKind: "owner",
      revision: null,
      status: "error",
      refusalCode: null,
      diagnostic: "TypeError: x is undefined",
    };
    const trace = { kind: "trace", entries: [entry], limit: 50 };
    const executed = await executeCli({
      argv: [
        "dataset",
        "trace",
        JSON.stringify({ workspaceId: "workspace", datasetPath: "ledger/dataset.json" }),
        "--json",
      ],
      request: async () => trace,
      env: {},
    });
    expect(executed.exitCode).toBe(0);
    expect(JSON.parse(executed.stdout)).toEqual({ schemaVersion: 3, ...trace });
    const longer = { ...trace, entries: [{ ...entry, diagnostic: "x".repeat(301) }] };
    expect(DatasetResult.safeParse(longer).success).toBe(false);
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
  it("explains creation and approval without requiring a running desktop", async () => {
    const send = vi.fn();
    const help = async (...argv: string[]) => {
      const result = await executeCli({ argv: ["dataset", ...argv, "--help"], request: send });
      expect(result.exitCode).toBe(0);
      return result.stdout.replace(/\s+/g, " ");
    };
    expect(await help()).toContain("create Write source for a new Collection, ready to approve.");
    expect(await help("create")).toContain("Fields: workspaceId, definition");
    expect(await help("approve")).toContain("Fields: workspaceId, preparationId, revisionSha256");
    expect(await help("invoke")).toContain("same input and idempotencyKey");
    expect(await help("export")).toContain(
      "Fields: workspaceId, datasetPath, savePath Optional fields: expectedDatasetId, overwrite",
    );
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

it("tells an agent to archive a Collection before deleting it", async () => {
  const request = {
    workspaceId: "workspace",
    datasetPath: "equipment/dataset.json",
    expected: cursor,
    reviewToken: "c".repeat(64),
    acknowledge: true,
  };
  const send = vi.fn(async () => {
    throw new DohcCliError(
      "dohc: This Collection isn't archived. Archive it before you delete it permanently.",
    );
  });
  expect(
    await executeCli({ argv: ["dataset", "delete", JSON.stringify(request)], request: send }),
  ).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: "dohc: This Collection isn't archived. Archive it before you delete it permanently.\n",
  });
});

it("accepts an expected Collection identity and derives migration source from its address", () => {
  const request = {
    action: "prepareMigration",
    workspaceId: "workspace",
    datasetPath: "orders/dataset.json",
    expectedDatasetId: "00000000-0000-4000-8000-000000000001",
    migrationPath: "orders/change.sql",
  };
  expect(DatasetRequest.parse(request)).toEqual(request);
  expect(() =>
    DatasetRequest.parse({ ...request, descriptorPath: "another/dataset.json" }),
  ).toThrow();
});

it("explains field mistakes, unrecognized keys, and definition errors before transport", async () => {
  const send = vi.fn();

  const wrongKey = await executeCli({
    argv: [
      "dataset",
      "prepare",
      JSON.stringify({ workspaceId: "workspace", datasetPath: "equipment/dataset.json" }),
    ],
    request: send,
  });
  expect(wrongKey.exitCode).toBe(1);
  expect(wrongKey.stderr).toContain('Unrecognized key "datasetPath" for action "prepare"');
  expect(wrongKey.stderr).toContain("descriptorPath");
  expect(wrongKey.stderr).not.toContain("dohc_list_workspaces");

  const secret = "SECRET_BEARER_TOKEN_999";
  const badJson = await executeCli({
    argv: ["dataset", "list", `{"token":"${secret}", bad}`],
    request: send,
  });
  expect(badJson.exitCode).toBe(1);
  expect(badJson.stderr).toMatch(
    /invalid dataset list JSON \(at (?:line 1, column \d+|position \d+)\)/,
  );
  expect(badJson.stderr).not.toContain(secret);

  const spoofedJson = await executeCli({
    argv: ["dataset", "list", "position 8675309"],
    request: send,
  });
  expect(spoofedJson.exitCode).toBe(1);
  expect(spoofedJson.stderr).toContain("invalid dataset list JSON;");
  expect(spoofedJson.stderr).not.toContain("8675309");

  const badDef = structuredClone(definition);
  badDef.operations[0]!.readOnly = false;
  const badCreate = await executeCli({
    argv: ["dataset", "create", JSON.stringify({ workspaceId: "workspace", definition: badDef })],
    request: send,
  });
  expect(badCreate.exitCode).toBe(1);
  expect(badCreate.stderr).toContain('readOnly must be true when kind is "read"');

  const missingTake = await executeCli({
    argv: ["app", "approve", JSON.stringify({ workspaceId: "workspace" })],
    request: send,
  });
  expect(missingTake.exitCode).toBe(1);
  expect(missingTake.stderr).toContain("approvalId");
  expect(missingTake.stderr).toContain("from prepare");

  expect(send).not.toHaveBeenCalled();

  const fromStdin = await executeCli({
    argv: ["dataset", "list", "-", "--json"],
    readStdin: async () => JSON.stringify({ workspaceId: "workspace" }),
    request: async (req) => {
      send(req);
      return { kind: "list", datasets: [], nextCursor: null };
    },
  });
  expect(fromStdin.exitCode).toBe(0);
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      verb: "dataset",
      args: expect.objectContaining({
        request: { action: "list", workspaceId: "workspace" },
      }),
    }),
  );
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

it("reads BOM-prefixed UTF-8 JSON with non-ASCII text from stdin via -", async () => {
  const send = vi.fn();
  const result = await executeCli({
    argv: ["dataset", "list", "-", "--json"],
    cwd: "/workspace",
    readStdin: async () => '\uFEFF{"workspaceId":"ws-café-漢"}',
    request: async (req) => {
      send(req);
      return { kind: "list", datasets: [], nextCursor: null };
    },
  });
  expect(result.exitCode).toBe(0);
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      verb: "dataset",
      args: expect.objectContaining({
        request: { action: "list", workspaceId: "ws-café-漢" },
      }),
    }),
  );
});
