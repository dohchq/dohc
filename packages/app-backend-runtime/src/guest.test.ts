import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { evaluate, restoreIdleQuickJS } from "./guest.ts";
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

it("reports the exception that escaped after a handled limit", async () => {
  await withDatabase(async (db) => {
    const limits = { ...DEFAULT_LIMITS, statements: 1 };
    const body =
      'ctx.db.query("SELECT 1");try { ctx.db.query("SELECT 2"); } catch {} throw new Error("later");';
    await expect(evaluate(db, request(body, { limits }))).rejects.toThrow("App operation failed.");
  });
});

describe("ctx.localDate", () => {
  it("uses each request's clock across local midnight, leap day and a time zone transition", async () => {
    await withDatabase(async (db) => {
      const operation = request(
        'return [ctx.localDate(input), ctx.localDate("UTC"), ctx.localDate(input)];',
      );
      for (const [zone, instant, local, utc] of [
        ["America/New_York", "2024-03-01T04:59:59.999Z", "2024-02-29", "2024-03-01"],
        ["America/New_York", "2024-03-01T05:00:00.000Z", "2024-03-01", "2024-03-01"],
        ["America/New_York", "2024-03-11T04:00:00.000Z", "2024-03-11", "2024-03-11"],
        // Samoa skipped December 30 when it moved across the date line.
        ["Pacific/Apia", "2011-12-30T09:59:59.999Z", "2011-12-29", "2011-12-30"],
        ["Pacific/Apia", "2011-12-30T10:00:00.000Z", "2011-12-31", "2011-12-30"],
      ]) {
        restoreIdleQuickJS();
        const result = await evaluate(
          db,
          { ...operation, nowMs: Date.parse(instant), inputJson: JSON.stringify(zone) },
          { persistentConnection: true },
        );
        expect(JSON.parse(result.resultJson)).toEqual([local, utc, local]);
        expect(result.metrics).toEqual({ statementCount: 0, rowsRead: 0 });
      }
    });
  });

  it("reuses the first 32 zones and still formats later zones", async () => {
    await withDatabase(async (db) => {
      const zones = Intl.supportedValuesOf("timeZone").slice(0, 33);
      const format = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
      try {
        const operation = request("return input.map(ctx.localDate);", {
          inputJson: JSON.stringify([...zones, ...zones]),
        });
        const dates = JSON.parse((await evaluate(db, operation)).resultJson);
        expect(dates.slice(33)).toEqual(dates.slice(0, 33));
        expect(format).toHaveBeenCalledTimes(34);
      } finally {
        format.mockRestore();
      }
    });
  });

  it("preserves invalid input refusals after a valid read and a cache hit", async () => {
    await withDatabase(async (db) => {
      const body = 'ctx.localDate("UTC"); ctx.localDate("UTC"); return ctx.localDate(input);';
      for (const zone of ["+08:00", "Unknown/Zone", "x".repeat(65), null]) {
        await expect(
          evaluate(db, request(body, { inputJson: JSON.stringify(zone) })),
        ).rejects.toMatchObject({
          refusal: {
            code: "invalid_input",
            message: `${JSON.stringify(zone?.slice(0, 64) ?? "")} isn't a time zone name, such as "Asia/Singapore".`,
          },
        });
      }
    });
  });
});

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
});

describe("reusable guest evaluator", () => {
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
  });
});
