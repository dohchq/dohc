import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "@dohc/security-contract/dataset-schema";
import { attachAppCollectionBroker } from "../../app-browser/src/broker.ts";
import { createDatasetHost } from "./dataset-host.ts";
import { createDatasetJournal } from "./journal.ts";
import { privateFolder } from "./private-folder.test-helper";
import type { JsonValue } from "./protocol.js";
import { createDatasetSupervisor } from "./supervisor.ts";

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const LIST = id(20),
  ADD = id(21),
  EDIT = id(22),
  REMOVE = id(23),
  NOTE = id(24);
const TITLE = id(4),
  AMOUNT = id(5),
  DONE = id(6);
const field = (fieldId: string, name: string, type: string, required = false) => ({
  fieldId,
  name,
  sqlColumn: name,
  type,
  required,
  unique: false,
});
const operation = (operationId: string, name: string, kind: string, fieldIds: string[]) => ({
  operationId,
  name,
  label: name,
  tableId: name === "note" ? id(10) : id(2),
  kind,
  access: name === "list" ? "link" : "owner",
  readOnly: kind === "read",
  fieldIds,
});
const definition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "List",
  schemaPath: "schema.sql",
  operationsPath: "operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Items",
      sqlName: "items",
      primaryKey: "id",
      fields: [
        { ...field(id(3), "id", "text", true), unique: true },
        field(TITLE, "title", "text"),
        field(AMOUNT, "amount", "number"),
        field(DONE, "done", "checkbox"),
      ],
    },
    {
      tableId: id(10),
      name: "Notes",
      sqlName: "notes",
      primaryKey: "id",
      fields: [{ ...field(id(11), "id", "text", true), unique: true }],
    },
  ],
  operations: [
    operation(LIST, "list", "read", [id(3), TITLE, AMOUNT, DONE]),
    operation(ADD, "add", "create", [id(3), TITLE, AMOUNT, DONE]),
    operation(EDIT, "edit", "edit", [TITLE, AMOUNT, DONE]),
    operation(REMOVE, "remove", "delete", []),
    operation(NOTE, "note", "create", [id(11)]),
  ],
} as unknown as DatasetDefinition;
const scope = { workspaceId: "workspace", datasetId: id(1) };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
});

type Row = { id: string; version: number; values: Record<string, unknown> };
type Page = { rows: Row[]; nextCursor: JsonValue };
type Reply = { result: Page; revision: number; changes?: { token: string; ids?: string[] } };

