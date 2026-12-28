import { afterEach, expect, it, vi } from "vitest";
import { createScopedEnds } from "../pages/pageLive";
import type { SignIn } from "../server/account";
import { deleteAccountRows } from "../server/keptStore";
import { signedIn } from "../server/testApps";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { deferred, testServer, type Answer, type Call } from "../server/testServer";
import { createWorkspaceCollections } from "./collectionStore";
import { createKeptChanges, type Submission } from "./keptChanges";

// What a phone keeps of a list change it has sent and the server hasn't confirmed.

const D = "00000000-0000-4000-8000-000000000001";
const FIRST = "1".repeat(64);
const RESTORED = "2".repeat(64);
const TABLE = /list_changes/;
const ok = (result: unknown): Answer => ({ status: 200, body: { ok: true, result } });
const refused = { refused: { code: "constraint", message: "Name must be unique." } };

afterEach(() => void vi.useRealTimers());

/** Waits for `check`, which reads what the store or the disk holds. */
const until = (check: () => boolean) => vi.waitUntil(check, { timeout: 2_000, interval: 1 });

type Body = Record<string, unknown> & { idempotencyKey: string; history?: string };
/** How the list takes the next write: as a server does, losing the request or its answer, or refusing the value. */
type Next = "save" | "lose-request" | "lose-answer" | "refuse" | "rules" | "no-access";

/** One list on a server: it applies a write once per key, and only under the history the write names. */
function listServer(history: string | null = FIRST, secondTable = false) {
  const server = testServer();
  const list = {
    server,
    history,
    next: "save" as Next,
    rows: [{ id: "a0", version: 1, values: { "f-name": "a0" } as Record<string, unknown> }],
    applied: new Map<string, unknown>(),
    sent: [] as Body[],
    /** The list as its recovery file had it: its first row, no receipts, and a new history. */
    restore() {
      list.rows = [{ id: "a0", version: 1, values: { "f-name": "a0" } }];
      list.applied.clear();
      if (list.history !== null) list.history = RESTORED;
    },
    names: () => list.rows.map((row) => row.values["f-name"]),
  };
  const named = () => (list.history === null ? {} : { history: list.history });
  const write = (apply: (body: Body) => unknown) => (call: Call) => {
    const body = call.body as Body;
    list.sent.push(body);
    const next = list.next;
    if (next === "lose-request") return "offline";
    if (next === "no-access") return { status: 404, body: { ok: false, code: "not_found" } };
    if (next === "rules") return ok({ rulesChanged: true });
    if (body.history !== undefined && body.history !== list.history)
      return list.history === null
        ? { status: 400, body: { ok: false, code: "bad_request" } }
        : ok({ historyChanged: true });
    if (list.applied.has(body.idempotencyKey)) return ok(list.applied.get(body.idempotencyKey));
    if (next === "refuse") return ok(refused);
    const answer = apply(body);
    list.applied.set(body.idempotencyKey, answer);
    return next === "lose-answer" ? "offline" : ok(answer);
  };
  for (const workspace of ["ws-1", "ws-2"]) {
    const ops = `/sync/${workspace}/ops`;
    server.on("POST", `${ops}/collectionSaved`, ({ body }) =>
      ok({ saved: list.applied.has((body as Body).idempotencyKey) }),
    );
    server.on("POST", `${ops}/collection`, () =>
      ok({
        datasetId: D,
        name: "Registrations",
        revision: 3,
        revisionSha256: "a".repeat(64),
        ...named(),
        tables: [
          {
            tableId: "t-people",
            name: "People",
            primaryFieldId: "f-name",
            fields: [
              { fieldId: "f-name", name: "Name", type: "text", editable: true, reversible: true },
            ],
            createFields: [
              { fieldId: "f-name", name: "Name", type: "text", required: false },
              { fieldId: "f-file", name: "File", type: "attachment", required: false },
            ],
            canRead: true,
            canCreate: true,
            canDelete: true,
          },
          ...(secondTable
            ? [
                {
                  tableId: "t-other",
                  name: "Other",
                  primaryFieldId: "f-name",
                  fields: [
                    {
                      fieldId: "f-name",
                      name: "Name",
                      type: "text",
                      editable: true,
                      reversible: true,
                    },
                  ],
                  createFields: [
                    { fieldId: "f-name", name: "Name", type: "text", required: false },
                  ],
                  canRead: true,
                  canCreate: true,
                  canDelete: true,
                },
              ]
            : []),
        ],
      }),
    );
    server.on("POST", `${ops}/collectionRecords`, ({ body }: Call) =>
      ok({
        status: "ready",
        rows: list.rows
          .filter(({ id }) => ((body as Body).recordId ?? id) === id)
          .map((row) => ({ ...row, values: { ...row.values } })),
        nextCursor: null,
        files: {},
        relations: {},
        ...named(),
      }),
    );
    server.on(
      "POST",
      `${ops}/collectionEdit`,
      write((body) => {
        const row = list.rows.find((each) => each.id === body.recordId)!;
        if (row.version !== body.expectedVersion)
          return { refused: { code: "stale_record", message: "This record changed." } };
        const priorValue = row.values["f-name"];
        row.version += 1;
        row.values["f-name"] = body.value;
        return { saved: { version: row.version, priorValue } };
      }),
    );
    server.on(
      "POST",
      `${ops}/collectionCreate`,
      write((body) => {
        const id = `new-${list.rows.length}`;
        list.rows.push({ id, version: 1, values: { ...(body.values as object) } });
        return { saved: { id, version: 1 } };
      }),
    );
  }
  return list;
}

type Kept = ReturnType<typeof createKeptChanges>;

/** One run of the app over the phone's disk, with `userId` signed in and the list open. */
async function launch(
  disk: KeptDisk,
  list: ReturnType<typeof listServer>,
  { userId = "u-1", workspaceId = "ws-1", earlier = null as Kept | null } = {},
) {
  const store = disk.launch();
  let held = false;
  let current = true;
  const signIn = { ...signedIn(list.server, () => current), userId } as unknown as SignIn;
  const kept = earlier ?? createKeptChanges({ store, held: () => held });
  const ends = createScopedEnds();
  const collections = createWorkspaceCollections(signIn, workspaceId, ends, () => true, kept);
  await collections.open(D);
  await kept.load({ signIn, workspaceId });
  return {
    collections,
    kept,
    signIn,
    store,
    unsent: () => collections.unsent(),
    /** The key of the first unsent change, which a yes to replacing it names. */
    key: () => collections.unsent()[0]!.change.request.idempotencyKey,
    edit(value: string) {
      collections.openRecord(collections.view()!.rows[0]!);
      return collections.change(collections.edit("f-name")!, value);
    },
    /** Fills in the form, on the unsent record if there is one, as the new-record button opens it. */
    add: (name: string, file?: string) =>
      collections.create(
        collections.newRecord(
          collections.unsent().find(({ change }) => change.kind === "create")?.id,
        )!,
        {
          "f-name": name,
          ...(file ? { "f-file": file } : {}),
        },
      ),
    settled: () =>
      until(
        () =>
          collections.unsent().length > 0 &&
          collections.unsent().every((entry) => entry.state !== "saving"),
      ),
    /** As settings.tsx signs out: nothing more is written, then every row goes in one transaction. */
    async signOut() {
      held = true;
      await store.transaction((sql) => deleteAccountRows(sql, signIn));
      current = false;
      held = false;
    },
  };
}
const onDisk = (disk: KeptDisk) => disk.sql("SELECT * FROM list_changes").length;

