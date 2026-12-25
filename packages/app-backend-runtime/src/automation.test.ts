import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AUTOMATION_LIMITS, createAutomationEvaluator } from "./automation.ts";
import type { AutomationFormula, AutomationScope } from "./automation.ts";

const threads = vi.hoisted(() => ({ started: 0 }));
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  class CountedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      threads.started++;
    }
  }
  return { ...actual, Worker: CountedWorker };
});

const scope: AutomationScope = {
  record: {
    Name: "Ana Lopez",
    Status: "Done",
    Tags: ["trip", "urgent"],
    Price: 12.5,
    Quantity: 3,
    Due: "2026-09-30",
  },
  previous: { Status: "Doing" },
  trigger: { kind: "field-changed", field: "Status" },
  bindings: {
    total: 37.5,
    tasks: [
      { id: "record-7", Name: "Book hotel" },
      { id: "record-8", Name: "Pack" },
    ],
  },
  person: { id: "person-1", name: "Ana" },
  now: "2026-09-24T09:30:00.000+08:00",
};
const expression = (source: string): AutomationFormula => ({ kind: "expression", source });

async function standInWorker(handler: string) {
  const directory = await mkdtemp(join(tmpdir(), "dohc-automation-worker-"));
  const entryPath = join(directory, "worker.mjs");
  await writeFile(
    entryPath,
    `import { parentPort } from "node:worker_threads";
    const reply = message => parentPort.postMessage(message);
    parentPort.on("message", (request) => { if (request.kind === "end") return; const { items } = request; ${handler} });
    reply({ kind: "ready" });`,
  );
  return {
    entryPath,
    [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true }),
  };
}
const evaluator = createAutomationEvaluator();
afterAll(() => evaluator.close());

async function value(source: string, input: AutomationScope = scope) {
  const [result] = await evaluator.evaluate(input, [expression(source)]);
  return result;
}
async function values(sources: string[]) {
  return (await evaluator.evaluate(scope, sources.map(expression))).map((result) =>
    result.ok ? result.value : result.error,
  );
}

describe("formula helpers", () => {
  it("retains selected errors and skips dependencies of a failed predicate", async () => {
    const results = await evaluator.evaluate(scope, [
      expression("true"),
      { ...expression("record.Missing.name"), when: [{ index: 0, truthy: true }] },
      { ...expression("42"), when: [{ index: 1, truthy: false }] },
      expression("7"),
    ]);
    expect(results).toEqual([
      { ok: true, value: true },
      { ok: false, error: expect.objectContaining({ code: "runtime" }) },
      { ok: true, value: null },
      { ok: true, value: 7 },
    ]);
  });

  it("adds calendar and clock units to dates", async () => {
    expect(
      await values([
        'dateAdd(today(), 3, "days")',
        'dateAdd("2026-01-31", 1, "month")',
        'dateAdd("2024-01-31", 1, "months")',
        'dateAdd("2026-09-24", 2, "weeks")',
        'dateAdd("2026-09-24", -1, "years")',
        'dateAdd("2026-11-30", 1, "quarter")',
        'dateAdd("2026-09-24", 90, "minutes")',
        'dateAdd(now(), 2, "hours")',
        'dateAdd("2026-09-24T23:00:00Z", 2, "hours")',
        'dateAdd("2026-09-24T10:00", 1, "day")',
      ]),
    ).toEqual([
      "2026-09-27",
      "2026-02-28",
      "2024-02-29",
      "2026-10-08",
      "2025-09-24",
      "2027-02-28",
      "2026-09-24T01:30:00.000+08:00",
      "2026-09-24T11:30:00.000+08:00",
      "2026-09-25T01:00:00.000Z",
      "2026-09-25T10:00:00.000+08:00",
    ]);
  });
});

