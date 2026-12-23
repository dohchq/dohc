import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { evaluate, restoreIdleQuickJS } from "./guest.ts";
import type { GuestRequest } from "./guest.ts";
import { AppBackendRuntimeError, DEFAULT_LIMITS } from "./protocol.ts";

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

describe("ctx.sha256", () => {
  const hex = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const bytes = (...parts: (string | number[])[]) =>
    Buffer.concat(
      parts.map((part) => (typeof part === "string" ? Buffer.from(part) : Buffer.from(part))),
    );

  it("hashes the exact text, with a lone surrogate as its own bytes", async () => {
    await withDatabase(async (db) => {
      const cases: [string, string][] = [
        ["", hex("")],
        ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
        ["a\0b", hex("a\0b")],
        ['Café 收据 🧾\n"\\', hex('Café 收据 🧾\n"\\')],
        ["é\ud800🧾\udfffz", hex(bytes("é", [0xed, 0xa0, 0x80], "🧾", [0xed, 0xbf, 0xbf], "z"))],
        ["\ud83e", hex(bytes([0xed, 0xa0, 0xbe]))],
        ["x".repeat(DEFAULT_LIMITS.queryBytes), hex("x".repeat(DEFAULT_LIMITS.queryBytes))],
      ];
      for (const [text, expected] of cases) {
        // The text is built in the guest, because the input's own copy has other limits.
        const long = text.length > 1000;
        const source = long ? `"x".repeat(${text.length})` : JSON.stringify(text);
        const { resultJson } = await evaluate(db, request(`return ctx.sha256(${source});`));
        expect(JSON.parse(resultJson), source).toBe(expected);
      }
    });
  });

  it("refuses other values and larger text, and stops a loop of large hashes on time", async () => {
    await withDatabase(async (db) => {
      for (const value of ["undefined", "null", "7", "['a']", "new String('a')"])
        await expect(
          evaluate(db, request(`return ctx.sha256(${value});`)),
          value,
        ).rejects.toMatchObject({ code: "operation_refused", refusal: { code: "invalid_input" } });
      const limit = DEFAULT_LIMITS.queryBytes;
      await expect(
        evaluate(db, request(`return ctx.sha256("é".repeat(${limit / 2 + 1}));`)),
      ).rejects.toThrow("ctx.sha256 text");
      const started = performance.now();
      await expect(
        evaluate(
          db,
          request(`const text = "x".repeat(${limit}); for (;;) ctx.sha256(text);`, {
            limits: { ...DEFAULT_LIMITS, evaluationMs: 100 },
          }),
        ),
      ).rejects.toThrow("App operation took longer than its 0.1-second time limit, so it stopped.");
      expect(performance.now() - started).toBeLessThan(1000);
    });
  });

  it("stops copying large texts once time is up, even when the operation catches the error", async () => {
    await withDatabase(async (db) => {
      const started = performance.now();
      await evaluate(
        db,
        request(
          `const text = "\\ud800".repeat(800000); for (let i = 0; i < 100; i++) try { ctx.sha256(text); } catch {} return 1;`,
          { limits: { ...DEFAULT_LIMITS, evaluationMs: 50 } },
        ),
      ).catch(() => undefined);
      // Copying the text 100 times takes many seconds.
      expect(performance.now() - started).toBeLessThan(2000);
    });
  });
});

