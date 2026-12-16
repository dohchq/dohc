import { describe, expect, it } from "vitest";
import { appTeardown } from "../apps/appStore";
import { createScopedEnds } from "../pages/pageLive";
import { createAccount } from "../server/account";
import { signedIn } from "../server/testApps";
import { cacheScope, createReadCache } from "../server/workspaceData";
import {
  deferred,
  memoryStore,
  serveSessionEnd,
  testServer,
  type Answer,
  type Call,
} from "../server/testServer";
import type { RecordValue } from "../server/phoneCollections";
import {
  canUndo,
  createWorkspaceCollections,
  newRecordKey,
  recordKey,
  type WorkspaceCollections,
} from "./collectionStore";

const D = "00000000-0000-4000-8000-000000000001";
const OPS = "/sync/ws-1/ops";
const SHA = "a".repeat(64);
const field = (fieldId: string, name: string, type: string, editable: boolean) => ({
  fieldId,
  name,
  type,
  editable,
  reversible: editable,
});
const table = (tableId: string, name: string) => ({
  tableId,
  name,
  primaryFieldId: "f-name",
  fields: [field("f-name", "Name", "text", true), field("f-paid", "Paid", "checkbox", false)],
  createFields: [],
  canCreate: true,
  canDelete: true,
});
const describedAs = (revision: number): Answer => ({
  status: 200,
  body: {
    ok: true,
    result: {
      datasetId: D,
      name: "Registrations",
      revision,
      revisionSha256: SHA,
      tables: [table("t-people", "People"), table("t-notes", "Notes")],
    },
  },
});
const description = describedAs(3);
const ok = (result: unknown): Answer => ({ status: 200, body: { ok: true, result } });
const records = (
  names: string[],
  next: string | null,
  relations: Record<string, Record<string, string>> = {},
): Answer =>
  ok({
    status: "ready",
    rows: names.map((name) => ({ id: name, version: 1, values: { "f-name": name } })),
    nextCursor: next === null ? null : { id: next, value: next },
    files: {},
    relations,
  });
const names = (rows: readonly { id: unknown }[] | undefined) => rows?.map((row) => row.id);
/** Waits until the server has had `count` requests. */
async function sent(server: ReturnType<typeof testServer>, count: number) {
  while (server.calls.length < count) await new Promise((done) => setTimeout(done, 0));
}

function setup(isCurrent = () => true, cache = createReadCache(), stores = createScopedEnds()) {
  const server = testServer();
  const collections = createWorkspaceCollections(
    signedIn(server, isCurrent),
    "ws-1",
    stores,
    cache,
  );
  server.on("POST", `${OPS}/collection`, description);
  return { server, stores, collections };
}

/** A signed-in account whose Sign out runs `hook` after the teardown, and its workspace's store, open on `D`. */
async function signedInStore(
  hook: (leave: () => Promise<void>, collections: WorkspaceCollections) => Promise<void>,
) {
  const server = testServer();
  serveSessionEnd(server);
  const stored = { origin: server.origin, token: "tok", userId: "u-1", email: "a@example.com" };
  const stores = createScopedEnds();
  const teardown = appTeardown(stores);
  let collections: WorkspaceCollections | undefined;
  const account = createAccount({
    store: memoryStore(stored).store,
    fetch: server.fetch,
    onSignOut: teardown.signOut((leave) => hook(leave, collections!)),
  });
  teardown.follow(account);
  await account.restore();
  const state = account.state();
  if (state.status !== "signed-in") throw Error("not signed in");
  collections = createWorkspaceCollections(state.signIn, "ws-1", stores, createReadCache());
  server.on("POST", `${OPS}/collection`, description);
  pages(server);
  await collections.open(D);
  return { server, account, collections };
}

/** Answers the first page, then the page after `a1`, by the cursor each request sends. */
function pages(server: ReturnType<typeof testServer>) {
  server.on("POST", `${OPS}/collectionRecords`, (call: Call) => {
    const body = call.body as { tableId: string; after?: { id: string } };
    if (body.tableId === "t-notes") return ok({ status: "refused", reason: "no-read" });
    return body.after?.id === "a1" ? records(["a2"], null) : records(["a0", "a1"], "a1");
  });
}

