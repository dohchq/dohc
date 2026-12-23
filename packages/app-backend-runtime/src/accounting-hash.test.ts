import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { accountingFile } from "./accounting.test-helper.ts";
import { evaluate } from "./guest.ts";
import { DEFAULT_LIMITS } from "./protocol.ts";

it("saves the same bank row hashes on a dohc without ctx.sha256", async () => {
  const source = accountingFile("operations.js");
  const older = `${source}
    const { stageBankRows } = globalThis.operations;
    globalThis.operations = { ...globalThis.operations, stageBankRows: (ctx, input) => stageBankRows({ ...ctx, sha256: undefined }, input) };`;
  const hashes = [];
  for (const operationSource of [source, older]) {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(accountingFile("schema.sql"));
      const call = (operation: string, input: unknown) =>
        evaluate(db, {
          tables: (
            JSON.parse(accountingFile("dataset.json")) as { tables: { sqlName: string }[] }
          ).tables.map((table) => table.sqlName),
          source: operationSource,
          operation,
          callerJson: '{"kind":"owner","userId":"owner"}',
          inputJson: JSON.stringify(input),
          nowMs: Date.UTC(2026, 0, 31),
          requestId: "request-0001",
          secret: "",
          readOnly: false,
          files: [],
          limits: { ...DEFAULT_LIMITS },
        });
      db.exec("BEGIN");
      await call("addFiscalYear", { year: 2026 });
      await call("stageBankRows", {
        importId: "import-0001",
        bankAccountId: "1000",
        currency: "USD",
        firstLine: 1,
        rows: [
          ["2026-01-02", "Coffee", "-4.50"],
          ["2026-01-02", "Coffee", "-4.50"],
          ["2026-01-03", "Café 收据 🧾 \ud83e", "12.00"],
        ],
      });
      db.setAuthorizer(null);
      hashes.push(db.prepare("SELECT row_hash FROM bank_imports ORDER BY line_no").all());
    } finally {
      db.setAuthorizer(null);
      db.close();
    }
  }
  expect(new Set(hashes[0]!.map((row) => row.row_hash)).size).toBe(3);
  expect(hashes[1]).toEqual(hashes[0]);
});