it.each<[string, Next, string]>([
  ["an edit nobody answered", "lose-request", "unconfirmed"],
  ["an edit the list refused", "refuse", "refused"],
  ["an edit whose access was refused", "no-access", "unconfirmed"],
  ["an edit under older rules", "rules", "unconfirmed"],
])("keeps %s across a restart", async (_, next, state) => {
  const disk = keptDisk();
  const list = listServer();
  const before = await launch(disk, list);
  list.next = next;
  expect(before.edit("Maya")).toBe("taken");
  await before.settled();
  await until(() => {
    const [row] = disk.sql("SELECT refusal FROM list_changes");
    return row !== undefined && (state !== "refused" || row.refusal !== null);
  });
  disk.crash();
  const after = await launch(disk, list);
  expect(after.unsent()).toMatchObject([
    {
      state,
      atRisk: false,
      change: {
        kind: "edit",
        request: { value: "Maya" },
        names: { list: "Registrations", table: "People", record: "a0", fields: [{ name: "Name" }] },
      },
    },
  ]);
  expect(list.sent, "nothing sends by itself").toHaveLength(1);
});

it("keeps a new row nobody answered, and Try again sends the same request", async () => {
  const disk = keptDisk();
  const list = listServer();
  const before = await launch(disk, list);
  list.next = "lose-answer";
  await before.add("Maya");
  await before.settled();
  disk.crash();
  list.next = "save";
  const after = await launch(disk, list);
  const [entry] = after.unsent();
  expect(entry).toMatchObject({ change: { kind: "create" }, state: "unconfirmed" });
  expect(await after.collections.sendAgain(entry!.id)).toBe("opened");
  expect(list.sent[1]).toEqual(list.sent[0]);
  expect(list.names()).toEqual(["a0", "Maya"]);
  expect(after.unsent()).toEqual([]);
  await until(() => onDisk(disk) === 0);
});

it("saves the change on the phone before it sends it", async () => {
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  const release = disk.holdCommits();
  const adding = phone.add("Maya");
  await until(() => disk.waiting() === 1);
  expect(list.sent).toEqual([]);
  release();
  await adding;
  expect(list.names()).toEqual(["a0", "Maya"]);
});

it("writes nothing for a change that saved while its insert waited behind other work", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  const release = disk.holdCommits();
  const other = phone.store.transaction((sql) => sql.run("DELETE FROM outbox", []));
  const adding = phone.add("Maya");
  await vi.advanceTimersByTimeAsync(2_100);
  await adding;
  expect(list.names()).toEqual(["a0", "Maya"]);
  // Even when the delete behind it fails.
  disk.failWrites = /DELETE FROM list_changes/;
  release();
  vi.useRealTimers();
  await other;
  await phone.kept.count(phone.signIn);
  expect(onDisk(disk)).toBe(0);
});

it("sends after two seconds when the phone is slow to save, and says to keep dohc open", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  list.next = "lose-request";
  const release = disk.holdCommits();
  const adding = phone.add("Maya");
  await vi.advanceTimersByTimeAsync(1_900);
  expect(list.sent).toEqual([]);
  await vi.advanceTimersByTimeAsync(200);
  await adding;
  expect(list.sent).toHaveLength(1);
  expect(phone.unsent()).toMatchObject([{ state: "unconfirmed", atRisk: true, waiting: true }]);
  release();
  vi.useRealTimers();
  await until(() => phone.unsent()[0]?.atRisk === false);
});

it("never brings back a change that saved while its insert was still waiting", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  const release = disk.holdCommits();
  const adding = phone.add("Maya");
  await vi.advanceTimersByTimeAsync(2_100);
  await adding;
  expect(phone.unsent()).toEqual([]);
  release();
  vi.useRealTimers();
  await phone.kept.count(phone.signIn);
  disk.crash();
  expect((await launch(disk, list)).unsent()).toEqual([]);
});

it("takes no correction, Try again or Discard until the phone knows its first copy", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  list.next = "refuse";
  const release = disk.holdCommits();
  const adding = phone.add("Maya");
  await vi.advanceTimersByTimeAsync(2_100);
  await adding;
  list.next = "save";
  await phone.add("Mia");
  expect(await phone.collections.discardUnsent(phone.unsent()[0]!.id)).toBe(false);
  expect(list.sent).toHaveLength(1);
  release();
  vi.useRealTimers();
  await until(() => phone.unsent()[0]?.waiting === false);
  await phone.add("Mia");
  expect(list.names()).toEqual(["a0", "Mia"]);
  await until(() => onDisk(disk) === 0);
});

it("leaves one entry when an insert that reported failing was written, and is then corrected", async () => {
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  disk.failCommits = { match: TABLE, lands: true };
  list.next = "refuse";
  await phone.add("Maya");
  await phone.settled();
  disk.failCommits = null;
  list.next = "save";
  await phone.add("Mia");
  await until(() => onDisk(disk) === 0);
  disk.crash();
  expect((await launch(disk, list)).unsent()).toEqual([]);
  expect(list.names()).toEqual(["a0", "Mia"]);
});

it.each([
  ["written", true, ["a0", "Mia"]],
  ["not written", false, ["a0"]],
] as const)("reads back a replacement that reported failing: %s", async (_, lands, names) => {
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  list.next = "refuse";
  await phone.add("Maya");
  await phone.settled();
  list.next = "save";
  disk.failCommits = { match: TABLE, lands };
  await phone.add("Mia");
  disk.failCommits = null;
  expect(list.names()).toEqual(names);
  expect(phone.unsent()).toMatchObject(
    lands
      ? []
      : [{ why: { kind: "notReplaced" }, change: { request: { values: { "f-name": "Maya" } } } }],
  );
});

it("sends nothing after a replacement it can't read back, and the next one leaves no copy behind", async () => {
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  list.next = "refuse";
  await phone.add("Maya");
  await phone.settled();
  list.next = "save";
  disk.failCommits = { match: TABLE, lands: true };
  disk.failReads = TABLE;
  await phone.add("Mia");
  expect(phone.unsent()).toMatchObject([{ why: { kind: "notReplaced" } }]);
  expect(list.sent).toHaveLength(1);
  disk.failCommits = null;
  disk.failReads = null;
  await phone.add("Mina");
  await until(() => onDisk(disk) === 0);
  disk.crash();
  expect((await launch(disk, list)).unsent()).toEqual([]);
  expect(list.names()).toEqual(["a0", "Mina"]);
});

it.each(["restore", "restart", "rules", "discard"] as const)(
  "finds a saved new record after a lost answer and %s",
  async (action) => {
    const disk = keptDisk();
    const list = listServer();
    let phone = await launch(disk, list);
    list.next = "lose-answer";
    await phone.add("Maya");
    await phone.settled();
    if (action === "restore" || action === "restart") {
      list.history = RESTORED;
    }
    if (action === "restart") {
      disk.crash();
      phone = await launch(disk, list);
    }
    list.next = action === "rules" ? "rules" : "save";
    const { id } = phone.unsent()[0]!;
    if (action === "discard") await phone.collections.discardUnsent(id);
    else await phone.collections.sendAgain(id);
    expect(phone.unsent()).toMatchObject([{ state: "saved", check: false }]);
    await phone.collections.sendAgain(id);
    expect(list.sent).toHaveLength(action === "rules" || action === "restore" ? 2 : 1);
    expect(list.names()).toEqual(["a0", "Maya"]);
    expect(await phone.collections.discardUnsent(id)).toBe(true);
    expect(phone.unsent()).toEqual([]);
  },
);

it.each(["collection", "collectionCreate"])(
  "keeps Try again when %s is not found",
  async (operation) => {
    const list = listServer();
    const phone = await launch(keptDisk(), list);
    list.next = "lose-answer";
    await phone.add("Maya");
    await phone.settled();
    if (operation === "collection") phone.collections.close(D);
    list.server.on("POST", `/sync/ws-1/ops/${operation}`, { status: 404 });
    await phone.collections.sendAgain(phone.unsent()[0]!.id);
    expect(phone.unsent()).toMatchObject([{ state: "unconfirmed", check: false }]);
  },
);

