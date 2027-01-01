// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { newCanvas } from "@dohc/workspace-contracts/canvas";
import { afterEach, it, vi } from "vitest";
import { stubDesktopBridge } from "../desktopBridge.fixture";
import { canvasContext } from "./canvasContext.testSupport";
import type { RoundSource } from "./nextRound";
import { compareRehearsal, rehearsalRound, type Piece } from "./rehearsal";
import { Rehearsal, rehearsalKey } from "./rehearsalLink";
import { readSheet, sheetDigest, writeSheet, type Sheet } from "./rehearsalLists";
import type { RowPair } from "./rehearsalModel";
import { checkRehearsalRows, rehearsalRows } from "./rehearsalStorage";

// Exercise the round after the importer has verified fresh record identities.
vi.mock("./rehearsalLists", async (original) => ({
  ...(await original<typeof import("./rehearsalLists")>()),
  planSheet: () => ({}),
  writeSheet: vi.fn(),
  readSheet: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const pending = "dohc:canvas:home:pending";
const from = "s".repeat(43);
const to = "d".repeat(43);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

// jsdom has no IndexedDB. Fail at commit, after the request has been accepted.
function device() {
  const records = new Map<string, { data: Uint8Array; digest: string }>();
  const state = {
    failCommit: false,
    failBookmark: false,
    limit: 5 * 1024 * 1024,
    peak: 0,
    reads: 0,
  };
  const local = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return local.size;
    },
    key: (i: number) => [...local.keys()][i],
    getItem: (key: string) => local.get(key) ?? null,
    removeItem: (key: string) => local.delete(key),
    setItem(key: string, value: string) {
      const entries = new Map(local).set(key, value);
      const used = [...entries].reduce((n, [k, v]) => n + k.length + v.length, 0);
      if (used > state.limit || (state.failBookmark && key.includes(":rehearsal:")))
        throw new DOMException("Full", "QuotaExceededError");
      state.peak = Math.max(state.peak, used);
      local.set(key, value);
    },
  });
  function transaction() {
    const writes = new Map(records);
    const store = {
      put(value: { data: Uint8Array; digest: string }, key: unknown) {
        // IndexedDB returns bytes in the reader's realm. jsdom's structuredClone
        // creates Node's Uint8Array, which fails the renderer's type check.
        writes.set(JSON.stringify(key), { ...value, data: new Uint8Array(value.data) });
        return { result: key };
      },
      delete(key: unknown) {
        writes.delete(JSON.stringify(key));
        return { result: undefined };
      },
      get(key: unknown) {
        state.reads++;
        return { result: records.get(JSON.stringify(key)) };
      },
    };
    const tx = { objectStore: () => store, oncomplete: () => {}, onabort: () => {} };
    queueMicrotask(() => {
      if (state.failCommit) return tx.onabort();
      for (const [key, value] of writes) records.set(key, value);
      tx.oncomplete();
    });
    return tx;
  }
  vi.stubGlobal("indexedDB", {
    open() {
      const request = { result: { transaction, close() {} }, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  });
  return { local, records, state };
}

async function trial(count = 2, failAfterCopy?: "failCommit" | "failBookmark") {
  vi.stubGlobal("crypto", webcrypto);
  const storage = device();
  const { signal } = new AbortController();
  const ctx = canvasContext({ folder: "Party", directOpen: true });
  ctx.channel = { ...ctx.channel, id: "room", fileLinks: { kind: "any" } };
  const layout = newCanvas("Dinner");
  const plan = newCanvas("Draft");
  const key = rehearsalKey(ctx.workspaceId, plan.id);
  const input: RoundSource = {
    ctx,
    layout,
    deletedFolders: new Set(),
    visibility: { status: "ready", rules: [] },
  };
  const card = {
    id: crypto.randomUUID(),
    reference: from,
    bounds: { x: 1, y: 2, width: 550, height: 360 },
    z: 1,
  };
  layout.cards.push(card);
  const source = (id: string) => ({
    kind: "table" as const,
    datasetId: id,
    tableId: "table",
    path: id + "/dataset.json",
  });
  const pairs = Array.from({ length: count }, (_, i): RowPair => [
    hash("order-" + i),
    hash("copy-" + i),
  ]);
  const sheet: Sheet = {
    name: "Dinner",
    fieldIds: ["id", "dish"],
    columns: [{ name: "Dish", type: "text", required: false, unique: false }],
    standardColumns: 1,
    rows: pairs.map(([key]) => ({ key, cells: ["Soup"] })),
    revisionSha256: hash("revision"),
  };
  const copy = { ...sheet, rows: pairs.map(([, key]) => ({ key, cells: ["Soup"] })).reverse() };
  const piece: Piece = {
    name: sheet.name,
    digest: await sheetDigest(sheet),
    material: { kind: "list", sheet },
    item: { key: from, cards: [card], source: source(from) },
  };
  vi.mocked(writeSheet).mockImplementation(async () => {
    if (failAfterCopy) storage.state[failAfterCopy] = true;
    return { source: source(to), pairs };
  });
  vi.mocked(readSheet).mockImplementation(async (_, { datasetId }) =>
    datasetId === from ? sheet : copy,
  );
  stubDesktopBridge({
    makeWorkReference: async () => to,
    listChatChannels: async () => ({ channels: [ctx.channel] }),
    listWorkspaceVersions: async () => ({ activeVersionId: "main" }),
    listWorkspaceFiles: async () => ({ visibility: input.visibility }),
    describeWorkReferences: async ({ references }: { references: string[] }) => ({
      links: references.map((reference) => ({
        reference,
        open: { to: "data", ...source(reference), datasetPath: source(reference).path },
      })),
    }),
  });
  function round() {
    return rehearsalRound(
      input,
      [piece],
      plan.title,
      new Map([[from, "Copy"]]),
      { taken: () => false, make: vi.fn() },
      signal,
    );
  }
  async function start() {
    const prepared = await round();
    await prepared.prepare("canvas-" + plan.id, (cards, remaining) => {
      // The real Next round checkpoint switches to a bare layout at zero.
      plan.cards = cards;
      localStorage.setItem(pending, JSON.stringify(remaining ? { plan, remaining } : plan));
    });
  }
  const book = () => Rehearsal.parse(JSON.parse(storage.local.get(key)!));
  const compare = () => compareRehearsal(input, { ...input, layout: plan }, book(), signal);
  return { ...storage, start, round, plan, key, book, compare, pairs, copy, input, piece, signal };
}

it("checkpoints a 40,000-row list and reloads every pair without filling Web Storage", async () => {
  const { start, local, records, key, book, plan, pairs } = await trial(40_000);
  await start();
  assert.equal(JSON.parse(local.get(pending)!).cards[0].reference, to);
  const saved = book();
  const [pair] = saved.pairs;
  assert.equal(pair!.rowCount, pairs.length);
  assert.equal(local.get(key), JSON.stringify(saved));
  assert.doesNotMatch(local.get(key)!, /order-|copy-|Dinner|Soup|dataset.json/);
  assert.equal(records.size, 1);
  assert.equal([...records.values()][0]!.data.byteLength, 64 * pairs.length);
  const restored = await rehearsalRows("home", plan.id, saved.origin, pair!);
  assert.ok(restored);
  assert.equal(restored.length, pairs.length);
  for (const [index, row] of pairs.entries()) assert.deepEqual(restored[index], row);
  assert.equal(await rehearsalRows("other", plan.id, saved.origin, pair!), undefined);
});

it("refuses a full origin or a refused database before any list or pending plan", async () => {
  const { state, round, start, local, piece, signal } = await trial();
  local.set("another draft", "kept");
  state.limit = 17;
  await assert.rejects(round(), /\d+ UTF-16 units.*17 UTF-16 units/);
  state.limit = Infinity;
  state.failCommit = true;
  await assert.rejects(start(), /2 rows \(128 bytes\)/);
  vi.stubGlobal("navigator", { storage: { estimate: async () => ({ usage: 1024, quota: 1024 }) } });
  await assert.rejects(
    checkRehearsalRows([piece, piece], signal),
    /4 rows \(256 bytes\).*1024 bytes used of 1024 bytes/,
  );
  assert.deepEqual([...local], [["another draft", "kept"]]);
  assert.equal(vi.mocked(writeSheet).mock.calls.length, 0);
});

it("has a durable checkpoint if storage stops accepting writes after preflight", async () => {
  const { state, round, local, plan } = await trial();
  const prepared = await round();
  state.failCommit = true;
  await assert.rejects(
    prepared.prepare("canvas-" + plan.id, (cards, remaining) => {
      localStorage.setItem(pending, JSON.stringify({ cards, remaining }));
    }),
    /128 bytes/,
  );
  assert.ok(local.has(pending));
  assert.equal(JSON.parse(local.get(pending)!).cards[0].reference, to);
});

it("releases reserved space to grow the pending layout without repeating the import", async () => {
  const { state, round, start, local, book } = await trial();
  await round();
  state.limit = state.peak - 1;
  await assert.rejects(round(), /UTF-16 units/);
  state.limit++;
  await start();
  assert.equal(vi.mocked(writeSheet).mock.calls.length, 1);
  assert.equal(JSON.parse(local.get(pending)!).cards[0].reference, to);
  assert.equal(book().pairs[0]!.to, to);
});

it("keeps the verified card if the bookmark or transaction fails after copying", async () => {
  for (const fault of ["failBookmark", "failCommit"] as const) {
    const { state, local, start, compare, records } = await trial(2, fault);
    await assert.rejects(start(), fault === "failCommit" ? /128 bytes/ : /UTF-16 units/);
    assert.equal(JSON.parse(local.get(pending)!).cards?.[0]?.reference, to);
    assert.equal(records.size, 0);
    state[fault] = false;
    if (fault === "failCommit") assert.equal((await compare()).pairs[0]!.status, "Unavailable");
  }
});

it("checks duplicates and corruption but skips maps for excluded work", async () => {
  const { start, compare, records, copy, input, state, pairs, book, plan } = await trial();
  await start();
  assert.equal((await compare()).pairs[0]!.status, "Same");
  copy.rows[0]!.cells[0] = "Cake";
  assert.equal((await compare()).pairs[0]!.status, "Draft changed");
  const saved = book();
  const legacy = { ...saved.pairs[0]!, rowCount: undefined, rows: pairs };
  assert.deepEqual(await rehearsalRows("home", plan.id, saved.origin, legacy), pairs);
  assert.equal(records.size, 1);
  const data = [...records.values()][0]!.data;
  data[0] = data[0]! ^ 1;
  assert.equal((await compare()).pairs[0]!.status, "Unavailable");
  const reads = state.reads;
  input.visibility.rules.push({ path: from + "/dataset.json", export: "excluded" });
  assert.equal((await compare()).pairs[0]!.status, "Unavailable");
  assert.equal(state.reads, reads);
  const attempts = vi.mocked(readSheet).mock.calls.length;
  input.layout.id = crypto.randomUUID();
  await assert.rejects(compare(), /same home/);
  assert.equal(vi.mocked(readSheet).mock.calls.length, attempts);
});