async function fixture(used = definition, schemaSql = generateDatasetSchema(used)) {
  const directory = await mkdtemp(join(tmpdir(), "dohc-list-changes-"));
  const db = new DatabaseSync(join(directory, "host.sqlite"));
  const transaction = <T>(run: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const journal = createDatasetJournal({ db, transaction });
  const supervisor = await createDatasetSupervisor({
    journal,
    directory: privateFolder(join(directory, "workers")),
  });
  cleanups.push(async () => {
    await supervisor.close();
    db.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  });
  const revoked = new Set<string>();
  const host = createDatasetHost<string>({
    db,
    transaction,
    journal,
    supervisor,
    resolveAuthority: (context, request) => {
      if (revoked.has(context)) throw new Error("revoked");
      return {
        principalKey: context,
        ...(request.access.kind === "app" ? { appId: "app" } : {}),
        caller:
          context === "owner"
            ? { kind: "owner", userId: "owner" }
            : { kind: "link", principalId: context, grantId: "public-link" },
      };
    },
    accountCreation() {},
  });
  const operationSource = generateDatasetOperations(used);
  const revision = describeDatasetRevision({
    definition: used,
    revision: 1,
    schemaSql,
    operationSource,
  });
  await host.activate("owner", { workspaceId: "workspace", revision, schemaSql, operationSource });
  const bind = () =>
    host.setBinding("owner", {
      ...scope,
      appId: "app",
      binding: {
        kind: "dataset",
        datasetId: id(1),
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationIds: [LIST],
        linkReads: [{ operationId: LIST, fieldIds: definition.operations[0]!.fieldIds }],
      },
    });
  bind();
  const invoke = (
    context: string,
    operationId: string,
    input: unknown,
    asked: { pageRows?: number; changes?: string } = {},
  ) =>
    host.invoke(context, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId,
      input,
      idempotencyKey: crypto.randomUUID(),
      ...asked,
      ...(context === "owner" ? {} : { access: { kind: "app" as const, appId: "app" } }),
    });
  const read = async (input: object, changes?: string, context = "friend") =>
    (await invoke(context, LIST, input, { changes })) as unknown as Reply;
  const versions = new Map<string, number>();
  /** Saves every input, in as many batches as the host's time limit makes of them. */
  const many = async (operationId: string, inputs: unknown[]) => {
    while (inputs.length) {
      const { rows } = await host.invokeMany("owner", {
        ...scope,
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationId,
        rows: inputs.map((input) => ({ input, idempotencyKey: crypto.randomUUID() })),
      });
      const saved = rows.filter(({ kind }) => kind === "saved").length;
      expect(saved).toBeGreaterThan(0);
      expect(rows.slice(saved).every(({ kind }) => kind === "not_run")).toBe(true);
      inputs = inputs.slice(saved);
    }
  };
  const write = {
    async addMany(rows: Map<string, Record<string, unknown>>) {
      await many(
        ADD,
        [...rows].map(([rowId, values]) => ({ values: { [id(3)]: rowId, ...values } })),
      );
      for (const rowId of rows.keys()) versions.set(rowId, 1);
    },
    async editMany(rowIds: string[], values: Record<string, unknown>) {
      await many(
        EDIT,
        rowIds.map((rowId) => ({ id: rowId, expectedVersion: versions.get(rowId)!, values })),
      );
      for (const rowId of rowIds) versions.set(rowId, versions.get(rowId)! + 1);
    },
    async removeMany(rowIds: string[]) {
      await many(
        REMOVE,
        rowIds.map((rowId) => ({ id: rowId, expectedVersion: versions.get(rowId)! })),
      );
      for (const rowId of rowIds) versions.delete(rowId);
    },
    async add(rowId: string, values: Record<string, unknown> = {}) {
      await invoke("owner", ADD, { values: { [id(3)]: rowId, ...values } });
      versions.set(rowId, 1);
    },
    async edit(rowId: string, values: Record<string, unknown>) {
      const expectedVersion = versions.get(rowId)!;
      await invoke("owner", EDIT, { id: rowId, expectedVersion, values });
      versions.set(rowId, expectedVersion + 1);
    },
    async remove(rowId: string) {
      await invoke("owner", REMOVE, { id: rowId, expectedVersion: versions.get(rowId)! });
      versions.delete(rowId);
    },
    note: (rowId: string) => invoke("owner", NOTE, { values: { [id(11)]: rowId } }),
  };
  /** The list as the host answers it page by page, with nothing remembered. */
  const whole = async (input: object) => {
    const rows: Row[] = [];
    let after: JsonValue = null,
      revision: number;
    do {
      const reply = await read({ ...input, limit: 100, after });
      rows.push(...reply.result.rows);
      after = reply.result.nextCursor;
      revision = reply.revision;
    } while (after !== null);
    return { rows, revision };
  };
  return { revoked, bind, invoke, read, write, versions, whole };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** An app behind the real broker, whose calls go to the real host as the relay sends them. */
function app(f: Fixture) {
  vi.stubGlobal("MessageChannel", MessageChannel);
  const calls: Array<{ after: unknown; changes?: string; ids?: string[] }> = [];
  const hooks: {
    before?: (call: number) => unknown;
    after?: (call: number) => unknown;
  } = {};
  const frame = new EventTarget();
  let port!: MessagePort;
  Object.assign(frame, {
    contentWindow: {
      postMessage: (_message: unknown, _target: string, ports: MessagePort[]) => (port = ports[0]!),
    },
  });
  const lifetime = new AbortController();
  const { notifyDatasetChanged } = attachAppCollectionBroker(
    frame as never,
    async (body, _signal, { pageRows, changes }) => {
      const { input } = body as { input: { after?: unknown } };
      const call: (typeof calls)[number] = { after: input.after ?? null, changes },
        index = calls.push(call) - 1;
      await hooks.before?.(index);
      try {
        const reply = (await f.invoke("friend", LIST, input, {
          pageRows,
          changes,
        })) as unknown as Reply;
        call.ids = reply.changes?.ids;
        await hooks.after?.(index);
        return Response.json(reply);
      } catch {
        return new Response(null, { status: 404 });
      }
    },
    lifetime.signal,
    undefined,
    { backendBurst: 240, backendRefillMs: 10 },
  );
  frame.dispatchEvent(new Event("load"));
  port.setMaxListeners(0);
  port.start();
  cleanups.push(() => lifetime.abort());
  let next = 0;
  const page = async (input: object) => {
    const call = `call-${next++}`;
    port.postMessage({
      id: call,
      op: "backend.invoke",
      operation: "list",
      idempotencyKey: "read",
      readOnly: true,
      input,
    });
    for (;;) {
      const [reply] = (await once(port, "message")) as [
        { id: string; ok: boolean; status?: number; value: Reply },
      ];
      if (reply.id !== call) continue;
      if (!reply.ok) throw new Error(`Refused with ${reply.status}`);
      expect(Object.keys(reply.value).sort()).toEqual(["replayed", "result", "revision"]);
      return reply.value;
    }
  };
  /** Reads the whole list as app-kit does: from the start again when the list changes on the way, twice at most. */
  const list = async (input: object) => {
    for (let restarts = 0; ; restarts++) {
      const rows: Row[] = [];
      let after: JsonValue = null,
        revision: number | undefined,
        moved = false;
      do {
        const reply = await page(after === null ? input : { ...input, after });
        revision ??= reply.revision;
        moved = reply.revision !== revision && restarts < 2;
        if (moved) break;
        rows.push(...reply.result.rows);
        after = reply.result.nextCursor;
      } while (after !== null);
      if (!moved) return { rows, revision: revision! };
    }
  };
  return { calls, hooks, page, list, notifyDatasetChanged };
}

function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  return { below, pick: <T>(values: readonly T[]) => values[below(values.length)]! };
}
// Text whose UTF-16 and UTF-8 orders differ, letter case, accents, shared beginnings and nothing at all.
const TEXTS = [null, "", "a", "A", "B", "b", "ab", "é", "e\u0301", "\uff5e", "\u{1f600}", "\ufffd"];
const values = ({ below, pick }: ReturnType<typeof random>) => ({
  [TITLE]: pick(TEXTS),
  [AMOUNT]: pick([null, -1, 0, 0.5, 2, 1e21, below(50)]),
  [DONE]: pick([null, true, false]),
});
const rowId = ({ below, pick }: ReturnType<typeof random>) =>
  pick(["r", "R", "é", "\uff5e", "\u{1f600}"]) + below(400);

