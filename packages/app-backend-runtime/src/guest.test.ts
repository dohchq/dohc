import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { evaluate, hasStatement, restoreIdleQuickJS } from "./guest.ts";
import type { GuestRequest } from "./guest.ts";
import { DEFAULT_LIMITS } from "./protocol.ts";

function request(body: string, overrides: Partial<GuestRequest> = {}): GuestRequest {
  return {
    tables: ["items"],
    source: `globalThis.operations = { run(ctx, input) { ${body} } };`,
    operation: "run",
    callerJson: '{"kind":"owner"}',
    inputJson: "null",
    nowMs: 1000,
    requestId: "request-1",
    secret: "",
    readOnly: false,
    files: [],
    limits: { ...DEFAULT_LIMITS },
    ...overrides,
  };
}

async function withDatabase(run: (db: DatabaseSync) => Promise<void>): Promise<void> {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE dohc_receipts(id INTEGER PRIMARY KEY);",
    );
    db.exec("INSERT INTO dohc_receipts VALUES(42)");
    db.exec("BEGIN IMMEDIATE");
    await run(db);
  } finally {
    db.setAuthorizer(null);
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

describe("reusable guest evaluator", () => {
  it.each([
    { body: "while (true) {}", source: undefined },
    { body: "return null;", source: "while (true) {}" },
    { body: "return { toJSON() { while (true) {} } };", source: undefined },
  ])("names the time limit when the guest interrupts: $body", async ({ body, source }) => {
    await withDatabase(async (db) => {
      const operation = request(body, {
        limits: { ...DEFAULT_LIMITS, evaluationMs: 100 },
        ...(source === undefined ? {} : { source }),
      });
      await expect(evaluate(db, operation)).rejects.toThrow(
        "App operation took longer than its 0.1-second time limit, so it stopped.",
      );
      expect((await evaluate(db, request("return 'next';"))).resultJson).toBe('"next"');
    });
  });

  it("names the time limit for an expired database callback before preparing SQL", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      await withDatabase(async (db) => {
        const prepare = vi.spyOn(db, "prepare");
        const operation = request("return ctx.db.query('SELECT * FROM items');", {
          limits: {
            ...DEFAULT_LIMITS,
            evaluationMs: 1250,
            // Cross the deadline inside the callback, after any guest interrupt check.
            get statements() {
              clock.mockReturnValue(1251);
              return DEFAULT_LIMITS.statements;
            },
          },
        });
        const failure = await evaluate(db, operation).catch((error: unknown) => error);
        expect(prepare).not.toHaveBeenCalled();
        expect(failure).toMatchObject({
          message: "App operation took longer than its 1.25-second time limit, so it stopped.",
        });
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("names the time limit for a context initialization failure before invoking the operation", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      await withDatabase(async (db) => {
        const operation = request("throw new Error('must not run');", {
          inputJson: JSON.stringify(Array.from({ length: 10000 }, () => [1])),
          limits: {
            ...DEFAULT_LIMITS,
            // Start the clock at zero, then expire it before context initialization checks the deadline.
            get evaluationMs() {
              clock.mockReturnValue(1251);
              return 1250;
            },
          },
        });
        await expect(evaluate(db, operation)).rejects.toThrow(
          "App operation took longer than its 1.25-second time limit, so it stopped.",
        );
      });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    {
      cause: "memory",
      inputJson: JSON.stringify("x".repeat(8 * 1024 * 1024)),
      message: "App operation needed more than its 16 MiB memory limit, so it stopped.",
    },
    {
      cause: "invalid JSON",
      inputJson: "{",
      message: "App operation context could not be initialized.",
    },
  ])(
    "keeps a context initialization failure's $cause cause before invoking the operation",
    async ({ inputJson, message }) => {
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      try {
        await withDatabase(async (db) => {
          await expect(
            evaluate(
              db,
              request("throw new Error('must not run');", {
                inputJson,
                limits: { ...DEFAULT_LIMITS, memoryBytes: 16 * 1024 * 1024 },
              }),
            ),
          ).rejects.toThrow(message);
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("keeps a guest exception named interrupted separate from a time limit", async () => {
    await withDatabase(async (db) => {
      await expect(evaluate(db, request("throw new Error('interrupted');"))).rejects.toThrow(
        /^App operation failed\.$/,
      );
    });
  });

  const failure = (db: DatabaseSync, operation: GuestRequest) =>
    evaluate(db, operation).then(
      () => expect.unreachable("The operation succeeded."),
      (error: Error & { diagnostic?: string }) => error,
    );

  it.each([
    { body: "throw new TypeError('x is undefined');", diagnostic: "TypeError: x is undefined" },
    { body: "throw 'plain words';", diagnostic: "plain words" },
    { body: "throw '';", diagnostic: undefined },
    { body: "class Missing extends Error {} throw new Missing('m');", diagnostic: "Error: m" },
    {
      body: "const e = new Error('m'); e.name = 'LedgerError'; throw e;",
      diagnostic: "LedgerError: m",
    },
    { body: "ctx.db.query('SELECT nope FROM items');", diagnostic: "Error: no such column: nope" },
    { body: "throw new Error('y'.repeat(1000));", diagnostic: `Error: ${"y".repeat(293)}` },
    {
      body: "throw new Error('a\u0000b: drop the separator');",
      diagnostic: "Error: a\u0000b: drop the separator",
    },
  ])("keeps what $body threw for the owner, apart from the caller's message", async (row) => {
    await withDatabase(async (db) => {
      const error = await failure(db, request(row.body));
      expect(error.message).toBe("App operation failed.");
      expect(error.diagnostic).toBe(row.diagnostic);
      expect(Object.keys(error)).not.toContain("diagnostic");
    });
  });

  it("keeps what the app source threw while it loaded", async () => {
    await withDatabase(async (db) => {
      const error = await failure(
        db,
        request("", { source: "throw new RangeError('bad setup');" }),
      );
      expect(error.message).toBe("App operation source failed.");
      expect(error.diagnostic).toBe("RangeError: bad setup");
    });
  });

  // Each trap writes a row, so a trap that ran anywhere, in or out of the guest's budget, leaves one.
  const trap = `const trap = () => { ctx.db.execute("INSERT INTO items VALUES(9, 'trap')"); throw new Error('trap'); };`;
  it.each([
    {
      body: "const e = new Error('m'); Object.defineProperty(e, 'message', { get: trap }); throw e;",
    },
    { body: "const e = new Error('m'); Object.defineProperty(e, 'name', { get: trap }); throw e;" },
    {
      body: "const e = new Error('m'); Object.defineProperty(e, 'message', { get: trap }); Object.defineProperty(Object.prototype, 'value', { get: trap }); throw e;",
    },
    {
      body: "throw new Proxy(new Error('m'), { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, has: trap, ownKeys: trap });",
    },
    { body: "throw Object.create(Error.prototype, { message: { get: trap } });" },
    {
      body: "const e = new Error('m'); Object.setPrototypeOf(e, new Proxy({}, { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap })); throw e;",
      diagnostic: "Error: m",
    },
    {
      body: "String.prototype.slice = trap; Function.prototype.call = trap; JSON.stringify = trap; Error.isError = trap; Object.getOwnPropertyDescriptor = trap; Object.hasOwn = trap; throw new Error('m');",
      diagnostic: "Error: m",
    },
  ])("runs no getter or trap while reading what was thrown: $body", async (row) => {
    await withDatabase(async (db) => {
      const error = await failure(db, request(`${trap} ${row.body}`));
      expect(error.message).toBe("App operation failed.");
      expect(error.diagnostic).toBe(row.diagnostic);
      expect(db.prepare("SELECT count(*) AS n FROM items").get()).toEqual({ n: 0 });
    });
  });

  it.each(["changes", "total_changes", "last_insert_rowid"])(
    "hides retained %s counters through every authorizer reset",
    async (counter) => {
      await withDatabase(async (db) => {
        const operation = request(`
        const blocked = [];
        function check() { try { ctx.db.query('SELECT ${counter}()'); blocked.push(false); } catch { blocked.push(true); } }
        check();
        ctx.db.query('SELECT * FROM items');
        check();
        const changed = ctx.db.execute("INSERT INTO items VALUES(1, 'item')").changes;
        check();
        return {blocked, changed};
      `);
        const session = db.createSession();
        try {
          const result = await evaluate(db, operation, { persistentConnection: true });
          expect(JSON.parse(result.resultJson)).toEqual({
            blocked: [true, true, true],
            changed: 1,
          });
          db.setAuthorizer(null);
          expect(session.changeset().byteLength).toBeGreaterThan(0);
        } finally {
          session.close();
        }
      });
    },
  );

  it("preserves snapshot SQL counter behavior", async () => {
    await withDatabase(async (db) => {
      const result = await evaluate(
        db,
        request("return ctx.db.query('SELECT last_insert_rowid() AS id');"),
      );
      expect(JSON.parse(result.resultJson)).toEqual([{ id: 42 }]);
    });
  });

  it("finds a statement only where SQLite would prepare one", () => {
    for (const sql of [
      "",
      " \t\v\f\r\n",
      ";",
      " ; ;",
      "-- note",
      "-- note\rSELECT 1",
      "/* note */",
      "/* unfinished",
      "\0SELECT 1",
      " \0SELECT 1",
      "-- note\0\nSELECT 1",
      "\uFEFF",
      "\uFEFF;-- note",
      " \uFEFF/* note */;\uFEFF",
    ]) {
      expect(hasStatement(sql), JSON.stringify(sql)).toBe(false);
    }
    for (const sql of [
      "SELECT 1",
      "-- note\nSELECT 1",
      "/* note */SELECT 1",
      ";SELECT 1",
      "SELECT 1\0",
      "x",
      "\uFEFFSELECT 1",
    ]) {
      expect(hasStatement(sql), JSON.stringify(sql)).toBe(true);
    }
  });

  it("refuses SQL with no statement before SQLite prepares it", async () => {
    await withDatabase(async (db) => {
      const result = await evaluate(
        db,
        request(`
        const messages = [];
        for (const sql of ['', '  ', ';', '-- note', '/* note */', '\\uFEFF', '\\uFEFF;-- note', ' \\uFEFF/* note */;\\uFEFF']) {
          try { ctx.db.query(sql); messages.push('prepared'); } catch (error) { messages.push(error.message); }
          try { ctx.db.execute(sql); messages.push('prepared'); } catch (error) { messages.push(error.message); }
        }
        return messages;
      `),
        { persistentConnection: true },
      );
      expect(JSON.parse(result.resultJson)).toEqual(
        Array.from({ length: 16 }, () => "SQL statement is empty."),
      );
    });
  });

  it("isolates guest globals and enforces each operation's table and write permissions", async () => {
    await withDatabase(async (db) => {
      await evaluate(
        db,
        request(
          "globalThis.prior = 'private'; ctx.db.execute(\"INSERT INTO items VALUES(1, 'saved')\"); return true;",
        ),
        { persistentConnection: true },
      );
      const result = await evaluate(
        db,
        request(
          `
        const blocked = [];
        for (const sql of ["SELECT * FROM dohc_receipts", "DELETE FROM items", "PRAGMA table_xinfo(items)"]) {
          try { ctx.db.execute(sql); blocked.push(false); } catch { blocked.push(true); }
        }
        return { prior: typeof globalThis.prior, blocked, rows: ctx.db.query('SELECT * FROM items') };
      `,
          { readOnly: true },
        ),
        { persistentConnection: true },
      );
      expect(JSON.parse(result.resultJson)).toEqual({
        prior: "undefined",
        blocked: [true, true, true],
        rows: [{ id: 1, value: "saved" }],
      });
    });
  });

  it("restores full guest memory headroom between persistent operations and respects memory limit changes", async () => {
    await withDatabase(async (db) => {
      const persistent = { persistentConnection: true };
      const hold =
        "globalThis.held = []; for (let i = 0; i < 16; i++) held.push(new Uint8Array(1 << 20)); return held.length;";
      for (let operation = 0; operation < 4; operation++) {
        expect((await evaluate(db, request(hold), persistent)).resultJson).toBe("16");
      }
      const lowered = { limits: { ...DEFAULT_LIMITS, memoryBytes: 16 << 20 } };
      await expect(evaluate(db, request(hold, lowered), persistent)).rejects.toThrow(
        "App operation needed more than its 16 MiB memory limit, so it stopped.",
      );
      expect((await evaluate(db, request(hold), persistent)).resultJson).toBe("16");
    });
  });

  it("preserves structured refusal across reused connections", async () => {
    await withDatabase(async (db) => {
      await expect(
        evaluate(db, request("ctx.refuse('full', 'No spaces remain.');"), {
          persistentConnection: true,
        }),
      ).rejects.toMatchObject({
        name: "AppBackendRuntimeError",
        refusal: { code: "full", message: "No spaces remain." },
      });
      expect(
        (await evaluate(db, request("return 'next';"), { persistentConnection: true })).resultJson,
      ).toBe('"next"');
    });
  });

  it("names the 128-parameter limit and count separately from non-scalar SQL parameters", async () => {
    await withDatabase(async (db) => {
      const sumSql = (count: number) =>
        `SELECT ${Array.from({ length: count }, () => "?").join("+")} AS total`;
      const atLimit = await evaluate(
        db,
        request(
          `return ctx.db.query(${JSON.stringify(sumSql(128))}, Array.from({ length: 128 }, () => 1));`,
        ),
        { persistentConnection: true },
      );
      expect(JSON.parse(atLimit.resultJson)).toEqual([{ total: 128 }]);

      await expect(
        evaluate(
          db,
          request(
            `return ctx.db.query(${JSON.stringify(sumSql(136))}, Array.from({ length: 136 }, (_, i) => i));`,
          ),
          { persistentConnection: true },
        ),
      ).rejects.toMatchObject({
        name: "AppBackendLimitError",
        message: "SQL statement exceeded its limit of 128 parameters. It used 136 parameters.",
      });

      const caught = await evaluate(
        db,
        request(`
          let overLimit = '', nonScalar = '', nonArray = '';
          try { ctx.db.execute(${JSON.stringify(sumSql(129))}, Array.from({ length: 129 }, () => 'x')); } catch (e) { overLimit = e.message; }
          try { ctx.db.query('SELECT ?', [{ nested: true }]); } catch (e) { nonScalar = e.message; }
          try { ctx.db.query('SELECT ?', 'not-an-array'); } catch (e) { nonArray = e.message; }
          return { overLimit, nonScalar, nonArray };
        `),
        { persistentConnection: true },
      );
      expect(JSON.parse(caught.resultJson)).toEqual({
        overLimit: "SQL statement exceeded its limit of 128 parameters. It used 129 parameters.",
        nonScalar: "SQL parameter 1 must be text, a finite number, or null.",
        nonArray: "SQL parameters must be scalar values.",
      });
    });
  });

  it.each([
    ["an object", "{ nested: true }", 2],
    ["an array", "[1]", 2],
    ["a boolean", "true", 2],
    ["NaN", "NaN", 2],
    ["Infinity", "Infinity", 2],
    ["a BigInt", "1n", 2],
    ["a Date", "new Date(0)", 2],
    ["an object with toJSON", "{ toJSON: () => 7 }", 2],
    ["an object whose toJSON throws", "{ toJSON() { throw new Error('mine'); } }", 2],
  ])("refuses %s as a SQL parameter as invalid input", async (_, value, index) => {
    await withDatabase(async (db) => {
      await expect(
        evaluate(db, request(`return ctx.db.query('SELECT ?, ?', ['ok', ${value}]);`), {
          persistentConnection: true,
        }),
      ).rejects.toMatchObject({
        name: "AppBackendRuntimeError",
        refusal: {
          code: "invalid_input",
          message: `SQL parameter ${index} must be text, a finite number, or null.`,
        },
      });
    });
  });

  it("binds the SQL parameter values it checked", async () => {
    await withDatabase(async (db) => {
      const result = await evaluate(
        db,
        request(`
          let reads = 0;
          const params = [];
          Object.defineProperty(params, 0, { enumerable: true, get: () => ++reads < 2 ? 'checked' : { toJSON: () => 'swapped' } });
          let replaced;
          try { ctx.db.query('SELECT ? AS v', { toJSON: () => ['swapped'] }); } catch (error) { replaced = error.message; }
          return { bound: ctx.db.query('SELECT ? AS v', params), replaced };
        `),
      );
      expect(JSON.parse(result.resultJson)).toEqual({
        bound: [{ v: "checked" }],
        replaced: "SQL parameters must be scalar values.",
      });
    });
  });

  it("lets an operation catch a refused SQL parameter and refuse in its own words", async () => {
    await withDatabase(async (db) => {
      await expect(
        evaluate(
          db,
          request(
            `
            try { ctx.db.query('SELECT * FROM items WHERE id=?', [input.id]); }
            catch { ctx.refuse('not_found', 'No such item.'); }
          `,
            { inputJson: '{"id":{}}' },
          ),
        ),
      ).rejects.toMatchObject({ refusal: { code: "not_found", message: "No such item." } });
    });
  });

  it("reads json_each and json_tree unless a real table has the name", async () => {
    await withDatabase(async (db) => {
      const listed = await evaluate(
        db,
        request(`
          ctx.db.execute("INSERT INTO items VALUES(1,'a'),(2,'b'),(3,'c')");
          return {
            each: ctx.db.query('SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id', ['[1,3]']),
            tree: ctx.db.query("SELECT count(*) AS n FROM JSON_TREE(?)", ['{"a":[1,2]}']),
          };
        `),
        { persistentConnection: true },
      );
      expect(JSON.parse(listed.resultJson)).toEqual({
        each: [{ id: 1 }, { id: 3 }],
        tree: [{ n: 4 }],
      });
      db.setAuthorizer(null);
      db.exec("CREATE TABLE json_each(id INTEGER PRIMARY KEY, value TEXT)");
      await expect(
        evaluate(db, request("return ctx.db.query('SELECT value FROM json_each');"), {
          schemaTables: ["items", "json_each"],
        }),
      ).rejects.toMatchObject({
        refusal: {
          code: "sql_not_allowed",
          message:
            "App operation can't read json_each: it isn't one of the tables this operation can use.",
        },
      });
    });
  });

  it.each([
    [
      "an undeclared table",
      "ctx.db.query('SELECT * FROM notes')",
      false,
      "App operation can't read notes: it isn't one of the tables this operation can use.",
    ],
    [
      "a write in a read-only operation",
      "ctx.db.execute(\"INSERT INTO items VALUES(9, 'x')\")",
      true,
      "Only ctx.db.execute in an operation that writes can change items.",
    ],
    [
      "a denied function",
      "ctx.db.query('SELECT changes() AS n')",
      false,
      "App operations can't call changes().",
    ],
    [
      "a dohc table",
      "ctx.db.query('SELECT * FROM dohc_receipts')",
      false,
      "App operations can't run this kind of SQL statement.",
    ],
  ])("names what SQL the operation can't use: %s", async (_, call, readOnly, message) => {
    await withDatabase(async (db) => {
      db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY)");
      await expect(
        evaluate(db, request(`${call}; return null;`, { readOnly }), {
          persistentConnection: true,
          schemaTables: ["items", "notes"],
        }),
      ).rejects.toMatchObject({
        name: "AppBackendRuntimeError",
        refusal: { code: "sql_not_allowed", message },
      });
    });
  });

  it("names an insert into an implicit rowid", async () => {
    await withDatabase(async (db) => {
      db.exec("CREATE TABLE notes(id TEXT PRIMARY KEY)");
      await expect(
        evaluate(
          db,
          request("ctx.db.execute(\"INSERT INTO notes(rowid, id) VALUES(5, 'a')\");", {
            tables: ["items", "notes"],
          }),
          {
            persistentConnection: true,
            schemaTables: ["items", "notes"],
          },
        ),
      ).rejects.toMatchObject({
        refusal: {
          code: "sql_not_allowed",
          message: "Collection actions cannot use the implicit rowid. Use the table's primary key.",
        },
      });
    });
  });

  it("keeps a refusal that escapes after a caught one", async () => {
    await withDatabase(async (db) => {
      db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY)");
      await expect(
        evaluate(
          db,
          request(`
            try { ctx.db.query('SELECT * FROM notes'); }
            catch (error) { try { ctx.db.query('SELECT ?', [{}]); } catch {} throw error; }
          `),
        ),
      ).rejects.toMatchObject({ refusal: { code: "sql_not_allowed" } });
    });
  });

  it("reports a caught SQL refusal as the operation's own failure", async () => {
    await withDatabase(async (db) => {
      db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY)");
      await expect(
        evaluate(
          db,
          request("try { ctx.db.query('SELECT * FROM notes'); } catch {} throw new Error('mine');"),
        ),
      ).rejects.toThrow(/^App operation failed\.$/);
    });
  });

  it("binds one statement's parameters up to the query result size, and names the limit past it", async () => {
    await withDatabase(async (db) => {
      const write = (characters: number) =>
        evaluate(
          db,
          request(
            `ctx.db.execute('INSERT OR REPLACE INTO items VALUES(1, ?)', ['x'.repeat(${characters})]); return null;`,
          ),
          { persistentConnection: true },
        );
      await write(150_000);
      expect(db.prepare("SELECT length(value) AS n FROM items WHERE id=1").get()).toMatchObject({
        n: 150_000,
      });
      await expect(write(DEFAULT_LIMITS.queryBytes)).rejects.toThrow(
        `SQL parameters exceeded its limit of ${DEFAULT_LIMITS.queryBytes} bytes. It used ${DEFAULT_LIMITS.queryBytes + 4} bytes.`,
      );
    });
  });

  it("gives the date at the request's time in the caller's time zone", async () => {
    await withDatabase(async (db) => {
      const nowMs = Date.UTC(2026, 10, 24, 20, 30);
      const dates = await evaluate(
        db,
        request(
          `return ['Asia/Singapore', 'america/new_york', 'UTC', 'Pacific/Kiritimati', 'Etc/GMT+12'].map(ctx.localDate);`,
          { nowMs },
        ),
      );
      expect(JSON.parse(dates.resultJson)).toEqual([
        "2026-11-25",
        "2026-11-24",
        "2026-11-24",
        "2026-11-25",
        "2026-11-24",
      ]);
      const fallback = await evaluate(
        db,
        request(
          "try { return ctx.localDate('+08:00'); } catch (error) { return [error.message, ctx.localDate('UTC')]; }",
          { nowMs },
        ),
      );
      expect(JSON.parse(fallback.resultJson)).toEqual([
        '"+08:00" isn\'t a time zone name, such as "Asia/Singapore".',
        "2026-11-24",
      ]);
      for (const zone of ["'Mars/Olympus'", "8", "'x'.repeat(100)"])
        await expect(
          evaluate(db, request(`return ctx.localDate(${zone});`, { nowMs })),
        ).rejects.toMatchObject({
          name: "AppBackendRuntimeError",
          refusal: { code: "invalid_input" },
        });
    });
  });
});

describe("guest memory", () => {
  const marker = "dohc-marker-4111111111111111";
  const plant = `const notes = ctx.db.query('SELECT value FROM items')[0].value;
    const copies = []; for (let i = 0; i < 4000; i++) copies.push(notes + i);
    const bytes = new Uint8Array(4 << 20); for (let i = 0; i < ${marker.length}; i++) bytes[i] = notes.charCodeAt(i);
    for (let filled = ${marker.length}; filled < bytes.length; filled *= 2) bytes.copyWithin(filled, 0, filled);
    return copies.length;`;
  // The search holds each byte of the marker plus one, so the marker exists only in memory another operation wrote.
  const shifted = String.fromCharCode(...[...marker].map((char) => char.charCodeAt(0) + 1));
  const find = `(bytes => { const m = ${JSON.stringify(shifted)}, first = m.charCodeAt(0) - 1;
    for (let i = bytes.indexOf(first); i >= 0; i = bytes.indexOf(first, i + 1)) {
      let j = 1; while (j < m.length && bytes[i + j] === m.charCodeAt(j) - 1) j++;
      if (j === m.length) return true;
    }
    return false; })`;
  const size = 8 << 20;
  // Every way QuickJS hands out buffer memory: new, resized, grown, transferred, and copied.
  const probes = [
    `new Uint8Array(new ArrayBuffer(${size}))`,
    `new Uint8Array(${size})`,
    `new Uint8Array(new Float64Array(${size / 8}).buffer)`,
    `(() => { const b = new ArrayBuffer(16, { maxByteLength: ${size} }); b.resize(${size}); return new Uint8Array(b); })()`,
    `(() => { const b = new ArrayBuffer(16, { maxByteLength: ${size} }); const view = new Uint8Array(b); b.resize(${size}); return view; })()`,
    `new Uint8Array(new ArrayBuffer(16).transfer(${size}))`,
    `new Uint8Array(new ArrayBuffer(16).transferToFixedLength(${size}))`,
    `new Uint8Array(new ArrayBuffer(16, { maxByteLength: ${size} }).transfer(${size}))`,
    `new Uint8Array(new ArrayBuffer(${size / 2}).slice(0))`,
    `new Uint8Array(new SharedArrayBuffer(${size}))`,
    `(() => { const b = new SharedArrayBuffer(16, { maxByteLength: ${size} }); b.grow(${size}); return new Uint8Array(b); })()`,
  ];

  it.each(probes)(
    "keeps a record an earlier operation read out of a later operation's buffer: %s",
    async (probe) => {
      await withDatabase(async (db) => {
        db.prepare("INSERT INTO items VALUES(1, ?)").run(marker.repeat(40));
        expect(
          (await evaluate(db, request(plant), { persistentConnection: true })).resultJson,
        ).toBe("4000");
        // The later operation cannot read items, so the record can reach it only through memory.
        const later = request(`return ${find}(${probe});`, {
          tables: ["dohc_receipts"],
          readOnly: true,
        });
        expect((await evaluate(db, later, { persistentConnection: true })).resultJson).toBe(
          "false",
        );
      });
    },
  );

  it("stops an operation at its memory limit, however it allocates, and runs the next one", async () => {
    await withDatabase(async (db) => {
      const many = (count: number) =>
        `const held = []; for (let i = 0; i < ${count}; i++) held.push(new Uint8Array(1 << 20)); return held.length;`;
      const strings =
        "const held = []; for (let i = 0; i < 64; i++) held.push('x'.repeat(1 << 20) + i); return held.length;";
      for (const body of [
        many(64),
        strings,
        "return new Uint8Array(64 << 20).length;",
        "return new Uint8Array(2 ** 30).length;",
        // Emscripten refuses to grow memory past 2 GiB before it asks the memory.
        "return new ArrayBuffer(2 ** 31 - 1).byteLength;",
      ]) {
        await expect(evaluate(db, request(body), { persistentConnection: true })).rejects.toThrow(
          "App operation needed more than its 24 MiB memory limit, so it stopped.",
        );
      }
      // QuickJS uses part of the memory, so an operation holds most of its limit.
      expect(
        (await evaluate(db, request(many(16)), { persistentConnection: true })).resultJson,
      ).toBe("16");
      const lowered = { limits: { ...DEFAULT_LIMITS, memoryBytes: 16 << 20 } };
      await expect(
        evaluate(db, request(many(16), lowered), { persistentConnection: true }),
      ).rejects.toThrow("App operation needed more than its 16 MiB memory limit, so it stopped.");
      await expect(
        evaluate(db, request(`try { ${many(64)} } catch { ctx.refuse('full', 'No memory.'); }`), {
          persistentConnection: true,
        }),
      ).rejects.toMatchObject({ refusal: { code: "full", message: "No memory." } });
      expect(
        (
          await evaluate(db, request(`try { ${many(64)} } catch { return 'recovered'; }`), {
            persistentConnection: true,
          })
        ).resultJson,
      ).toBe('"recovered"');
      expect(
        (await evaluate(db, request("return 'next';"), { persistentConnection: true })).resultJson,
      ).toBe('"next"');
    });
  });

  it("names the memory limit only for a failure the full memory caused", async () => {
    await withDatabase(async (db) => {
      const persistent = { persistentConnection: true };
      const fill = "let held = []; try { for (;;) held.push(new Uint8Array(1 << 20)); } catch {}";
      await expect(
        evaluate(
          db,
          request(`${fill} while (true) {}`, { limits: { ...DEFAULT_LIMITS, evaluationMs: 100 } }),
          persistent,
        ),
      ).rejects.toThrow("App operation took longer than its 0.1-second time limit, so it stopped.");
      await expect(
        evaluate(
          db,
          request(`${fill} held = null; return 'x'.repeat(100);`, {
            limits: { ...DEFAULT_LIMITS, resultBytes: 10 },
          }),
          persistent,
        ),
      ).rejects.toThrow(/^Operation result exceeded its limit of 10 bytes\. It used 102 bytes\.$/);
      await expect(
        evaluate(db, request(`${fill} throw new Error('later');`), persistent),
      ).rejects.toThrow(
        /^App operation needed more than its 24 MiB memory limit, so it stopped\.$/,
      );
      // A query whose result does not fit answers with the limit before the host copies it.
      db.prepare("INSERT INTO items VALUES(1, ?)").run("x".repeat(200 * 1024));
      const read = `let held = [];
        try { for (;;) held.push(new Uint8Array(1 << 20)); } catch {}
        try { for (;;) held.push(new Uint8Array(4096)); } catch {}
        held.length -= 25;
        let message = 'read';
        try { ctx.db.query('SELECT * FROM items'); } catch (error) { message = error.message; }
        held = null;
        return [message, ctx.db.query('SELECT length(value) AS size FROM items')];`;
      expect(JSON.parse((await evaluate(db, request(read), persistent)).resultJson)).toEqual([
        "App operation needed more than its 24 MiB memory limit, so it stopped.",
        [{ size: 200 * 1024 }],
      ]);
      expect(
        (
          await evaluate(
            db,
            request("return ctx.db.query('SELECT * FROM items')[0].value.length;"),
            persistent,
          )
        ).resultJson,
      ).toBe(String(200 * 1024));
    });
  });

  it("answers a failed database call with a readable error however full the shape table and memory are", async () => {
    await withDatabase(async (db) => {
      const limit = "App operation needed more than its 24 MiB memory limit, so it stopped.";
      const expected = { limited: true, named: true, other: 0, shapes: 20000, rows: [{ n: 0 }] };
      // Many shapes make QuickJS's shape table large. Each step frees a little memory and fails a query with a 1 KiB message.
      const body = (fill: number) => `const sql = 'SELECT ' + 'c'.repeat(1000) + ' FROM items';
        const shapes = []; for (let i = 0; i < 20000; i++) shapes.push({ ['p' + i]: i });
        let limited = 0, named = 0, other = 0, steps = 0;
        let held = [];
        try { for (;;) held.push(new Uint8Array(1 << 20)); } catch {}
        try { for (;;) held.push(new Uint8Array(4096)); } catch {}
        // Fill the last bytes too, so early steps leave less than the 1 KiB message free.
        // Smaller objects can leave the operation's own code no room to finish.
        try { for (;;) held.push(new Uint8Array(${fill})); } catch {}
        for (; steps < 100 && held.length; steps++) {
          held.length -= 1;
          // The operation's own code can run out of memory too, so only a query's error is counted.
          try {
            try { ctx.db.query(sql); other++; }
            catch (error) {
              const message = error.message;
              if (message === ${JSON.stringify(limit)}) limited++;
              else if (typeof message === 'string' && message.startsWith('no such column: ccc')) named++;
              else other++;
            }
          } catch {}
        }
        held = null;
        return { limited: limited > 0, named: named > 0, other, shapes: shapes.length, rows: ctx.db.query('SELECT count(*) AS n FROM items') };`;
      // QuickJS's own out-of-memory paths can stop an operation before its query, at points that depend on the heap
      // layout, so several fills each end in the expected answers or the memory limit, and one reaches the queries.
      const outcomes = [];
      for (const fill of [32, 48, 64, 80, 96, 128])
        outcomes.push(
          await evaluate(db, request(body(fill)), { persistentConnection: true }).then(
            (result) => JSON.parse(result.resultJson) as unknown,
            (error: Error) => error.message,
          ),
        );
      expect(outcomes).toContainEqual(expected);
      for (const outcome of outcomes) expect([expected, limit]).toContainEqual(outcome);
    });
  });

  it("isolates memory, module closures, globals, and prototypes across same-source snapshot reuse", async () => {
    await withDatabase(async (db) => {
      const persistent = { persistentConnection: true };
      db.prepare("INSERT INTO items VALUES(1, ?)").run(marker.repeat(40));
      const sharedSource = `
        let calls = 0;
        const secretBox = [];
        globalThis.operations = {
          plant(ctx, input) {
            calls += 1;
            secretBox.push(ctx.secret, input.secret, ctx.caller.user);
            globalThis.leaked = ctx.secret;
            Object.prototype.polluted = input.secret;
            ${plant}
          },
          probe(ctx, input) {
            calls += 1;
            const found = [${probes.map((p) => `${find}(${p})`).join(",")}];
            return {
              calls,
              secretBoxLen: secretBox.length,
              leaked: globalThis.leaked ?? null,
              polluted: ({}).polluted ?? null,
              caller: ctx.caller,
              input,
              secret: ctx.secret,
              requestId: ctx.requestId,
              anyBufferLeaked: found.some(Boolean),
            };
          },
        };
      `;
      // Warm into sourceSnap on call 1; subsequent calls hit sourceSnap.
      for (let i = 0; i < 2; i++) {
        expect(
          (
            await evaluate(
              db,
              request("", {
                source: sharedSource,
                operation: "plant",
                callerJson: '{"user":"alice"}',
                inputJson: `{"secret":"secret-${i}"}`,
                secret: `tok-${i}`,
                requestId: `req-plant-${i}`,
              }),
              persistent,
            )
          ).resultJson,
        ).toBe("4000");
      }
      const instantiate = vi.spyOn(WebAssembly, "instantiate");
      try {
        expect(
          (
            await evaluate(
              db,
              request("", {
                source: sharedSource,
                operation: "plant",
                callerJson: '{"user":"alice"}',
                inputJson: '{"secret":"top-secret"}',
                secret: "tok-secret",
                requestId: "req-plant-hit",
              }),
              persistent,
            )
          ).resultJson,
        ).toBe("4000");
        const probed = await evaluate(
          db,
          request("", {
            source: sharedSource,
            operation: "probe",
            tables: ["dohc_receipts"],
            readOnly: true,
            callerJson: '{"user":"bob"}',
            inputJson: '{"page":2}',
            secret: "tok-bob",
            requestId: "req-probe",
          }),
          persistent,
        );
        expect(instantiate).not.toHaveBeenCalled();
        expect(JSON.parse(probed.resultJson)).toEqual({
          calls: 1,
          secretBoxLen: 0,
          leaked: null,
          polluted: null,
          caller: { user: "bob" },
          input: { page: 2 },
          secret: "tok-bob",
          requestId: "req-probe",
          anyBufferLeaked: false,
        });
      } finally {
        instantiate.mockRestore();
      }
    });
  });

  it("reseeds Math.random on snapshot reuse and skips post-source snapshots for top-level randomness or clock reads", async () => {
    await withDatabase(async (db) => {
      const persistent = { persistentConnection: true };
      const randomSource = `
        const savedRandom = Math.random;
        globalThis.operations = {
          sample() {
            const desc = Object.getOwnPropertyDescriptor(Math, 'random');
            let ctor = false;
            try { new Math.random(); ctor = true; } catch {}
            return {
              a: Math.random(),
              b: savedRandom(),
              writable: desc.writable,
              enumerable: desc.enumerable,
              configurable: desc.configurable,
              length: Math.random.length,
              ctor,
            };
          },
        };
      `;
      const seenA = new Set<number>();
      const seenB = new Set<number>();
      for (let i = 0; i < 8; i++) {
        const parsed = JSON.parse(
          (
            await evaluate(
              db,
              request("", { source: randomSource, operation: "sample" }),
              persistent,
            )
          ).resultJson,
        ) as {
          a: number;
          b: number;
          writable: boolean;
          enumerable: boolean;
          configurable: boolean;
          length: number;
          ctor: boolean;
        };
        expect(parsed.a).toBeGreaterThanOrEqual(0);
        expect(parsed.a).toBeLessThan(1);
        expect(parsed.b).toBeGreaterThanOrEqual(0);
        expect(parsed.b).toBeLessThan(1);
        expect(parsed).toMatchObject({
          writable: true,
          enumerable: false,
          configurable: true,
          length: 0,
          ctor: false,
        });
        seenA.add(parsed.a);
        seenB.add(parsed.b);
      }
      expect(seenA.size).toBe(8);
      expect(seenB.size).toBe(8);

      // Top-level Math.random() must not freeze across calls.
      const topRandomSource =
        "const r = Math.random(); globalThis.operations = { run() { return r; } };";
      const topRandoms = new Set<number>();
      for (let i = 0; i < 5; i++) {
        topRandoms.add(
          JSON.parse(
            (await evaluate(db, request("", { source: topRandomSource }), persistent)).resultJson,
          ),
        );
      }
      expect(topRandoms.size).toBe(5);

      // Top-level Date.now() must not freeze across calls.
      let fakeNow = 1_700_000_000_000;
      const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => (fakeNow += 100));
      try {
        const topDateSource =
          "const t = Date.now(); globalThis.operations = { run() { return t; } };";
        const timestamps: number[] = [];
        for (let i = 0; i < 4; i++) {
          timestamps.push(
            JSON.parse(
              (await evaluate(db, request("", { source: topDateSource }), persistent)).resultJson,
            ),
          );
        }
        expect(new Set(timestamps).size).toBe(4);
      } finally {
        dateSpy.mockRestore();
      }

      // Deterministic top-level override of Math.random stays preserved across snapshot hits.
      const overriddenSource =
        "Math.random = () => 0.25; globalThis.operations = { run() { return Math.random(); } };";
      for (let i = 0; i < 4; i++) {
        expect(
          (await evaluate(db, request("", { source: overriddenSource }), persistent)).resultJson,
        ).toBe("0.25");
      }
    });
  });

  it("resists top-level prototype poisoning, GC stress, stack limit drops, and bootstrap errors on warm snapshots", async () => {
    await withDatabase(async (db) => {
      const persistent = { persistentConnection: true };
      const poisonedSource = `
        Array.prototype[Symbol.iterator] = () => { throw new Error('poisoned iterator'); };
        JSON.parse = () => { throw new Error('poisoned parse'); };
        JSON.stringify = () => { throw new Error('poisoned stringify'); };
        Object.freeze = () => { throw new Error('poisoned freeze'); };
        Object.keys = () => { throw new Error('poisoned keys'); };
        Object.hasOwn = () => false;
        globalThis.Error = () => ({ message: 'poisoned' });
        globalThis.operations = {
          run(ctx, input) {
            const garbage = [];
            for (let i = 0; i < 2000; i++) garbage.push({ i, text: 'x'.repeat(256) });
            delete globalThis.operations;
            return {
              ok: input.nested.value,
              caller: ctx.caller.kind,
              date: ctx.localDate('UTC'),
              rows: ctx.db.query('SELECT count(*) AS n FROM items'),
            };
          },
        };
      `;
      // An instance left by another source starts over once; every later call reuses this one.
      await evaluate(
        db,
        request("", { source: poisonedSource, inputJson: '{"nested":{"value":0}}' }),
        persistent,
      );
      const instantiate = vi.spyOn(WebAssembly, "instantiate");
      try {
        for (let i = 0; i < 4; i++) {
          const out = await evaluate(
            db,
            request("", {
              source: poisonedSource,
              inputJson: `{"nested":{"value":${i}}}`,
              nowMs: Date.UTC(2026, 10, 24, 12, 0),
            }),
            persistent,
          );
          expect(JSON.parse(out.resultJson)).toEqual({
            ok: i,
            caller: "owner",
            date: "2026-11-24",
            rows: [{ n: 0 }],
          });
        }
        // Warm snapshot still reports bootstrap invalid JSON cleanly.
        await expect(
          evaluate(db, request("", { source: poisonedSource, inputJson: "{" }), persistent),
        ).rejects.toThrow("App operation context could not be initialized.");
        // Zero Wasm re-instantiations across all 5 calls (hostRefs never tainted by GC or delete).
        expect(instantiate).not.toHaveBeenCalled();
      } finally {
        instantiate.mockRestore();
      }

      // Lowering stackBytes invalidates sourceSnap so top-level recursion still fails.
      const recursiveSource =
        "function dive(n) { return n <= 0 ? 1 : 1 + dive(n - 1); } const depth = dive(600); globalThis.operations = { run() { return depth; } };";
      for (let i = 0; i < 3; i++) {
        expect(
          (
            await evaluate(
              db,
              request("", {
                source: recursiveSource,
                limits: { ...DEFAULT_LIMITS, stackBytes: 512 * 1024 },
              }),
              persistent,
            )
          ).resultJson,
        ).toBe("601");
      }
      await expect(
        evaluate(
          db,
          request("", {
            source: recursiveSource,
            limits: { ...DEFAULT_LIMITS, stackBytes: 16 * 1024 },
          }),
          persistent,
        ),
      ).rejects.toThrow("App operation source failed.");
    });
  });

  it("keeps one-shot evaluations fresh and caps persistent workers to one Wasm instance across memory switches", async () => {
    await withDatabase(async (db) => {
      const instantiate = vi.spyOn(WebAssembly, "instantiate");
      try {
        // One-shot evaluations (persistentConnection: false) always instantiate a new Wasm instance.
        for (let i = 0; i < 3; i++) {
          expect((await evaluate(db, request("return 1;"))).resultJson).toBe("1");
        }
        expect(instantiate).toHaveBeenCalledTimes(3);

        instantiate.mockClear();
        const persistent = { persistentConnection: true };
        const defaultReq = request("return 2;", {
          limits: { ...DEFAULT_LIMITS, memoryBytes: 24 << 20 },
        });
        const bulkReq = request("return 3;", {
          limits: { ...DEFAULT_LIMITS, memoryBytes: 32 << 20 },
        });
        // Prime 24 MiB, switch to 32 MiB, switch back to 24 MiB: each switch evicts the prior instance.
        await evaluate(db, defaultReq, persistent);
        const beforeSwitch = instantiate.mock.calls.length;
        expect((await evaluate(db, bulkReq, persistent)).resultJson).toBe("3");
        expect(instantiate.mock.calls.length).toBe(beforeSwitch + 1);
        expect((await evaluate(db, bulkReq, persistent)).resultJson).toBe("3");
        expect(instantiate.mock.calls.length).toBe(beforeSwitch + 1);
        expect((await evaluate(db, defaultReq, persistent)).resultJson).toBe("2");
        expect(instantiate.mock.calls.length).toBe(beforeSwitch + 2);
      } finally {
        instantiate.mockRestore();
      }
    });
  });

  it("evicts and recreates a persistent instance after a WebAssembly trap", async () => {
    await withDatabase(async (db) => {
      const persistent = { persistentConnection: true };
      const trapSource = "globalThis.operations = { run() { return Date.now(); } };";
      // Warm into cached 24 MiB instance + sourceSnap.
      for (let i = 0; i < 3; i++) {
        expect(
          Number((await evaluate(db, request("", { source: trapSource }), persistent)).resultJson),
        ).toBeGreaterThan(0);
      }
      const instantiate = vi.spyOn(WebAssembly, "instantiate");
      const dateSpy = vi.spyOn(Date, "now").mockImplementationOnce(() => {
        throw new WebAssembly.RuntimeError("simulated wasm trap");
      });
      try {
        await expect(evaluate(db, request("", { source: trapSource }), persistent)).rejects.toThrow(
          "App operation failed.",
        );
      } finally {
        dateSpy.mockRestore();
      }
      try {
        expect(instantiate).not.toHaveBeenCalled();
        // Next persistent call must create a fresh Wasm instance rather than reusing the trapped one.
        expect(
          Number((await evaluate(db, request("", { source: trapSource }), persistent)).resultJson),
        ).toBeGreaterThan(0);
        expect(instantiate).toHaveBeenCalledTimes(1);
      } finally {
        instantiate.mockRestore();
      }
    });
  });

  it("matches one-shot, cold persistent, and warm persistent behavior across top-level allocations", async () => {
    await withDatabase(async (db) => {
      const persistent = { persistentConnection: true };
      const largeInputJson = JSON.stringify(Array.from({ length: 8000 }, () => ({ x: 0 })));
      const mem16 = { ...DEFAULT_LIMITS, memoryBytes: 16 << 20 };
      const tightInputJson = JSON.stringify(Array.from({ length: 41000 }, () => ({ x: 0 })));

      // Retained 18 MiB top-level buffer: all three modes hit the 24 MiB memory limit on the large input.
      const retained18 = `
        let available = true, held;
        try { held = new ArrayBuffer(18 << 20); } catch { available = false; }
        globalThis.operations = { run(_ctx, input) { return [available, input ? input.length : 0]; } };
      `;
      await expect(
        evaluate(db, request("", { source: retained18, inputJson: largeInputJson })),
      ).rejects.toThrow("App operation needed more than its 24 MiB memory limit, so it stopped.");
      await expect(
        evaluate(db, request("", { source: retained18, inputJson: largeInputJson }), persistent),
      ).rejects.toThrow("App operation needed more than its 24 MiB memory limit, so it stopped.");
      expect(
        (await evaluate(db, request("", { source: retained18, inputJson: "null" }), persistent))
          .resultJson,
      ).toBe("[true,0]");
      await expect(
        evaluate(db, request("", { source: retained18, inputJson: largeInputJson }), persistent),
      ).rejects.toThrow("App operation needed more than its 24 MiB memory limit, so it stopped.");

      // Released 18 MiB top-level buffer: all three modes succeed identically.
      const released18 = `
        let available = true;
        try { new ArrayBuffer(18 << 20); } catch { available = false; }
        globalThis.operations = { run(_ctx, input) { return [available, input ? input.length : 0]; } };
      `;
      expect(
        (await evaluate(db, request("", { source: released18, inputJson: largeInputJson })))
          .resultJson,
      ).toBe("[true,8000]");
      expect(
        (
          await evaluate(
            db,
            request("", { source: released18, inputJson: largeInputJson }),
            persistent,
          )
        ).resultJson,
      ).toBe("[true,8000]");
      expect(
        (await evaluate(db, request("", { source: released18, inputJson: "null" }), persistent))
          .resultJson,
      ).toBe("[true,0]");
      expect(
        (
          await evaluate(
            db,
            request("", { source: released18, inputJson: largeInputJson }),
            persistent,
          )
        ).resultJson,
      ).toBe("[true,8000]");

      // Released 1,800 KiB top-level buffer on 16 MiB (cached in sourceSnap): cold and warm match one-shot identically.
      const releasedMedium = `
        let available = true;
        try { new ArrayBuffer(1800 << 10); } catch { available = false; }
        globalThis.operations = { run(_ctx, input) { return [available, input ? input.length : 0]; } };
      `;
      expect(
        (
          await evaluate(
            db,
            request("", { source: releasedMedium, inputJson: tightInputJson, limits: mem16 }),
          )
        ).resultJson,
      ).toBe("[true,41000]");
      expect(
        (
          await evaluate(
            db,
            request("", { source: releasedMedium, inputJson: tightInputJson, limits: mem16 }),
            persistent,
          )
        ).resultJson,
      ).toBe("[true,41000]");
      expect(
        (
          await evaluate(
            db,
            request("", { source: releasedMedium, inputJson: "null", limits: mem16 }),
            persistent,
          )
        ).resultJson,
      ).toBe("[true,0]");
      expect(
        (
          await evaluate(
            db,
            request("", { source: releasedMedium, inputJson: tightInputJson, limits: mem16 }),
            persistent,
          )
        ).resultJson,
      ).toBe("[true,41000]");

      // Retained 1,800 KiB top-level buffer on 16 MiB: all three modes hit the memory limit on the tight input.
      const retainedMedium = `
        let available = true, held;
        try { held = new ArrayBuffer(1800 << 10); } catch { available = false; }
        globalThis.operations = { run(_ctx, input) { return [available, input ? input.length : 0]; } };
      `;
      await expect(
        evaluate(
          db,
          request("", { source: retainedMedium, inputJson: tightInputJson, limits: mem16 }),
        ),
      ).rejects.toThrow("App operation needed more than its 16 MiB memory limit, so it stopped.");
      expect(
        (
          await evaluate(
            db,
            request("", { source: retainedMedium, inputJson: "null", limits: mem16 }),
            persistent,
          )
        ).resultJson,
      ).toBe("[true,0]");
      await expect(
        evaluate(
          db,
          request("", { source: retainedMedium, inputJson: tightInputJson, limits: mem16 }),
          persistent,
        ),
      ).rejects.toThrow("App operation needed more than its 16 MiB memory limit, so it stopped.");
    });
  });

  it("evaluates deterministic source once on a cache miss and zero times on a cache hit", async () => {
    await withDatabase(async (db) => {
      const persistent = { persistentConnection: true };
      const heavySource = `
        let sum = 0;
        for (let i = 0; i < 400000; i++) sum = (sum + i) | 0;
        globalThis.operations = { run() { return sum; } };
      `;
      const nowSpy = vi.spyOn(performance, "now");
      try {
        nowSpy.mockClear();
        const oneShot = (await evaluate(db, request("", { source: heavySource }))).resultJson;
        const oneShotInterruptChecks = nowSpy.mock.calls.length;

        nowSpy.mockClear();
        const coldMiss = (await evaluate(db, request("", { source: heavySource }), persistent))
          .resultJson;
        const coldMissInterruptChecks = nowSpy.mock.calls.length;

        nowSpy.mockClear();
        const warmHit = (await evaluate(db, request("", { source: heavySource }), persistent))
          .resultJson;
        const warmHitInterruptChecks = nowSpy.mock.calls.length;

        expect(coldMiss).toBe(oneShot);
        expect(warmHit).toBe(oneShot);
        // QuickJS invokes the interrupt handler at fixed opcode intervals; a single source eval matches one-shot.
        expect(oneShotInterruptChecks).toBeGreaterThan(20);
        expect(Math.abs(coldMissInterruptChecks - oneShotInterruptChecks)).toBeLessThanOrEqual(5);
        expect(warmHitInterruptChecks).toBeLessThanOrEqual(5);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  it("keeps native Math.random throughput within the default time limit in persistent and one-shot modes", async () => {
    await withDatabase(async (db) => {
      const benchSource = `
        globalThis.operations = {
          run() {
            let count = 0;
            for (let i = 0; i < 3000000; i++) if (Math.random() < 0.5) count++;
            return count;
          },
        };
      `;
      const oneShot = Number((await evaluate(db, request("", { source: benchSource }))).resultJson);
      expect(oneShot).toBeGreaterThan(1_400_000);
      expect(oneShot).toBeLessThan(1_600_000);
      const firstPersistent = Number(
        (await evaluate(db, request("", { source: benchSource }), { persistentConnection: true }))
          .resultJson,
      );
      const secondPersistent = Number(
        (await evaluate(db, request("", { source: benchSource }), { persistentConnection: true }))
          .resultJson,
      );
      expect(firstPersistent).toBeGreaterThan(1_400_000);
      expect(firstPersistent).toBeLessThan(1_600_000);
      expect(secondPersistent).toBeGreaterThan(1_400_000);
      expect(secondPersistent).toBeLessThan(1_600_000);
    });
  });

  it("keeps the boot snapshot for a source that reads randomness or the clock at its top level", async () => {
    await withDatabase(async (db) => {
      const persistent = { persistentConnection: true };
      const other = "globalThis.operations = { run() { return globalThis.leaked ?? null; } };";
      for (const top of ["const r = Math.random();", "const t = Date.now();"]) {
        const source = `${top} globalThis.leaked = 'first'; globalThis.operations = { run() { return 1; } };`;
        expect((await evaluate(db, request("", { source }), persistent)).resultJson).toBe("1");
        const instantiate = vi.spyOn(WebAssembly, "instantiate");
        try {
          expect((await evaluate(db, request("", { source: other }), persistent)).resultJson).toBe(
            "null",
          );
          expect(instantiate).not.toHaveBeenCalled();
        } finally {
          instantiate.mockRestore();
        }
      }
    });
  });

  it("starts a new instance for another source or stack limit once a source's snapshot replaced the boot snapshot", async () => {
    await withDatabase(async (db) => {
      const persistent = { persistentConnection: true };
      const first = `globalThis.leaked = 'first'; Object.prototype.polluted = 'first';
        function dive(n) { return n <= 0 ? 1 : 1 + dive(n - 1); }
        const depth = dive(600); globalThis.operations = { run() { return depth; } };`;
      const second =
        "globalThis.operations = { run() { return [globalThis.leaked ?? null, ({}).polluted ?? null]; } };";
      const deep = (source: string) =>
        request("", { source, limits: { ...DEFAULT_LIMITS, stackBytes: 512 * 1024 } });
      expect((await evaluate(db, deep(first), persistent)).resultJson).toBe("601");
      const instantiate = vi.spyOn(WebAssembly, "instantiate");
      try {
        expect((await evaluate(db, deep(first), persistent)).resultJson).toBe("601");
        expect(instantiate).not.toHaveBeenCalled();
        expect((await evaluate(db, request("", { source: second }), persistent)).resultJson).toBe(
          "[null,null]",
        );
        expect(instantiate).toHaveBeenCalledTimes(1);
        expect((await evaluate(db, deep(first), persistent)).resultJson).toBe("601");
        expect(instantiate).toHaveBeenCalledTimes(2);
        // The same source with a smaller stack runs its top level again, which no longer fits.
        const shallow = request("", {
          source: first,
          limits: { ...DEFAULT_LIMITS, stackBytes: 16 * 1024 },
        });
        await expect(evaluate(db, shallow, persistent)).rejects.toThrow(
          "App operation source failed.",
        );
        expect(instantiate).toHaveBeenCalledTimes(3);
        // The failed source left the boot snapshot in place.
        expect((await evaluate(db, request("", { source: second }), persistent)).resultJson).toBe(
          "[null,null]",
        );
        expect(instantiate).toHaveBeenCalledTimes(3);
      } finally {
        instantiate.mockRestore();
      }
    });
  });

  // A worker restores its idle instance after each reply, so the next operation can skip that work.
  describe.each([
    { start: "its source's snapshot", top: "" },
    { start: "the boot snapshot", top: "const seed = Math.random();" },
  ])("after an idle restore to $start", ({ top }) => {
    const persistent = { persistentConnection: true };
    const leave =
      "calls++; globalThis.leaked = ctx.secret; Object.prototype.polluted = ctx.secret;";
    const source = `${top}
      let calls = 0;
      globalThis.operations = {
        plant(ctx) { ${leave} ${plant} },
        refuse(ctx) { ${leave} ${plant.replace("return copies.length;", "ctx.refuse('full', 'No room.');")} },
        fill(ctx) { ${leave} ${plant.replace("return copies.length;", "const held = []; for (;;) held.push(new Uint8Array(1 << 20));")} },
        spin(ctx) { ${leave} ${plant.replace("return copies.length;", "for (;;) {}")} },
        trap(ctx) { ${leave} ${plant.replace("return copies.length;", "return Date.now();")} },
        probe(ctx) {
          calls++;
          return {
            calls,
            leaked: globalThis.leaked ?? null,
            polluted: ({}).polluted ?? null,
            found: [${probes.map((p) => `${find}(${p})`).join(",")}].some(Boolean),
            random: Math.random(),
          };
        },
      };
    `;
    const operation = (name: string, extra: Partial<GuestRequest> = {}) =>
      request("", { source, operation: name, secret: `secret-${name}`, ...extra });
    const probe = async (db: DatabaseSync) => {
      const out = await evaluate(
        db,
        operation("probe", { tables: ["dohc_receipts"], readOnly: true }),
        persistent,
      );
      const parsed = JSON.parse(out.resultJson) as { random: number };
      expect(parsed).toMatchObject({ calls: 1, leaked: null, polluted: null, found: false });
      return parsed.random;
    };
    const plantRow = (db: DatabaseSync) =>
      db.prepare("INSERT INTO items VALUES(1, ?)").run(marker.repeat(40));

    it.each([
      { name: "plant", outcome: { resultJson: "4000" } },
      { name: "refuse", outcome: { refusal: { code: "full", message: "No room." } } },
      { name: "fill", outcome: { message: expect.stringMatching(/24 MiB memory limit/) } },
      { name: "spin", outcome: { message: expect.stringMatching(/time limit/) } },
    ])("keeps what a $name operation left out of the next one", async ({ name, outcome }) => {
      await withDatabase(async (db) => {
        plantRow(db);
        await probe(db);
        restoreIdleQuickJS();
        const instantiate = vi.spyOn(WebAssembly, "instantiate");
        try {
          const run = evaluate(
            db,
            operation(name, { limits: { ...DEFAULT_LIMITS, evaluationMs: 500 } }),
            persistent,
          );
          if ("resultJson" in outcome) await expect(run).resolves.toMatchObject(outcome);
          else await expect(run).rejects.toMatchObject(outcome);
          restoreIdleQuickJS();
          await probe(db);
          // Without an idle restore in between, the next operation still starts clean.
          await evaluate(db, operation("plant"), persistent);
          await probe(db);
          expect(instantiate).not.toHaveBeenCalled();
        } finally {
          instantiate.mockRestore();
        }
      });
    });

    it("drops an instance that trapped instead of restoring it", async () => {
      await withDatabase(async (db) => {
        plantRow(db);
        await probe(db);
        restoreIdleQuickJS();
        const dateSpy = vi.spyOn(Date, "now").mockImplementationOnce(() => {
          throw new WebAssembly.RuntimeError("simulated wasm trap");
        });
        try {
          await expect(evaluate(db, operation("trap"), persistent)).rejects.toThrow(
            "App operation failed.",
          );
        } finally {
          dateSpy.mockRestore();
        }
        const instantiate = vi.spyOn(WebAssembly, "instantiate");
        try {
          restoreIdleQuickJS();
          await probe(db);
          expect(instantiate).toHaveBeenCalledTimes(1);
        } finally {
          instantiate.mockRestore();
        }
      });
    });

    it("gives every operation after an idle restore its own Math.random sequence", async () => {
      await withDatabase(async (db) => {
        plantRow(db);
        const seen = new Set<number>();
        for (let i = 0; i < 6; i++) {
          restoreIdleQuickJS();
          seen.add(await probe(db));
        }
        expect(seen.size).toBe(6);
      });
    });
  });
});