it("prevents a second tap while checking, then retries only local removal when OK fails", async () => {
  const list = listServer(),
    disk = keptDisk();
  const phone = await launch(disk, list);
  list.next = "lose-answer";
  await phone.add("Maya");
  await phone.settled();
  const { id } = phone.unsent()[0]!;
  const held = deferred<Answer>();
  const path = "/sync/ws-1/ops/collectionSaved";
  list.server.on("POST", path, () => held.promise);
  const checking = phone.collections.discardUnsent(id);
  await until(() => phone.unsent()[0]?.state === "checking");
  expect(phone.collections.newRecord(id)).toBeNull();
  expect(await phone.collections.sendAgain(id)).toBe("kept");
  expect(await phone.collections.discardUnsent(id)).toBe(false);
  held.resolve(ok({ saved: true }));
  expect(await checking).toBe(false);
  expect(phone.collections.newRecord(id)).toBeNull();
  disk.failWrites = /DELETE FROM list_changes/;
  expect(await phone.collections.discardUnsent(id)).toBe(false);
  expect(phone.unsent()).toMatchObject([{ state: "saved", why: { kind: "notDiscarded" } }]);
  disk.failWrites = null;
  expect(await phone.collections.discardUnsent(id)).toBe(true);
  expect(list.server.calls.filter((each) => each.path === path)).toHaveLength(1);
});

it("never asks for a receipt when discarding a refused first send", async () => {
  const list = listServer();
  const phone = await launch(keptDisk(), list);
  list.next = "refuse";
  await phone.add("Maya");
  await phone.settled();
  expect(await phone.collections.discardUnsent(phone.unsent()[0]!.id)).toBe(true);
  expect(list.server.paths().some((path) => path.endsWith("/collectionSaved"))).toBe(false);
});

it("ignores the old account's receipt after signing out during Discard", async () => {
  const list = listServer(),
    disk = keptDisk();
  const phone = await launch(disk, list);
  list.next = "lose-answer";
  await phone.add("Maya");
  await phone.settled();
  const held = deferred<Answer>();
  list.server.on("POST", "/sync/ws-1/ops/collectionSaved", () => held.promise);
  const checking = phone.collections.discardUnsent(phone.unsent()[0]!.id);
  await until(() => phone.unsent()[0]?.state === "checking");
  await phone.signOut();
  const other = await launch(disk, list, { userId: "u-2", earlier: phone.kept });
  held.resolve(ok({ saved: true }));
  expect(await checking).toBe(false);
  expect(other.unsent()).toEqual([]);
  expect(onDisk(disk)).toBe(0);
});

it("keeps Try again without a receipt answer, but lets an offline Discard finish", async () => {
  const list = listServer(),
    phone = await launch(keptDisk(), list);
  list.next = "lose-request";
  await phone.add("Maya");
  await phone.settled();
  const { id } = phone.unsent()[0]!;
  list.server.on("POST", "/sync/ws-1/ops/collectionSaved", "offline");
  list.next = "rules";
  await phone.collections.sendAgain(id);
  expect(phone.unsent()).toMatchObject([{ state: "unconfirmed", check: false }]);
  expect(await phone.collections.discardUnsent(id)).toBe(true);
  expect(phone.unsent()).toEqual([]);
});

it.each([false, true])(
  "never sends a change to a restored list (app restarted: %s)",
  async (restart) => {
    const disk = keptDisk();
    const list = listServer();
    let phone = await launch(disk, list);
    list.next = "lose-request";
    await phone.add("Maya");
    await phone.settled();
    list.restore();
    list.next = "save";
    if (restart) {
      disk.crash();
      phone = await launch(disk, list);
    }
    expect(await phone.collections.sendAgain(phone.unsent()[0]!.id)).toBe("kept");
    expect(list.names()).toEqual(["a0"]);
    expect(phone.unsent()).toMatchObject([
      { state: "unconfirmed", check: true, why: { kind: "historyChanged" } },
    ]);
    // Adding it again is the person's to choose, once they have checked the list.
    if (!restart) {
      // The phone hasn't read the restored list, so the server refuses it.
      await phone.add("Maya");
      expect(list.names()).toEqual(["a0"]);
    }
    await phone.collections.reload();
    await phone.add("Maya");
    expect(list.names()).toEqual(["a0", "Maya"]);
    expect(phone.unsent()).toEqual([]);
  },
);

it.each([false, true])(
  "asks first when the server can't say whether the list was restored (app restarted: %s)",
  async (restart) => {
    const disk = keptDisk();
    const list = listServer(null);
    let phone = await launch(disk, list);
    list.next = "lose-request";
    await phone.add("Maya");
    await phone.settled();
    if (restart) {
      disk.crash();
      phone = await launch(disk, list);
    }
    list.next = "save";
    const [entry] = phone.unsent();
    expect(await phone.collections.sendAgain(entry!.id)).toBe("ask");
    expect(list.sent).toHaveLength(1);
    expect(await phone.collections.sendAgain(entry!.id, true)).toBe("opened");
    expect(list.sent[1]).toEqual(list.sent[0]);
    expect(list.sent[1], "an older server refuses a key it doesn't know").not.toHaveProperty(
      "history",
    );
  },
);

it("sends nothing when a server that named the list's history stops naming it", async () => {
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  list.next = "lose-request";
  await phone.add("Maya");
  await phone.settled();
  list.history = null;
  list.next = "save";
  await phone.collections.reload();
  const [entry] = phone.unsent();
  expect(await phone.collections.sendAgain(entry!.id)).toBe("kept");
  expect(phone.unsent()).toMatchObject([{ check: true, why: { kind: "historyChanged" } }]);
  expect(list.sent).toHaveLength(1);
});

it.each([
  ["opens", "opened"],
  ["says it's gone, for", "gone"],
] as const)("%s an unsent edit's record at once after a restore", async (_, answer) => {
  const disk = keptDisk();
  const list = listServer();
  const before = await launch(disk, list);
  list.next = "lose-request";
  before.edit("Maya");
  await before.settled();
  before.collections.stop();
  const { collections, unsent } = await launch(disk, list);
  list.restore();
  if (answer === "gone") list.rows = [];
  list.next = "save";
  const [entry] = unsent();
  expect(await collections.sendAgain(entry!.id)).toBe("kept");
  expect(await collections.openUnsent(entry!.id)).toBe(answer);
  expect(collections.view()!.description!.history).toBe(RESTORED);
  expect(collections.view()!.opened?.record.values).toEqual(
    answer === "opened" ? { "f-name": "a0" } : undefined,
  );
});

it("opens nothing after a restore once the person has moved on", async () => {
  const list = listServer();
  const phone = await launch(keptDisk(), list);
  const { collections } = phone;
  list.next = "lose-request";
  phone.edit("Maya");
  await phone.settled();
  list.restore();
  let left = false;
  collections.subscribe(() => {
    if (left || collections.view()!.reading !== "refresh") return;
    left = true;
    collections.closeRecord();
  });
  expect(await collections.openUnsent(phone.unsent()[0]!.id)).toBe("failed");
  expect(left).toBe(true);
  expect(collections.view()!.opened).toBeNull();
});

it("drops an opened record and its editor when the list was restored", async () => {
  const list = listServer();
  const phone = await launch(keptDisk(), list);
  phone.edit("Maya");
  await until(() => phone.collections.view()!.rows[0]!.version === 2);
  const { collections } = phone;
  collections.openRecord(collections.view()!.rows[0]!);
  const editor = collections.edit("f-name")!;
  list.restore();
  await collections.reload();
  expect(collections.view()!.rows, "the restored row, though its version is older").toMatchObject([
    { id: "a0", version: 1, values: { "f-name": "a0" } },
  ]);
  expect(collections.view()!.opened).toBeNull();
  expect(collections.changes().size, "no Undo reaches the restored list").toBe(0);
  expect(await collections.change(editor, "Mia")).toBe("gone");
  expect(list.names()).toEqual(["a0"]);
});

it("lets an edit refused on Try again be entered over the row as it is now", async () => {
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  list.next = "lose-request";
  phone.edit("Maya");
  await phone.settled();
  list.rows[0]!.version = 2;
  list.rows[0]!.values["f-name"] = "Someone else's";
  list.next = "save";
  const { collections } = phone;
  const [entry] = phone.unsent();
  expect(collections.edit("f-name"), "not under a new key while it may have saved").toBeNull();
  expect(await collections.sendAgain(entry!.id)).toBe("kept");
  expect(phone.unsent()).toMatchObject([{ state: "unconfirmed", check: true }]);
  expect(await collections.openUnsent(entry!.id)).toBe("opened");
  expect(collections.reopen([...collections.changes().values()][0]!)).toBe(true);
  expect(await collections.change(collections.edit("f-name")!, "Maya")).toBe("taken");
  await until(() => phone.unsent().length === 0);
  expect(list.names()).toEqual(["Maya"]);
});

