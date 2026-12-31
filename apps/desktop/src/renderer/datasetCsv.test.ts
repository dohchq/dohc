import { describe, expect, it, vi } from "vitest";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import {
  inputProblem,
  transactionalDescription,
  type TransactionalField,
} from "./transactionalCollectionModel";
import {
  createCsvImportPlan,
  exportDatasetCsv,
  parseDatasetCsv,
  parseCsvImportReport,
  pastedRecords,
  previewDatasetCsv,
  runCsvImport,
  type CsvImportPlan,
  type CsvInvoke,
  type CsvInvokeMany,
} from "./datasetCsv";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const fields: TransactionalField[] = [
  { fieldId: id(1), name: "Name", type: "text", required: true, unique: false },
  { fieldId: id(2), name: "Amount", type: "number", required: false, unique: false },
  {
    fieldId: id(3),
    name: "Status",
    type: "select",
    required: true,
    unique: false,
    options: ["Pending", "Approved"],
    default: "Pending",
  },
  { fieldId: id(4), name: "Private", type: "text", required: false, unique: false },
];
const create: DatasetOperation = {
  operationId: id(5),
  name: "create",
  label: "Create",
  tableId: id(6),
  kind: "create",
  readOnly: false,
  access: "owner",
  fieldIds: [id(1), id(2), id(3)],
};
const scope = {
  workspaceId: "workspace-a",
  datasetId: id(7),
  revision: 1,
  revisionSha256: "a".repeat(64),
  operationId: create.operationId,
};
function plan() {
  let n = 100;
  return createCsvImportPlan(
    scope,
    previewDatasetCsv(
      parseDatasetCsv("Name,Amount\nAlice,1\nBob,2\nInvalid,no\nCharlie,3"),
      fields,
      create,
      [id(1), id(2)],
    ),
    { uuid: () => id(n++) },
  );
}