describe("formulas", () => {
  it("read the record, previous values, trigger, person, message, and bound step results", async () => {
    expect(
      await values([
        'record.Status == "Done" && previous.Status != "Done"',
        "trigger.kind",
        "trigger.field",
        "person.name",
        "record.Missing",
        "total",
        "tasks.length",
        "tasks[1].Name",
        "message",
      ]),
    ).toEqual([true, "field-changed", "Status", "Ana", null, 37.5, 2, "Pack", null]);
    const added = {
      record: { Name: "Ana" },
      trigger: { kind: "record-added" },
      person: null,
      now: scope.now,
    };
    expect(
      await evaluator.evaluate(added, [
        expression("previous.Name"),
        expression("person"),
        expression("typeof total"),
      ]),
    ).toEqual([
      { ok: true, value: null },
      { ok: true, value: null },
      { ok: true, value: "undefined" },
    ]);
    const posted = {
      trigger: { kind: "group-message", group: "Trip" },
      message: { text: "/task Buy tickets" },
      person: null,
      now: scope.now,
    };
    expect(
      await evaluator.evaluate(posted, [expression("message.text"), expression("record")]),
    ).toEqual([
      { ok: true, value: "/task Buy tickets" },
      { ok: true, value: null },
    ]);
  });

  it("stops a formula that reads a record key it may not, however it reaches the record", async () => {
    const idOnly: AutomationScope = {
      record: { id: "inv-1" },
      trigger: { kind: "button", record: { id: "inv-1" } },
      person: null,
      now: scope.now,
      recordKeys: ["id"],
    };
    const refused = {
      code: "runtime",
      message: "TypeError: The formula can read only this record's id, not Status.",
    };
    expect(
      await evaluator.evaluate(
        idOnly,
        [
          "record.id",
          'record["id"]',
          "trigger.record.id",
          "String(record)",
          "Object.keys(record)",
          '"id" in record',
          'Object.hasOwn(record, "id")',
          "record.Status",
          "(record).Status",
          "((r) => r.Status)(record)",
          "(({ Status }) => Status)(record)",
          'trigger["record"].Status',
          'record?.["Status"]',
          '"Status" in record',
          'Object.getOwnPropertyDescriptor(record, "Status")',
          'Object.hasOwn(record, "Status")',
          'Reflect.has(trigger.record, "Status")',
        ].map(expression),
      ),
    ).toEqual([
      { ok: true, value: "inv-1" },
      { ok: true, value: "inv-1" },
      { ok: true, value: "inv-1" },
      { ok: true, value: "[object Object]" },
      { ok: true, value: ["id"] },
      { ok: true, value: true },
      { ok: true, value: true },
      ...Array.from({ length: 10 }, () => ({ ok: false, error: refused })),
    ]);
    expect(
      await evaluator.evaluate({ ...idOnly, recordKeys: undefined }, [expression("record.Status")]),
    ).toEqual([{ ok: true, value: null }]);
  });

  it("fill message text with values", async () => {
    // The file contract splits "Hi {record.Name}!" into these parts.
    const text = (...parts: Array<string | { expression: string }>): AutomationFormula => ({
      kind: "text",
      parts: parts.map((part) =>
        typeof part === "string"
          ? { kind: "text", text: part }
          : { kind: "expression", expression: part.expression },
      ),
    });
    expect(
      await evaluator.evaluate(scope, [
        text("Hi ", { expression: "record.Name" }, "!"),
        text("Tags: ", { expression: "record.Tags" }),
        text({ expression: "tasks[0]" }),
        text("[", { expression: "record.Missing" }, "]"),
        text("Due ", { expression: 'formatDate(record.Due, "MMM D")' }),
        text("{", { expression: "}" }),
      ]),
    ).toEqual([
      { ok: true, value: "Hi Ana Lopez!" },
      { ok: true, value: "Tags: trip, urgent" },
      { ok: true, value: '{"id":"record-7","Name":"Book hotel"}' },
      { ok: true, value: "[]" },
      { ok: true, value: "Due Sep 30" },
      { ok: false, error: expect.objectContaining({ code: "syntax" }) },
    ]);
  });
});