it("Discard removes the change for good", async () => {
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  list.next = "lose-request";
  await phone.add("Maya");
  await phone.settled();
  const [entry] = phone.unsent();
  disk.failWrites = /DELETE FROM list_changes/;
  expect(await phone.collections.discardUnsent(entry!.id)).toBe(false);
  expect(phone.unsent(), "still shown while it may come back").toMatchObject([
    { why: { kind: "notDiscarded" } },
  ]);
  disk.failWrites = null;
  expect(await phone.collections.discardUnsent(entry!.id)).toBe(true);
  disk.crash();
  expect((await launch(disk, list)).unsent()).toEqual([]);
});

it("keeps accounts apart while the app stays open, however late the first one's answer comes", async () => {
  const disk = keptDisk();
  const list = listServer();
  const first = await launch(disk, list);
  let answer!: (answer: Answer) => void;
  list.server.on(
    "POST",
    "/sync/ws-1/ops/collectionCreate",
    () => new Promise<Answer>((resolve) => (answer = resolve)),
  );
  const adding = first.add("Maya");
  await until(() => answer !== undefined);
  const { id } = first.unsent()[0]!;
  // Another account signs in to the same home, in the same run of the app.
  const second = await launch(disk, list, { userId: "u-2", earlier: first.kept });
  expect(second.unsent()).toEqual([]);
  expect(second.collections.actions().size).toBe(0);
  expect(await second.collections.sendAgain(id, true)).toBe("kept");
  expect(await second.collections.discardUnsent(id)).toBe(false);
  expect(await second.kept.count(second.signIn)).toBe(0);
  list.next = "lose-request";
  second.edit("Theirs");
  await second.settled();
  answer("offline");
  await adding;
  expect(second.unsent()).toMatchObject([{ change: { request: { value: "Theirs" } } }]);
  first.kept.forget([first.signIn]);
  expect(second.unsent()).toHaveLength(1);
});

it("adds nothing to the phone once Sign out has started", async () => {
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  const release = disk.holdCommits();
  const leaving = phone.signOut();
  await until(() => disk.waiting() === 1);
  phone.edit("Maya");
  release();
  await leaving;
  await phone.kept.count(phone.signIn);
  expect(onDisk(disk)).toBe(0);
  expect(list.sent).toEqual([]);
});

it("never shows or sends one account's change under another, on the same phone", async () => {
  const disk = keptDisk();
  const list = listServer();
  const first = await launch(disk, list);
  list.next = "lose-request";
  await first.add("Maya");
  await first.settled();
  disk.crash();
  const second = await launch(disk, list, { userId: "u-2" });
  expect(second.unsent()).toEqual([]);
  expect(await second.kept.count(second.signIn)).toBe(0);
  await second.add("Theirs");
  await second.settled();
  expect(second.unsent()).toMatchObject([
    { change: { request: { values: { "f-name": "Theirs" } } } },
  ]);
  expect((await launch(disk, list, { workspaceId: "ws-2" })).unsent(), "another home").toEqual([]);
  expect((await launch(disk, list)).unsent()).toMatchObject([
    { change: { request: { values: { "f-name": "Maya" } } } },
  ]);
  expect(list.sent, "each sent once, by its own account").toHaveLength(2);
});

it.each([0, 1])(
  "Sign out counts %i pending edits beside a saved notice before OK",
  async (pending) => {
    const disk = keptDisk();
    const list = listServer();
    const phone = await launch(disk, list);
    list.next = "lose-answer";
    await phone.add("Maya");
    await phone.settled();
    const { id } = phone.unsent()[0]!;
    expect(await phone.collections.discardUnsent(id)).toBe(false);
    if (pending) {
      list.next = "lose-request";
      await phone.edit("Mia");
      await phone.settled();
    }
    expect(await phone.kept.count(phone.signIn)).toBe(pending);
    expect(phone.unsent().find((entry) => entry.id === id)?.state).toBe("saved");
    expect(onDisk(disk)).toBe(pending + 1);

    // The receipt is only known in memory. Even before reopening the list, count every row.
    disk.crash();
    const restarted = createKeptChanges({ store: disk.launch(), held: () => false });
    expect(await restarted.count(phone.signIn)).toBe(pending + 1);
  },
);

it("Sign out counts the changes, deletes them, and lets no late one back", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  list.next = "lose-request";
  await phone.add("Maya");
  const release = disk.holdCommits();
  phone.edit("Mia");
  await vi.advanceTimersByTimeAsync(2_100);
  const counting = phone.kept.count(phone.signIn);
  release();
  expect(await counting, "one stored, one still being saved").toBe(2);
  vi.useRealTimers();
  await phone.signOut();
  disk.crash();
  const next = await launch(disk, list);
  expect(next.unsent()).toEqual([]);
  expect(onDisk(disk)).toBe(0);
});

it("still works, and says so, when it can't read what it kept", async () => {
  const disk = keptDisk();
  const list = listServer();
  const before = await launch(disk, list);
  list.next = "lose-request";
  await before.add("Maya");
  await before.settled();
  disk.crash();
  disk.failReads = TABLE;
  const after = await launch(disk, list);
  expect(after.collections.view()!.rows).toHaveLength(1);
  expect(after.collections.unsentUnread()).toBe(true);
  await expect(after.kept.count(after.signIn)).rejects.toThrow();
  list.next = "save";
  await after.add("Mia");
  expect(list.names()).toEqual(["a0", "Mia"]);
});

/** The store alone, with a request the test answers. */
async function alone(disk: KeptDisk) {
  const list = listServer();
  const phone = await launch(disk, list);
  const place = { signIn: phone.signIn, workspaceId: "ws-1" };
  const row = (name: string): Submission => ({
    kind: "create",
    request: {
      datasetId: D,
      tableId: "t-people",
      revision: 3,
      revisionSha256: "a".repeat(64),
      history: FIRST,
      idempotencyKey: crypto.randomUUID(),
      values: { "f-name": name },
    },
    names: { list: "Registrations", table: "People", fields: [] },
  });
  const sent: string[] = [];
  const lose = (change: Submission) => {
    sent.push(change.request.idempotencyKey);
    return Promise.reject(new Error("no answer"));
  };
  return { ...phone, place, row, sent, lose, only: () => phone.kept.list(place)[0]! };
}
const keyOnDisk = (disk: KeptDisk) =>
  disk.sql("SELECT idempotency_key FROM list_changes").map((row) => row.idempotency_key);

it("takes a late answer to an earlier version of a change for that version only", async () => {
  const disk = keptDisk();
  const { kept, place, row, lose, only } = await alone(disk);
  const [first, second] = [row("Maya"), row("Mia")];
  await kept.submit(place, first, lose);
  const { id } = only();
  await kept.replace(place, id, second, lose);
  const late = first.request.idempotencyKey;
  kept.settle(id, late, { kind: "saved", id: "n1" }, true);
  kept.settle(id, late, { kind: "refused", code: "constraint", message: "No." }, true);
  expect(only()).toMatchObject({ change: second, state: "unconfirmed" });
  await kept.count(place.signIn);
  expect(keyOnDisk(disk)).toEqual([second.request.idempotencyKey]);
});

it("takes one request at a time for a change", async () => {
  const { kept, place, row, lose, sent, only } = await alone(keptDisk());
  let answer!: (error: Error) => void;
  const first = kept.submit(
    place,
    row("Maya"),
    () => new Promise((_, reject) => (answer = reject)),
  );
  await until(() => answer !== undefined);
  const { id } = only();
  await kept.replace(place, id, row("Mia"), lose);
  await kept.again(place, id, lose);
  expect(await kept.discard(place, id)).toBe(false);
  expect(sent).toEqual([]);
  answer(new Error("timed out"));
  await first;
  await kept.replace(place, id, row("Mia"), lose);
  expect(sent).toHaveLength(1);
});

