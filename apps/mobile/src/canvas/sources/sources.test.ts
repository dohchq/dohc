import { parseQueryParams } from "expo-router/build/fork/getStateFromPath-forks";
import { useLocalSearchParams } from "expo-router/build/hooks/useLocalSearchParams";
import { resolveHref } from "expo-router/build/link/href";
import { LocalRouteParamsContext } from "expo-router/build/Route";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { createAppRunner, createWorkspaceApps } from "../../apps/appStore";
import { createWorkspaceCollections } from "../../collections/collectionStore";
import { readRecordPreviews } from "../../collections/recordPreview";
import { createScopedEnds } from "../../pages/pageLive";
import { collectionOperations } from "../../server/phoneCollections";
import { A, answerLaunch, signedIn, version } from "../../server/testApps";
import { deferred, testServer, type Answer } from "../../server/testServer";
import { createReadCache, type View, type ViewState } from "../../server/workspaceData";
import { widgetChanges } from "./changes";
import { canvasSources, shownSources, type Canvas } from "./sources";

const path = "/sync/ws-1/ops/workReferences";
const ref = (n: number) => String(n).padStart(43, "r");
const reply = (references: Record<string, unknown>, cursor?: string): Answer => ({
  status: 200,
  body: { ok: true, result: { ok: true, references }, cursor },
});
const note = { kind: "file", path: "shop/Price.md", objectId: "original" };
const list = { kind: "collection", name: "Stock", datasetId: "inventory", tableId: "items" };
const scope = { workspace: "ws-1", instance: "4" };
const tapped = { t0: expect.stringMatching(/^\d+$/) };

function setup(cards: Canvas["cards"] = [{ id: "one", reference: ref(1) }], android = false) {
  const server = testServer();
  const session = new AbortController();
  const signIn = signedIn(server, () => !session.signal.aborted);
  const runner = createAppRunner();
  const workspaceId = "ws-1";
  const apps = createWorkspaceApps({
    signIn,
    workspaceId,
    runner,
    fetch: server.fetch,
    cache: createReadCache(),
    ends: createScopedEnds(),
  });
  const held = new Map<string, unknown>();
  const data = {
    workspaceId,
    instance: 4,
    isOpen: () => true,
    state: <T>(view: View<T>): ViewState<T> => ({
      value: (held.get(view.id) as T | undefined) ?? null,
      loading: false,
      problem: null,
      failures: 0,
    }),
    save: <T>(view: View<T>, value: T) => void held.set(view.id, value),
    invalidate: vi.fn(),
  };
  const browser = {
    openBrowserAsync: vi.fn(async (_url: string, _options?: { browserPackage: string }) => {}),
    getCustomTabsSupportingBrowsersAsync: vi.fn(
      async (): Promise<{ preferredBrowserPackage?: string; servicePackages: string[] }> => ({
        preferredBrowserPackage: "org.browser",
        servicePackages: ["org.other", "org.browser"],
      }),
    ),
  };
  const host = {
    signIn,
    data,
    changes: widgetChanges(data),
    apps,
    collections: createWorkspaceCollections(signIn, workspaceId, createScopedEnds()),
    android,
    closeLibrary: vi.fn(),
    documentCollections: vi.fn((): { path: string; name: string }[] | null => null),
    loadBrowser: vi.fn(async () => browser),
    browserFailure: vi.fn(),
    openFailed: vi.fn(),
    push: vi.fn(),
    openList: vi.fn(),
  };
  const changed = vi.fn();
  const actions = canvasSources({ workspaceId, instance: 4, cards }, host, changed);
  const start = () => {
    const stop = actions.start();
    void actions.refresh();
    return stop;
  };
  return {
    ...actions,
    start,
    actionsStart: actions.start,
    changed,
    browser,
    ...host,
    host,
    held,
    server,
    session,
    runner,
  };
}

const decision = {
  kind: "record" as const,
  name: "Decisions",
  datasetId: "design",
  tableId: "decisions",
  recordId: 0,
};
const describePath = "/sync/ws-1/ops/collection";
const rowsPath = "/sync/ws-1/ops/collectionRecords";
const byIdPath = "/sync/ws-1/ops/collectionRecordsById";
const history = "1".repeat(64);
const result = (value: object): Answer => ({
  status: 200,
  body: { ok: true, result: { history, ...value } },
});
const decisions = (canRead = true, more: object = {}) => {
  const table = {
    tableId: "decisions",
    name: "Decisions",
    primaryFieldId: "title",
    fields: [
      { fieldId: "votes", name: "Votes", type: "number" },
      { fieldId: "title", name: "Decision", type: "text" },
      { fieldId: "status", name: "Status", type: "select", options: ["Proposed", "Approved"] },
      { fieldId: "cancelled", name: "Cancelled", type: "checkbox" },
      { fieldId: "reference", name: "Reference", type: "text" },
      { fieldId: "note", name: "Note", type: "text" },
    ].map((f) => ({ ...f, editable: true, reversible: true })),
    createFields: [],
    canRead,
    canCreate: false,
    canDelete: false,
  };
  return result({
    datasetId: decision.datasetId,
    name: "Design",
    revision: 3,
    revisionSha256: "a".repeat(64),
    tables: [{ ...table, tableId: "other", name: "Other" }, table],
    ...more,
  });
};
const row = (id: string | number, status = "Proposed", version = 1) => ({
  id,
  version,
  values: {
    title: "Keep the caption",
    votes: 0,
    status,
    cancelled: false,
    reference: "D-411",
    note: "",
  },
});
const records = (...rows: ReturnType<typeof row>[]) =>
  result({ status: "ready", rows, nextCursor: null, files: {}, relations: {} });

it("can expand the same decision to every populated detail in table order without taking over the editor", async () => {
  const s = setup();
  s.server.on("POST", describePath, decisions());
  s.server.on("POST", rowsPath, records(row(0)));
  const show = vi.fn();
  await readRecordPreviews(
    collectionOperations(s.signIn.client, "ws-1", s.session.signal),
    [[ref(1), decision]],
    () => true,
    show,
    "all",
  );
  expect(show.mock.calls[0]?.[1]).toMatchObject({
    name: "Keep the caption",
    details: [
      { label: "Votes", value: "0" },
      { label: "Status", value: "Proposed" },
      { label: "Cancelled", value: "Not checked" },
      { label: "Reference", value: "D-411" },
    ],
  });
  expect(s.collections.view()).toBeNull();
});

