import { yDocToMarkdown } from "@dohc/ydoc-projection";
import { patchFrontmatter } from "@dohc/ydoc-projection/frontmatter-map";
import { beforeEach, expect, it, vi } from "vitest";
import { createKeptEdits } from "../../editor/keptEdits";
import { createLiveAdapter } from "../../editor/liveAdapter";
import type { SignIn } from "../server/account";
import type { OpenSocket } from "../server/client";
import { deleteAccountRows, type KeptStore } from "../server/keptStore";
import { createSampleClient } from "../server/sample";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { createKeptPage, type KeptPageEdits } from "./keptPage";
import { createPageDrafts, type KeptPage, type PageDrafts } from "./pageDrafts";
import { createPageLive, type PageLive } from "./pageLive";
import { createSampleRelay, LIVE_PAGE, samplePageOps } from "./sample";

// A page's unconfirmed edits through everything but the web view: the editor's provider, the page session, a relay that
// keeps the document, and a real kept.db.

const account = (userId: string) =>
  ({ origin: "https://example.test", userId, isCurrent: () => true }) as unknown as SignIn;
const me = account("a");

let disk: KeptDisk;
let store: KeptStore;
let drafts: PageDrafts;
let held: boolean;
/** `up` lets the page's edits reach the relay, `down` its answers reach the page. */
let line: { up: boolean; down: boolean };
let client: ReturnType<typeof createSampleClient>;
let asked: KeptPage[];
let discard: boolean;

const launch = () => {
  store = disk.launch();
  drafts = createPageDrafts({ store, held: () => held });
};
/** The app closes and opens again; its web views go with it. */
const relaunch = () => {
  disk.crash();
  launch();
};

beforeEach(() => {
  disk = keptDisk();
  held = false;
  line = { up: true, down: true };
  asked = [];
  discard = false;
  launch();
  client = lined(createSampleRelay("sample"));
});

/** The sample server, over a relay whose line can be cut. */
function lined(relay: OpenSocket) {
  const openSocket: OpenSocket = (...args) => {
    const own = line;
    const socket = relay(...args);
    return new Proxy(socket, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key === "send") return (data: ArrayBuffer) => own.up && target.send(data);
        return typeof value === "function" ? value.bind(target) : value;
      },
      set(target, key, value) {
        return Reflect.set(
          target,
          key,
          key === "onmessage" && value ? (event: never) => own.down && value(event) : value,
        );
      },
    });
  };
  return createSampleClient("https://sample.dohc.invalid", samplePageOps, openSocket);
}

/** Opens the page as its screen does, on a line of its own. */
async function open(signIn = me) {
  line = { up: true, down: true };
  const own = line;
  let live: PageLive | undefined;
  let app: KeptPageEdits | null = null;
  const page = createKeptEdits(
    (message) => app?.receive(structuredClone(message)),
    () => true,
  );
  const adapter = createLiveAdapter({
    post: (message) => queueMicrotask(() => live?.receive(message)),
    changed: page.changed,
  });
  live = createPageLive({ client, workspaceId: "sample", path: LIVE_PAGE, post: adapter.receive });
  live.subscribe(() => {
    const { objectId } = live.state();
    if (app || !objectId) return;
    app = createKeptPage({
      drafts,
      signIn,
      workspaceId: "sample",
      objectId,
      path: LIVE_PAGE,
      offer: page.offer,
      ask: async (kept) => (asked.push(kept), discard),
    });
  });
  live.start();
  await vi.waitFor(() => expect(app).not.toBeNull());
  await tick();
  const doc = adapter.provider()!.doc;
  return {
    doc,
    line: own,
    text: () => yDocToMarkdown(doc),
    provider: () => adapter.provider()!,
    app: () => app!,
    page,
    type: (text: string) => doc.getText("sequence").insert(doc.getText("sequence").length, text),
    live,
    close: () => (app!.end(), live.end()),
  };
}
/** The session keeps an edit with this text. */
const saved = (text: string) =>
  vi.waitFor(
    () =>
      expect(
        disk
          .sql("SELECT draft FROM page_drafts")
          .map((row) => row.draft)
          .join(),
      ).toContain(text),
    { timeout: 3_000 },
  );
/** Longer than an unconfirmed edit waits, and the disk after it. */
const waited = () => new Promise((done) => setTimeout(done, 600));
const tick = () => new Promise((done) => setTimeout(done, 60));
const rows = () => disk.sql("SELECT session_id FROM page_drafts").length;
const confirmed = (page: Awaited<ReturnType<typeof open>>) =>
  vi.waitFor(() =>
    expect(page.provider().state()).toMatchObject({ status: "live", unsent: false }),
  );