it.each([
  ["written", true],
  ["not written", false],
])("Try again after a correction the phone couldn't confirm: %s", async (_, lands) => {
  const disk = keptDisk();
  const { kept, place, row, lose, sent, only } = await alone(disk);
  const [first, second] = [row("Maya"), row("Mia")];
  await kept.submit(place, first, lose);
  const { id } = only();
  disk.failCommits = { match: TABLE, lands };
  disk.failReads = TABLE;
  await kept.replace(place, id, second, lose);
  await kept.again(place, id, lose);
  expect(sent, "nothing goes while the phone can't tell").toHaveLength(1);
  expect(only()).toMatchObject({ why: { kind: "copyUnread" } });
  disk.failCommits = null;
  disk.failReads = null;
  await kept.again(place, id, lose);
  if (!lands) return expect(sent).toEqual([sent[0], first.request.idempotencyKey]);
  // The corrected version is the one on the phone, so it is the change now, and the person decides again.
  expect(sent).toHaveLength(1);
  expect(only()).toMatchObject({ change: second, why: { kind: "otherVersion" } });
  await kept.again(place, id, lose);
  expect(sent[1]).toBe(second.request.idempotencyKey);
});

it("leaves one version after two corrections the phone couldn't confirm", async () => {
  const disk = keptDisk();
  const { kept, place, row, lose, sent, only } = await alone(disk);
  await kept.submit(place, row("Maya"), lose);
  const { id } = only();
  disk.failReads = TABLE;
  disk.failCommits = { match: TABLE, lands: true };
  const second = row("Mia");
  await kept.replace(place, id, second, lose);
  disk.failCommits = { match: TABLE, lands: false };
  await kept.replace(place, id, row("Mina"), lose);
  expect(sent).toHaveLength(1);
  disk.failReads = null;
  disk.failCommits = null;
  expect(keyOnDisk(disk)).toEqual([second.request.idempotencyKey]);
  await kept.discard(place, id);
  expect(keyOnDisk(disk)).toEqual([]);
});

it("sends a correction the phone can't save when it holds no other version", async () => {
  const disk = keptDisk();
  const { kept, place, row, lose, sent, only } = await alone(disk);
  disk.failWrites = TABLE;
  await kept.submit(place, row("Maya"), lose);
  await kept.replace(place, only().id, row("Mia"), lose);
  expect(sent).toHaveLength(2);
  expect(only()).toMatchObject({ atRisk: true });
});

it.each([false, true])(
  "deletes the kept version before it sends a correction with a file (delete fails: %s)",
  async (fails) => {
    const disk = keptDisk();
    const list = listServer();
    const phone = await launch(disk, list);
    list.next = "refuse";
    await phone.add("Maya");
    list.next = "lose-request";
    if (fails) disk.failWrites = /DELETE FROM list_changes/;
    await phone.add("Maya", "file-1");
    expect(list.sent).toHaveLength(fails ? 1 : 2);
    expect(onDisk(disk)).toBe(fails ? 1 : 0);
    expect(phone.unsent()).toMatchObject([
      fails
        ? { atRisk: false, why: { kind: "notReplaced" } }
        : { atRisk: true, change: { unkept: true } },
    ]);
  },
);

it("asks about a change kept before its server named the list's history", async () => {
  const disk = keptDisk();
  const list = listServer(null);
  const before = await launch(disk, list);
  list.next = "lose-request";
  await before.add("Maya");
  disk.crash();
  list.history = FIRST;
  list.next = "save";
  const after = await launch(disk, list);
  const [entry] = after.unsent();
  expect(await after.collections.sendAgain(entry!.id)).toBe("ask");
  expect(list.sent).toHaveLength(1);
});

it("sends nothing from an editor opened before the server named the list's history", async () => {
  const list = listServer(null);
  const { collections } = await launch(keptDisk(), list);
  collections.openRecord(collections.view()!.rows[0]!);
  const editor = collections.edit("f-name")!;
  list.history = FIRST;
  await collections.reload();
  expect(await collections.change(editor, "Maya")).toBe("gone");
  expect(list.sent).toEqual([]);
});

it("checks the list's history first when the list hasn't been read", async () => {
  const disk = keptDisk();
  const list = listServer();
  const before = await launch(disk, list);
  list.next = "lose-request";
  await before.add("Maya");
  disk.crash();
  const after = await launch(disk, list);
  after.collections.close(D);
  list.next = "save";
  const [entry] = after.unsent();
  list.server.on("POST", "/sync/ws-1/ops/collection", "offline");
  expect(await after.collections.sendAgain(entry!.id)).toBe("kept");
  expect(list.sent).toHaveLength(1);
  expect(after.unsent()).toMatchObject([
    { check: false, why: { kind: "problem", problem: "offline" } },
  ]);
});

it("leaves a change unconfirmed when its home closes mid-send, and shows it on the way back", async () => {
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  let sending = false;
  list.server.on("POST", "/sync/ws-1/ops/collectionCreate", () => {
    sending = true;
    return new Promise<Answer>(() => undefined);
  });
  const adding = phone.add("Maya");
  await until(() => sending);
  phone.collections.stop();
  await adding;
  const back = await launch(disk, list, { earlier: phone.kept });
  expect(back.unsent()).toMatchObject([{ state: "unconfirmed", why: null, check: false }]);
});

it("leaves a change unconfirmed when its session ends mid-send", async () => {
  const list = listServer();
  const phone = await launch(keptDisk(), list);
  list.server.on("POST", "/sync/ws-1/ops/collectionCreate", { status: 401 });
  await phone.add("Maya");
  expect(phone.unsent()).toMatchObject([{ state: "unconfirmed" }]);
});

it("enters a refused edit again over the restored record, never by the version it had before", async () => {
  const list = listServer();
  const phone = await launch(keptDisk(), list);
  const { collections } = phone;
  list.rows[0]!.version = 3;
  await collections.reload();
  list.next = "refuse";
  phone.edit("Maya");
  await phone.settled();
  list.restore();
  list.next = "save";
  await collections.reload();
  collections.openRecord(collections.view()!.rows[0]!);
  expect([...collections.changes().values()]).toMatchObject([{ reread: true }]);
  const editor = collections.edit("f-name")!;
  expect(editor.from).toMatchObject({ expectedVersion: 1, history: RESTORED });
  expect(await collections.change(editor, "Maya"), "not without asking").toBe("restored");
  expect(list.sent).toHaveLength(1);
  expect(await collections.change(editor, "Maya", undefined, undefined, phone.key())).toBe("taken");
  await until(() => list.names()[0] === "Maya");
});

it("keeps an unanswered edit through a restart and saves it once with Try again", async () => {
  const disk = keptDisk();
  const list = listServer();
  const before = await launch(disk, list);
  list.next = "lose-answer";
  before.edit("Maya");
  await before.settled();
  disk.crash();
  list.next = "save";
  const after = await launch(disk, list);
  expect(await after.collections.sendAgain(after.unsent()[0]!.id)).toBe("saved");
  expect(list.rows).toEqual([{ id: "a0", version: 2, values: { "f-name": "Maya" } }]);
  await until(() => onDisk(disk) === 0);
});

it("asks before a form opened under one history adds to the restored list", async () => {
  const list = listServer();
  const { collections, unsent } = await launch(keptDisk(), list);
  const form = collections.newRecord()!;
  list.restore();
  await collections.reload();
  expect(await collections.create(form, { "f-name": "Maya" })).toBe("restored");
  expect(list.sent).toEqual([]);
  expect(unsent()).toEqual([]);
  const agreed = { ...form, history: RESTORED };
  expect(await collections.create(agreed, { "f-name": "Maya" })).toBe("opened");
  expect(list.names()).toEqual(["a0", "Maya"]);
});