it("opens a decision beside a screenshot, saves with its real version, and catches a save that finishes after Back", async () => {
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "image", reference: ref(2) },
  ]);
  s.server.on(
    "POST",
    path,
    reply({
      [ref(1)]: decision,
      [ref(2)]: { kind: "file", path: "Checkout.png", objectId: "shot" },
    }),
  );
  s.server.on("POST", describePath, decisions());
  let current = row(0);
  s.server.on("POST", rowsPath, () => records(current));
  const save = deferred<Answer>();
  const edit = "/sync/ws-1/ops/collectionEdit";
  s.server.on("POST", edit, () => save.promise);
  let close = s.actionsStart();
  await s.refresh();
  expect(s.source("image")).toEqual({ kind: "file", name: "Checkout.png" });
  expect(s.source("one")).toMatchObject({
    kind: "record",
    name: "Keep the caption",
    table: "Decisions",
    details: [
      { label: "Status", value: "Proposed", highlighted: true },
      { label: "Votes", value: "0" },
    ],
  });
  expect(s.held.get("widgetNames")).toEqual({ [ref(2)]: { kind: "file", name: "Checkout.png" } });
  expect(s.collections.view()).toBeNull();
  // An edit made elsewhere after preview must be picked up before editing.
  current = row(0, "Proposed", 4);
  await s.open("one");
  expect(s.push).toHaveBeenCalledExactlyOnceWith("/collection-record");
  expect(s.openList).not.toHaveBeenCalled();
  expect(s.server.calls.filter((c) => c.path === rowsPath).map((c) => c.body)).toEqual(
    Array(2).fill({ datasetId: "design", tableId: "decisions", recordId: 0 }),
  );
  close();
  expect(s.source("one").kind).toBe("loading");
  const field = s.collections.edit("status")!;
  expect(s.collections.change(field, "Approved")).toBe("taken");
  await vi.waitFor(() =>
    expect(s.server.calls.find((c) => c.path === edit)?.body).toMatchObject({
      datasetId: "design",
      tableId: "decisions",
      recordId: 0,
      expectedVersion: 4,
      fieldId: "status",
      revision: 3,
      history,
      value: "Approved",
    }),
  );
  s.collections.closeRecord();
  expect(s.collections.view()).toBeNull();
  close = s.actionsStart();
  await s.refresh();
  expect(s.source("one")).toMatchObject({
    pending: "saving",
    details: [{ value: "Proposed" }, { value: "0" }],
  });
  current = row(0, "Approved", 5);
  save.resolve(result({ saved: { version: 5, priorValue: "Proposed" } }));
  await vi.waitFor(() =>
    expect(s.source("one")).toMatchObject({ details: [{ value: "Approved" }, { value: "0" }] }),
  );
  close();
  await s.collections.open("design", { tableId: "decisions", kind: "table" });
  expect(s.collections.view()?.rows).toEqual([current]);
});

it("keeps a refused edit for the next visit without claiming it saved, preserving the selected table in All work", async () => {
  const s = setup();
  s.server.on("POST", path, reply({ [ref(1)]: decision }));
  s.server.on("POST", describePath, decisions());
  s.server.on("POST", rowsPath, records(row(0)));
  s.server.on(
    "POST",
    "/sync/ws-1/ops/collectionEdit",
    result({ refused: { code: "stale_record", message: "Changed" } }),
  );
  await s.collections.open("design");
  expect(s.collections.view()?.tableId).toBe("other");
  s.collections.close("design");
  let close = s.actionsStart();
  await s.refresh();
  await s.open("one");
  close();
  s.collections.change(s.collections.edit("status")!, "Approved");
  await vi.waitFor(() => expect(s.collections.unsent()[0]?.refusal?.code).toBe("stale_record"));
  s.collections.closeRecord();
  close = s.actionsStart();
  await s.refresh();
  expect(s.source("one")).toMatchObject({
    pending: "unconfirmed",
    details: [{ value: "Proposed" }, { value: "0" }],
  });
  await s.open("one");
  close();
  expect(s.collections.view()?.opened?.record.id).toBe(0);
  expect(s.collections.unsent()[0]?.change.request).toMatchObject({
    recordId: 0,
    value: "Approved",
  });
  s.collections.closeRecord();
  await s.collections.open("design");
  expect(s.collections.view()?.tableId).toBe("other");
});

it("drops a late preview and prevents a pending tap from opening a record after its pin is withdrawn", async () => {
  const s = setup();
  s.server.on("POST", path, reply({ [ref(1)]: decision }));
  s.server.on("POST", describePath, decisions());
  const pending = deferred<Answer>();
  s.server.on("POST", rowsPath, () => pending.promise);
  const close = s.actionsStart();
  const reading = s.refresh();
  await vi.waitFor(() => expect(s.server.calls.at(-1)?.path).toBe(rowsPath));
  const opening = s.open("one");
  await vi.waitFor(() => expect(s.server.calls.filter((c) => c.path === rowsPath)).toHaveLength(2));
  s.server.on("POST", path, reply({ [ref(1)]: null }));
  await s.refresh();
  pending.resolve(records(row(0)));
  await Promise.all([reading, opening]);
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  expect(s.collections.view()).toBeNull();
  expect(s.push).not.toHaveBeenCalled();
  close();
});

it("loads duplicate placements once and keeps numeric and text IDs separate", async () => {
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "again", reference: ref(1) },
    { id: "two", reference: ref(2) },
  ]);
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: { ...decision, recordId: 1 }, [ref(2)]: { ...decision, recordId: "1" } }),
  );
  s.server.on("POST", describePath, decisions());
  s.server.on("POST", rowsPath, ({ body }) => {
    const { recordId } = body as { recordId: string | number };
    const record = row(recordId);
    return records({ ...record, values: { ...record.values, title: typeof recordId } });
  });
  const close = s.actionsStart();
  await s.refresh();
  expect(s.server.calls.filter((c) => c.path === describePath)).toHaveLength(1);
  expect(s.server.calls.filter((c) => c.path === rowsPath)).toHaveLength(2);
  expect(s.source("one")).toMatchObject({ kind: "record", name: "number" });
  expect(s.source("again")).toEqual(s.source("one"));
  expect(s.source("two")).toMatchObject({ kind: "record", name: "string" });
  await s.open("two");
  expect(s.collections.view()?.opened?.record.id).toBe("1");
  close();
});