describe("dataset CSV transfers", () => {
  it("keeps inch marks in clipboard cells and flags amounts that would round", () => {
    const table = pastedRecords('6" pot\t-3.50\r\n"Blue\n""large"""\t9007199254740993\r\n', [
      "Name",
      "Amount",
    ]);
    expect(table.rows).toEqual([
      ['6" pot', "-3.50"],
      ['Blue\n"large"', "9007199254740993"],
    ]);
    const preview = previewDatasetCsv(table, fields, create, [id(1), id(2)]);
    expect(preview.rows[0]!.values[id(2)]).toBe(-3.5);
    expect(preview.rows[1]!.errors).toHaveLength(1);
  });
  it("keeps decimal keys in the editor and CSV for non-primary relations only", () => {
    const relation = {
      ...fields[0]!,
      type: "relation" as const,
      relation: {
        datasetId: scope.datasetId,
        tableId: create.tableId,
        fieldId: id(2),
        many: false,
      },
    };
    for (const primary of [false, true]) {
      const dataset = transactionalDescription({
        ...scope,
        name: "Orders",
        operations: [create],
        tables: [
          {
            tableId: create.tableId,
            name: "Orders",
            primaryKeyFieldId: primary ? id(2) : id(4),
            fields: [relation, { ...fields[1]!, required: true, unique: true }, fields[3]!],
          },
        ],
      });
      const link = dataset.tables[0]!.fields[0]!;
      const check = (value: number) =>
        previewDatasetCsv(
          parseDatasetCsv("Name\n" + value),
          [link],
          create,
          [link.fieldId],
          dataset,
        ).rows[0]!;
      expect(inputProblem(link, 1.5, dataset) === null).toBe(!primary);
      expect(check(1.5).errors.length).toBe(primary ? 1 : 0);
      expect(check(-5).values[link.fieldId]).toBe(-5);
      expect(inputProblem(link, "1.5", dataset)).toBeTruthy();
      const textLink = { ...link, relation: { ...relation.relation, fieldId: id(4) } };
      expect(inputProblem(textLink, 1.5, dataset)).toBeTruthy();
      expect(inputProblem(textLink, "1.5", dataset)).toBeNull();
    }
  });
  it.each([
    ["9007199254740993", false],
    ["[1.5,9007199254740993]", true],
    ["0.10000000000000001", false],
    ['""', false],
  ] as const)("rejects a relation key that cannot be saved exactly (%s)", (raw, many) => {
    const link = {
      ...fields[0]!,
      type: "relation" as const,
      relation: { datasetId: scope.datasetId, tableId: create.tableId, fieldId: id(2), many },
    };
    const { rows } = previewDatasetCsv({ headers: ["Name"], rows: [[raw]] }, [link], create, [
      link.fieldId,
    ]);
    expect(rows[0]!.errors).toHaveLength(1);
    expect(rows[0]!.values).toEqual({});
  });
  it("preserves numeric and quoted text relation keys through spreadsheet-safe export", async () => {
    const link = {
      ...fields[0]!,
      type: "relation" as const,
      relation: {
        datasetId: scope.datasetId,
        tableId: create.tableId,
        fieldId: id(2),
        many: false,
      },
    };
    const keys = [-5, "-5", "L".repeat(1025)];
    const { content } = await exportDatasetCsv({
      scope,
      operation: { ...create, kind: "read", readOnly: true },
      fields: [link],
      invoke: async () => ({
        revision: 1,
        result: {
          rows: keys.map((key, i) => ({ id: i, version: 1, values: { [link.fieldId]: key } })),
          nextCursor: null,
        },
      }),
      signal: new AbortController().signal,
    });
    const csv = parseDatasetCsv(content);
    expect(csv.rows[0]).toEqual(["-5"]);
    expect(
      previewDatasetCsv(csv, [link], create, [link.fieldId]).rows.map(
        (row) => row.values[link.fieldId],
      ),
    ).toEqual(keys);
  });
  it("checks a web address by the rule the Collection's save uses", () => {
    const site: TransactionalField = {
      fieldId: id(8),
      name: "Site",
      type: "url",
      required: false,
      unique: false,
    };
    const preview = previewDatasetCsv(
      parseDatasetCsv("Name,Site\nAda,https:dohc.dev\nGrace,https://dohc.dev/a?b"),
      [...fields, site],
      { ...create, fieldIds: [...create.fieldIds, id(8)] },
      [id(1), id(8)],
    );
    expect(preview.rows.map((row) => row.errors)).toEqual([["Enter a web address for Site."], []]);
  });
  it.each([
    ["é".repeat(2 * 1024 * 1024 + 1), /4,194,306 bytes.*4,194,304 bytes/],
    ['"two\tparts"\t'.repeat(131), /132 columns.*128 columns/],
  ])("reports the measured usage and limit for a rejected paste %#", (text, error) => {
    expect(() => pastedRecords(text, [])).toThrow(error);
  });
  it("preserves quoted multiline cells and escaped quotes, and rejects malformed records", () => {
    expect(parseDatasetCsv('\uFEFFName,Note\r\n"Alice, Jr.","Line 1\nLine ""2"""\r\n')).toEqual({
      headers: ["Name", "Note"],
      rows: [["Alice, Jr.", 'Line 1\nLine "2"']],
    });
    for (const text of ['Name\n"unclosed', 'Name\n"closed"extra', 'Name\nun"quoted', ""])
      expect(() => parseDatasetCsv(text)).toThrow();
    expect(() => parseDatasetCsv("Name\n" + "x\n".repeat(10_001))).toThrow(
      /10,001 rows.*10,000 rows/,
    );
  });
  const saved = { kind: "saved" as const, result: {}, revision: 1, replayed: false };
  const signal = () => new AbortController().signal;
  const outcomes = (result: CsvImportPlan) => result.rows.map((row) => row.outcome);
  function many(count: number, value = "Ada") {
    return createCsvImportPlan(
      scope,
      previewDatasetCsv(
        { headers: ["Name"], rows: Array.from({ length: count }, () => [value]) },
        fields,
        create,
        [id(1)],
      ),
    );
  }
  it("keeps the rows around a refused one, stops on uncertainty, and sends the same identities again", async () => {
    const captured = plan();
    const invokeMany = vi
      .fn<CsvInvokeMany>()
      .mockResolvedValueOnce([
        saved,
        { kind: "refused", code: "full", message: "Capacity reached" },
        saved,
      ]);
    expect(outcomes(await runCsvImport(captured, invokeMany, signal()))).toEqual([
      "accepted",
      "refused",
      "invalid",
      "accepted",
    ]);
    invokeMany.mockRejectedValueOnce(new Error("Connection lost"));
    const lost = await runCsvImport(captured, invokeMany, signal());
    expect(outcomes(lost)).toEqual(["uncertain", "uncertain", "invalid", "uncertain"]);
    expect(lost.rows[0]!.message).toBe("Connection lost");
    expect(invokeMany).toHaveBeenCalledTimes(2);
    expect(outcomes(captured)).toEqual(["pending", "pending", "invalid", "pending"]);
    invokeMany.mockResolvedValueOnce([{ ...saved, replayed: true }, saved, saved]);
    const again = await runCsvImport(lost, invokeMany, signal());
    expect(outcomes(again)).toEqual(["accepted", "accepted", "invalid", "accepted"]);
    expect(again.rows[0]).not.toHaveProperty("message");
    expect(invokeMany.mock.calls[2]![0]).toEqual(invokeMany.mock.calls[1]![0]);
    expect(new Set(invokeMany.mock.calls[2]![0].rows.map((row) => row.idempotencyKey)).size).toBe(
      3,
    );
  });
  it("sends rows the server had no time for again, in order, with progress after each chunk", async () => {
    const captured = many(250);
    const interrupted = await runCsvImport(captured, () => Promise.reject(Error("lost")), signal());
    const sent: string[][] = [];
    const invokeMany: CsvInvokeMany = async ({ rows }) => {
      sent.push(rows.map((row) => row.idempotencyKey));
      return rows.map((_, index) => (index < 60 ? saved : { kind: "not_run" }));
    };
    const progress: CsvImportPlan[] = [];
    const result = await runCsvImport(interrupted, invokeMany, signal(), (snapshot) =>
      progress.push(snapshot),
    );
    expect(outcomes(result).every((outcome) => outcome === "accepted")).toBe(true);
    expect(sent.map((chunk) => chunk.length)).toEqual([100, 100, 100, 70, 10]);
    expect(sent.flatMap((chunk) => chunk.slice(0, 60))).toEqual(
      captured.rows.map((row) => row.idempotencyKey),
    );
    expect(
      progress.map((snapshot) => outcomes(snapshot).filter((row) => row === "accepted").length),
    ).toEqual([60, 120, 180, 240, 250]);
    expect(progress[1]!.rows[0]).toBe(progress[0]!.rows[0]);
  });
  it("sends about 1 MiB at a time, and stops when a chunk runs nothing", async () => {
    const captured = many(100, "x".repeat(30_000));
    const invokeMany = vi.fn<CsvInvokeMany>(async ({ rows }) => rows.map(() => saved));
    await runCsvImport(captured, invokeMany, signal());
    for (const [{ rows }] of invokeMany.mock.calls)
      expect(JSON.stringify(rows).length).toBeLessThan(1.1 * 1024 * 1024);
    expect(invokeMany.mock.calls.length).toBeGreaterThan(2);
    invokeMany.mockClear();
    invokeMany.mockImplementation(async ({ rows }) => rows.map(() => ({ kind: "not_run" })));
    expect(outcomes(await runCsvImport(captured, invokeMany, signal()))).toEqual(
      Array.from({ length: 100 }, () => "pending"),
    );
    expect(invokeMany).toHaveBeenCalledOnce();
  });
  it("resumes with the rows not sent yet, so rows that always fail cannot hold them back", async () => {
    const captured = many(6);
    const bad = new Set(captured.rows.slice(1, 3).map((row) => row.idempotencyKey));
    // A server stops a chunk at a row that fails.
    const invokeMany: CsvInvokeMany = async ({ rows }) => {
      const stop = rows.findIndex((row) => bad.has(row.idempotencyKey));
      return rows.map((_, index) =>
        stop < 0 || index < stop
          ? saved
          : index === stop
            ? { kind: "failed", message: "This action failed." }
            : { kind: "not_run" },
      );
    };
    const stopped = await runCsvImport(captured, invokeMany, signal());
    const ordered = await runCsvImport({ ...captured, preserveOrder: true }, invokeMany, signal());
    expect(outcomes(ordered)).toEqual([
      "accepted",
      "failed",
      "pending",
      "pending",
      "pending",
      "pending",
    ]);
    const replay = parseCsvImportReport(JSON.stringify(ordered), scope, fields, create);
    const retry = vi.fn<CsvInvokeMany>(async ({ rows }) => rows.map(() => saved));
    await runCsvImport(replay, retry, signal());
    expect(retry.mock.calls[0]![0].rows.map((r) => r.idempotencyKey)).toEqual(
      captured.rows.slice(1).map((r) => r.idempotencyKey),
    );
    expect(outcomes(stopped)).toEqual([
      "accepted",
      "failed",
      "failed",
      "pending",
      "pending",
      "pending",
    ]);
    const done = ["accepted", "failed", "failed", "accepted", "accepted", "accepted"];
    const report = parseCsvImportReport(JSON.stringify(stopped), scope, fields, create);
    expect(outcomes(await runCsvImport(report, invokeMany, signal()))).toEqual(done);
    // Nor can they hold back rows a lost connection left unconfirmed.
    const lost = await runCsvImport(captured, () => Promise.reject(Error("lost")), signal());
    lost.rows[0]!.outcome = "accepted";
    const once = await runCsvImport(lost, invokeMany, signal());
    expect(outcomes(once).slice(3)).toEqual(["uncertain", "uncertain", "uncertain"]);
    expect(outcomes(await runCsvImport(once, invokeMany, signal()))).toEqual(done);
  });
  it("exports projected pages and prefixes formula-like text while retaining numeric cells", async () => {
    const read = { ...create, kind: "read" as const, readOnly: true, fieldIds: [id(1), id(2)] };
    const invoke = vi
      .fn<CsvInvoke>()
      .mockResolvedValueOnce({
        revision: 7,
        result: {
          rows: [
            {
              id: "a",
              version: 1,
              values: { [id(1)]: "=HYPERLINK(1)", [id(2)]: -5, [id(4)]: "secret" },
            },
          ],
          nextCursor: { id: "a", value: "a" },
        },
      })
      .mockResolvedValueOnce({
        revision: 7,
        result: {
          rows: [{ id: "b", version: 1, values: { [id(1)]: "\t@SUM(1)", [id(2)]: 8 } }],
          nextCursor: null,
        },
      });
    const result = await exportDatasetCsv({
      scope,
      operation: read,
      fields,
      invoke,
      signal: new AbortController().signal,
    });
    expect(result).toEqual({
      rows: 2,
      content: "Name,Amount\r\n'=HYPERLINK(1),-5\r\n'\t@SUM(1),8\r\n",
    });
    expect(invoke.mock.calls[1]![0].input).toEqual({ limit: 50, after: { id: "a", value: "a" } });
    expect(result.content).not.toContain("secret");
  });
});