it("asks before a refused record from before the restore is added", async () => {
  const list = listServer();
  const phone = await launch(keptDisk(), list);
  list.next = "refuse";
  await phone.add("Maya");
  list.next = "save";
  list.restore();
  await phone.collections.reload();
  expect(await phone.add("Mia")).toBe("restored");
  expect(list.sent).toHaveLength(1);
});

it("keeps an edit readable when the list can't be read as it's saved", async () => {
  const disk = keptDisk();
  const list = listServer();
  const phone = await launch(disk, list);
  const { collections } = phone;
  collections.openRecord(collections.view()!.rows[0]!);
  const editor = collections.edit("f-name")!;
  collections.close(D);
  list.next = "lose-request";
  expect(collections.change(editor, "Maya")).toBe("taken");
  await phone.settled();
  disk.crash();
  const after = await launch(disk, list);
  expect(after.collections.unsentUnread()).toBe(false);
  expect(after.unsent()).toMatchObject([
    { change: { names: { list: "Registrations", table: "People", record: "a0" } } },
  ]);
});

it("reads a kept change whose names are empty", async () => {
  const disk = keptDisk();
  const { kept, place, row, lose } = await alone(disk);
  await kept.submit(place, { ...row("Maya"), names: { list: "", table: "", fields: [] } }, lose);
  disk.crash();
  const after = await launch(disk, listServer());
  expect(after.collections.unsentUnread()).toBe(false);
  expect(after.unsent()).toHaveLength(1);
});

it("adds a form opened before the phone read what it kept beside the earlier record", async () => {
  const disk = keptDisk();
  const list = listServer();
  const before = await launch(disk, list);
  list.next = "refuse";
  await before.add("Maya");
  await until(() => disk.sql("SELECT refusal FROM list_changes")[0]?.refusal != null);
  disk.crash();
  disk.failReads = TABLE;
  const { collections, unsent } = await launch(disk, list);
  const form = collections.newRecord()!;
  disk.failReads = null;
  await collections.reload();
  await until(() => unsent().length === 1);
  await collections.create(form, { "f-name": "Mia" });
  const values = () =>
    unsent().map(({ change }) => change.kind === "create" && change.request.values?.["f-name"]);
  expect(values(), "Maya wasn't on the form").toEqual(["Maya", "Mia"]);
  // Each form corrects its own record.
  list.next = "save";
  const earlier = collections.newRecord(unsent()[0]!.id)!;
  expect(await collections.create(earlier, { "f-name": "Mina" })).toBe("opened");
  expect(values()).toEqual(["Mia"]);
  expect(list.names()).toEqual(["a0", "Mina"]);
});

it("drops from memory the changes of every account Sign out deleted", async () => {
  const disk = keptDisk();
  const list = listServer();
  const ana = await launch(disk, list);
  list.next = "lose-request";
  await ana.add("Maya");
  const sam = await launch(disk, list, { userId: "u-2", earlier: ana.kept });
  await sam.add("Mia");
  ana.kept.forget([{ origin: ana.signIn.origin, userId: "u-1" }]);
  expect(ana.unsent()).toEqual([]);
  expect(sam.unsent()).toHaveLength(1);
  ana.kept.forget(null);
  expect(sam.unsent()).toEqual([]);
});

it("opens an edit's record without leaving the widget it's shown in", async () => {
  const list = listServer();
  const phone = await launch(keptDisk(), list);
  list.next = "lose-request";
  phone.edit("Maya");
  await phone.settled();
  const target = { tableId: "t-people", kind: "table" as const };
  await phone.collections.open(D, target);
  expect(await phone.collections.openUnsent(phone.unsent()[0]!.id)).toBe("opened");
  expect(phone.collections.view()!.target).toBe(target);
  expect(phone.collections.view()!.opened?.record.id).toBe("a0");
});

it("says a change wasn't sent while a Sign out that failed holds the phone's storage", async () => {
  const disk = keptDisk();
  const { signIn, place, row, sent, lose } = await alone(disk);
  const kept = createKeptChanges({ store: disk.launch(), held: () => true });
  await kept.submit(place, row("Maya"), lose);
  expect(signIn.isCurrent()).toBe(true);
  expect(sent).toEqual([]);
  expect(kept.list(place)).toMatchObject([{ why: { kind: "signingOut" }, atRisk: true }]);
});

it("shows the version its copy holds after a correction and a Discard both reported failing", async () => {
  const disk = keptDisk();
  const { kept, place, row, sent, lose, only } = await alone(disk);
  await kept.submit(place, row("Maya"), lose);
  const mia = row("Mia");
  disk.failCommits = { match: TABLE, lands: true };
  disk.failReads = TABLE;
  await kept.replace(place, only().id, mia, lose);
  disk.failCommits = { match: TABLE, lands: false };
  disk.failReads = null;
  expect(await kept.discard(place, only().id)).toBe(false);
  disk.failCommits = null;
  await kept.again(place, only().id, lose);
  expect(only()).toMatchObject({ change: mia, why: { kind: "otherVersion" } });
  expect(sent, "the phone's version wasn't sent unseen").toHaveLength(1);
});

it("never replaces an earlier refused edit that the editor didn't show", async () => {
  const disk = keptDisk();
  const list = listServer();
  const before = await launch(disk, list);
  list.next = "refuse";
  before.edit("Maya");
  await until(() => disk.sql("SELECT refusal FROM list_changes")[0]?.refusal != null);
  disk.crash();
  disk.failReads = TABLE;
  const { collections, unsent } = await launch(disk, list);
  collections.openRecord(collections.view()!.rows[0]!);
  const editor = collections.edit("f-name")!;
  disk.failReads = null;
  await collections.reload();
  await until(() => unsent().length === 1);
  expect(await collections.change(editor, "Mia")).toBe("earlier");
  expect(unsent()).toMatchObject([{ change: { request: { value: "Maya" } } }]);
  expect(list.sent).toHaveLength(1);
});

it("shows the newest of a record's edits when the phone reads an earlier one late", async () => {
  const disk = keptDisk();
  const list = listServer();
  const before = await launch(disk, list);
  list.next = "lose-request";
  before.edit("Maya");
  await before.settled();
  disk.crash();
  disk.failReads = TABLE;
  const after = await launch(disk, list);
  after.edit("Mia");
  await after.settled();
  disk.failReads = null;
  await after.collections.reload();
  await until(() => after.unsent().length === 2);
  expect(
    after.unsent().map(({ change }) => "value" in change.request && change.request.value),
  ).toEqual(["Maya", "Mia"]);
  expect([...after.collections.changes().values()]).toMatchObject([{ change: { value: "Mia" } }]);
});

it("keeps a refused record's values when its table takes none any more", async () => {
  const list = listServer();
  const { collections, add, unsent } = await launch(keptDisk(), list);
  list.next = "refuse";
  await add("Maya");
  list.next = "save";
  expect(await collections.create(collections.newRecord(unsent()[0]!.id)!)).toBe("kept");
  expect(unsent()).toMatchObject([{ change: { request: { values: { "f-name": "Maya" } } } }]);
  expect(list.sent).toHaveLength(1);
});

it("says so when an unsent edit's record is gone, or another new record is still saving", async () => {
  const list = listServer();
  const phone = await launch(keptDisk(), list);
  const { collections } = phone;
  list.next = "lose-request";
  phone.edit("Maya");
  await phone.settled();
  list.rows = [];
  expect(await collections.openUnsent(phone.unsent()[0]!.id)).toBe("gone");
  const first = phone.add("Mia");
  await Promise.resolve();
  expect(await collections.create(collections.newRecord()!, { "f-name": "Mina" })).toBe("busy");
  await first;
});

it("holds an unsent record while Try again checks the list, and never adds it again from an old form", async () => {
  const disk = keptDisk();
  const list = listServer();
  const before = await launch(disk, list);
  list.next = "lose-request";
  await before.add("Maya");
  disk.crash();
  const { collections, unsent } = await launch(disk, list);
  const form = collections.newRecord(unsent()[0]!.id)!;
  collections.close(D);
  void collections.open(D);
  list.next = "save";
  const sending = collections.sendAgain(form.id);
  expect(unsent()).toMatchObject([{ state: "saving" }]);
  await sending;
  await until(() => collections.view()?.reading === null);
  expect(await collections.create(form, { "f-name": "Maya" })).toBe("saved");
  expect(list.names()).toEqual(["a0", "Maya"]);
});