it("reads a table's records in one request where the server can, tries a refused one again, and asks for what it left", async () => {
  const ids = [1, "1", 2, 3];
  const s = setup(ids.map((_, n) => ({ id: String(n), reference: ref(n) })));
  s.server.on(
    "POST",
    path,
    reply(Object.fromEntries(ids.map((recordId, n) => [ref(n), { ...decision, recordId }]))),
  );
  s.server.on("POST", describePath, decisions(true, { readsRecordsById: true }));
  const named = (id: string | number) => {
    const record = row(id);
    return { ...record, values: { ...record.values, title: typeof id + id } };
  };
  const some = (rows: object[], unread: unknown[], more: object = {}) =>
    result({ status: "ready", rows, unread, nextCursor: null, files: {}, relations: {}, ...more });
  const busy = { status: 503, body: { ok: false, code: "server_busy" } };
  const shows = () =>
    ids.map((_, n) => {
      const source = s.source(String(n));
      return source.kind === "record" ? source.name : source.kind;
    });
  const asked = () =>
    s.server.calls.splice(0).flatMap((c) => (c.path === byIdPath ? [c.body] : []));
  const batch = (...recordIds: unknown[]) => ({
    datasetId: "design",
    tableId: "decisions",
    recordIds,
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    // Record 1 fails slowly and takes all the time there was. Record 2 is gone. Neither costs the others anything.
    s.server.on(
      "POST",
      byIdPath,
      busy,
      some([], ["1", 2, 3]),
      some([named("1")], [3]),
      some([named(3)], []),
    );
    const close = s.actionsStart();
    let reading = s.refresh();
    await vi.advanceTimersByTimeAsync(999);
    expect(shows()).toEqual(Array(4).fill("loading"));
    await vi.advanceTimersByTimeAsync(1);
    await reading;
    expect(shows()).toEqual(["unavailable", "string1", "unavailable", "number3"]);
    expect(s.server.calls.some((c) => c.path === rowsPath)).toBe(false);
    expect(asked()).toEqual([batch(...ids), batch(...ids), batch("1", 2, 3), batch(3)]);
    // Refused twice, or answered from another history or with nothing read, it shows no old value and stops asking.
    for (const answer of [
      busy,
      some([named(1)], ["1", 2, 3], { history: "2".repeat(64) }),
      some([], ids),
    ]) {
      s.server.on("POST", byIdPath, answer);
      reading = s.refresh();
      await vi.advanceTimersByTimeAsync(1_000);
      await reading;
      expect(shows()).toEqual(Array(4).fill("unavailable"));
      expect(asked()).toHaveLength(answer === busy ? 2 : 1);
    }
    close();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  "deleted",
  "wrong ID type",
  "missing table",
  "access withdrawn",
  "different history",
  "offline",
])("clears the record and never opens a fallback after a fresh read (%s)", async (reason) => {
  const s = setup();
  s.server.on("POST", path, reply({ [ref(1)]: decision }));
  s.server.on("POST", describePath, decisions());
  s.server.on("POST", rowsPath, records(row(0)));
  const close = s.actionsStart();
  await s.refresh();
  expect(s.source("one").kind).toBe("record");
  if (reason === "access withdrawn") s.server.on("POST", describePath, decisions(false));
  if (reason === "missing table")
    s.server.on(
      "POST",
      describePath,
      result({
        datasetId: "design",
        name: "Design",
        revision: 4,
        revisionSha256: "b".repeat(64),
        tables: [],
      }),
    );
  if (reason === "deleted") s.server.on("POST", rowsPath, records());
  if (reason === "wrong ID type") s.server.on("POST", rowsPath, records(row("0")));
  if (reason === "offline") s.server.on("POST", rowsPath, "offline");
  if (reason === "different history")
    s.server.on(
      "POST",
      rowsPath,
      result({
        status: "ready",
        history: "2".repeat(64),
        rows: [row(0)],
        nextCursor: null,
        files: {},
        relations: {},
      }),
    );
  await s.refresh();
  expect(s.source("one").kind).toBe("unavailable");
  await s.open("one");
  expect(s.source("one").kind).toBe("unavailable");
  expect(s.push).not.toHaveBeenCalled();
  expect(s.openList).not.toHaveBeenCalled();
  expect(s.collections.view()).toBeNull();
  if (reason === "missing table" || reason === "access withdrawn")
    expect(s.server.calls.filter((c) => c.path === rowsPath)).toHaveLength(1);
  close();
});

it("never keeps a card that shows another Collection's label, which can go while this phone's file list is behind", async () => {
  const s = setup([1, 2].map((n) => ({ id: String(n), reference: ref(n) })));
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: { ...decision, recordId: 1 }, [ref(2)]: { ...decision, recordId: 2 } }),
  );
  const field = { editable: true, reversible: true };
  const table = {
    tableId: "decisions",
    name: "Decisions",
    primaryFieldId: "title",
    fields: [
      { ...field, fieldId: "title", name: "Decision", type: "text" },
      {
        ...field,
        fieldId: "account",
        name: "Account",
        type: "relation",
        relation: { many: false },
      },
    ],
    createFields: [],
    canRead: true,
    canCreate: false,
    canDelete: false,
  };
  s.server.on(
    "POST",
    describePath,
    result({
      datasetId: decision.datasetId,
      name: "Design",
      revision: 3,
      revisionSha256: "a".repeat(64),
      tables: [table],
    }),
  );
  // The server gives the label only while the other Collection's dataset.json is there.
  let relations: object = {};
  const linked = new Set([1]);
  const asked: unknown[] = [];
  s.server.on("POST", rowsPath, ({ body }) => {
    const { recordId: id } = body as { recordId: number };
    asked.push(id);
    const values = linked.has(id) ? { title: "Linked", account: "b1" } : { title: "Plain" };
    const rows = [{ id, version: 1, values }];
    return result({ status: "ready", rows, nextCursor: null, files: {}, relations });
  });
  const account = (id = "1") => {
    const source = s.source(id);
    return source.kind === "record" ? source.details?.[0]?.value : source.kind;
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const close = s.actionsStart();
    await s.refresh(true);
    expect(account()).toBe("b1");
    // It comes back, but the list that would say so fails. The recheck shows the label.
    relations = { account: { '"b1"': "Globex" } };
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(account()).toBe("Globex"));
    // It goes again, so the next good list looks as it did before.
    relations = {};
    asked.length = 0;
    await s.refresh(true);
    expect(account()).toBe("b1");
    expect(asked).toEqual([1]);
    // The plain card is hidden by a failed lookup, and has a relation once it can be read again.
    const lookup = reply({
      [ref(1)]: { ...decision, recordId: 1 },
      [ref(2)]: { ...decision, recordId: 2 },
    });
    s.server.on("POST", path, "offline", lookup);
    await s.refresh(true);
    expect(account("2")).toBe("unavailable");
    linked.add(2);
    relations = { account: { '"b1"': "Globex" } };
    await s.refresh(true);
    expect(account("2")).toBe("Globex");
    relations = {};
    await s.refresh(true);
    expect(account("2")).toBe("b1");
    close();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps records read in the last 30 s when a file is added, and reads one refused or cut short, then all when due", async () => {
  const s = setup([1, 2].map((n) => ({ id: String(n), reference: ref(n) })));
  const lookup = reply({
    [ref(1)]: { ...decision, recordId: 1 },
    [ref(2)]: { ...decision, recordId: 2 },
  });
  s.server.on("POST", path, lookup);
  s.server.on("POST", describePath, decisions());
  let refused: unknown = 2;
  let status = "Proposed";
  s.server.on("POST", rowsPath, ({ body }) => {
    const { recordId } = body as { recordId: number };
    if (recordId === refused) return { status: 429, body: { ok: false, code: "rate_limited" } };
    return records(row(recordId, status));
  });
  const asked = () =>
    s.server.calls
      .splice(0)
      .flatMap((c) => (c.path === rowsPath ? [(c.body as { recordId: number }).recordId] : []));
  const shows = (id: string) => {
    const source = s.source(id);
    return source.kind === "record" ? source.details?.[0]?.value : source.kind;
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const close = s.actionsStart();
    await s.refresh(true);
    expect(asked()).toEqual([1, 2]);
    expect([shows("1"), shows("2")]).toEqual(["Proposed", "unavailable"]);
    refused = null;
    await vi.advanceTimersByTimeAsync(20_000);
    await s.refresh(true);
    expect(asked()).toEqual([2]);
    status = "Approved";
    await vi.advanceTimersByTimeAsync(9_999);
    expect(asked()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect([shows("1"), shows("2")]).toEqual(["Approved", "Approved"]));
    expect(asked()).toEqual([1, 2]);
    // A feed that can't say what changed reads rows again, even when the file list it brings cuts that short.
    status = "Proposed";
    s.follow(null, "0.2.0");
    await s.refresh(true);
    expect([shows("1"), shows("2")]).toEqual(["Proposed", "Proposed"]);
    asked();
    // Hidden while the server can't be asked, a record is read again once it can.
    s.server.on("POST", path, "offline", lookup);
    await s.refresh(true);
    expect([shows("1"), shows("2")]).toEqual(["unavailable", "unavailable"]);
    await s.refresh(true);
    expect(asked()).toEqual([1, 2]);
    // A record no longer found goes at once, however lately it was read.
    s.server.on("POST", path, reply({ [ref(1)]: null, [ref(2)]: { ...decision, recordId: 1 } }));
    await s.refresh(true);
    expect([shows("1"), shows("2")]).toEqual(["unavailable", "unavailable"]);
    expect(asked()).toEqual([]);
    close();
  } finally {
    vi.useRealTimers();
  }
});