describe("code steps", () => {
  it("return field values, record changes, and output for the executor", async () => {
    const result = await evaluator.runCode(
      scope,
      `
      const due = ctx.dateAdd(ctx.today(), 1, "week");
      return {
        set: { "Finished on": ctx.today(), Due: due },
        records: [
          { action: "add", collection: "Trip/Tasks", fields: { Name: "Book hotel for " + ctx.person.name } },
          { action: "change", collection: "Trip/Tasks", id: "record-7", fields: { Status: "Open" } },
        ],
        output: { total: ctx.sum(ctx.record.Price, ctx.total), tags: ctx.record.Tags },
      };`,
    );
    expect(result).toEqual({
      ok: true,
      value: {
        set: { "Finished on": "2026-09-24", Due: "2026-10-01" },
        records: [
          { action: "add", collection: "Trip/Tasks", fields: { Name: "Book hotel for Ana" } },
          {
            action: "change",
            collection: "Trip/Tasks",
            id: "record-7",
            fields: { Status: "Open" },
          },
        ],
        output: { total: 50, tags: ["trip", "urgent"] },
      },
    });
    expect(
      await evaluator.runCode(
        scope,
        "if (ctx.record.Status !== 'Done') return { set: { Status: 'Done' } };",
      ),
    ).toEqual({ ok: true, value: {} });
  });

  it("reject a result the executor cannot use", async () => {
    const invalid = async (source: string) => {
      const result = await evaluator.runCode(scope, source);
      return result.ok ? result.value : result.error;
    };
    expect(await invalid("return { sets: {} }")).toEqual({
      code: "invalid_result",
      message: expect.stringContaining('"sets"'),
    });
    expect(
      await invalid('return { records: [{ action: "change", collection: "Tasks", fields: {} }] }'),
    ).toEqual({ code: "invalid_result", message: expect.stringContaining("records.0.id") });
    expect(
      await invalid(
        'return { records: [{ action: "remove", collection: "Tasks", id: "a", fields: {} }] }',
      ),
    ).toEqual({ code: "invalid_result", message: expect.stringContaining("records.0.action") });
    expect(
      await invalid(
        'return { records: [{ action: "add", collection: "Tasks", table: "", fields: {} }] }',
      ),
    ).toEqual({ code: "invalid_result", message: expect.stringContaining("records.0.table") });
    expect(await invalid('return { set: { "": 1 } }')).toEqual({
      code: "invalid_result",
      message: expect.stringContaining("set"),
    });
    expect(await invalid("return 5")).toEqual({
      code: "invalid_result",
      message: expect.stringContaining("expected object"),
    });
    expect(await invalid("return (async () => ({}))()")).toEqual({
      code: "invalid_result",
      message: "The code must finish without waiting. Remove async and await.",
    });
  });
});

describe("limits", () => {
  it("refuse source, scope, and results over their sizes", async () => {
    const tooLong = "1+".repeat(AUTOMATION_LIMITS.sourceBytes / 2) + "1";
    expect(await value(tooLong)).toEqual({
      ok: false,
      error: { code: "too_large", message: "The formula is longer than 64 KiB." },
    });
    expect(
      await evaluator.runCode(scope, `return {}; // ${"x".repeat(AUTOMATION_LIMITS.sourceBytes)}`),
    ).toEqual({
      ok: false,
      error: { code: "too_large", message: "The code is longer than 64 KiB." },
    });
    const large = { ...scope, record: { Notes: "x".repeat(AUTOMATION_LIMITS.scopeBytes) } };
    expect(await evaluator.evaluate(large, [expression("1"), expression("2")])).toEqual(
      Array.from({ length: 2 }, () => ({
        ok: false,
        error: {
          code: "too_large",
          message: "The record and step results are larger than 256 KiB.",
        },
      })),
    );
    expect(await value(`"x".repeat(${AUTOMATION_LIMITS.resultBytes})`)).toEqual({
      ok: false,
      error: { code: "too_large", message: "The formula produced more than 64 KiB." },
    });
    expect(await value(`"x".repeat(${AUTOMATION_LIMITS.resultBytes - 100})`)).toEqual({
      ok: true,
      value: "x".repeat(AUTOMATION_LIMITS.resultBytes - 100),
    });
  });

  // This stand-in worker never answers "hang", as a worker stuck in native work would not.
  const hanging = `for (const item of items) {
    if (item.source === "hang") return;
    reply({ kind: "result", result: { ok: true, value: item.source }, prepareMs: 0, runMs: 1 });
  }`;
  const stuck = {
    ok: false,
    error: {
      code: "timeout",
      message:
        "The formula ran longer than 100 ms, so it stopped. Check it for a loop that never ends.",
    },
  };

  it("replace a worker that stops answering and finish the run on a new one", async () => {
    await using worker = await standInWorker(hanging);
    const standIn = createAutomationEvaluator({ entryPath: worker.entryPath });
    const started = threads.started;
    try {
      expect(await standIn.evaluate(scope, ["hang", "a", "b"].map(expression))).toEqual([
        stuck,
        { ok: true, value: "a" },
        { ok: true, value: "b" },
      ]);
      expect(threads.started).toBe(started + 2);
    } finally {
      await standIn.close();
    }
  }, 60_000);
});