it.each([false, true])(
  "asks before a refused change is entered again on a server that names no history (app restarted: %s)",
  async (restarts) => {
    const disk = keptDisk();
    const list = listServer(null);
    let phone = await launch(disk, list);
    const again = async () => {
      if (!restarts) return;
      await until(() => disk.sql("SELECT refusal FROM list_changes")[0]?.refusal != null);
      disk.crash();
      phone = await launch(disk, list);
    };
    list.next = "refuse";
    phone.edit("Maya");
    await phone.settled();
    await again();
    list.restore();
    list.next = "save";
    phone.collections.openRecord(phone.collections.view()!.rows[0]!);
    const editor = phone.collections.edit("f-name")!;
    expect(await phone.collections.change(editor, "Maya")).toBe("unchecked");
    expect(list.sent).toHaveLength(1);
    expect(await phone.collections.change(editor, "Maya", undefined, undefined, phone.key())).toBe(
      "taken",
    );
    await until(() => phone.unsent().length === 0);

    list.next = "refuse";
    await phone.add("Mia");
    await again();
    list.next = "save";
    const form = phone.collections.newRecord(phone.unsent()[0]!.id)!;
    expect(await phone.collections.create(form, { "f-name": "Mia" })).toBe("unchecked");
    expect(list.sent).toHaveLength(3);
    expect(await phone.collections.create(form, { "f-name": "Mia" }, {}, phone.key())).toBe(
      "opened",
    );
    expect(list.names()).toEqual(["Maya", "Mia"]);
  },
);

it("asks before a change refused on Try again is entered again on a server that names no history", async () => {
  const list = listServer(null);
  const phone = await launch(keptDisk(), list);
  list.next = "lose-request";
  phone.edit("Maya");
  await phone.settled();
  list.next = "refuse";
  await phone.collections.sendAgain(phone.unsent()[0]!.id, true);
  expect(phone.unsent()[0]).toMatchObject({ state: "unconfirmed", check: true });
  list.restore();
  list.next = "save";
  phone.collections.openRecord(phone.collections.view()!.rows[0]!);
  // It may have saved, so the person reads the record again first.
  expect(await phone.collections.reloadRecord()).toBe(true);
  expect(phone.collections.reopen([...phone.collections.changes().values()][0]!)).toBe(true);
  const editor = phone.collections.edit("f-name")!;
  const sent = list.sent.length;
  expect(await phone.collections.change(editor, "Maya")).toBe("unchecked");
  expect(list.sent).toHaveLength(sent);
  expect(await phone.collections.change(editor, "Maya", undefined, undefined, phone.key())).toBe(
    "taken",
  );
  await until(() => phone.unsent().length === 0);

  list.next = "lose-request";
  await phone.add("Mia");
  list.next = "refuse";
  await phone.collections.sendAgain(phone.unsent()[0]!.id, true);
  expect(phone.unsent()[0]).toMatchObject({ state: "unconfirmed", check: true });
  list.next = "save";
  const form = phone.collections.newRecord(phone.unsent()[0]!.id)!;
  expect(await phone.collections.create(form, { "f-name": "Mia" })).toBe("unchecked");
  expect(list.sent).toHaveLength(sent + 3);
});

it.each([false, true])(
  "asks when a form that stayed open through a refusal is sent again on a server that names no history (refused on Try again: %s)",
  async (retried) => {
    const list = listServer(null);
    const phone = await launch(keptDisk(), list);
    const { collections } = phone;
    const form = collections.newRecord()!;
    list.next = retried ? "lose-request" : "refuse";
    expect(await collections.create(form, { "f-name": "Mia" }), "a first send goes").toBe("kept");
    if (retried) {
      list.next = "refuse";
      await collections.sendAgain(phone.unsent()[0]!.id, true);
    }
    const sent = list.sent.length;
    const first = phone.key();
    list.restore();
    expect(await collections.create(form, { "f-name": "Mia B" })).toBe("unchecked");
    expect(list.sent).toHaveLength(sent);

    // A yes covers the change it was given for, not the next one the same form sends.
    list.next = "refuse";
    expect(await collections.create(form, { "f-name": "Mia B" }, {}, first)).toBe("kept");
    expect(list.sent).toHaveLength(sent + 1);
    list.restore();
    list.next = "save";
    expect(await collections.create(form, { "f-name": "Mia C" })).toBe("unchecked");
    expect(await collections.create(form, { "f-name": "Mia C" }, {}, first)).toBe("unchecked");
    expect(list.sent).toHaveLength(sent + 1);
    expect(await collections.create(form, { "f-name": "Mia C" }, {}, phone.key())).toBe("opened");
    expect(list.names()).toContain("Mia C");
  },
);

it.each([false, true])(
  "never sends an editor's change twice without asking on a server that names no history (it corrected a refused change: %s)",
  async (corrects) => {
    const list = listServer(null);
    const phone = await launch(keptDisk(), list);
    const { collections } = phone;
    list.next = "refuse";
    if (corrects) {
      phone.edit("Maya");
      await phone.settled();
    }
    collections.openRecord(collections.view()!.rows[0]!);
    const editor = collections.edit("f-name")!;
    const first = corrects ? phone.key() : undefined;
    expect(await collections.change(editor, "Maya B", undefined, undefined, first)).toBe("taken");
    await phone.settled();
    const sent = list.sent.length;
    list.restore();
    list.next = "save";
    // An editor that started from no unsent change can't replace the one it made.
    const refused = corrects ? "unchecked" : "earlier";
    expect(await collections.change(editor, "Maya C")).toBe(refused);
    expect(await collections.change(editor, "Maya C", undefined, undefined, first)).toBe(refused);
    expect(list.sent).toHaveLength(sent);
  },
);

it("asks when a form that stayed open through a refusal is sent again to a restored list", async () => {
  const list = listServer();
  const phone = await launch(keptDisk(), list);
  const { collections } = phone;
  const form = collections.newRecord()!;
  list.next = "refuse";
  expect(await collections.create(form, { "f-name": "Mia" })).toBe("kept");
  list.restore();
  list.next = "save";
  await collections.reload();
  expect(await collections.create(form, { "f-name": "Mia B" })).toBe("restored");
  expect(list.sent).toHaveLength(1);
  const { history } = collections.view()!.description!;
  expect(
    await collections.create({ ...form, history }, { "f-name": "Mia B" }, {}, phone.key()),
  ).toBe("opened");
});

it("asks before a refused record without fields is added again on a server that names no history", async () => {
  const list = listServer(null);
  const phone = await launch(keptDisk(), list);
  const { collections } = phone;
  list.next = "refuse";
  expect(await collections.create(collections.newRecord()!)).toBe("kept");
  list.restore();
  list.next = "save";
  // New record leaves the refused one alone, and Add again asks.
  expect(await collections.create(collections.newRecord()!)).toBe("kept");
  const again = collections.newRecord(phone.unsent()[0]!.id)!;
  expect(await collections.create(again)).toBe("unchecked");
  expect(list.sent).toHaveLength(1);
  expect(await collections.create(again, undefined, {}, phone.key())).toBe("opened");
  expect(list.rows).toHaveLength(2);
});