it("reads no record when the owner Collection store is missing or belongs to another workspace", async () => {
  const s = setup();
  s.server.on("POST", path, reply({ [ref(1)]: decision }));
  for (const collections of [null, { ...s.collections, workspaceId: "other" }]) {
    const actions = canvasSources(
      { workspaceId: "ws-1", instance: 4, cards: [{ id: "one", reference: ref(1) }] },
      { ...s.host, collections },
      s.changed,
    );
    const close = actions.start();
    await actions.refresh();
    expect(actions.source("one").kind).toBe("unavailable");
    await actions.open("one");
    close();
  }
  expect(s.server.calls.every((c) => c.path === path)).toBe(true);
  expect(s.push).not.toHaveBeenCalled();
  expect(s.openList).not.toHaveBeenCalled();
});

it("never follows a pin into the whole list when a tap resolves differently", async () => {
  const s = setup();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: decision }),
    reply({ [ref(1)]: { ...decision, kind: "collection" } }),
  );
  s.server.on("POST", describePath, decisions());
  s.server.on("POST", rowsPath, records(row(0)));
  const close = s.actionsStart();
  await s.refresh();
  await s.open("one");
  await s.open("one");
  expect(s.source("one").kind).toBe("unavailable");
  expect(s.held.get("widgetNames")).toBeUndefined();
  expect(s.push).not.toHaveBeenCalled();
  expect(s.openList).not.toHaveBeenCalled();
  close();
});

it("shows loading before the first lookup returns, including on return to the canvas", () => {
  const s = setup();
  const pending = deferred<Answer>();
  s.server.on("POST", path, () => pending.promise);
  for (let visit = 0; visit < 2; visit++) {
    let shown = s.source("one");
    s.changed.mockImplementation(() => {
      shown = s.source("one");
    });
    const close = s.start();
    expect(shown).toEqual({ kind: "loading" });
    close();
  }
});

it("names a Collection as the server names it now on each return to the canvas, after a rename elsewhere", async () => {
  const s = setup();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: list }),
    reply({ [ref(1)]: { ...list, name: "Shelf" } }),
  );
  let close = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "list", name: "Stock" }));
  close();
  close = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "list", name: "Shelf" }));
  close();
});

it("reads unique work references by key, skipping Room and malformed cards across batches", async () => {
  const cards = Array.from({ length: 65 }, (_, i) => ({ id: String(i), reference: ref(i) }));
  const s = setup([
    ...cards,
    { id: "copy", reference: ref(0) },
    { id: "room", reference: "room" },
    { id: "broken", reference: "other" },
  ]);
  s.server.on("POST", path, reply({ [ref(1)]: list, [ref(0)]: note }), reply({ [ref(64)]: list }));
  const close = s.start();
  await vi.waitFor(() => expect(s.source("64")).toEqual({ kind: "list", name: "Stock" }));
  expect(s.server.calls.map((c) => c.body)).toEqual([
    { canvas: true, references: cards.slice(0, 64).map((c) => c.reference) },
    { canvas: true, references: [ref(64)] },
  ]);
  expect(s.source("copy")).toEqual({ kind: "page", name: "Price" });
  for (const id of ["2", "room", "broken"]) expect(s.source(id)).toEqual({ kind: "unavailable" });
  close();
  // Behind an alert or another screen, a widget keeps its name.
  expect(s.source("copy")).toEqual({ kind: "page", name: "Price" });
  expect(s.source("room")).toEqual({ kind: "unavailable" });
});