describe("the Collections list", () => {
  it("pages through the list, and a refresh replaces it", async () => {
    const { server, collections } = setup();
    server.on(
      "POST",
      `${OPS}/collections`,
      ok({ collections: [{ datasetId: D, name: "Registrations" }], nextCursor: D }),
      ok({ collections: [{ datasetId: "d-2", name: "Signups" }], nextCursor: null }),
      ok({ collections: [], nextCursor: null }),
    );
    await collections.refresh();
    expect(collections.state().collections).toEqual([
      { datasetId: D, name: "Registrations" },
      { datasetId: "d-2", name: "Signups" },
    ]);
    expect(server.calls.map((call) => call.body)).toEqual([{}, { cursor: D }]);
    await collections.refresh();
    expect(collections.state().collections).toEqual([]);
  });

  it("empties at a 404 for the workspace, and a read on its way neither shows nor saves", async () => {
    const cache = createReadCache();
    const stores = createScopedEnds();
    const { server, collections } = setup(() => true, cache, stores);
    const late = deferred<Answer>();
    server.on("POST", `${OPS}/collections`, () => late.promise);
    const reading = collections.refresh();
    const scope = cacheScope(signedIn(server), "ws-1");
    cache.drop(scope);
    appTeardown(stores).hide("ws-1");
    late.resolve(ok({ collections: [{ datasetId: D, name: "Registrations" }], nextCursor: null }));
    await reading;
    expect(collections.state().collections).toBeNull();
    expect(cache.get(scope, "collections")).toBeUndefined();
  });
});

