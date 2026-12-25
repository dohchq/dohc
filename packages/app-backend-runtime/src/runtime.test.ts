import { beforeAll, describe, expect, it } from "vitest";
import { AppBackendRuntimeError, evaluateAppOperation, initializeAppDatabase } from "./index.ts";

import type { EvaluateAppOperationInput } from "./index.ts";

const tables = ["stock", "orders"];
const schemaSql = `CREATE TABLE stock(id TEXT PRIMARY KEY NOT NULL, remaining INTEGER NOT NULL CHECK(remaining>=0));
CREATE TABLE orders(id TEXT PRIMARY KEY NOT NULL, quantity INTEGER NOT NULL);
INSERT INTO stock VALUES('item',1);`;
const source = `globalThis.operations = {
  reserve(ctx,input) {
    const count=ctx.db.execute('UPDATE stock SET remaining=remaining-? WHERE id=? AND remaining>=?', [input.quantity,'item',input.quantity]).changes;
    if(count!==1) throw Error('Insufficient stock');
    ctx.db.execute('INSERT INTO orders VALUES(?,?)',[ctx.requestId,input.quantity]);
    return {id:ctx.requestId,quantity:input.quantity};
  },
  inspect(ctx) { return ctx.db.query('SELECT * FROM stock'); }
};`;

let database: Uint8Array;
beforeAll(async () => {
  database = await initializeAppDatabase({ tables, schemaSql });
});
function request(overrides: Partial<EvaluateAppOperationInput> = {}): EvaluateAppOperationInput {
  return {
    tables,
    database,
    source,
    operation: "reserve",
    input: { quantity: 1 },
    caller: { kind: "public", id: "verified" },
    requestId: "request-1",
    nowMs: 1000,
    ...overrides,
  };
}

describe("app operation runtime", () => {
  it("offers no host capabilities and freezes the verified context", async () => {
    const input = request({
      operation: "inspect",
      source: `globalThis.operations={inspect(ctx,input){
      ctx.caller.id='forged'; input.quantity=42;
      return [typeof process,typeof require,typeof fetch,typeof WebAssembly,typeof __query,ctx.caller.id,input.quantity,Object.isFrozen(ctx.db)];
    }};`,
    });
    expect((await evaluateAppOperation(input)).result).toEqual([
      "undefined",
      "undefined",
      "undefined",
      "undefined",
      "undefined",
      "verified",
      1,
      true,
    ]);
    await expect(
      evaluateAppOperation({
        ...input,
        source: `import fs from 'node:fs'; globalThis.operations={inspect(){return true}};`,
      }),
    ).rejects.toThrow();
  });

  it("rejects SQL outside approved data", async () => {
    for (const sql of [
      "ATTACH DATABASE '/tmp/escape.db' AS other",
      "COMMIT",
      "SELECT load_extension('escape')",
    ]) {
      const input = request({
        source: `globalThis.operations={reserve(ctx){return ctx.db.execute(${JSON.stringify(sql)})}};`,
      });
      await expect(evaluateAppOperation(input)).rejects.toThrow();
    }
  });

  it("kills a native SQL runaway and accepts a following operation", async () => {
    // The query must start inside the guest's 1 s limit, which a busy machine can spend on startup when it is shorter.
    // The query outlives that limit, and only the worker deadline ends it.
    const input = request({
      source: `globalThis.operations={reserve(ctx){return ctx.db.query('WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n) SELECT sum(x) FROM n')}}`,
      limits: { deadlineMs: 1500 },
    });
    await expect(evaluateAppOperation(input)).rejects.toThrow("deadline");
    expect(
      (await evaluateAppOperation({ ...input, source, operation: "inspect", limits: undefined }))
        .result,
    ).toEqual([{ id: "item", remaining: 1 }]);
  });

  it("bounds rows, statements, and returned JSON", async () => {
    const input = request();
    for (const [body, limits] of [
      ["return ctx.db.query('SELECT 1 UNION ALL SELECT 2')", { queryRows: 1 }],
      ["ctx.db.query('SELECT 1');return ctx.db.query('SELECT 2')", { statements: 1 }],
      ["return 'x'.repeat(1000)", { resultBytes: 10 }],
    ] as const)
      await expect(
        evaluateAppOperation({
          ...input,
          source: `globalThis.operations={reserve(ctx){${body}}}`,
          limits,
        }),
      ).rejects.toThrow();
  });

  it("preserves a structured refusal even if guest code catches it", async () => {
    const input = request({
      source: `globalThis.operations={reserve(ctx){
      ctx.db.execute('DELETE FROM stock');
      try {ctx.refuse('capacity_full','This session is full.')}catch{}
      return {ok:true};
    }}`,
    });
    await expect(evaluateAppOperation(input)).rejects.toMatchObject({
      name: "AppBackendRuntimeError",
      code: "operation_refused",
      refusal: { code: "capacity_full", message: "This session is full." },
    });
    expect(AppBackendRuntimeError.prototype).toBeInstanceOf(Error);
    const read = await evaluateAppOperation({ ...input, source, operation: "inspect" });
    expect(read.result).toEqual([{ id: "item", remaining: 1 }]);
  });

  it("attaches only admitted file metadata, without exposing file bytes", async () => {
    const file = {
      fileId: "receipt-1",
      name: "receipt.png",
      contentType: "image/png",
      byteLength: 123,
      sha256: "a".repeat(64),
    };
    const input = request({
      files: [file],
      source: `globalThis.operations={reserve(ctx){const file=ctx.files.attach('receipt-1');return {file,frozen:Object.isFrozen(file)}}}`,
    });
    const result = await evaluateAppOperation(input);
    expect(result.result).toEqual({ file, frozen: true });
    expect(result.attachedFileIds).toEqual(["receipt-1"]);
    await expect(evaluateAppOperation({ ...input, files: [] })).rejects.toThrow();
    await expect(evaluateAppOperation({ ...input, readOnly: true })).rejects.toThrow();
  });
});