it("opens two placements of one table with their own labels and exact queries", async () => {
  const board = {
    kind: "board",
    field: "state",
    search: " shop ",
    sort: { fieldId: "price", direction: "desc" },
  } as const;
  const calendar = {
    kind: "calendar",
    field: "date",
    filters: [
      { fieldId: "price", value: 0 },
      { fieldId: "tags", value: ["a", "b"] },
    ],
  } as const;
  const s = setup([
    { id: "one", reference: ref(1), view: board },
    { id: "two", reference: ref(1), view: calendar },
    { id: "three", reference: ref(1), view: { ...board, field: "city" } },
  ]);
  s.server.on("POST", path, reply({ [ref(1)]: list }));
  const close = s.start();
  await s.open("one");
  await s.open("two");
  expect(s.source("one")).toMatchObject({
    name: "Stock",
    presentation: "Board",
    caption: "“ shop ”",
  });
  expect(s.source("two")).toMatchObject({
    name: "Stock",
    presentation: "Calendar",
    caption: "2 filters",
  });
  expect(s.source("three")).toMatchObject({ presentation: "Board 2" });
  expect(s.openList.mock.calls).toEqual([
    ["inventory", { tableId: "items", ...board }],
    ["inventory", { tableId: "items", ...calendar }],
  ]);
  expect(s.push).not.toHaveBeenCalled();
  close();
});

it.each([
  ["new/Price.md", "/page", tapped],
  ["new/Price.excalidraw", "/sketch", {}],
  ["new/Price.pdf", "/file", {}],
])(
  "resolves again on tap, carrying the current path %s and original identity",
  async (moved, pathname, also) => {
    const s = setup();
    s.server.on(
      "POST",
      path,
      reply({ [ref(1)]: note }),
      reply({ [ref(1)]: { ...note, path: moved } }),
      { status: 403 },
    );
    const close = s.start();
    await vi.waitFor(() => expect(s.source("one").kind).toBe("page"));
    await s.open("one");
    expect(s.push).toHaveBeenCalledWith({
      pathname,
      params: { ...scope, path: moved, objectId: note.objectId, ...also },
    });
    await s.open("one");
    expect(s.source("one")).toMatchObject({
      name: "Price" + (moved.endsWith("pdf") ? ".pdf" : ""),
    });
    expect(s.openFailed).toHaveBeenCalledOnce();
    expect(s.push).toHaveBeenCalledTimes(1);
    close();
  },
);

it("shows saved names until the server answers, keeps them when it can't, and forgets one it no longer finds", async () => {
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "two", reference: ref(2) },
  ]);
  s.held.set("widgetNames", { [ref(1)]: { kind: "page", name: "Price" } });
  expect(s.source("one")).toEqual({ kind: "page", name: "Price" });
  const answer = deferred<Answer>();
  s.server.on("POST", path, () => answer.promise, reply({ [ref(1)]: null, [ref(2)]: list }));
  const close = s.start();
  expect(s.source("one")).toEqual({ kind: "page", name: "Price" });
  expect(s.source("two")).toEqual({ kind: "loading" });
  // A saved name never stands in for the lookup.
  expect(s.target(ref(1))).toBeNull();
  answer.resolve({ status: 503 });
  await vi.waitFor(() => expect(s.source("two")).toEqual({ kind: "unavailable" }));
  expect(s.source("one")).toEqual({ kind: "page", name: "Price" });
  await s.refresh();
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  expect(s.held.get("widgetNames")).toEqual({ [ref(2)]: { kind: "list", name: "Stock" } });
  close();
});

it.each([
  ["page", "Price.md", "original", false],
  ["page", "Price.md", "earlier", true],
  ["missing", "Price.md", undefined, true],
  ["sketch", "Price.excalidraw", "original", false],
  ["sketch", "Price.excalidraw", "earlier", true],
  [null, "Price.md", undefined, false],
])("a tap on a held %s at %s from %s drops the copy: %s", async (kind, at, objectId, drop) => {
  const s = setup();
  const id = (at.endsWith(".md") ? "page:" : "sketch:") + at;
  if (kind) s.held.set(id, { kind, objectId });
  s.server.on("POST", path, reply({ [ref(1)]: { ...note, path: at } }));
  const close = s.start();
  await s.open("one");
  expect(s.push).toHaveBeenCalledOnce();
  expect(s.data.invalidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }), drop);
  close();
});

it("keeps a failed retry on its widget and opens the recovered source on a later tap", async () => {
  const s = setup();
  const missing = reply({ [ref(1)]: null });
  s.server.on("POST", path, missing, missing, reply({ [ref(1)]: note }));
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "unavailable" }));
  const retry = s.open("one");
  expect(s.source("one")).toEqual({ kind: "loading" });
  await retry;
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  expect(s.openList).not.toHaveBeenCalled();
  expect(s.push).not.toHaveBeenCalled();
  await s.open("one");
  expect(s.push).toHaveBeenCalledWith({
    pathname: "/page",
    params: { ...scope, path: note.path, objectId: note.objectId, ...tapped },
  });
  close();
});

it("never lets a slow tap bring back what a newer lookup took away", async () => {
  const s = setup();
  const slow = deferred<Answer>();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: note }),
    () => slow.promise,
    reply({ [ref(1)]: null }),
  );
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one").kind).toBe("page"));
  const tap = s.open("one");
  await s.refresh();
  slow.resolve(reply({ [ref(1)]: note }));
  await tap;
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  expect(s.target(ref(1))).toBeNull();
  expect(s.held.get("widgetNames")).toEqual({});
  expect(s.push).not.toHaveBeenCalled();
  close();
});

it("shows what a lookup found after an earlier tap was told something else", async () => {
  const s = setup();
  const slow = deferred<Answer>();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: note }),
    reply({ [ref(1)]: note }),
    () => slow.promise,
  );
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one").kind).toBe("page"));
  const tap = s.open("one");
  const newer = s.refresh();
  await tap;
  slow.resolve(reply({ [ref(1)]: null }));
  await newer;
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  close();
});

it("a later tap wins over a slow lookup, even before the first batch finishes", async () => {
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "two", reference: ref(2) },
  ]);
  const slow = deferred<Answer>();
  s.server.on(
    "POST",
    path,
    () => slow.promise,
    () => slow.promise,
    reply({ [ref(2)]: null }),
  );
  const close = s.start();
  const earlier = s.open("one");
  await s.open("two");
  slow.resolve(reply({ [ref(1)]: note, [ref(2)]: list }));
  await earlier;
  await vi.waitFor(() => expect(s.source("one").kind).toBe("page"));
  expect(s.source("two")).toEqual({ kind: "unavailable" });
  expect(s.push).not.toHaveBeenCalled();
  close();
});