describe("a Collection's records", () => {
  it.each(["ready", "missing", "no-read"])(
    "keeps All work’s selected table separate from a widget query (%s)",
    async (result) => {
      const { server, collections } = setup();
      const ready = records(["fixture"], null);
      server.on("POST", OPS + "/collectionRecords", ready);
      await collections.open(D);
      await collections.chooseTable("t-notes");
      collections.close(D);

      const tableId = result === "missing" ? "gone" : "t-people";
      await collections.open(D, { tableId, search: "sample" });
      if (result === "missing") expect(collections.view()?.problem?.cause).toBe("refused");
      if (result === "no-read") {
        server.on(
          "POST",
          OPS + "/collectionRecords",
          ok({ status: "refused", reason: "no-read" }),
          ready,
        );
        await collections.chooseTable("t-notes");
        expect(collections.view()?.refused).toBe(true);
      }
      collections.close(D);

      const reopening = collections.open(D);
      expect(collections.view()).toMatchObject({ tableId: "t-notes", search: "", rows: [] });
      await reopening;
      expect(collections.view()?.tableId).toBe("t-notes");
    },
  );

  it("opens the exact widget table and query without showing a held or prefetched table", async () => {
    const { server, collections } = setup();
    pages(server);
    await collections.open(D);
    collections.close(D);
    const slow = deferred<Answer>();
    server.on("POST", OPS + "/collectionRecords", () => slow.promise, records(["Fair"], null));
    const prefetch = collections.prefetch(D);
    await sent(server, 4);
    const before = server.calls.length;
    const sort = { fieldId: "f-name", direction: "desc" } as const;
    const opening = collections.open(D, { tableId: "t-notes", search: "Fair", sort });
    expect(collections.view()?.rows).toEqual([]);
    await opening;
    expect(server.calls.slice(before).map((call) => call.body)).toEqual([
      { datasetId: D },
      { datasetId: D, tableId: "t-notes", search: "Fair", sort },
    ]);
    slow.resolve(records(["Shop"], null));
    await prefetch;
    expect(collections.view()?.tableId).toBe("t-notes");
    expect(names(collections.view()?.rows)).toEqual(["Fair"]);
    collections.close(D);
    await collections.open(D, { tableId: "t-notes", sort: { ...sort, fieldId: "gone" } });
    await collections.reload();
    expect(collections.view()).toMatchObject({ queryUnsupported: true, rows: [] });
    expect(server.calls.at(-1)?.path).toBe(OPS + "/collection");
  });

  it("never substitutes the first table when a widget's table disappears", async () => {
    const { collections, server } = setup();
    pages(server);
    await collections.open(D, { tableId: "gone" });
    await collections.reload();
    expect(server.calls.every((call) => call.path === OPS + "/collection")).toBe(true);
    expect(collections.view()).toMatchObject({
      tableId: "gone",
      rows: [],
      description: null,
      problem: { cause: "refused" },
    });
  });

  it("reads the first table's first page, then the next as asked, and stops at the end", async () => {
    const { server, collections } = setup();
    pages(server);
    await collections.open(D);
    expect(collections.view()).toMatchObject({
      tableId: "t-people",
      next: { id: "a1", value: "a1" },
      reading: null,
    });
    expect(names(collections.view()?.rows)).toEqual(["a0", "a1"]);
    await collections.more();
    expect(names(collections.view()?.rows)).toEqual(["a0", "a1", "a2"]);
    expect(collections.view()?.next).toBeNull();
    const sent = server.calls.length;
    await collections.more();
    expect(server.calls.length).toBe(sent);
  });

  it("keeps an opened record through a refresh whose first page lacks it, and shows why a refresh failed", async () => {
    const { server, collections } = setup();
    pages(server);
    await collections.open(D);
    await collections.more();
    const a2 = collections.view()!.rows[2]!;
    collections.openRecord(a2);
    // A return to the foreground reads the first page again, which doesn't have it.
    await collections.reload();
    expect(names(collections.view()?.rows)).toEqual(["a0", "a1"]);
    expect(collections.view()?.opened).toEqual({
      tableId: "t-people",
      record: a2,
      files: {},
      relations: {},
    });
    // One that has it takes its new values.
    server.on(
      "POST",
      `${OPS}/collectionRecords`,
      ok({
        status: "ready",
        rows: [{ id: "a2", version: 2, values: { "f-name": "A2" } }],
        nextCursor: null,
        files: { f: "x.png" },
        relations: {},
      }),
    );
    await collections.reload();
    expect(collections.view()?.opened).toEqual({
      tableId: "t-people",
      record: { id: "a2", version: 2, values: { "f-name": "A2" } },
      files: { f: "x.png" },
      relations: {},
    });
    server.on("POST", `${OPS}/collection`, "offline");
    await collections.reload();
    expect(collections.view()).toMatchObject({
      problem: { cause: "offline", more: false },
      opened: { record: { id: "a2" } },
    });
  });

  it("drops a next page that a newer read of the table overtook", async () => {
    const { server, collections } = setup();
    pages(server);
    await collections.open(D);
    const held = deferred<Answer>();
    server.on("POST", `${OPS}/collectionRecords`, () => held.promise, records(["c0"], null));
    const more = collections.more();
    await sent(server, 3);
    await collections.reload();
    held.resolve(records(["late"], null));
    await more;
    expect(names(collections.view()?.rows)).toEqual(["c0"]);
  });
  it("opens the record an app asked for at its table, and nothing for a table or record that isn't there", async () => {
    const { server, collections } = setup();
    server.on("POST", `${OPS}/collectionRecords`, (call: Call) => {
      const body = call.body as { tableId: string; recordId?: string };
      if (body.recordId === undefined) return records(["n0", "n1"], null);
      return records(body.recordId === "n1" ? ["n1"] : [], null);
    });
    expect(await collections.openRecordAt(D, "t-notes", "n1")).toBe(true);
    expect(collections.view()).toMatchObject({
      datasetId: D,
      tableId: "t-notes",
      opened: { tableId: "t-notes", record: { id: "n1" } },
    });
    collections.closeRecord();
    expect(await collections.openRecordAt(D, "t-notes", "gone")).toBe(false);
    expect(await collections.openRecordAt(D, "t-missing", "n1")).toBe(false);
  });
});

describe("teardown", () => {
  it("paints nothing from an answer that arrives after a workspace switch", async () => {
    const { server, stores, collections } = setup();
    const held = deferred<Answer>();
    server.on("POST", `${OPS}/collectionRecords`, () => held.promise);
    const open = collections.open(D);
    await sent(server, 2);
    let painted = 0;
    collections.subscribe(() => painted++);
    appTeardown(stores).open("ws-2");
    expect(collections.view()).toBeNull();
    expect(painted).toBe(1);
    held.resolve(records(["late"], null));
    await open;
    expect(collections.view()).toBeNull();
    expect(collections.state().collections).toBeNull();
    expect(painted).toBe(1);
  });

  it("drops what it read before Sign out's delete, and at a 401", async () => {
    for (const end of ["sign-out", "401"] as const) {
      let atDelete: unknown = "not run";
      const { server, account, collections } = await signedInStore(async (leave, collections) => {
        atDelete = collections.view();
        await leave();
      });
      expect(names(collections.view()?.rows), end).toEqual(["a0", "a1"]);
      if (end === "sign-out") {
        await account.signOut();
        expect(atDelete, end).toBeNull();
      } else {
        server.on("POST", `${OPS}/collectionRecords`, { status: 401 });
        await collections.more();
      }
      expect(account.state().status, end).toBe("signed-out");
      expect(collections.view(), end).toBeNull();
    }
  });
});