describe("memory between runs", () => {
  const marker = "dohc-marker-4111111111111111";
  const planted: AutomationScope = {
    ...scope,
    record: { Notes: marker.repeat(40) },
    bindings: { card: marker },
  };
  const plant = `const copies = []; for (let i = 0; i < 4000; i++) copies.push(ctx.record.Notes + i);
    const bytes = new Uint8Array(4 << 20); for (let i = 0; i < ${marker.length}; i++) bytes[i] = ctx.card.charCodeAt(i);
    for (let filled = ${marker.length}; filled < bytes.length; filled *= 2) bytes.copyWithin(filled, 0, filled);
    return { output: copies.length };`;
  const find = `(bytes => { const m = ${JSON.stringify(marker)}, first = m.charCodeAt(0);
    for (let i = bytes.indexOf(first); i >= 0; i = bytes.indexOf(first, i + 1)) {
      let j = 1; while (j < m.length && bytes[i + j] === m.charCodeAt(j)) j++;
      if (j === m.length) return true;
    }
    return false; })`;
  const size = 8 << 20;
  const probes = [
    `new Uint8Array(new ArrayBuffer(${size}))`,
    `(() => { const b = new ArrayBuffer(16, { maxByteLength: ${size} }); b.resize(${size}); return new Uint8Array(b); })()`,
    `new Uint8Array(new ArrayBuffer(16).transfer(${size}))`,
  ];

  it("gives no formula or code step a SharedArrayBuffer", async () => {
    expect(
      await values([
        "typeof SharedArrayBuffer",
        "Object.getOwnPropertyNames(globalThis).includes('SharedArrayBuffer')",
      ]),
    ).toEqual(["undefined", false]);
    expect(await evaluator.runCode(scope, "return { output: typeof SharedArrayBuffer };")).toEqual({
      ok: true,
      value: { output: "undefined" },
    });
  });

  it.each(probes)("keeps one run's data out of a later run's buffer: %s", async (probe) => {
    expect(await evaluator.runCode(planted, plant)).toEqual({ ok: true, value: { output: 4000 } });
    expect(await evaluator.runCode(scope, `return { output: ${find}(${probe}) };`)).toEqual({
      ok: true,
      value: { output: false },
    });
    // Formulas of one run share a memory; freed buffers still come back cleared.
    const [planting, found] = await evaluator.evaluate(planted, [
      expression(
        "(() => { const copies = []; for (let i = 0; i < 4000; i++) copies.push(record.Notes + i); return copies.length; })()",
      ),
      expression(`${find}(${probe})`),
    ]);
    expect([planting, found]).toEqual([
      { ok: true, value: 4000 },
      { ok: true, value: false },
    ]);
  });
});