it.each(["sign out", "switch", "blur"])("discards results after %s", async (why) => {
  const s = setup();
  const slow = deferred<Answer>();
  s.server.on("POST", path, () => slow.promise);
  const close = s.start();
  const opening = s.open("one");
  if (why === "sign out") s.session.abort();
  if (why === "switch") s.data.instance++;
  if (why === "blur") close();
  slow.resolve(reply({ [ref(1)]: note }));
  await opening;
  expect(s.source("one")).toEqual({ kind: why === "blur" ? "loading" : "unavailable" });
  expect(s.push).not.toHaveBeenCalled();
  close();
});

it("launches through the existing runner, survives navigation and never starts an unapproved version", async () => {
  const s = setup();
  const app = { kind: "app", ...version(A, true, "events/signup", "owner") };
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: app }),
    reply({ [ref(1)]: app }),
    reply({ [ref(1)]: { ...app, approved: false } }),
  );
  answerLaunch(s.server);
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "app", name: "signup" }));
  expect(s.runner.state()).toBeNull();
  await s.open("one");
  expect(s.push).toHaveBeenCalledWith("/app-run");
  close();
  expect(s.runner.state()?.publicationId).toBe(A);
  s.runner.end();
  const back = s.start();
  await s.open("one");
  expect(s.runner.state()).toBeNull();
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  expect(s.push).toHaveBeenCalledTimes(1);
  back();
});

it("preserves literal percent sequences through Expo navigation to files and lists", async () => {
  const file = "trip/Trip%20Plans%2F + #&東京.md";
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "two", reference: ref(2), view: { kind: "table", search: "%20" } },
  ]);
  s.server.on("POST", path, reply({ [ref(1)]: { ...note, path: file }, [ref(2)]: list }));
  const stop = s.start();
  await s.open("one");
  await s.open("two");
  const received: Record<string, unknown>[] = [];
  function Destination() {
    received.push(useLocalSearchParams());
    return null;
  }
  for (const [route] of s.push.mock.calls) {
    const value = parseQueryParams(resolveHref(route), { name: route.pathname });
    renderToStaticMarkup(
      createElement(LocalRouteParamsContext, { value }, createElement(Destination)),
    );
  }
  expect(received).toMatchObject([{ path: file }]);
  expect(s.openList).toHaveBeenCalledWith("inventory", {
    tableId: "items",
    kind: "table",
    search: "%20",
  });
  stop();
});

const web = (id: string, url: string, profile: "default" | "incognito" = "default") =>
  ({ id, reference: "browser", browser: { url, profile, title: "Trip guide" } }) as const;

it("opens each saved page by placement without any work lookups", async () => {
  const one = web("one", "https://example.com/one"),
    two = web("two", "https://example.com/two");
  const s = setup([one, two]);
  const { openBrowserAsync } = s.browser;
  const close = s.start();
  expect(s.source("one")).toMatchObject({
    kind: "browser",
    name: "Trip guide",
    host: "example.com",
    desktop: false,
  });
  const opening = s.open("one");
  expect(s.source("one").kind).toBe("loading");
  expect(s.source("two").kind).toBe("browser");
  await opening;
  await s.open("two");
  expect(openBrowserAsync.mock.calls).toEqual([[one.browser.url], [two.browser.url]]);
  expect(s.server.calls).toEqual([]);
  close();
});

it("treats a work card from a newer dohc as work even when it carries a browser field", async () => {
  const card = { id: "one", reference: ref(1), browser: { url: "not an address" } };
  const s = setup([card]);
  s.server.on("POST", path, reply({ [ref(1)]: list }));
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "list", name: "Stock" }));
  await s.open("one");
  expect(s.openList).toHaveBeenCalled();
  expect(s.loadBrowser).not.toHaveBeenCalled();
  close();
});

it("keeps private, local and server destinations visible without opening them", async () => {
  const cards = [
    web("private", "https://example.org/", "incognito"),
    ...[
      "http://example.org",
      "https://dohc.example.com",
      "https://sub.dohc.example.com.",
      "https://dohc.example.com..",
      "https://localhost",
      "https://work.local",
      "https://127.1",
      "https://[::1]",
      "https://192.168.0.1",
      "https://desk.internal",
    ].map((url) => web(url, url)),
  ];
  const s = setup(cards);
  const close = s.start();
  for (const { id } of cards) {
    expect(s.source(id)).toMatchObject({ kind: "browser", desktop: true });
    await s.open(id);
  }
  expect(s.loadBrowser).not.toHaveBeenCalled();
  close();
});

it.each(["change canvas", "sign out", "switch home"])(
  "abandons a deferred browser launch on %s",
  async (action) => {
    const s = setup([web("one", "https://example.com/trip")]);
    const load = deferred<typeof s.browser>();
    s.loadBrowser.mockReturnValue(load.promise);
    const close = s.start();
    const opening = s.open("one");
    expect(s.loadBrowser).toHaveBeenCalledOnce();
    if (action === "sign out") s.session.abort();
    else if (action === "switch home") s.data.instance++;
    else close();
    load.resolve(s.browser);
    await opening;
    expect(s.browser.openBrowserAsync).not.toHaveBeenCalled();
    close();
  },
);

it("reveals retry after a failed launch and retries only on the original canvas", async () => {
  const s = setup([web("one", "https://example.com/trip"), { id: "other", reference: ref(1) }]);
  s.server.on("POST", path, reply({ [ref(1)]: null }));
  s.loadBrowser.mockRejectedValueOnce(Error());
  const close = s.start();
  await s.open("one");
  expect(s.source("one").kind).toBe("browser");
  expect(s.closeLibrary).toHaveBeenCalledBefore(s.browserFailure);
  expect(s.push).not.toHaveBeenCalled();
  const retry = s.browserFailure.mock.calls[0]![0];
  await s.open("other");
  await retry();
  expect(s.browser.openBrowserAsync).toHaveBeenCalledWith("https://example.com/trip");
  close();
  await retry();
  expect(s.loadBrowser).toHaveBeenCalledTimes(2);
});