describe("a record's change", () => {
  const KEY = recordKey(D, "t-people", "a0");
  const EDIT = `${OPS}/collectionEdit`;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  /** A store open on record `a0`. */
  async function onRecord() {
    const f = setup();
    pages(f.server);
    await f.collections.open(D);
    f.collections.openRecord(f.collections.view()!.rows[0]!);
    return f;
  }
  const state = (collections: WorkspaceCollections) => collections.changes().get(KEY)?.state;
  /** Waits until the record's change has an answer. */
  async function answered(collections: WorkspaceCollections) {
    while (state(collections)?.kind === "saving") await new Promise((done) => setTimeout(done, 0));
  }
  const edits = (server: ReturnType<typeof testServer>) =>
    server.calls.filter((call) => call.path === EDIT).map((call) => call.body);
  /** Opens the field's editor and saves `value` at once. */
  const change = (collections: WorkspaceCollections, fieldId: string, value: RecordValue) => {
    const edit = collections.edit(fieldId);
    if (edit) collections.change(edit, value);
  };
  const page = (
    rows: unknown[],
    files: Record<string, string> = {},
    relations: Record<string, Record<string, string>> = {},
  ) => ok({ status: "ready", rows, nextCursor: null, files, relations });

  it("sends the field's change with a random key and the rules' stamp, then shows it saved, with Undo", async () => {
    const { server, collections } = await onRecord();
    server.on(
      "POST",
      EDIT,
      ok({ saved: { version: 2, priorValue: "a0" } }),
      ok({ saved: { version: 3, priorValue: "Maya" } }),
    );
    change(collections, "f-name", "Maya");
    expect(state(collections)).toEqual({ kind: "saving" });
    await answered(collections);
    const [sent] = edits(server) as [Record<string, unknown>];
    expect(sent).toEqual({
      datasetId: D,
      tableId: "t-people",
      recordId: "a0",
      fieldId: "f-name",
      value: "Maya",
      expectedVersion: 1,
      revision: 3,
      revisionSha256: SHA,
      idempotencyKey: expect.stringMatching(UUID),
    });
    expect(state(collections)).toEqual({ kind: "saved", version: 2, priorValue: "a0" });
    const shown = { id: "a0", version: 2, values: { "f-name": "Maya" } };
    expect(collections.view()?.opened?.record).toEqual(shown);
    expect(collections.view()?.rows[0]).toEqual(shown);
    expect(canUndo(collections.changes().get(KEY))).toBe(true);

    // Undo: the prior value at the saved version, under the same stamp, with a new key.
    collections.undo(KEY);
    await answered(collections);
    const undo = edits(server)[1] as Record<string, unknown>;
    expect(undo).toMatchObject({ value: "a0", expectedVersion: 2, revision: 3 });
    expect(undo.idempotencyKey).not.toBe(sent.idempotencyKey);
    expect(collections.view()?.opened?.record).toEqual({
      id: "a0",
      version: 3,
      values: { "f-name": "a0" },
    });
    // An Undo has no Undo of its own.
    expect(canUndo(collections.changes().get(KEY))).toBe(false);
  });

  it("keeps a change that got no answer, and Try again sends it with the same key and stamp", async () => {
    const { server, collections } = await onRecord();
    server.on("POST", EDIT, "offline", { status: 503 }, ok({ saved: { version: 2 } }));
    change(collections, "f-name", "Maya");
    await answered(collections);
    expect(state(collections)).toEqual({ kind: "failed", problem: "offline" });
    // The record shows what the server last said.
    expect(collections.view()?.opened?.record.values).toEqual({ "f-name": "a0" });
    collections.retry(KEY);
    await answered(collections);
    expect(state(collections)).toEqual({ kind: "failed", problem: "server-busy" });
    collections.retry(KEY);
    await answered(collections);
    expect(state(collections)).toEqual({ kind: "saved", version: 2 });
    const [first, ...tries] = edits(server);
    expect(tries).toEqual([first, first]);
  });

  it("shows a refusal and a rules change, and Discard drops either", async () => {
    const { server, collections } = await onRecord();
    const refusal = { code: "stale_record", message: "This record changed." };
    server.on("POST", EDIT, ok({ refused: refusal }), ok({ rulesChanged: true }));
    change(collections, "f-name", "Maya");
    await answered(collections);
    expect(state(collections)).toEqual({ kind: "refused", ...refusal });
    collections.discard(KEY);
    expect(collections.changes().size).toBe(0);
    change(collections, "f-name", "Maya");
    await answered(collections);
    expect(state(collections)).toEqual({ kind: "rulesChanged" });
    // Try again is only for a change with no answer.
    collections.retry(KEY);
    expect(edits(server)).toHaveLength(2);
  });

  it("keeps a confirmed edit over an older read that lands after it, from the table or Reload", async () => {
    const { server, collections } = await onRecord();
    const held = deferred<Answer>();
    server.on("POST", `${OPS}/collectionRecords`, () => held.promise);
    const refresh = collections.reload();
    await sent(server, 4);
    server.on("POST", EDIT, ok({ saved: { version: 2, priorValue: "a0" } }));
    change(collections, "f-name", "Maya");
    await answered(collections);
    held.resolve(records(["a0", "a1"], null));
    await refresh;
    const saved = { id: "a0", version: 2, values: { "f-name": "Maya" } };
    expect(collections.view()?.rows).toEqual([
      saved,
      { id: "a1", version: 1, values: { "f-name": "a1" } },
    ]);
    expect(collections.view()?.opened?.record).toEqual(saved);
    server.on(
      "POST",
      `${OPS}/collectionRecords`,
      page([{ id: "a0", version: 1, values: { "f-name": "a0" } }]),
    );
    expect(await collections.reloadRecord()).toBe(true);
    expect(collections.view()?.opened?.record).toEqual(saved);
    expect(collections.view()?.rows[0]).toEqual(saved);
  });

  it("drops a change, and its late answer, at a workspace switch", async () => {
    const { server, stores, collections } = await onRecord();
    const held = deferred<Answer>();
    server.on("POST", EDIT, () => held.promise);
    change(collections, "f-name", "Maya");
    await sent(server, 3);
    appTeardown(stores).open("ws-2");
    expect(collections.changes().size).toBe(0);
    let painted = 0;
    collections.subscribe(() => painted++);
    held.resolve(ok({ saved: { version: 2 } }));
    await new Promise((done) => setTimeout(done, 0));
    expect(collections.changes().size).toBe(0);
    expect(collections.view()).toBeNull();
    expect(painted).toBe(0);
  });
});