const LISTS = [
  {},
  { limit: 7 },
  { limit: 20, sort: { fieldId: TITLE, direction: "asc" } },
  { limit: 20, sort: { fieldId: TITLE, direction: "desc" } },
  { limit: 9, sort: { fieldId: AMOUNT, direction: "desc" } },
  { limit: 11, sort: { fieldId: DONE, direction: "asc" }, search: "a" },
  { limit: 5, filters: [{ fieldId: DONE, value: true }] },
];

it.each([1, 2])("shows exactly the host's list after any changes, seed %i", async (seed) => {
  const f = await fixture(),
    dice = random(seed),
    { below, pick } = dice;
  const add = async () => {
    const fresh = rowId(dice);
    if (!f.versions.has(fresh)) await f.write.add(fresh, values(dice));
  };
  const change = async () => {
    const known = [...f.versions.keys()];
    const kind = below(10);
    if (!known.length || kind < 3) return add();
    if (kind < 6) return f.write.edit(pick(known), values(dice));
    if (kind < 9) return f.write.remove(pick(known));
    // Gone and back, or come and gone, between two reads.
    const again = pick(known);
    await f.write.remove(again);
    if (below(2)) await f.write.add(again, values(dice));
    else await f.write.note(`n${crypto.randomUUID()}`);
  };
  await f.write.addMany(
    new Map(Array.from({ length: 150 }, () => [rowId(dice), values(dice)] as const)),
  );
  const { list, calls, hooks } = app(f);
  for (const input of LISTS) expect(await list(input)).toEqual(await f.whole(input));
  // In every order and with every filter, what changed is enough to go on.
  await change();
  for (const input of LISTS) {
    calls.length = 0;
    expect(await list(input)).toEqual(await f.whole(input));
    expect(calls).toHaveLength(1);
  }
  for (let round = 0; round < 25; round++) {
    const input = pick(LISTS);
    if (round === 15) await f.write.removeMany([...f.versions.keys()].slice(0, 100));
    for (let changes = below(5); changes > 0; changes--) await change();
    // Now and then the list also changes before or after a call of the read itself.
    const at = calls.length + below(3);
    let left = round % 3 === 0 ? 1 : 0;
    hooks[pick(["before", "after"] as const)] = async (call) => {
      if (call !== at || !left) return;
      left = 0;
      await change();
    };
    const shown = await list(input);
    delete hooks.before;
    delete hooks.after;
    const now = await f.whole(input);
    // A change after the read's last call shows in the next one.
    expect(shown.revision === now.revision ? shown : await list(input)).toEqual(now);
  }
  expect(calls.filter(({ ids }) => ids).length).toBeGreaterThan(10);
});