it("targets the Android browser and never dispatches an unscoped URL", async () => {
  const page = web("one", "https://www.youtube.com/");
  const s = setup([page], true);
  const close = s.start();
  await s.open("one");
  expect(s.browser.openBrowserAsync).toHaveBeenCalledWith(page.browser.url, {
    browserPackage: "org.browser",
  });
  expect(s.closeLibrary).not.toHaveBeenCalled();
  expect(s.source("one").kind).toBe("browser");
  s.browser.getCustomTabsSupportingBrowsersAsync.mockResolvedValue({ servicePackages: [] });
  await s.open("one");
  expect(s.browser.openBrowserAsync).toHaveBeenCalledOnce();
  expect(s.closeLibrary).toHaveBeenCalledBefore(s.browserFailure);
  close();
});

it("uses an installed Custom Tabs service when the Android default lacks one", async () => {
  const page = web("one", "https://example.com/trip");
  const s = setup([page], true);
  s.browser.getCustomTabsSupportingBrowsersAsync.mockResolvedValue({
    servicePackages: ["org.other"],
  });
  const close = s.start();
  await s.open("one");
  expect(s.browser.openBrowserAsync).toHaveBeenCalledWith(page.browser.url, {
    browserPackage: "org.other",
  });
  expect(s.browserFailure).not.toHaveBeenCalled();
  close();
});

it("checks the current canvas again after Android chooses a browser", async () => {
  const s = setup([web("one", "https://example.org/")], true);
  const lookup = deferred<{ servicePackages: string[] }>();
  s.browser.getCustomTabsSupportingBrowsersAsync.mockReturnValue(lookup.promise);
  const close = s.start();
  const opening = s.open("one");
  await vi.waitFor(() =>
    expect(s.browser.getCustomTabsSupportingBrowsersAsync).toHaveBeenCalledOnce(),
  );
  close();
  lookup.resolve({ servicePackages: ["org.browser"] });
  await opening;
  expect(s.browser.openBrowserAsync).not.toHaveBeenCalled();
  expect(s.browserFailure).not.toHaveBeenCalled();
});

it("distinguishes multiple placements of the same list switched to table", async () => {
  const s = setup([
    { id: "a", reference: ref(1) },
    {
      id: "b",
      reference: ref(1),
      view: { kind: "table", filters: [{ fieldId: "paid", value: true }] },
    },
    {
      id: "c",
      reference: ref(1),
      view: { kind: "table", filters: [{ fieldId: "paid", value: false }] },
    },
  ]);
  s.server.on("POST", path, reply({ [ref(1)]: list }));
  const close = s.start();
  await s.refresh();
  expect(s.source("b")).not.toEqual(s.source("c"));
  expect(s.source("b")).toMatchObject({ presentation: "List 2" });
  close();
});

it("names a placed Document Collection as it names itself, once the list is read", async () => {
  const s = setup();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: { kind: "file", path: "work/Stops/collection.yaml", objectId: "yaml" } }),
  );
  const stop = s.start();
  expect(s.placesDocumentCollection()).toBe(false);
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "list", name: "Stops" }));
  expect(s.placesDocumentCollection()).toBe(true);
  s.documentCollections.mockReturnValue([{ path: "work/Stops", name: "Delivery stops" }]);
  expect(s.source("one")).toEqual({ kind: "list", name: "Delivery stops" });
  stop();
});

it("shows a placed Document Collection as a Collection and opens it in its workspace, percent sequences kept", async () => {
  const folder = "work/Clients 100%25";
  const s = setup();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: { kind: "file", path: folder + "/collection.yaml", objectId: "yaml" } }),
  );
  const stop = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "list", name: "Clients 100%25" }));
  await s.open("one");
  expect(s.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/document-collection",
    params: { ...scope, path: "work/Clients 100%2525" },
  });
  expect(s.openList).not.toHaveBeenCalled();
  stop();
});

const at = (file: typeof note, id: string) => ({ ...file, currentChange: { id } });
const edited = (...files: string[]) => ({ files, fileListUnchanged: true }) as const;

it("marks a file changed since the last look, asks once though the feed then names it, and clears it when its work opens", async () => {
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "two", reference: ref(2) },
  ]);
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  s.server.on("POST", path, reply({ [ref(1)]: at(note, "m2"), [ref(2)]: list }, "0.9.0"));
  const close = s.start();
  // The feed goes on from where it stopped, so it names a change this lookup already holds: before its answer, or after.
  s.follow(edited("original"), "0.8.0");
  await vi.waitFor(() => expect(s.change("one")).toMatchObject({ landed: false }));
  s.follow(edited("original"), "0.9.0");
  await Promise.resolve();
  expect(s.server.calls).toHaveLength(1);
  expect(s.change("two")).toBeNull();
  s.saw(["one", "two"]);
  expect(s.change("one")).toMatchObject({ landed: true });
  expect(s.held.get("widgetsSeen2")).toEqual({ [ref(1)]: "m2" });
  await s.open("one");
  expect(s.push).toHaveBeenCalledOnce();
  expect(s.change("one")).toBeNull();
  close();
});

it("asks again when a file changes while its lookup is on its way", async () => {
  const s = setup();
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  const slow = deferred<Answer>();
  s.server.on("POST", path, () => slow.promise, reply({ [ref(1)]: at(note, "m2") }, "0.6.0"));
  const close = s.start();
  s.follow(edited("original"), "0.6.0");
  slow.resolve(reply({ [ref(1)]: at(note, "m1") }, "0.5.0"));
  await vi.waitFor(() => expect(s.change("one")).not.toBeNull());
  expect(s.server.calls).toHaveLength(2);
  close();
});

it("asks about only the placed files the feed names, and again about one it couldn't ask", async () => {
  const other = { ...note, path: "shop/Hours.md", objectId: "hours" };
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "two", reference: ref(2) },
    { id: "three", reference: ref(3) },
  ]);
  const slow = deferred<Answer>();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: at(note, "a1"), [ref(2)]: at(other, "b1"), [ref(3)]: list }, "0.1.0"),
    () => slow.promise,
    { status: 503 },
    reply({ [ref(2)]: at(other, "b2") }, "0.4.0"),
  );
  const close = s.start();
  await vi.waitFor(() => expect(s.source("two").kind).toBe("page"));
  s.follow({ chats: ["chat"] }, "0.2.0");
  s.follow(edited("unplaced"), "0.2.0");
  expect(s.server.calls).toHaveLength(1);
  s.follow(edited("original"), "0.2.0");
  s.follow(edited("hours"), "0.3.0");
  slow.resolve(reply({ [ref(1)]: at(note, "a2") }, "0.2.0"));
  await vi.waitFor(() => expect(s.server.calls).toHaveLength(3));
  expect(s.change("one")).not.toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(s.change("two")).toBeNull();
  s.follow(edited("unplaced"), "0.4.0");
  await vi.waitFor(() => expect(s.change("two")).not.toBeNull());
  const asked = (n: number) => ({ canvas: true, references: [ref(n)] });
  expect(s.server.calls.slice(1).map((c) => c.body)).toEqual([asked(1), asked(2), asked(2)]);
  close();
  s.follow(edited("original"), "0.5.0");
  expect(s.server.calls).toHaveLength(4);
});