describe("a new record and a deletion", () => {
  const CREATE = `${OPS}/collectionCreate`;
  const DELETE = `${OPS}/collectionDelete`;
  const EDIT = `${OPS}/collectionEdit`;
  const RECORDS = `${OPS}/collectionRecords`;
  const NEW = newRecordKey(D, "t-people");
  const A0 = recordKey(D, "t-people", "a0");
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const row = (id: string, version = 1, name = id) => ({ id, version, values: { "f-name": name } });
  // The server's starting values, which the create's answer doesn't carry.
  const N1 = { id: "n1", version: 1, values: { "f-name": "", "f-paid": true } };
  const created = ok({ saved: { id: "n1", version: 1 } });
  const bodies = (server: ReturnType<typeof testServer>, path: string) =>
    server.calls.filter((call) => call.path === path).map((call) => call.body);
  const tick = () => new Promise((done) => setTimeout(done, 0));
  /** The server's People in key order, read two at a time, or one by its key. */
  const people =
    (stored: Map<string, unknown>) =>
    (call: Call): Answer => {
      const body = call.body as { after?: { id: string }; recordId?: string };
      const ids = [...stored.keys()].sort();
      const all = ids.map((id) => stored.get(id));
      if (body.recordId !== undefined)
        return ok({
          status: "ready",
          rows: stored.has(body.recordId) ? [stored.get(body.recordId)] : [],
          nextCursor: null,
          files: {},
          relations: {},
        });
      const start = body.after ? ids.indexOf(body.after.id) + 1 : 0;
      const last = start + 2 < ids.length ? ids[start + 1]! : null;
      return ok({
        status: "ready",
        rows: all.slice(start, start + 2),
        nextCursor: last === null ? null : { id: last, value: last },
        files: {},
        relations: {},
      });
    };
  /** Saves `record` on the server, then answers that it saved. */
  const adds =
    (stored: Map<string, unknown>, record: { id: string } = N1, answer: Answer = created) =>
    () => {
      stored.set(record.id, record);
      return answer;
    };
  const deletes = (stored: Map<string, unknown>) => (call: Call) => {
    stored.delete((call.body as { recordId: string }).recordId);
    return ok({ saved: {} });
  };
  async function onList() {
    const f = setup();
    const stored = new Map<string, unknown>(["a0", "a1", "a2"].map((id) => [id, row(id)]));
    f.server.on("POST", RECORDS, people(stored));
    await f.collections.open(D);
    return { ...f, stored };
  }
  async function onRecord() {
    const f = await onList();
    f.collections.openRecord(f.collections.view()!.rows[0]!);
    return f;
  }
  async function settled(collections: WorkspaceCollections, key: string) {
    while (collections.actions().get(key)?.state.kind === "saving") await tick();
  }
  async function read(collections: WorkspaceCollections) {
    while (collections.view()?.reading) await tick();
  }

  it("adds a record with a random key and the rules' stamp, lists it first, and opens it as the server has it", async () => {
    const { server, collections, stored } = await onList();
    server.on("POST", CREATE, adds(stored));
    expect(await collections.create()).toBe(true);
    expect(bodies(server, CREATE)).toEqual([
      {
        datasetId: D,
        tableId: "t-people",
        revision: 3,
        revisionSha256: SHA,
        idempotencyKey: expect.stringMatching(UUID),
      },
    ]);
    expect(bodies(server, RECORDS).at(-1)).toEqual({
      datasetId: D,
      tableId: "t-people",
      recordId: "n1",
    });
    expect(collections.view()?.rows[0]).toEqual(N1);
    expect(names(collections.view()?.rows)).toEqual(["n1", "a0", "a1"]);
    expect(collections.view()?.opened).toEqual({
      tableId: "t-people",
      record: N1,
      files: {},
      relations: {},
    });
    expect(collections.actions().size).toBe(0);
  });

  it("keeps a new record that got no answer, and Try again sends the same key and stamp", async () => {
    const { server, collections, stored } = await onList();
    server.on("POST", CREATE, "offline", adds(stored));
    expect(await collections.create()).toBe(false);
    expect(collections.actions().get(NEW)?.state).toEqual({ kind: "failed", problem: "offline" });
    // It may have saved, so another waits for Try again or Discard.
    expect(await collections.create()).toBe(false);
    expect(bodies(server, CREATE)).toHaveLength(1);
    expect(await collections.retryAction(NEW)).toBe(true);
    const [first, again] = bodies(server, CREATE);
    expect(again).toEqual(first);
    expect(collections.view()?.opened?.record.id).toBe("n1");
  });

  it("deletes the open record, drops its row, and keeps a read that started before from showing it", async () => {
    const { server, collections, stored } = await onRecord();
    const answer = people(stored);
    const late = deferred<void>();
    let first = true;
    server.on("POST", RECORDS, (call: Call) => {
      const now = answer(call);
      if (!first) return now;
      first = false;
      return late.promise.then(() => now);
    });
    server.on("POST", DELETE, deletes(stored));
    const reading = collections.reload();
    await sent(server, 4);
    collections.remove();
    await settled(collections, A0);
    expect(bodies(server, DELETE)).toEqual([
      {
        datasetId: D,
        tableId: "t-people",
        recordId: "a0",
        expectedVersion: 1,
        revision: 3,
        revisionSha256: SHA,
        idempotencyKey: expect.stringMatching(UUID),
      },
    ]);
    expect(collections.actions().get(A0)?.state).toEqual({ kind: "saved" });
    // Its screen takes no change and no second deletion.
    expect(collections.edit("f-name")).toBeNull();
    collections.remove();
    expect(bodies(server, DELETE)).toHaveLength(1);
    late.resolve();
    await reading;
    await read(collections);
    expect(names(collections.view()?.rows)).toEqual(["a1", "a2"]);
  });

  it("deletes nothing while a change to the record saves, and changes nothing while it deletes", async () => {
    const { server, collections } = await onRecord();
    const held = deferred<Answer>();
    server.on("POST", EDIT, () => held.promise);
    server.on("POST", DELETE, ok({ saved: {} }));
    collections.change(collections.edit("f-name")!, "Maya");
    collections.remove();
    expect(bodies(server, DELETE)).toHaveLength(0);
    held.resolve(ok({ saved: { version: 2 } }));
    while (collections.changes().get(A0)?.state.kind === "saving") await tick();
    collections.remove();
    expect(collections.edit("f-name")).toBeNull();
    await settled(collections, A0);
    // At the version the saved change left it.
    expect(bodies(server, DELETE)).toEqual([expect.objectContaining({ expectedVersion: 2 })]);
    expect(collections.changes().size).toBe(0);
  });

  it("lands neither a new record nor a deletion after a workspace switch", async () => {
    const { server, stores, collections } = await onRecord();
    const create = deferred<Answer>();
    const remove = deferred<Answer>();
    server.on("POST", CREATE, () => create.promise);
    server.on("POST", DELETE, () => remove.promise);
    collections.remove();
    const adding = collections.create();
    await sent(server, 4);
    appTeardown(stores).open("ws-2");
    expect(collections.actions().size).toBe(0);
    let painted = 0;
    collections.subscribe(() => painted++);
    create.resolve(created);
    remove.resolve(ok({ saved: {} }));
    expect(await adding).toBe(false);
    await new Promise((done) => setTimeout(done, 0));
    expect(collections.actions().size).toBe(0);
    expect(collections.view()).toBeNull();
    expect(painted).toBe(0);
  });
});