it("writes nothing for edits the server confirms", async () => {
  const page = await open();
  page.type("One");
  await confirmed(page);
  await waited();
  expect(rows()).toBe(0);
  expect(await drafts.count(me)).toBe(0);
});

it("puts edits the server never got back after a restart, once, beside what was written since", async () => {
  const page = await open();
  page.line.up = false;
  page.type("Kept on the phone. ");
  await saved("Kept on");
  expect(await drafts.count(me)).toBe(1);
  relaunch();

  const other = await open(account("b"));
  other.type("Written since. ");
  await confirmed(other);
  expect(other.text()).not.toContain("Kept on the phone.");
  await other.close();

  const again = await open();
  await vi.waitFor(() => expect(again.text()).toContain("Kept on the phone."));
  expect(again.text()).toContain("Written since.");
  await confirmed(again);
  await tick();
  expect(rows()).toBe(0);
  await again.close();
  const last = await open();
  expect(last.text().split("Kept on the phone.")).toHaveLength(2);
  expect(asked).toEqual([]);
});

it("sends nothing again when only the server's answer was lost", async () => {
  const page = await open();
  page.line.down = false;
  page.type("Reached the server. ");
  await saved("Reached");
  expect(rows()).toBe(1);
  relaunch();
  const again = await open();
  await vi.waitFor(() => expect(rows()).toBe(0));
  expect(again.text().split("Reached the server.")).toHaveLength(2);
  expect(again.provider().state().unsent).toBe(false);
});

it("keeps them through a second loss, and doesn't let another screen of the page take them", async () => {
  const page = await open();
  page.line.up = false;
  page.type("Mine. ");
  await saved("Mine.");
  const beside = await open();
  await tick();
  expect(beside.text()).not.toContain("Mine.");
  await beside.close();
  await page.close();

  const again = await open();
  again.line.up = false;
  again.type("More. ");
  await saved("More.");
  expect(rows()).toBe(1);
  relaunch();
  const last = await open();
  await vi.waitFor(() => expect(last.text()).toMatch(/Mine\..*More\./));
});

it("shows a property that changed on the server since, and never replaces it", async () => {
  const start = await open();
  patchFrontmatter(start.doc, new Map([["stage", "draft"]]));
  await confirmed(start);
  await start.close();
  const page = await open();
  page.line.up = false;
  patchFrontmatter(page.doc, new Map([["stage", "phone"]]));
  await saved("stage: phone");
  relaunch();
  const other = await open(account("b"));
  patchFrontmatter(other.doc, new Map([["stage", "desktop"]]));
  await confirmed(other);
  await other.close();

  const again = await open();
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(asked[0]!.draft.markdown).toContain("stage: phone");
  expect(again.text()).toContain("stage: desktop");
  // Cancel keeps them, whatever's typed next.
  again.type("Typed after. ");
  await confirmed(again);
  await tick();
  expect(rows()).toBe(1);
  await again.close();
  discard = true;
  await open();
  await vi.waitFor(() => expect(asked).toHaveLength(2));
  await vi.waitFor(() => expect(rows()).toBe(0));
});

it.each([
  ["removed", new Map()],
  ["renamed", new Map([["status", "draft"]])],
])("shows an edit to a property %s since, and never brings it back", async (_, renamed) => {
  const start = await open();
  patchFrontmatter(start.doc, new Map([["stage", "draft"]]));
  await confirmed(start);
  await start.close();
  const page = await open();
  page.line.up = false;
  patchFrontmatter(page.doc, new Map([["stage", "phone"]]));
  await saved("stage: phone");
  relaunch();
  const other = await open(account("b"));
  patchFrontmatter(other.doc, renamed, ["stage"]);
  await confirmed(other);
  await other.close();

  const again = await open();
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(again.text()).not.toContain("stage:");
  expect(rows()).toBe(1);
});

it("puts back a property removed on the server before the phone set it again", async () => {
  const start = await open();
  patchFrontmatter(start.doc, new Map([["stage", "draft"]]));
  patchFrontmatter(start.doc, new Map(), ["stage"]);
  await confirmed(start);
  await start.close();
  const page = await open();
  page.line.up = false;
  patchFrontmatter(page.doc, new Map([["stage", "phone"]]));
  patchFrontmatter(page.doc, new Map([["stage", "again"]]));
  await saved("stage: again");
  relaunch();
  const again = await open();
  await vi.waitFor(() => expect(again.text()).toContain("stage: again"));
  expect(asked).toEqual([]);
});