it("doesn't count a change as seen behind its spinner, nor use up one that a tap found", async () => {
  const s = setup();
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  const slow = deferred<Answer>();
  s.server.on("POST", path, reply({ [ref(1)]: at(note, "m1") }, "0.1.0"), () => slow.promise);
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one").kind).toBe("page"));
  const tap = s.open("one");
  expect(s.source("one")).toEqual({ kind: "loading" });
  s.changes.take(new Map([[ref(1), { id: "m2" }]]));
  s.saw(["one"]);
  expect(s.held.get("widgetsSeen2")).toEqual({ [ref(1)]: "m1" });
  slow.resolve(reply({ [ref(1)]: at(note, "m2") }, "0.2.0"));
  await tap;
  expect(s.push).toHaveBeenCalledOnce();
  expect(s.change("one")).toMatchObject({ landed: false });
  close();
});

it.each(["", " though the app left and came back", " though its layout changed"])(
  "counts nothing as seen while a web page covers the canvas%s",
  async (meanwhile) => {
    const cards: Canvas["cards"] = [
      { id: "one", reference: ref(1) },
      { id: "web", reference: "browser", browser: { url: "https://example.org/", title: "Shop" } },
    ];
    const s = setup(cards);
    s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
    s.server.on("POST", path, () => reply({ [ref(1)]: at(note, "m2") }, "0.1.0"));
    const closed = deferred<void>();
    s.browser.openBrowserAsync.mockImplementation(() => closed.promise);
    let now: ReturnType<typeof canvasSources> = s;
    let close = s.start();
    const visit = s.open("web");
    await vi.waitFor(() => expect(s.browser.openBrowserAsync).toHaveBeenCalledOnce());
    if (meanwhile) {
      close();
      if (meanwhile.includes("layout"))
        now = canvasSources({ workspaceId: "ws-1", instance: 4, cards }, s.host, s.changed);
      close = now.start();
      void now.refresh();
    }
    await vi.waitFor(() => expect(now.change("one")).not.toBeNull());
    now.saw(["one"]);
    expect(s.changes.browsing()).toBe(true);
    expect(now.change("one")).toMatchObject({ landed: false });
    expect(s.held.get("widgetsSeen2")).toEqual({ [ref(1)]: "m1" });
    closed.resolve();
    await visit;
    expect(s.changes.browsing()).toBe(false);
    now.saw(["one"]);
    expect(now.change("one")).toMatchObject({ landed: true });
    close();
  },
);

it("hears the sheet under a web page close while the canvas is locked, and counts changes once it is back", async () => {
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "web", reference: "browser", browser: { url: "https://example.org/", title: "Shop" } },
  ]);
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  s.server.on("POST", path, () => reply({ [ref(1)]: at(note, "m2") }, "0.1.0"));
  // iOS never says that a page closed when its sheet takes it along.
  s.browser.openBrowserAsync.mockImplementation(() => new Promise(() => {}));
  let close = s.start();
  void s.open("web");
  await vi.waitFor(() => expect(s.browser.openBrowserAsync).toHaveBeenCalledOnce());
  close();
  // Locked: no canvas is drawn, and the page is still over the screen until its sheet closes.
  const locked = shownSources(null, s.changes);
  expect(locked.browsing()).toBe(true);
  locked.sheetClosed();
  expect(locked.browsing()).toBe(false);
  const back = canvasSources(
    { workspaceId: "ws-1", instance: 4, cards: [{ id: "one", reference: ref(1) }] },
    s.host,
    s.changed,
  );
  close = back.start();
  void back.refresh();
  await vi.waitFor(() => expect(back.change("one")).not.toBeNull());
  back.saw(["one"]);
  expect(back.change("one")).toMatchObject({ landed: true });
  expect(s.held.get("widgetsSeen2")).toEqual({ [ref(1)]: "m2" });
  close();
});

it("opens what changed in a marked file from the change last seen, and keeps the mark", async () => {
  const s = setup();
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  s.server.on("POST", path, reply({ [ref(1)]: { ...note, currentChange: { id: "m2" } } }));
  // Nothing is marked yet, so there is nothing to open.
  await s.openChange("one");
  let stop = s.start();
  await vi.waitFor(() => expect(s.change("one")).toMatchObject({ since: "m1" }));
  await s.openChange("one");
  // A second tap while the screen slides in opens nothing more.
  await s.openChange("one");
  const params = { ...scope, path: note.path, objectId: "original", since: "m1" };
  expect(s.push.mock.calls).toEqual([[{ pathname: "/file-changes", params }]]);
  expect(s.change("one")).not.toBeNull();
  stop();
  // Back on the canvas, before it has asked again where the file is, which has moved.
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: { ...note, path: "b.md", currentChange: { id: "m2" } } }),
  );
  stop = s.actionsStart();
  await s.openChange("one");
  expect(s.push).toHaveBeenLastCalledWith({
    pathname: "/file-changes",
    params: { ...params, path: "b.md" },
  });
  expect(s.source("one")).toEqual({ kind: "page", name: "b" });
  stop();
});

it("tells a marked file that is gone from a server it can't ask", async () => {
  const s = setup();
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  s.server.on("POST", path, reply({ [ref(1)]: { ...note, currentChange: { id: "m2" } } }));
  s.start()();
  s.changes.take(new Map([[ref(1), { id: "m2" }]]));
  const stop = s.actionsStart();
  s.server.on("POST", path, { status: 503, body: {} });
  await s.openChange("one");
  expect(s.openFailed).toHaveBeenCalledOnce();
  s.server.on("POST", path, reply({ [ref(1)]: null }));
  await s.openChange("one");
  expect(s.openFailed).toHaveBeenCalledOnce();
  expect(s.push).not.toHaveBeenCalled();
  expect(s.change("one")).toBeNull();
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  stop();
});
