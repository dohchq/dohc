import { describe, expect, it, vi } from "vitest";
import { appTeardown } from "../apps/appStore";
import { createScopedEnds } from "../pages/pageLive";
import { createAccount } from "../server/account";
import { signedIn } from "../server/testApps";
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
  recordKey,
  type WorkspaceCollections,
} from "./collectionStore";

const D = "00000000-0000-4000-8000-000000000001";
const OPS = "/sync/ws-1/ops";
const SHA = "a".repeat(64);
const HISTORY = "1".repeat(64);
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
  fields: [
    field("f-name", "Name", "text", true),
    field("f-paid", "Paid", "checkbox", false),
    field("f-note", "Note", "text", true),
  ],
  createFields: [],
  canRead: tableId !== "t-notes",
  canCreate: true,
  canDelete: true,
});
const description: Answer = {
  status: 200,
  body: {
    ok: true,
    result: {
      datasetId: D,
      name: "Registrations",
      revision: 3,
      revisionSha256: SHA,
      history: HISTORY,
      supportsDeleteHistory: true,
      tables: [table("t-people", "People"), table("t-notes", "Notes")],
    },
  },
};
/** Every read names the list's one history. */
const ok = (result: object): Answer => ({
  status: 200,
  body: { ok: true, result: { ...result, history: HISTORY } },
});
const records = (names: string[], next: string | null): Answer =>
  ok({
    status: "ready",
    rows: names.map((name) => ({ id: name, version: 1, values: { "f-name": name } })),
    nextCursor: next === null ? null : { id: next, value: next },
    files: {},
    relations: {},
  });
const names = (rows: readonly { id: unknown }[] | undefined) => rows?.map((row) => row.id);
/** Waits until the server has had `count` requests. */
async function sent(server: ReturnType<typeof testServer>, count: number) {
  while (server.calls.length < count) await new Promise((done) => setTimeout(done, 0));
}