it.each([FIRST, null])(
  "never sends a form or an editor again while its change may have saved (history named: %s)",
  async (history) => {
    const list = listServer(history);
    const phone = await launch(keptDisk(), list);
    const { collections } = phone;
    const form = collections.newRecord()!;
    list.next = "lose-answer";
    expect(await collections.create(form, { "f-name": "Mia" })).toBe("kept");
    collections.openRecord(collections.view()!.rows[0]!);
    const editor = collections.edit("f-name")!;
    expect(await collections.change(editor, "Maya")).toBe("taken");
    await until(() => phone.unsent().every(({ state }) => state === "unconfirmed"));
    list.next = "save";
    // Not even with a yes: Try again or Discard comes first.
    for (const { id, change } of phone.unsent()) {
      const { idempotencyKey } = change.request;
      if (id === form.id)
        expect(await collections.create(form, { "f-name": "Mia B" }, {}, idempotencyKey)).toBe(
          "kept",
        );
      else
        expect(
          await collections.change(editor, "Maya B", undefined, undefined, idempotencyKey),
        ).toBe("earlier");
    }
    expect(phone.unsent()).toHaveLength(2);
    expect(list.sent).toHaveLength(2);
    expect(list.names()).toEqual(["Maya", "Mia"]);
  },
);

it.each([
  ["a refusal", null, false, false],
  ["a refusal", FIRST, false, false],
  ["a refusal on Try again", null, true, false],
  ["a refusal on Try again", FIRST, true, false],
  ["a refusal, from the form that sent it", null, false, true],
  ["a refusal on Try again, from the form that sent it", null, true, true],
] as const)(
  "sends nothing from a form whose unsent record was discarded after %s (history named: %s)",
  async (_, history, retried, sentIt) => {
    const list = listServer(history);
    const phone = await launch(keptDisk(), list);
    const { collections } = phone;
    const first = collections.newRecord()!;
    list.next = retried ? "lose-request" : "refuse";
    expect(await collections.create(first, { "f-name": "Mia" })).toBe("kept");
    if (retried) {
      list.next = "refuse";
      await collections.sendAgain(first.id, true);
    }
    const form = sentIt ? first : collections.newRecord(first.id)!;
    const key = phone.key();
    const sent = list.sent.length;
    expect(await collections.discardUnsent(first.id)).toBe(true);
    list.next = "save";
    expect(await collections.create(form, { "f-name": "Mia" })).toBe("discarded");
    list.restore();
    await collections.reload();
    // Not even with a yes given for the discarded record.
    expect(await collections.create(form, { "f-name": "Mia" }, {}, key)).toBe("discarded");
    expect(collections.newRecord(first.id), "nor from its line").toBeNull();
    expect(list.sent).toHaveLength(sent);
    expect(await collections.create(collections.newRecord()!, { "f-name": "Mia" })).toBe("opened");
  },
);

it.each([
  ["a refusal", null, false, false],
  ["a refusal", FIRST, false, false],
  ["a refusal on Try again", null, true, false],
  ["a refusal on Try again", FIRST, true, false],
  ["a refusal, from the editor that sent it", null, false, true],
  ["a refusal on Try again, from the editor that sent it", null, true, true],
] as const)(
  "sends nothing from an editor whose unsent change was discarded after %s (history named: %s)",
  async (_, history, retried, sentIt) => {
    const list = listServer(history);
    const phone = await launch(keptDisk(), list);
    const { collections } = phone;
    collections.openRecord(collections.view()!.rows[0]!);
    const first = collections.edit("f-name")!;
    list.next = retried ? "lose-request" : "refuse";
    expect(await collections.change(first, "Maya")).toBe("taken");
    await phone.settled();
    if (retried) {
      list.next = "refuse";
      await collections.sendAgain(phone.unsent()[0]!.id, true);
      await collections.reloadRecord();
      expect(collections.reopen([...collections.changes().values()][0]!)).toBe(true);
    }
    const editor = sentIt ? first : collections.edit("f-name")!;
    const key = phone.key();
    const sent = list.sent.length;
    expect(await collections.discardUnsent(phone.unsent()[0]!.id)).toBe(true);
    list.next = "save";
    expect(await collections.change(editor, "Maya")).toBe("settled");
    list.restore();
    expect(await collections.change(editor, "Maya", undefined, undefined, key)).toBe("settled");
    expect(list.sent).toHaveLength(sent);
    expect(await collections.change(collections.edit("f-name")!, "Maya")).toBe("taken");
    await until(() => list.sent.length === sent + 1);
  },
);

it("sends nothing from an editor whose unsent change Try again saved", async () => {
  const list = listServer(null);
  const phone = await launch(keptDisk(), list);
  const { collections } = phone;
  collections.openRecord(collections.view()!.rows[0]!);
  const first = collections.edit("f-name")!;
  list.next = "lose-request";
  expect(await collections.change(first, "Maya")).toBe("taken");
  await phone.settled();
  list.next = "save";
  expect(await collections.sendAgain(phone.unsent()[0]!.id, true)).toBe("saved");
  expect(await collections.change(first, "Mia")).toBe("settled");
  expect(list.names()).toEqual(["Maya"]);
});

it("sends nothing from a form or editor opened after a restart, once its change was discarded", async () => {
  const disk = keptDisk();
  const list = listServer(null);
  const before = await launch(disk, list);
  list.next = "refuse";
  before.edit("Maya");
  await before.settled();
  await before.add("Mia");
  await until(
    () => disk.sql("SELECT entry_id FROM list_changes WHERE refusal IS NOT NULL").length === 2,
  );
  disk.crash();
  list.next = "save";
  const { collections, unsent } = await launch(disk, list);
  const form = collections.newRecord(unsent().find(({ change }) => change.kind === "create")!.id)!;
  collections.openRecord(collections.view()!.rows[0]!);
  const editor = collections.edit("f-name")!;
  for (const { id } of [...unsent()]) expect(await collections.discardUnsent(id)).toBe(true);
  list.restore();
  expect(await collections.create(form, { "f-name": "Mia" })).toBe("discarded");
  expect(await collections.change(editor, "Maya")).toBe("settled");
  expect(list.sent).toHaveLength(2);
});

it("opens no form from the line of a record that Try again saved", async () => {
  const list = listServer(null);
  const phone = await launch(keptDisk(), list);
  list.next = "lose-request";
  await phone.add("Mia");
  const { id } = phone.unsent()[0]!;
  list.next = "save";
  expect(await phone.collections.sendAgain(id, true)).toBe("opened");
  expect(phone.collections.newRecord(id)).toBeNull();
});

it.each(["retry", "discard"])(
  "does not refresh a different table under a new draft on a late %s receipt",
  async (action) => {
    const list = listServer(FIRST, true);
    const phone = await launch(keptDisk(), list);
    const { collections } = phone;
    list.next = "lose-answer";
    await phone.add("Maya");
    await phone.settled();
    const { id } = phone.unsent()[0]!;
    const held = deferred<Answer>();
    list.server.on("POST", "/sync/ws-1/ops/collectionSaved", () => held.promise);
    list.next = "rules";
    const result = action === "retry" ? collections.sendAgain(id) : collections.discardUnsent(id);
    await until(() => phone.unsent()[0]?.state === "checking");
    await collections.chooseTable("t-other");
    expect(collections.newRecord()?.tableId).toBe("t-other");
    const reads = list.server.calls.length;
    held.resolve(ok({ saved: true }));
    await result;
    expect(phone.unsent()[0]?.state).toBe("saved");
    expect(list.server.calls).toHaveLength(reads);
    expect(collections.view()?.tableId).toBe("t-other");
  },
);

it("refreshes the saved table on OK but leaves a form opened during that refresh alone", async () => {
  const list = listServer();
  const phone = await launch(keptDisk(), list);
  const { collections } = phone;
  list.next = "lose-answer";
  await phone.add("Ana");
  await phone.settled();
  const { id } = phone.unsent()[0]!;
  await collections.discardUnsent(id);
  expect(phone.unsent()[0]?.state).toBe("saved");
  const held = deferred<Answer>();
  list.server.on("POST", "/sync/ws-1/ops/collection", () => held.promise);
  expect(await collections.discardUnsent(id)).toBe(true);
  expect(collections.view()?.reading).toBe("refresh");
  const form = collections.newRecord();
  expect(form?.tableId).toBe("t-people");
  held.resolve({ status: 404 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(collections.view()?.reading).toBeNull();
  expect(collections.view()?.description?.tables[0]?.tableId).toBe("t-people");
});