describe("search, sort, and relation labels", () => {
  it("forwards search and sort, resets query on table switch, and handles unsupported-query without clearing the description", async () => {
    const { server, collections } = setup();
    pages(server);
    await collections.open(D);
    await collections.setQuery({ search: "Ana", sort: { fieldId: "f-name", direction: "desc" } });
    expect(server.calls.at(-1)?.body).toEqual({
      datasetId: D,
      tableId: "t-people",
      search: "Ana",
      sort: { fieldId: "f-name", direction: "desc" },
    });
    await collections.more();
    expect(server.calls.at(-1)?.body).toEqual({
      datasetId: D,
      tableId: "t-people",
      after: { id: "a1", value: "a1" },
      search: "Ana",
      sort: { fieldId: "f-name", direction: "desc" },
    });
    server.on(
      "POST",
      `${OPS}/collectionRecords`,
      ok({ status: "refused", reason: "unsupported-query" }),
    );
    await collections.setQuery({ search: "Custom" });
    expect(collections.view()).toMatchObject({
      description: { name: "Registrations" },
      queryUnsupported: true,
      refused: false,
      rows: [],
    });
    pages(server);
    await collections.setQuery({ search: "", sort: null });
    expect(collections.view()?.queryUnsupported).toBe(false);
    expect(names(collections.view()?.rows)).toEqual(["a0", "a1"]);
    await collections.chooseTable("t-notes");
    expect(collections.view()).toMatchObject({ search: "", sort: null });
  });
});