describe("reusable guest evaluator", () => {
  it("keeps distinct comparisons when the same page SQL is reused with unequal values", async () => {
    await withDatabase(async (db) => {
      db.exec(`
        ALTER TABLE items ADD COLUMN _record_version INTEGER DEFAULT 1;
        INSERT INTO items(id,value) VALUES (1,'a'),(2,'a'),(3,'b'),(4,'c');
      `);
      const operation = request(`
        const sql = 'SELECT "id","_record_version","value" FROM "items" WHERE ' +
          '("value">? OR ("value" = ? AND "id">?)) ORDER BY "value" asc NULLS FIRST,"id" asc LIMIT ?';
        return ['b','a','b'].map(value => ctx.db.query(sql, ['b',value,1,5]).map(row => row.id));
      `);
      const result = await evaluate(db, operation);
      expect(JSON.parse(result.resultJson)).toEqual([
        [3, 4],
        [2, 4],
        [3, 4],
      ]);
    });
  });

  it("binds repeated statements afresh and keeps query and execute permissions separate", async () => {
    await withDatabase(async (db) => {
      const operation = request(`
        const insert = "INSERT INTO items VALUES(?,?)";
        ctx.db.execute(insert, [1, "a"]);
        ctx.db.execute(insert, [2, "b"]);
        try { ctx.db.query(insert, [3, "c"]); } catch {}
        const read = "SELECT value, ? AS label FROM items WHERE id=? OR id=1 ORDER BY id";
        return [ctx.db.query(read, ["first", 2]), ctx.db.query(read, []),
          ctx.db.query("SELECT count(*) AS n FROM items")];
      `);
      const result = await evaluate(db, operation, { persistentConnection: true });
      expect(JSON.parse(result.resultJson)).toEqual([
        [
          { value: "a", label: "first" },
          { value: "b", label: "first" },
        ],
        [{ value: "a", label: null }],
        [{ n: 2 }],
      ]);
      expect(result.metrics).toEqual({ statementCount: 6, rowsRead: 4 });
      await expect(
        evaluate(db, { ...operation, readOnly: true }, { persistentConnection: true }),
      ).rejects.toMatchObject({ refusal: { code: "sql_not_allowed" } });
    });
  });

  it("names the time limit when the guest interrupts", async () => {
    for (const { body, source } of [
      { body: "while (true) {}", source: undefined },
      { body: "return null;", source: "while (true) {}" },
      { body: "return { toJSON() { while (true) {} } };", source: undefined },
    ]) {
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
    }
  });

  it("refuses ctx.search where no host keeps a search index", async () => {
    await withDatabase(async (db) => {
      await expect(
        evaluate(db, request("return ctx.search.fts('items', 'x');", { readOnly: true })),
      ).rejects.toMatchObject({
        refusal: { code: "search_unavailable", message: "ctx.search is unavailable here." },
      });
    });
  });

  it("gives an operation back the time a failed search index build took", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      await withDatabase(async (db) => {
        const operation = request(
          "try { return ctx.search.fts('items', 'x'); } catch (error) { return [error.message, ctx.db.query('SELECT count(*) AS n FROM items')[0].n]; }",
          { readOnly: true, limits: { ...DEFAULT_LIMITS, evaluationMs: 100 } },
        );
        const result = await evaluate(db, operation, {
          search: (_request, _tables, paused) => {
            now += 1000;
            paused(1000);
            throw new AppBackendRuntimeError({ code: "search_unavailable", message: "No index." });
          },
        });
        expect(JSON.parse(result.resultJson)).toEqual(["No index.", 0]);
      });
    } finally {
      clock.mockRestore();
    }
  });

  const failure = (db: DatabaseSync, operation: GuestRequest) =>
    evaluate(db, operation).then(
      () => expect.unreachable("The operation succeeded."),
      (error: Error & { diagnostic?: string }) => error,
    );

  // Each trap writes a row, so a trap that ran anywhere, in or out of the guest's budget, leaves one.
  const trap = `const trap = () => { ctx.db.execute("INSERT INTO items VALUES(9, 'trap')"); throw new Error('trap'); };`;
  it("runs no getter or trap while reading what was thrown", async () => {
    for (const row of [
      {
        body: "const e = new Error('m'); Object.defineProperty(e, 'message', { get: trap }); throw e;",
      },
      {
        body: "const e = new Error('m'); Object.defineProperty(e, 'name', { get: trap }); throw e;",
      },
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
    ]) {
      await withDatabase(async (db) => {
        const error = await failure(db, request(`${trap} ${row.body}`));
        expect(error.message).toBe("App operation failed.");
        expect(error.diagnostic).toBe(row.diagnostic);
        expect(db.prepare("SELECT count(*) AS n FROM items").get()).toEqual({ n: 0 });
      });
    }
  });

  it("hides retained counters through every authorizer reset", async () => {
    for (const counter of ["changes", "total_changes", "last_insert_rowid"]) {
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

  it("refuses a SQL parameter that is not text, a finite number or null as invalid input", async () => {
    for (const [_, value, index] of [
      ["an object", "{ nested: true }", 2],
      ["a boolean", "true", 2],
      ["NaN", "NaN", 2],
      ["a BigInt", "1n", 2],
      ["an object whose toJSON throws", "{ toJSON() { throw new Error('mine'); } }", 2],
    ] as const) {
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
    }
  });

  it("names what SQL the operation can't use", async () => {
    for (const [_, call, readOnly, message] of [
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
    ] as const) {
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
    }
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
      // Counts the guest's deadline checks, not time. The clock stands still, so a busy machine cannot reach the deadline.
      const nowSpy = vi.spyOn(performance, "now").mockReturnValue(0);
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
      // The guest's own deadline is wall-clock time, which a busy machine stretches whatever the code does.
      // This thread's CPU time is the guest's own work, so a busy machine cannot push a healthy run past the limit.
      // Measured: native calls use 0.2-0.5 s of CPU time after the warm-up, even on one busy core, and a
      // Math.random that calls the host uses 6-10 s.
      const limitMs = DEFAULT_LIMITS.evaluationMs;
      const bench = request("", {
        source: benchSource,
        limits: { ...DEFAULT_LIMITS, evaluationMs: 60_000 },
      });
      // Untimed: the first run in a process also pays for compiling QuickJS's Wasm.
      await evaluate(db, bench);
      for (const [mode, options] of [
        ["one-shot", {}],
        ["first persistent", { persistentConnection: true }],
        ["second persistent", { persistentConnection: true }],
      ] as const) {
        const start = process.threadCpuUsage();
        const count = Number((await evaluate(db, bench, options)).resultJson);
        const used = process.threadCpuUsage(start);
        const cpuMs = Math.round((used.user + used.system) / 1000);
        expect(count).toBeGreaterThan(1_400_000);
        expect(count).toBeLessThan(1_600_000);
        expect(
          cpuMs,
          `${mode}: 3,000,000 Math.random() calls used ${cpuMs} ms of CPU time; the limit is ${limitMs} ms`,
        ).toBeLessThan(limitMs);
      }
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

    it("keeps what a planting, refused, full or spinning operation left out of the next one", async () => {
      for (const { name, outcome } of [
        { name: "plant", outcome: { resultJson: "4000" } },
        { name: "refuse", outcome: { refusal: { code: "full", message: "No room." } } },
        { name: "fill", outcome: { message: expect.stringMatching(/24 MiB memory limit/) } },
        { name: "spin", outcome: { message: expect.stringMatching(/time limit/) } },
      ]) {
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
      }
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

    it("grows linear memory on demand up to memoryBytes, preserves Math.random reseeding, and isolates memory after growth and deep recursion", async () => {
      await withDatabase(async (db) => {
        const deepAndLargeSource = `
          function dive(n) { return n <= 0 ? 1 : 1 + dive(n - 1); }
          const depth = dive(500);
          globalThis.operations = {
            grow(ctx, input) {
              const held = [];
              for (let i = 0; i < input.megs; i++) {
                const buf = new Uint8Array(1 << 20);
                buf.fill(0x5a);
                held.push(buf);
              }
              return { depth, count: held.length, rand: Math.random() };
            },
            probe() {
              const buf = new Uint8Array(12 << 20);
              let found = false;
              for (let i = 0; i < buf.length; i += 4096) {
                if (buf[i] === 0x5a) { found = true; break; }
              }
              return { depth, found, rand: Math.random() };
            },
          };
        `;
        // Starts at 16 MiB initial, grows smoothly past 16 MiB up to 24 MiB ceiling (18 MiB allocation).
        const grown = JSON.parse(
          (
            await evaluate(
              db,
              request("", {
                source: deepAndLargeSource,
                operation: "grow",
                inputJson: '{"megs":17}',
                limits: { ...DEFAULT_LIMITS, stackBytes: 512 * 1024 },
              }),
              persistent,
            )
          ).resultJson,
        ) as { depth: number; count: number; rand: number };
        expect(grown.depth).toBe(501);
        expect(grown.count).toBe(17);

        restoreIdleQuickJS();
        const seen = new Set<number>([grown.rand]);
        for (let i = 0; i < 4; i++) {
          const probed = JSON.parse(
            (
              await evaluate(
                db,
                request("", {
                  source: deepAndLargeSource,
                  operation: "probe",
                  limits: { ...DEFAULT_LIMITS, stackBytes: 512 * 1024 },
                }),
                persistent,
              )
            ).resultJson,
          ) as { depth: number; found: boolean; rand: number };
          expect(probed.depth).toBe(501);
          expect(probed.found).toBe(false);
          seen.add(probed.rand);
          restoreIdleQuickJS();
        }
        // Math.random() still reseeded across restores after Wasm memory growth.
        expect(seen.size).toBe(5);
      });
    });
  });
});