const rows = (count: number, from = 0) =>
  new Map(
    Array.from(
      { length: count },
      (_, index) => [`r${String(from + index).padStart(5, "0")}`, { [TITLE]: "same" }] as const,
    ),
  );

it("asks the host once for each update of a long list, whatever its length", async () => {
  const f = await fixture();
  await f.write.addMany(rows(400));
  const { list, calls } = app(f);
  await list({});
  expect(calls.length).toBeGreaterThan(2);
  for (const change of [
    () => f.write.edit("r00399", { [TITLE]: "last" }),
    () => f.write.add("r00400"),
    () => f.write.remove("r00000"),
    () => f.write.note("elsewhere"),
    () => f.write.editMany([...rows(300, 50).keys()], { [AMOUNT]: 7 }),
  ]) {
    await change();
    calls.length = 0;
    expect(await list({})).toEqual(await f.whole({}));
    expect(calls).toHaveLength(1);
  }
  // Too many changes to tell apart: the list is read whole again, and that call is its first page.
  await f.write.addMany(rows(500, 1000));
  await f.write.addMany(rows(450, 2000));
  calls.length = 0;
  expect(await list({})).toEqual(await f.whole({}));
  expect(calls[0]!.ids).toBeUndefined();
  expect(calls.map(({ after }) => after).filter((after) => after === null)).toHaveLength(1);
});

it("goes on with a long read that a change interrupts, instead of starting over", async () => {
  const f = await fixture();
  await f.write.addMany(rows(120));
  const { list, calls, hooks } = app(f);
  hooks.before = (call) => (call === 6 ? f.write.edit("r00003", { [TITLE]: "new" }) : undefined);
  expect(await list({ limit: 10 })).toEqual(await f.whole({}));
  // Six pages, the one after the change, what changed, and the six pages left.
  expect(calls).toHaveLength(14);
  expect(calls[7]).toMatchObject({ after: null, ids: ["r00003"] });
  expect(calls[8]!.after).toEqual({ id: "r00059", value: "r00059" });
});

it("keeps late answers and other readers of the list from mixing states", async () => {
  const f = await fixture();
  await f.write.addMany(rows(60));
  const { list, page, hooks, calls } = app(f);
  await page({ limit: 20 });
  // The second page is read before a change and arrives after what changed has been applied.
  const release = Promise.withResolvers<void>(),
    read = Promise.withResolvers<void>();
  await page({ limit: 20, after: { id: "r00019", value: "r00019" } });
  hooks.after = (call) => {
    if (call !== 2) return;
    read.resolve();
    return release.promise;
  };
  const late = page({ limit: 20, after: { id: "r00039", value: "r00039" } });
  await read.promise;
  await f.write.edit("r00050", { [TITLE]: "new" });
  expect((await page({ limit: 20 })).revision).toBeGreaterThan(2);
  expect(calls[3]!.ids).toEqual(["r00050"]);
  release.resolve();
  expect((await late).result.rows[10]!.values[TITLE]).toBe("same");
  delete hooks.after;
  expect(await list({ limit: 20 })).toEqual(await f.whole({}));
  // Two readers at once, with their answers the other way around.
  await f.write.remove("r00001");
  const slow = Promise.withResolvers<void>(),
    from = calls.length;
  hooks.after = (call) => (call === from ? slow.promise : undefined);
  const first = list({ limit: 20 });
  await vi.waitFor(() => expect(calls).toHaveLength(from + 1));
  await f.write.remove("r00002");
  const second = await list({ limit: 20 });
  slow.resolve();
  const now = await f.whole({});
  expect(second).toEqual(now);
  expect((await first).revision).toBe(now.revision);
  expect(await list({ limit: 20 })).toEqual(now);
});