describe("snapshot-reused formula sessions", () => {
  it("isolates adversarial prototype, intrinsic, RegExp, and global mutations across items and guarded phases", async () => {
    const results = await evaluator.evaluate(scope, [
      // Mutate unreached intrinsic prototypes (iterators, generators, TypedArray base).
      expression("(Object.getPrototypeOf([][Symbol.iterator]()).next = () => ({ done: true }), 1)"),
      expression(
        "(Object.getPrototypeOf(new Map()[Symbol.iterator]()).next = () => ({ done: true }), 2)",
      ),
      expression(
        "(Object.getPrototypeOf(new Set()[Symbol.iterator]()).next = () => ({ done: true }), 3)",
      ),
      expression(
        "(Object.getPrototypeOf(Uint8Array.prototype).slice = () => new Uint8Array(0), 4)",
      ),
      expression(
        '(Object.getPrototypeOf((function* () {})()).next = () => ({ value: "bad", done: true }), 5)',
      ),
      expression('(Object.prototype.polluted = "bad", 6)'),
      expression("(Math.random = () => 0.1234, 7)"),
      // Verify later items in the same batch see pristine state.
      expression("[...record.Tags]"),
      expression('[...new Map([["k", 9]]).values()]'),
      expression("[...new Set([1, 2])]"),
      expression("Array.from(new Uint8Array([4, 5]).slice(0))"),
      expression('(function* () { yield "clean"; })().next().value'),
      expression('("polluted" in {})'),
      // Guarded phase 2 reuses the same run's session and must also be isolated.
      {
        kind: "text",
        parts: [
          { kind: "text", text: "Hello " },
          { kind: "expression", expression: "record.Name" },
          { kind: "text", text: " (" },
          { kind: "expression", expression: "String([...record.Tags].length)" },
          { kind: "text", text: ")" },
        ],
        when: [{ index: 0, equals: 1 }],
      },
    ]);
    expect(results).toEqual([
      { ok: true, value: 1 },
      { ok: true, value: 2 },
      { ok: true, value: 3 },
      { ok: true, value: 4 },
      { ok: true, value: 5 },
      { ok: false, error: expect.objectContaining({ code: "runtime" }) },
      { ok: false, error: expect.objectContaining({ code: "runtime" }) },
      { ok: true, value: ["trip", "urgent"] },
      { ok: true, value: [9] },
      { ok: true, value: [1, 2] },
      { ok: true, value: [4, 5] },
      { ok: true, value: "clean" },
      { ok: true, value: false },
      { ok: true, value: "Hello Ana Lopez (2)" },
    ]);
  });

  it("reseeds native Math.random() freshly for every item in a batch and across runs at full native speed", async () => {
    const batch1 = await values([
      "Math.random()",
      "Math.random()",
      "Math.random()",
      "Math.random()",
      "Math.random()",
      "Math.random()",
      "(() => { let total = 0; for (let i = 0; i < 400000; i++) total += Math.random(); return total > 0; })()",
    ]);
    const batch2 = await values([
      "Math.random()",
      "Math.random()",
      "Math.random()",
      "Math.random()",
      "Math.random()",
      "Math.random()",
    ]);
    expect(batch1[6]).toBe(true);
    const samples = [...batch1.slice(0, 6), ...batch2];
    for (const sample of samples) {
      expect(typeof sample).toBe("number");
      expect(sample as number).toBeGreaterThanOrEqual(0);
      expect(sample as number).toBeLessThan(1);
    }
    expect(new Set(samples).size).toBe(12);
  });

  it("recovers cleanly after timeout, stack overflow, OOM, and oversized first item without restarting the worker", async () => {
    const started = threads.started;
    const results = await evaluator.evaluate(scope, [
      expression("x".repeat(AUTOMATION_LIMITS.sourceBytes + 1)),
      expression("1 + 1"),
      expression("(() => { for (;;) {} })()"),
      expression("(function f() { return f(); })()"),
      expression("new Uint8Array(25 << 20).fill(1).length"),
      expression("new Uint8Array(12 << 20).fill(1).length"),
      {
        kind: "text",
        parts: [
          { kind: "text", text: "OK:" },
          { kind: "expression", expression: "record.Name" },
        ],
      },
    ]);
    expect(results).toEqual([
      { ok: false, error: expect.objectContaining({ code: "too_large" }) },
      { ok: true, value: 2 },
      { ok: false, error: expect.objectContaining({ code: "timeout" }) },
      { ok: false, error: expect.objectContaining({ code: "memory" }) },
      { ok: false, error: expect.objectContaining({ code: "memory" }) },
      { ok: true, value: 12 << 20 },
      { ok: true, value: "OK:Ana Lopez" },
    ]);
    expect(threads.started).toBe(started);
  });
});