function setup() {
  const server = testServer();
  const collections = createWorkspaceCollections(signedIn(server), "ws-1", createScopedEnds());
  server.on("POST", `${OPS}/collection`, description);
  return { server, collections };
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
  collections = createWorkspaceCollections(state.signIn, "ws-1", stores);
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

describe("a Collection's records", () => {
  it("keeps the new app’s record when the expired app’s Collection read finishes last", async () => {
    const { server, collections } = setup();
    const slow = deferred<Answer>();
    server.on("POST", `${OPS}/collection`, () => slow.promise, description);
    server.on("POST", `${OPS}/collectionRecords`, ({ body }) => {
      const { recordId } = body as { recordId?: string };
      return records(recordId ? [recordId] : ["a0", "a1"], null);
    });
    let current = true;
    const first = collections.openRecordAt(D, "t-people", "a0", () => current);
    await sent(server, 1);
    current = false;
    expect(await collections.openRecordAt(D, "t-people", "a1", () => true)).toBe(true);
    slow.resolve(description);
    const opened = await first;
    expect(collections.view()?.opened?.record.id).toBe("a1");
    expect(opened).toBe(false);
  });

  it("drops a record response after its app has closed", async () => {
    const { server, collections } = setup();
    const slow = deferred<Answer>();
    server.on("POST", `${OPS}/collectionRecords`, records(["a0"], null), () => slow.promise);
    let current = true;
    const first = collections.openRecordAt(D, "t-people", "a0", () => current);
    await sent(server, 3);
    current = false;
    slow.resolve(records(["a0"], null));
    expect(await first).toBe(false);
    expect(collections.view()?.opened).toBeNull();
  });

  it("says when storage is full, and keeps other failures as they were", async () => {
    const { server, collections } = setup();
    const failed = async (code: string) => {
      server.on("POST", `${OPS}/collectionRecords`, { status: 503, body: { ok: false, code } });
      await collections.open(D);
      await collections.reload();
      return collections.view()?.problem;
    };
    expect(await failed("dataset_storage_full")).toEqual({ cause: "storage-full", more: false });
    expect(await failed("server_busy")).toEqual({ cause: "server-busy", more: false });
  });

  it("says when storage is full as one record reloads", async () => {
    const { server, collections } = setup();
    server.on("POST", `${OPS}/collectionRecords`, records(["a0"], null));
    await collections.open(D);
    collections.openRecord(collections.view()!.rows[0]!);
    server.on("POST", `${OPS}/collectionRecords`, {
      status: 503,
      body: { ok: false, code: "dataset_storage_full" },
    });
    expect(await collections.reloadRecord()).toBe(false);
    expect(collections.view()?.problem?.cause).toBe("storage-full");
  });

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

  it("pins a widget's filters and table through paging, temporary search and reload", async () => {
    const { server, collections } = setup();
    pages(server);
    const filters = [{ fieldId: "f-paid", value: false }];
    const target = { tableId: "t-people", kind: "table", filters, search: " fair " } as const;
    await collections.open(D, target);
    await collections.more();
    await collections.setQuery({ search: "shop" });
    await collections.chooseTable("t-notes");
    await collections.reload();
    expect(collections.view()?.tableId).toBe("t-people");
    const reads = server.calls
      .filter((c) => c.path === OPS + "/collectionRecords")
      .map((c) => c.body);
    const saved = { datasetId: D, tableId: "t-people", search: " fair ", filters };
    const temporary = { ...saved, search: "shop" };
    expect(reads).toEqual([
      saved,
      { ...saved, after: { id: "a1", value: "a1" } },
      temporary,
      temporary,
    ]);
    collections.close(D);
    for (const bad of [
      { filters: [{ fieldId: "gone", value: 0 }] },
      { kind: "calendar" as const, field: "f-paid" },
    ]) {
      await collections.open(D, { ...target, ...bad });
      expect(collections.view()).toMatchObject({ rows: [], queryUnsupported: true });
      expect(server.calls.at(-1)?.path).toBe(OPS + "/collection");
    }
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
});

describe("teardown", () => {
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
  const again = (collections: WorkspaceCollections) =>
    collections.sendAgain(collections.unsent()[0]!.id);
  const edits = (server: ReturnType<typeof testServer>) =>
    server.calls.filter((call) => call.path === EDIT).map((call) => call.body);
  /** Opens the field's editor and saves `value` at once. */
  const change = (collections: WorkspaceCollections, fieldId: string, value: RecordValue) => {
    const edit = collections.edit(fieldId);
    if (edit) collections.change(edit, value);
  };
  const page = (rows: unknown[]) =>
    ok({ status: "ready", rows, nextCursor: null, files: {}, relations: {} });

  it("rechecks membership after an edit when the only criterion is a filter", async () => {
    const { server, collections } = setup();
    const filters = [{ fieldId: "f-name", value: "a0" }];
    server.on("POST", OPS + "/collectionRecords", records(["a0"], null), records([], null));
    server.on("POST", EDIT, ok({ saved: { version: 2, priorValue: "a0" } }));
    await collections.open(D, { tableId: "t-people", kind: "table", filters });
    collections.openRecord(collections.view()!.rows[0]!);
    change(collections, "f-name", "Maya");
    await answered(collections);
    while (collections.view()?.reading) await new Promise((done) => setImmediate(done));
    expect(server.calls.at(-1)?.body).toMatchObject({ filters });
    expect(collections.view()?.rows).toEqual([]);
    expect(collections.view()?.opened?.record.values["f-name"]).toBe("Maya");
  });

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
      history: HISTORY,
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
    await again(collections);
    await answered(collections);
    expect(state(collections)).toEqual({ kind: "failed", problem: "server-busy" });
    await again(collections);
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
    expect(await collections.discard(KEY)).toBe(true);
    expect(collections.changes().size).toBe(0);
    change(collections, "f-name", "Maya");
    await answered(collections);
    // It may have saved, but the new rules take no replay of it.
    expect(state(collections)).toEqual({ kind: "failed", problem: null });
    expect(collections.unsent()).toMatchObject([{ check: true, why: { kind: "rulesChanged" } }]);
    expect(await again(collections)).toBe("kept");
    expect(edits(server)).toHaveLength(2);
  });

  it.each<[string, Answer, boolean]>([
    ["got no answer", "offline", false],
    [
      "was refused",
      ok({ refused: { code: "stale_record", message: "This record changed." } }),
      true,
    ],
    ["met new rules", ok({ rulesChanged: true }), false],
  ])("keeps a change that %s until it saves or is discarded", async (_, answer, retypes) => {
    const { server, collections } = await onRecord();
    const other = collections.edit("f-note")!;
    server.on("POST", EDIT, answer, ok({ saved: { version: 2, priorValue: "a0" } }));
    change(collections, "f-name", "Maya");
    await answered(collections);
    const kept = collections.changes().get(KEY);
    expect(collections.edit("f-note")).toBeNull();
    collections.change(other, "Vegetarian");
    expect(collections.changes().get(KEY)).toStrictEqual(kept);
    expect(edits(server)).toHaveLength(1);
    // Its own field can be entered again once it can't have saved, and then the others can too.
    if (!retypes) {
      expect(collections.edit("f-name")).toBeNull();
      await collections.discard(KEY);
    }
    change(collections, "f-name", "Maya R");
    await answered(collections);
    expect(state(collections)?.kind).toBe("saved");
    expect(collections.edit("f-note")).not.toBeNull();
  });

  it("doesn't save over a newer value the person hasn't seen when a refused change is entered again", async () => {
    const { server, collections } = await onRecord();
    const refused = ok({ refused: { code: "constraint", message: "Too short." } });
    server.on("POST", EDIT, refused, ok({ saved: { version: 2, priorValue: "a0" } }));
    change(collections, "f-name", "Maya");
    await answered(collections);
    server.on(
      "POST",
      `${OPS}/collectionRecords`,
      page([{ id: "a0", version: 2, values: { "f-name": "Zoe" } }]),
    );
    await collections.reload();
    expect(collections.view()?.opened?.record.version).toBe(2);
    change(collections, "f-name", "Maya R");
    await answered(collections);
    expect(edits(server)).toEqual([
      expect.objectContaining({ value: "Maya", expectedVersion: 1 }),
      expect.objectContaining({ value: "Maya R", expectedVersion: 1 }),
    ]);
  });

  it("says whether it took a change, so an editor whose home was closed stays open", async () => {
    const { server, collections } = await onRecord();
    server.on("POST", EDIT, ok({ saved: { version: 2, priorValue: "a0" } }));
    const edit = collections.edit("f-name")!;
    expect(collections.change(edit, "Maya")).toBe("taken");
    await answered(collections);
    const again = collections.edit("f-name")!;
    collections.stop();
    expect(collections.change(again, "Maya R")).toBe("gone");
    expect(edits(server)).toHaveLength(1);
  });

  it("keeps a refused change through Reload, and enters it again over the record it read", async () => {
    const { server, collections } = await onRecord();
    const refused = ok({ refused: { code: "stale_record", message: "This record changed." } });
    server.on("POST", EDIT, refused, ok({ saved: { version: 3, priorValue: "Zoe" } }));
    change(collections, "f-name", "Maya");
    await answered(collections);
    server.on(
      "POST",
      `${OPS}/collectionRecords`,
      page([{ id: "a0", version: 2, values: { "f-name": "Zoe" } }]),
    );
    const kept = collections.changes().get(KEY)!;
    expect(await collections.reloadRecord()).toBe(true);
    // A refused deletion's Reload stops here: the field still shows what was typed.
    expect(collections.changes().get(KEY)).toStrictEqual(kept);
    expect(collections.reopen(kept)).toBe(true);
    // Its editor says the record holds Zoe now, until this change is sent or dropped.
    expect(kept.reread).toBeUndefined();
    expect(collections.changes().get(KEY)).toMatchObject({
      change: { value: "Maya", expectedVersion: 2 },
      reread: true,
    });
    expect(collections.edit("f-name")?.from).toMatchObject({ value: "Zoe", expectedVersion: 2 });
    change(collections, "f-name", "Maya R");
    await answered(collections);
    expect(edits(server).at(-1)).toMatchObject({ value: "Maya R", expectedVersion: 2 });
    expect(state(collections)?.kind).toBe("saved");
  });

  it("keeps a change whose field takes no change after Reload, for the person to copy or discard", async () => {
    const { server, collections } = await onRecord();
    server.on("POST", EDIT, ok({ rulesChanged: true }));
    change(collections, "f-name", "Maya");
    await answered(collections);
    const kept = collections.changes().get(KEY)!;
    const locked = table("t-people", "People");
    locked.fields = locked.fields.map((f) =>
      f.fieldId === "f-name" ? { ...f, editable: false } : f,
    );
    server.on(
      "POST",
      `${OPS}/collection`,
      ok({
        datasetId: D,
        name: "Registrations",
        revision: 4,
        revisionSha256: SHA,
        tables: [locked],
      }),
    );
    server.on(
      "POST",
      `${OPS}/collectionRecords`,
      page([{ id: "a0", version: 1, values: { "f-name": "a0" } }]),
    );
    expect(await collections.reloadRecord()).toBe(true);
    expect(collections.reopen(kept)).toBe(false);
    expect(collections.changes().get(KEY)).toStrictEqual(kept);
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
});

describe("a new record and a deletion", () => {
  const CREATE = `${OPS}/collectionCreate`;
  const DELETE = `${OPS}/collectionDelete`;
  const deleted = { status: 200, body: { ok: true, result: { saved: {} } } };
  const remove = (collections: WorkspaceCollections) =>
    collections.deleteIntent(collections.view()!.opened!, () => true)?.();
  const EDIT = `${OPS}/collectionEdit`;
  const RECORDS = `${OPS}/collectionRecords`;
  const A0 = recordKey(D, "t-people", "a0");
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const row = (id: string) => ({ id, version: 1, values: { "f-name": id } });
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
  const adds = (stored: Map<string, unknown>) => () => {
    stored.set(N1.id, N1);
    return created;
  };
  const deletes = (stored: Map<string, unknown>) => (call: Call) => {
    stored.delete((call.body as { recordId: string }).recordId);
    return deleted;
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

  const updated = (patch: object) =>
    ok({
      datasetId: D,
      name: "Registrations",
      revision: 3,
      revisionSha256: SHA,
      supportsDeleteHistory: true,
      tables: [table("t-people", "People")],
      ...patch,
    });
  const same = () => true;
  it("only discards the delete result that was on screen", async () => {
    const { collections, server } = await onRecord();
    server.on("POST", DELETE, { status: 404 }, { status: 404 });
    await remove(collections);
    const first = collections.actions().get(A0);
    if (first?.kind !== "delete") throw Error("Missing attempt");
    expect(await collections.retryAction(first, same)).toBe(false);
    const latest = collections.actions().get(A0);
    if (latest?.kind !== "delete") throw Error("Missing retry");
    expect(latest).not.toBe(first);
    collections.discardAction(A0, first);
    expect(collections.actions().get(A0)).toBe(latest);
    collections.discardAction(A0, latest);
    expect(collections.actions().has(A0)).toBe(false);
    expect(bodies(server, DELETE)).toHaveLength(2);
  });
  it("retires a retry on a denied single-record read even if access returns", async () => {
    const { collections, server, stored } = await onRecord();
    server.on("POST", DELETE, { status: 404 }, deleted);
    await remove(collections);
    server.on("POST", RECORDS, { status: 404 }, people(stored));
    expect(await collections.reloadRecord()).toBe(false);
    await collections.reload();
    const attempt = collections.actions().get(A0);
    if (attempt?.kind !== "delete") throw Error("Missing attempt");
    expect(await collections.retryAction(attempt, same)).toBe(false);
    expect(bodies(server, DELETE)).toHaveLength(1);
    expect(collections.actions().get(A0)).toMatchObject({ retired: true, uncertain: true });
  });
  it("does not treat another record as evidence the delete target is absent", async () => {
    const { collections, server } = await onRecord();
    server.on("POST", DELETE, { status: 404 }, deleted);
    await remove(collections);
    const attempt = collections.actions().get(A0);
    if (attempt?.kind !== "delete") throw Error("Missing attempt");
    server.on("POST", RECORDS, records(["a1"], null));
    expect(await collections.retryAction(attempt, same)).toBe(false);
    expect(bodies(server, DELETE)).toHaveLength(1);
  });
  it.each(["no-read", "downgrade", "changed row", "compatible"])(
    "observes %s during a backgrounded retry without sending or navigating",
    async (result) => {
      const { collections, server, stored } = await onRecord();
      server.on("POST", DELETE, { status: 404 }, deleted);
      await remove(collections);
      const action = collections.actions().get(A0);
      if (action?.kind !== "delete") throw Error("Missing attempt");
      const held = deferred<Answer>();
      if (result === "downgrade")
        server.on("POST", `${OPS}/collection`, () => held.promise, updated({}));
      else server.on("POST", RECORDS, () => held.promise, people(stored));
      let visible = true;
      const retry = collections.retryAction(action, () => visible);
      await sent(server, result === "downgrade" ? 4 : 5);
      visible = false;
      held.resolve(
        result === "downgrade"
          ? updated({ supportsDeleteHistory: false })
          : result === "no-read"
            ? ok({ status: "refused", reason: "no-read" })
            : ok({
                status: "ready",
                rows: [{ ...row("a0"), version: result === "changed row" ? 2 : 1 }],
                files: {},
                relations: {},
                nextCursor: null,
              }),
      );
      expect(await retry).toBe(false);
      expect(bodies(server, DELETE)).toHaveLength(1);
      await collections.reload();
      const latest = collections.actions().get(A0);
      if (latest?.kind !== "delete") throw Error("Missing attempt");
      expect(latest.uncertain).toBe(true);
      if (result !== "compatible")
        expect(latest.state.kind).toBe(result === "changed row" ? "recordChanged" : "unconfirmed");
      expect(await collections.retryAction(latest, same)).toBe(result === "compatible");
    },
  );
  it("retires a refused retry even when it answers after backgrounding", async () => {
    const { collections, server } = await onRecord();
    const held = deferred<Answer>();
    server.on("POST", DELETE, { status: 404 }, () => held.promise, deleted);
    await remove(collections);
    const action = collections.actions().get(A0);
    if (action?.kind !== "delete") throw Error("Missing attempt");
    let visible = true;
    const retry = collections.retryAction(action, () => visible);
    await sent(server, 6);
    visible = false;
    held.resolve({
      status: 200,
      body: { ok: true, result: { refused: { code: "blocked", message: "Did not save" } } },
    });
    expect(await retry).toBe(false);
    expect(collections.actions().get(A0)).toMatchObject({
      uncertain: true,
      retired: true,
      state: { kind: "failed" },
    });
    expect(bodies(server, DELETE)).toHaveLength(2);
  });
  it("a late record read cannot restore delete access revoked during the read", async () => {
    const { collections, server, stored } = await onRecord();
    const hold = deferred<Answer>();
    server.on("POST", RECORDS, () => hold.promise, people(stored));
    const loading = collections.reloadRecord();
    await sent(server, 4);
    server.on("POST", `${OPS}/collection`, updated({ supportsDeleteHistory: false }));
    await collections.reload();
    hold.resolve(records(["a0"], null));
    await loading;
    expect(collections.deleteIntent(collections.view()!.opened!, same)).toBeNull();
    expect(bodies(server, DELETE)).toEqual([]);
  });
  it.each(["rules", "permission", "server"])(
    "disarms the old confirmation as soon as the description changes %s",
    async (cause) => {
      const { collections, server, stored } = await onRecord();
      const original = collections.view()!.opened!;
      const yes = collections.deleteIntent(original, same)!;
      const page = deferred<void>();
      server.on(
        "POST",
        `${OPS}/collection`,
        updated(
          cause === "server"
            ? { supportsDeleteHistory: false }
            : cause === "rules"
              ? { revision: 4 }
              : { tables: [{ ...table("t-people", "People"), canDelete: false }] },
        ),
      );
      server.on("POST", RECORDS, async (call) => {
        await page.promise;
        return people(stored)(call);
      });
      const loading = collections.reload();
      await sent(server, 4);
      expect(await yes()).toBe(false);
      expect(collections.deleteIntent(original, same)).toBeNull();
      page.resolve();
      await loading;
      expect(bodies(server, DELETE)).toEqual([]);
      expect(collections.deleteIntent(original, same)).toBeNull();
      if (cause !== "rules")
        expect(collections.deleteIntent(collections.view()!.opened!, same)).toBeNull();
    },
  );
  it("requires the original screen and current page even when the same record returns", async () => {
    const { collections, server } = await onRecord();
    const original = collections.view()!.opened!;
    const yes = collections.deleteIntent(original, same)!;
    await collections.reload();
    expect(collections.openRecord(original.record)).toBe(false);
    expect(await yes()).toBe(false);
    const active = vi.fn(() => true);
    const another = collections.deleteIntent(collections.view()!.opened!, active)!;
    active.mockReturnValue(false);
    expect(await another()).toBe(false);
    expect(bodies(server, DELETE)).toEqual([]);
  });
  it("keeps the first result uncertain through restore and ignores a late saved answer", async () => {
    const { server, collections } = await onRecord();
    const reply = deferred<Answer>();
    server.on("POST", DELETE, () => reply.promise);
    const saving = remove(collections);
    await sent(server, 3);
    const history = "2".repeat(64);
    const response = (result: object) => ({
      status: 200,
      body: { ok: true, result: { ...result, history } },
    });
    server.on(
      "POST",
      `${OPS}/collection`,
      response({
        datasetId: D,
        name: "Replacement",
        revision: 3,
        revisionSha256: SHA,
        supportsDeleteHistory: true,
        tables: [table("t-people", "People")],
      }),
    );
    server.on(
      "POST",
      RECORDS,
      response({
        status: "ready",
        rows: [{ id: "a0", version: 1, values: { "f-name": "New" } }],
        nextCursor: null,
        files: {},
        relations: {},
      }),
    );
    await collections.reload();
    reply.resolve(deleted);
    expect(await saving).toBe(false);
    expect(collections.view()?.opened).toBeNull();
    expect(names(collections.view()?.rows)).toEqual(["a0"]);
    expect(collections.actions().get(A0)).toMatchObject({
      retired: true,
      uncertain: true,
      state: { kind: "historyChanged" },
    });
  });
  it.each(["missing", "changed", "access", "no-read", "downgrade", "rules", "later refusal"])(
    "rechecks the target before an exact retry after a 404 with %s",
    async (cause) => {
      const { server, collections, stored } = await onRecord();
      server.on(
        "POST",
        DELETE,
        { status: 404 },
        cause === "later refusal"
          ? {
              status: 200,
              body: { ok: true, result: { refused: { code: "blocked", message: "Did not save" } } },
            }
          : deleted,
      );
      expect(await remove(collections)).toBe(false);
      const action = collections.actions().get(A0);
      if (action?.kind !== "delete") throw Error("Missing attempt");
      expect(action.uncertain).toBe(true);
      if (cause === "missing") stored.delete("a0");
      if (cause === "changed") stored.set("a0", { ...row("a0"), version: 2 });
      if (cause === "access") server.on("POST", RECORDS, { status: 404 });
      if (cause === "rules") server.on("POST", `${OPS}/collection`, updated({ revision: 4 }));
      if (cause === "no-read")
        server.on("POST", RECORDS, ok({ status: "refused", reason: "no-read" }), people(stored));
      if (cause === "downgrade")
        server.on(
          "POST",
          `${OPS}/collection`,
          updated({ supportsDeleteHistory: undefined }),
          updated({}),
        );
      expect(await collections.retryAction(action, same)).toBe(cause === "missing");
      if (cause === "rules") expect(collections.actions().get(A0)?.state.kind).toBe("rulesChanged");
      if (cause === "changed")
        expect(collections.actions().get(A0)?.state.kind).toBe("recordChanged");
      if (cause === "no-read" || cause === "access" || cause === "downgrade")
        expect(collections.actions().get(A0)?.state.kind).toBe("unconfirmed");
      if (cause === "downgrade")
        expect(collections.actions().get(A0)).toMatchObject({ needsServerUpdate: true });
      if (cause === "no-read" || cause === "downgrade") {
        await collections.reload();
        const latest = collections.actions().get(A0);
        if (latest?.kind !== "delete") throw Error("Missing attempt");
        expect(await collections.retryAction(latest, same)).toBe(false);
      }
      const writes = bodies(server, DELETE);
      expect(writes).toHaveLength(cause === "missing" || cause === "later refusal" ? 2 : 1);
      if (writes.length > 1) expect(writes[1]).toEqual(writes[0]);
      expect(await collections.retryAction(action, same)).toBe(false);
      if (cause !== "missing")
        expect(collections.actions().get(A0)).toMatchObject({ retired: true, uncertain: true });
    },
  );

  it("refreshes a filtered widget instead of inserting a new nonmatching record", async () => {
    const { server, collections, stored } = await onList();
    const filters = [{ fieldId: "f-paid", value: false }];
    await collections.open(D, { tableId: "t-people", kind: "table", filters });
    server.on("POST", CREATE, adds(stored));
    expect(await collections.create(collections.newRecord()!)).toBe("opened");
    await read(collections);
    expect(bodies(server, RECORDS).at(-1)).toEqual({ datasetId: D, tableId: "t-people", filters });
    expect(names(collections.view()?.rows)).toEqual(["a0", "a1"]);
  });

  it("adds a record with a random key and the rules' stamp, lists it first, and opens it as the server has it", async () => {
    const { server, collections, stored } = await onList();
    server.on("POST", CREATE, adds(stored));
    expect(await collections.create(collections.newRecord()!)).toBe("opened");
    expect(bodies(server, CREATE)).toEqual([
      {
        datasetId: D,
        tableId: "t-people",
        revision: 3,
        revisionSha256: SHA,
        history: HISTORY,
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
    void remove(collections);
    await settled(collections, A0);
    expect(bodies(server, DELETE)).toEqual([
      {
        datasetId: D,
        tableId: "t-people",
        recordId: "a0",
        expectedVersion: 1,
        history: HISTORY,
        revision: 3,
        revisionSha256: SHA,
        idempotencyKey: expect.stringMatching(UUID),
      },
    ]);
    expect(collections.actions().get(A0)?.state).toEqual({ kind: "saved" });
    // Its screen takes no change and no second deletion.
    expect(collections.edit("f-name")).toBeNull();
    void remove(collections);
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
    server.on("POST", DELETE, deleted);
    collections.change(collections.edit("f-name")!, "Maya");
    void remove(collections);
    expect(bodies(server, DELETE)).toHaveLength(0);
    held.resolve(ok({ saved: { version: 2 } }));
    while (collections.changes().get(A0)?.state.kind === "saving") await tick();
    void remove(collections);
    expect(collections.edit("f-name")).toBeNull();
    await settled(collections, A0);
    // At the version the saved change left it.
    expect(bodies(server, DELETE)).toEqual([expect.objectContaining({ expectedVersion: 2 })]);
    expect(collections.changes().size).toBe(0);
  });
});

it("rechecks a filtered list when conflict reload moves a record out of it", async () => {
  const { server, collections } = setup();
  const filters = [{ fieldId: "f-paid", value: false }];
  const row = (paid: boolean, version: number) =>
    ok({
      status: "ready",
      rows: [{ id: "a0", version, values: { "f-paid": paid } }],
      nextCursor: null,
      files: {},
      relations: {},
    });
  server.on("POST", OPS + "/collectionRecords", row(false, 1), row(true, 2), records([], null));
  await collections.open(D, { tableId: "t-people", kind: "table", filters });
  collections.openRecord(collections.view()!.rows[0]!);
  expect(await collections.reloadRecord()).toBe(true);
  while (collections.view()?.reading) await new Promise((done) => setImmediate(done));
  expect(collections.view()?.opened?.record.values["f-paid"]).toBe(true);
  expect(collections.view()?.rows).toEqual([]);
  expect(server.calls.at(-1)?.body).toMatchObject({ filters });
});

it.each(["search", "more"])(
  "does not show a board after its grouping field disappears on %s",
  async (action) => {
    const { server, collections } = setup();
    pages(server);
    await collections.open(D, { tableId: "t-people", kind: "board", field: "f-paid" });
    const updated = table("t-people", "People");
    updated.fields = updated.fields.filter((f) => f.fieldId !== "f-paid");
    server.on(
      "POST",
      OPS + "/collection",
      ok({
        datasetId: D,
        name: "Registrations",
        revision: 4,
        revisionSha256: SHA,
        tables: [updated],
      }),
    );
    if (action === "search") await collections.setQuery({ search: "a" });
    else await collections.more();
    expect(collections.view()).toMatchObject({ queryUnsupported: true, rows: [] });
  },
);

it("clears temporary results when resetting a widget search offline", async () => {
  const { server, collections } = setup();
  server.on(
    "POST",
    OPS + "/collectionRecords",
    records(["Porto"], null),
    records(["Porto", "Belém"], null),
    "offline",
  );
  await collections.open(D, { tableId: "t-people", kind: "table", search: "Porto" });
  await collections.setQuery({ search: "" });
  expect(names(collections.view()?.rows)).toEqual(["Porto", "Belém"]);
  await collections.setQuery({ search: "Porto" });
  expect(collections.view()?.problem).toBeTruthy();
  expect(collections.view()).toMatchObject({ search: "Porto", rows: [] });
});
