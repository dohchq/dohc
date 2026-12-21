import { beforeAll, describe, expect, it } from "vitest";
import {
  AppBackendRuntimeError,
  evaluateAppOperation,
  initializeAppDatabase,
  validateAppDatabase,
} from "./index.ts";

import type { EvaluateAppOperationInput } from "./index.ts";
import { DEFAULT_LIMITS, runtimeLimits } from "./protocol.ts";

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
  it("only permits lowered runtime limits", () => {
    expect(runtimeLimits()).toEqual(DEFAULT_LIMITS);
    expect(runtimeLimits({ evaluationMs: 250, cpuBudgetMs: 1000 })).toMatchObject({
      evaluationMs: 250,
      cpuBudgetMs: 1000,
    });
    for (const [key, value] of Object.entries(DEFAULT_LIMITS)) {
      expect(() => runtimeLimits({ [key]: value + 1 }), key).toThrow("Invalid app runtime limit.");
    }
  });
  it("validates recovery snapshots against the exact approved schema in isolation", async () => {
    const input = request();
    const candidate = await evaluateAppOperation(input);
    await expect(
      validateAppDatabase({ database: candidate.database, tables, schemaSql }),
    ).resolves.toBeUndefined();
    await expect(
      validateAppDatabase({
        database: candidate.database,
        tables,
        schemaSql: schemaSql.replace("CHECK(remaining>=0)", "CHECK(remaining>=-1)"),
      }),
    ).rejects.toThrow("approved schema");
    const corrupt = Uint8Array.from(candidate.database);
    corrupt.fill(0, 0, 100);
    await expect(validateAppDatabase({ database: corrupt, tables, schemaSql })).rejects.toThrow();
  });
  it("returns an isolated candidate and changeset, without modifying its baseline", async () => {
    const input = request();
    const baseline = Buffer.from(input.database);
    const [first, second] = await Promise.all([
      evaluateAppOperation(input),
      evaluateAppOperation(input),
    ]);
    expect(first.result).toEqual({ id: "request-1", quantity: 1 });
    expect(first.changed).toBe(true);
    expect(first.changeset.length).toBeGreaterThan(0);
    expect(Buffer.from(first.database)).toEqual(Buffer.from(second.database));
    expect(Buffer.from(first.changeset)).toEqual(Buffer.from(second.changeset));
    expect(Buffer.from(input.database)).toEqual(baseline);
    const read = await evaluateAppOperation({
      ...input,
      database: first.database,
      operation: "inspect",
      readOnly: true,
    });
    expect(read.result).toEqual([{ id: "item", remaining: 0 }]);
    expect(read.changed).toBe(false);
    await expect(
      evaluateAppOperation({ ...input, database: first.database, requestId: "request-2" }),
    ).rejects.toThrow();
  });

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

  it("refuses writes from reads, and rolls back candidates after exceptions", async () => {
    const input = request({ readOnly: true });
    await expect(evaluateAppOperation(input)).rejects.toThrow();
    await expect(
      evaluateAppOperation({
        ...input,
        readOnly: false,
        source: `globalThis.operations={reserve(ctx){ctx.db.query('DELETE FROM stock RETURNING id');return true}}`,
      }),
    ).rejects.toThrow();
    const read = await evaluateAppOperation({ ...input, operation: "inspect" });
    expect(read.result).toEqual([{ id: "item", remaining: 1 }]);
  });

  it("bounds guest execution and serialization", async () => {
    for (const body of [
      "while(true){}",
      "return {get value(){while(true){}}}",
      "const rows=[];while(true)rows.push('x'.repeat(10000));",
    ]) {
      const input = request({
        source: `globalThis.operations={reserve(){${body}}}`,
        limits: { evaluationMs: 100, memoryBytes: 16 * 1024 * 1024 },
      });
      // The guest limit must stop it. The worker deadline kill reports "exceeded its deadline" instead.
      await expect(evaluateAppOperation(input)).rejects.toThrow(
        /^App operation (?:took longer than its 0\.1-second time limit, so it stopped\.|needed more than its 16 MiB memory limit, so it stopped\.)$/,
      );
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

  it("cancels queued and running operations", async () => {
    const input = request();
    await expect(evaluateAppOperation({ ...input, signal: AbortSignal.abort() })).rejects.toThrow(
      "cancelled",
    );
    const controller = new AbortController();
    const pending = evaluateAppOperation({
      ...input,
      signal: controller.signal,
      source: "globalThis.operations={reserve(){while(true){}}}",
    });
    controller.abort();
    await expect(pending).rejects.toThrow("cancelled");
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

  it("omits unchanged database bytes from read-only child IPC, returns an isolated copy, and rejects malformed replies", async () => {
    const input = request({ operation: "inspect", readOnly: true });
    const snapshotBefore = Uint8Array.from(input.database);
    const read = await evaluateAppOperation(input);
    expect(read.result).toEqual([{ id: "item", remaining: 1 }]);
    expect(read.changed).toBe(false);
    expect(read.database).toEqual(snapshotBefore);
    // Mutating returned read-only database must not mutate caller's input buffer.
    read.database[0] ^= 0xff;
    expect(Uint8Array.from(input.database)).toEqual(snapshotBefore);

    // Mutating caller's input buffer while a read-only call is in flight cannot alter the evaluated or returned bytes.
    const mutable = Uint8Array.from(snapshotBefore);
    let dispatchedByte = -1;
    const inFlight = await evaluateAppOperation(
      { ...input, database: mutable },
      {
        launch: (options) => ({
          postMessage(message) {
            dispatchedByte = (message as { database: Uint8Array }).database[0]!;
            mutable[0] ^= 0xff;
            options.onMessage({
              ok: true,
              resultJson: "null",
              changeset: new Uint8Array(),
              attachedFileIds: [],
              changed: false,
            });
            options.onExit(0);
          },
          kill() {
            options.onExit(1);
          },
        }),
      },
    );
    expect(dispatchedByte).toBe(snapshotBefore[0]);
    expect(inFlight.database[0]).toBe(snapshotBefore[0]);

    // A forged child reply omitting `database` on a writable operation is rejected.
    await expect(
      evaluateAppOperation(request({ readOnly: false }), {
        launch: (options) => ({
          postMessage() {
            options.onMessage({
              ok: true,
              resultJson: "null",
              changeset: new Uint8Array(),
              attachedFileIds: [],
              changed: false,
            });
            options.onExit(0);
          },
          kill() {
            options.onExit(1);
          },
        }),
      }),
    ).rejects.toThrow("Invalid app database result.");

    // A forged child reply reporting changed=true or non-empty attachments on a read-only op is rejected.
    for (const forged of [
      { changed: true, changeset: new Uint8Array(), attachedFileIds: [] },
      { changed: false, changeset: new Uint8Array([1]), attachedFileIds: [] },
      { changed: false, changeset: new Uint8Array(), attachedFileIds: ["file-1"] },
    ]) {
      await expect(
        evaluateAppOperation(input, {
          launch: (options) => ({
            postMessage() {
              options.onMessage({ ok: true, resultJson: "null", ...forged });
              options.onExit(0);
            },
            kill() {
              options.onExit(1);
            },
          }),
        }),
      ).rejects.toThrow("Invalid app database result.");
    }
  });
});