it("tells what changed only to the caller, rules and history its state came from", async () => {
  const f = await fixture();
  await f.write.addMany(rows(60));
  const first = await f.read({}, "0");
  expect(first.result.rows).toHaveLength(50);
  expect(first.changes).toEqual({ token: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const since = `${first.revision}.${first.changes!.token}`;
  await f.write.edit("r00001", { [TITLE]: "new" });
  await f.write.remove("r00002");
  await f.write.add("secret");
  await f.write.remove("secret");
  const changed = await f.read({ limit: 1 }, since);
  expect(changed.result).toMatchObject({ rows: [{ id: "r00001" }], nextCursor: null });
  // A record that came and went is not told.
  expect(changed.changes!.ids).toEqual(["r00001", "r00002"]);
  // The state after the changes follows from either way of reading it.
  expect(changed.changes!.token).toBe((await f.read({}, "0")).changes!.token);
  const ordinary = async (reply: Promise<Reply>) => {
    const { result, changes } = await reply;
    expect(result.rows).toHaveLength(50);
    expect(changes?.ids).toBeUndefined();
  };
  await ordinary(f.read({}, since, "stranger"));
  await ordinary(f.read({}, `${first.revision + 1}.${first.changes!.token}`));
  await ordinary(f.read({}, `999.${first.changes!.token}`));
  await ordinary(f.read({}, `0.${"0".repeat(64)}`));
  // Later pages carry no state, and an app cannot name rows itself.
  const { result } = await f.read({}, since);
  expect(result.rows).toHaveLength(1);
  expect((await f.read({ after: { id: "r00003", value: "r00003" } }, since)).changes).toBe(
    undefined,
  );
  for (const changes of [undefined, "0"])
    await expect(f.read({ ids: ["r00004"] }, changes)).rejects.toMatchObject({
      refusal: { code: "invalid_input" },
    });
  await expect(
    f.invoke("friend", LIST, { ids: ["r00004"] }, { pageRows: 900 }),
  ).rejects.toMatchObject({ refusal: { code: "invalid_input" } });
  // Approving the app again starts over, and access that ended ends this too.
  f.bind();
  await ordinary(f.read({}, since));
  f.revoked.add("friend");
  await expect(f.read({}, since)).rejects.toThrow("revoked");
});

it("reads a table whole when dohc did not write its schema", async () => {
  const f = await fixture(
    definition,
    generateDatasetSchema(definition).replace('"title" TEXT', '"title" TEXT COLLATE NOCASE'),
  );
  await f.write.addMany(rows(60));
  expect((await f.read({}, "0")).changes).toBeUndefined();
});

it("brings a list up to date before a later page shows it, once a newer revision is known", async () => {
  const f = await fixture();
  await f.write.addMany(rows(60));
  const { list, page, calls, notifyDatasetChanged } = app(f);
  const second = { limit: 20, after: { id: "r00019", value: "r00019" } };
  await list({ limit: 20 });
  await page({ limit: 20 });
  calls.length = 0;
  await page(second);
  expect(calls).toHaveLength(0);
  await f.write.edit("r00030", { [TITLE]: "new" });
  const { revision } = await f.whole({});
  notifyDatasetChanged("", revision);
  const shown = await page(second);
  expect(shown.revision).toBe(revision);
  expect(shown.result.rows[10]!.values[TITLE]).toBe("new");
  // The copy is still good for what changed since.
  calls.length = 0;
  expect(await list({ limit: 20 })).toEqual(await f.whole({}));
  expect(calls).toHaveLength(1);
});

it("answers from its copy with no more than the host puts in one page", async () => {
  const f = await fixture();
  for (let index = 10; index < 40; index++)
    await f.write.add(`r${index}`, { [TITLE]: "é".repeat(12_000) });
  const { list, page, calls } = app(f);
  await list({});
  await f.write.edit("r39", { [AMOUNT]: 1 });
  calls.length = 0;
  const first = await page({});
  expect(calls[0]!.ids).toEqual(["r39"]);
  expect(Buffer.byteLength(JSON.stringify(first.result))).toBeLessThan(256 * 1024);
  expect(first.result.rows.length).toBeGreaterThan(1);
  expect(await list({})).toEqual(await f.whole({}));
});

it("keeps no copy whose cursors would be too long to send back", async () => {
  const f = await fixture();
  for (let index = 0; index < 10; index++)
    if (index === 4) await f.write.add("r4".padEnd(35_000, "x"), { [TITLE]: "" });
    else await f.write.add(`r${index}`, { [TITLE]: "x".repeat(38_000) });
  const { list, page } = app(f);
  await list({});
  await f.write.edit("r9", { [AMOUNT]: 1 });
  const first = await page({});
  expect(Buffer.byteLength(JSON.stringify(first.result))).toBeLessThan(256 * 1024);
  expect(await list({})).toEqual(await f.whole({}));
});

it("keeps no copy of a list whose own input leaves little room for a cursor", async () => {
  const f = await fixture(),
    title = "x".repeat(9000);
  await f.write.addMany(new Map([...rows(25).keys()].map((key) => [key, { [TITLE]: title }])));
  const { list, calls } = app(f);
  const input = { limit: 10, filters: [{ fieldId: TITLE, value: title }] };
  for (let round = 0; round < 2; round++) {
    expect(await list(input)).toEqual(await f.whole(input));
    await f.write.edit("r00020", { [AMOUNT]: round });
  }
  expect(calls).toHaveLength(6);
  expect(calls.every(({ changes }) => changes === undefined)).toBe(true);
});

it("counts the bytes of the rows it keeps, however uneven they are", async () => {
  const f = await fixture();
  for (let index = 100; index < 200; index++)
    await f.write.add(`s${index}`, { [TITLE]: "x".repeat(44_000) });
  await f.write.addMany(rows(250));
  const { list, calls } = app(f);
  await list({});
  await f.write.removeMany([...rows(250).keys()]);
  await list({});
  expect(calls.at(-1)!.ids).toHaveLength(250);
  // Another copy of the same 4.4 MB leaves no room for the first.
  await list({ limit: 100 });
  calls.length = 0;
  await list({});
  expect(calls[0]!.changes).toBe("0");
});

it("reads on when every record it held is gone", async () => {
  const f = await fixture();
  await f.write.addMany(rows(60));
  const { list, page } = app(f);
  await page({ limit: 10 });
  await page({ limit: 10, after: { id: "r00009", value: "r00009" } });
  await f.write.removeMany([...rows(20).keys()]);
  expect(await list({ limit: 10 })).toEqual(await f.whole({}));
});

it("orders records named by number as the host does", async () => {
  const f = await fixture({
    ...definition,
    tables: definition.tables.map((table, index) =>
      index
        ? table
        : {
            ...table,
            fields: table.fields.map((entry) =>
              entry.fieldId === id(3) ? { ...entry, type: "number" } : entry,
            ),
          },
    ),
  } as DatasetDefinition);
  const invoke = (operationId: string, input: unknown) => f.invoke("owner", operationId, input);
  const add = (value: number, title: string) =>
    invoke(ADD, { values: { [id(3)]: value, [TITLE]: title } });
  for (const value of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) await add(value, "edge");
  for (let value = -30; value < 30; value++) await add(value, value % 2 ? "odd" : "even");
  const { list, calls } = app(f);
  const lists = [
    { limit: 9 },
    { limit: 9, sort: { fieldId: id(3), direction: "desc" } },
    { limit: 9, sort: { fieldId: TITLE, direction: "desc" } },
  ];
  for (const input of lists) await list(input);
  await add(100, "odd");
  await invoke(EDIT, { id: -9, expectedVersion: 1, values: { [TITLE]: "even" } });
  await invoke(REMOVE, { id: Number.MIN_SAFE_INTEGER, expectedVersion: 1 });
  for (const input of lists) {
    calls.length = 0;
    expect(await list(input)).toEqual(await f.whole(input));
    expect(calls).toHaveLength(1);
  }
});

it("reads a Collection whole when a table hides what the host names rows with", async () => {
  const f = await fixture({
    ...definition,
    tables: definition.tables.map((table, index) =>
      index ? { ...table, sqlName: "json_each" } : table,
    ),
  });
  await f.write.addMany(rows(60));
  const { list } = app(f);
  await list({ limit: 20 });
  await f.write.edit("r00001", { [TITLE]: "new" });
  expect(await list({ limit: 20 })).toEqual(await f.whole({}));
});