it("keeps the last text it could read when the page moves to a format it can't", async () => {
  const page = await open();
  page.line.up = false;
  page.type("Before. ");
  await saved("Before.");
  page.doc.getMap("meta").set("schemaVersion", 99);
  page.page.tell(true);
  await waited();
  const [row] = disk.sql("SELECT draft FROM page_drafts");
  const draft = JSON.parse(String(row!.draft)) as { markdown: string; updates: string[] };
  expect(draft.updates.length).toBeGreaterThan(1);
  expect(draft.markdown).toContain("Before.");
});

it("doesn't bring back discarded edits when an earlier save of them had failed", async () => {
  const draft = { path: LIVE_PAGE, lineage: "l", updates: ["AAA="], markdown: "x", refused: false };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const first = drafts.open(me, "sample", "file");
    const oldest = drafts.open(me, "sample", "file");
    oldest.keep(draft);
    oldest.end();
    await drafts.count(me);
    disk.failWrites = /INTO page_drafts/;
    const older = await first.take();
    first.keep(
      { ...draft, markdown: "y" },
      older.map(({ id }) => id),
    );
    first.end();
    expect(await drafts.count(me)).toBe(1);
    disk.failWrites = null;
    expect(rows()).toBe(1);
    const second = drafts.open(me, "sample", "file");
    const [taken] = await second.take();
    second.keep(draft, [taken!.id]);
    second.discard();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await drafts.count(me)).toBe(0);
    expect(rows()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("offers the edits it can read beside a row it can't", async () => {
  const session = drafts.open(me, "sample", "file");
  session.keep({ path: "a.md", lineage: "l", updates: [], markdown: "x", refused: false });
  session.end();
  await drafts.count(me);
  await store.transaction((sql) =>
    sql.run(
      "INSERT INTO page_drafts SELECT origin, account_id, workspace_id, 'unreadable', object_id, '{}' FROM page_drafts",
      [],
    ),
  );
  expect(await drafts.stranded(me, "sample", { objectId: null, path: "a.md" })).toHaveLength(1);
  expect(await drafts.open(me, "sample", "file").take()).toHaveLength(1);
  expect(rows()).toBe(2);
});

it("marks edits the server refuses, so they're shown instead of sent again", async () => {
  const page = await open();
  page.line.up = false;
  page.type("Refused. ");
  await saved("Refused.");
  const { state } = page.provider();
  page.page.changed({
    ...page.provider(),
    state: () => ({ ...state(), status: "quarantined", reason: "provenance-refused" }),
  } as ReturnType<typeof page.provider>);
  await saved('"refused":true');
  relaunch();
  const again = await open();
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(again.text()).not.toContain("Refused.");
});

it("asks about edits made on a document since replaced, or refused, and keeps none after Discard", async () => {
  const session = drafts.open(me, "sample", (await open()).live.state().objectId!);
  const draft = {
    path: LIVE_PAGE,
    lineage: "gone",
    updates: ["AAA="],
    markdown: "x",
    refused: false,
  };
  session.keep(draft);
  session.end();
  await tick();
  relaunch();
  await open();
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  await tick();
  relaunch();
  await open();
  await vi.waitFor(() => expect(asked).toHaveLength(2));
  expect(asked[1]!.draft.refused).toBe(true);

  const page = await open();
  page.line.up = false;
  page.type("Dropped. ");
  await saved("Dropped.");
  const before = rows();
  page.app().discard();
  page.type("Late. ");
  await waited();
  expect(rows()).toBe(before - 1);
});

it("finds edits kept for a page that doesn't open, by its file or its path", async () => {
  const session = drafts.open(me, "sample", "file");
  session.keep({ path: "a.md", lineage: "l", updates: [], markdown: "x", refused: false });
  const at = (objectId: string | null, path = "a.md") =>
    drafts.stranded(me, "sample", { objectId, path });
  expect(await at("file")).toEqual([]);
  session.end();
  expect(await at("other")).toEqual([]);
  expect(await at(null, "b.md")).toEqual([]);
  expect(await at("file", "renamed.md")).toHaveLength(1);
  const [page] = await at(null);
  drafts.drop(me, "sample", page!.id);
  expect(await at("file")).toEqual([]);
});

it("Sign out deletes the account's, and nothing is added after", async () => {
  const mine = drafts.open(me, "sample", "file");
  const theirs = drafts.open(account("b"), "sample", "file");
  const draft = { path: "a.md", lineage: "l", updates: [], markdown: "x", refused: false };
  mine.keep(draft);
  theirs.keep(draft);
  expect(await drafts.count(me)).toBe(1);
  held = true;
  await store.transaction((sql) => deleteAccountRows(sql, me));
  mine.keep({ ...draft, markdown: "late" });
  await tick();
  expect(disk.sql("SELECT account_id FROM page_drafts")).toEqual([{ account_id: "b" }]);
});