describe("warm-up and touch-down prefetch", () => {
  it("joins a touch-down prefetch on open, clears prior search on reopen, re-describes on later reopen, and drops prefetch on teardown", async () => {
    const { server, stores, collections } = setup();
    const described = deferred<Answer>();
    server.on("POST", `${OPS}/collection`, () => described.promise, description);
    server.on(
      "POST",
      `${OPS}/collectionRecords`,
      records(["a0", "a1"], null, { "f-name": { '"a0"': "Alpha" } }),
    );
    collections.prefetch(D);
    await sent(server, 1);
    const opening = collections.open(D);
    expect(server.calls.filter((call) => call.path.endsWith("/collection"))).toHaveLength(1);
    described.resolve(description);
    await opening;
    expect(names(collections.view()?.rows)).toEqual(["a0", "a1"]);
    expect(collections.view()?.relations).toEqual({ "f-name": { '"a0"': "Alpha" } });

    // Reopening a previously filtered Collection via prefetch resets search/sort and clears held filtered rows first.
    await collections.setQuery({ search: "a0" });
    collections.close(D);
    const reopened = deferred<Answer>();
    server.on("POST", `${OPS}/collection`, () => reopened.promise);
    pages(server);
    const beforeReopen = server.calls.length;
    collections.prefetch(D);
    await sent(server, beforeReopen + 1);
    const reopenFromSearch = collections.open(D);
    expect(collections.view()?.search).toBe("");
    expect(collections.view()?.sort).toBeNull();
    expect(collections.view()?.rows).toEqual([]);
    reopened.resolve(description);
    await reopenFromSearch;
    expect(names(collections.view()?.rows)).toEqual(["a0", "a1"]);
    expect(server.calls.filter((call) => call.path.endsWith("/collection"))).toHaveLength(2);

    // Closing and reopening still re-reads description first.
    const describeBefore = server.calls.filter((call) => call.path.endsWith("/collection")).length;
    collections.close(D);
    server.on("POST", `${OPS}/collection`, description);
    await collections.open(D);
    expect(server.calls.filter((call) => call.path.endsWith("/collection"))).toHaveLength(
      describeBefore + 1,
    );
    collections.close(D);

    // A cancelled press whose prefetch already finished is never reused on a later open.
    server.on("POST", `${OPS}/collection`, description, { status: 404, body: { ok: false } });
    await collections.prefetch(D);
    await collections.open(D);
    expect(collections.view()?.problem).toEqual({ cause: "refused", more: false });
    expect(collections.view()?.rows).toEqual([]);
    collections.close(D);

    // Refused prefetch clears held view, while 413 keeps held view.
    server.on("POST", `${OPS}/collection`, description);
    await collections.open(D);
    collections.close(D);
    server.on("POST", `${OPS}/collection`, { status: 413, body: { ok: false } });
    await collections.prefetch(D);
    const hold413 = deferred<Answer>();
    server.on("POST", `${OPS}/collection`, () => hold413.promise);
    const reopen413 = collections.open(D);
    expect(names(collections.view()?.rows)).toEqual(["a0", "a1"]);
    hold413.resolve(description);
    await reopen413;
    collections.close(D);

    server.on("POST", `${OPS}/collection`, { status: 403, body: { ok: false } });
    await collections.prefetch(D);
    const hold403 = deferred<Answer>();
    server.on("POST", `${OPS}/collection`, () => hold403.promise);
    const reopen403 = collections.open(D);
    expect(collections.view()?.rows).toEqual([]);
    hold403.resolve(description);
    await reopen403;
    collections.close(D);

    // A completed prefetch whose records answer is refused ("no-read") also clears held rows.
    server.on("POST", `${OPS}/collection`, description);
    server.on("POST", `${OPS}/collectionRecords`, ok({ status: "refused", reason: "no-read" }));
    await collections.prefetch(D);
    const holdOffline = deferred<Answer>();
    server.on("POST", `${OPS}/collection`, () => holdOffline.promise);
    const reopenRefused = collections.open(D);
    expect(collections.view()?.rows).toEqual([]);
    holdOffline.resolve({ status: 503, body: { ok: false } });
    await reopenRefused;
    collections.close(D);
    pages(server);

    // Pressing another Collection aborts the previous in-flight prefetch before records.
    const D2 = "00000000-0000-4000-8000-000000000002";
    const slowA = deferred<Answer>();
    const slowB = deferred<Answer>();
    server.on(
      "POST",
      `${OPS}/collection`,
      () => slowA.promise,
      () => slowB.promise,
    );
    const prefetchA = collections.prefetch(D);
    const callA = server.calls.at(-1)!;
    const prefetchB = collections.prefetch(D2);
    expect(callA.signal.aborted).toBe(true);
    slowA.resolve(description);
    appTeardown(stores).hide("ws-1");
    slowB.resolve(description);
    await Promise.all([prefetchA, prefetchB]);
    expect(collections.view()).toBeNull();
  });
});
