import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { patchFrontmatter } from "@dohc/ydoc-projection/frontmatter-map";
import { beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createKeptEdits, fits } from "../../editor/keptEdits";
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
  live = createPageLive({
    client,
    accountId: signIn.userId,
    workspaceId: "sample",
    path: LIVE_PAGE,
    post: adapter.receive,
  });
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

/** The body, with a mark for the start of each line. */
const body = (doc: Y.Doc) =>
  (doc.getText("sequence").toDelta() as { insert: unknown }[])
    .map(({ insert }) => (typeof insert === "string" ? insert : "\n"))
    .join("");
const LINE = "\nSwimwear for Cascais";
const cut = (doc: Y.Doc, text: string) =>
  doc.getText("sequence").delete(body(doc).indexOf(text), text.length);
const put = (doc: Y.Doc, after: string, text: string, before = "") =>
  doc.getText("sequence").insert(body(doc).indexOf(after + before) + after.length, text);
type Line = Y.XmlElement<{ type: string; path: string[] }>;
/** The lines, each with the lists, items and table cells it's in, outermost first. */
const lines = (doc: Y.Doc) =>
  (doc.getText("sequence").toDelta() as { insert: unknown }[]).flatMap(({ insert }) =>
    insert instanceof Y.XmlElement ? [insert as Line] : [],
  );
const paths = (doc: Y.Doc) => lines(doc).map((line) => line.getAttribute("path") ?? []);
/** Presses Enter there, and types on the new line. New lists and items are named by their type. */
const enter = (doc: Y.Doc, at: number, text = "", path: string[] = []) => {
  const line: Line = new Y.XmlElement("block");
  line.setAttribute("type", "paragraph");
  line.setAttribute("path", path);
  const containers = doc.getMap("containers");
  for (const id of path)
    if (!containers.has(id)) containers.set(id, id.startsWith("list") ? "bulletList" : "listItem");
  doc.getText("sequence").insertEmbed(at, line);
  doc.getText("sequence").insert(at + 1, text);
};
const endOf = (doc: Y.Doc, text: string) => body(doc).indexOf(text) + text.length;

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
  put(other.doc, "Swimwear", " Written since.");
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

it.each([
  ["removal", new Map(), ["stage"]],
  ["rename", new Map([["status", "draft"]]), ["stage"]],
])("shows the %s of a property someone set again since", async (_, values, removed) => {
  const start = await open();
  patchFrontmatter(start.doc, new Map([["stage", "draft"]]));
  await confirmed(start);
  await start.close();
  const page = await open();
  page.line.up = false;
  patchFrontmatter(page.doc, values, removed);
  page.type("Beside it. ");
  await saved("Beside it.");
  relaunch();
  const other = await open(account("b"));
  patchFrontmatter(other.doc, new Map([["stage", "desktop"]]));
  await confirmed(other);
  await other.close();

  const again = await open();
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(again.text()).toContain("stage: desktop");
  expect(again.text()).not.toContain("Beside it.");
  expect(rows()).toBe(1);
});

it.each<[string, (doc: Y.Doc) => void, (doc: Y.Doc) => void]>([
  ["at the end of a line deleted since", (doc) => put(doc, LINE, " Mine"), (doc) => cut(doc, LINE)],
  ["inside a line deleted since", (doc) => put(doc, "Swimwear", " Mine"), (doc) => cut(doc, LINE)],
  [
    "beside words replaced since",
    (doc) => put(doc, "Swimwear", " Mine"),
    (doc) => (put(doc, "Swimwear", "Towels"), cut(doc, "Swimwear")),
  ],
  [
    "over a line someone typed in since",
    (doc) => (cut(doc, LINE), put(doc, "Passports", " Mine")),
    (doc) => put(doc, "Swimwear", " theirs"),
  ],
  [
    "to a word replaced since",
    (doc) => (cut(doc, "Swimwear"), put(doc, "\n", "Mine", " for Cascais")),
    (doc) => (cut(doc, "Swimwear"), put(doc, "\n", "Theirs", " for Cascais")),
  ],
  [
    "to a word whose other end changed since",
    (doc) => (cut(doc, "wear"), put(doc, "Swim", "Mine")),
    (doc) => put(doc, "\nS", "t"),
  ],
  [
    "at the end of a word that got longer since",
    (doc) => put(doc, LINE, "Mine"),
    (doc) => put(doc, LINE, "Theirs"),
  ],
  [
    "at the end of a line someone pressed Enter in since",
    (doc) => put(doc, LINE, " Mine"),
    (doc) => enter(doc, endOf(doc, LINE), "Theirs"),
  ],
  [
    "on a new line after one someone added to since",
    (doc) => enter(doc, endOf(doc, LINE), "Mine"),
    (doc) => put(doc, LINE, " theirs"),
  ],
  [
    "next to a word when both deleted one of the spaces around it",
    (doc) => (cut(doc, " for"), put(doc, "Passports", " Mine")),
    (doc) => cut(doc, "for "),
  ],
  [
    "on a new item after one someone put an item under since",
    (doc) => enter(doc, endOf(doc, LINE), "Mine", ["0", "itemMine"]),
    (doc) => enter(doc, endOf(doc, LINE), "theirs", ["0", "3", "listTheirs", "itemTheirs"]),
  ],
  [
    "on a new item before one someone moved under another since",
    (doc) => enter(doc, endOf(doc, "by the river"), "Mine", ["0", "itemMine"]),
    (doc) => {
      doc.getMap("containers").set("listTheirs", "bulletList");
      lines(doc)[4]!.setAttribute("path", ["0", "2", "listTheirs", "3"]);
    },
  ],
  [
    "to move an item under one someone deleted since",
    (doc) => {
      doc.getMap("containers").set("listMine", "bulletList");
      lines(doc)[4]!.setAttribute("path", ["0", "2", "listMine", "3"]);
      put(doc, "Passports", " Mine");
    },
    (doc) => cut(doc, "\nA light jacket for the evenings by the river"),
  ],
])("shows an edit made %s, and leaves the page alone", async (_, mine, theirs) => {
  const page = await open();
  page.line.up = false;
  mine(page.doc);
  await saved("Mine");
  relaunch();
  const other = await open(account("b"));
  theirs(other.doc);
  await confirmed(other);
  const now = other.text();
  await other.close();

  const again = await open();
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(asked[0]!.draft.markdown).toContain("Mine");
  expect(again.text()).toBe(now);
  expect(rows()).toBe(1);
});

it("puts a new item back when someone else added one to another list", async () => {
  const page = await open();
  page.line.up = false;
  enter(page.doc, endOf(page.doc, LINE), "Mine first", ["0", "itemMine"]);
  await saved("Mine first");
  relaunch();
  const other = await open(account("b"));
  enter(other.doc, endOf(other.doc, "Take out the bins"), "Theirs too", ["d", "itemTheirs"]);
  await confirmed(other);
  await other.close();

  const again = await open();
  await vi.waitFor(() => expect(again.text()).toContain("- Mine first\n"));
  expect(again.text()).toContain("- Theirs too\n");
  expect(asked).toEqual([]);
});

it("puts edits back only where words, lines, lists and tables stay whole, over many edits by two people", () => {
  let seed = 7;
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  const start = Y.encodeStateAsUpdate(
    markdownToYDoc(`Pack light this time

- bread and butter
- oat milk
  - two large ones
  - from the corner shop
- eggs

Bring the adapter

Portugal uses type F

| what | how many |
| --- | --- |
| red apples | big bag |
| dried figs | small box |

## Before leaving

1. Water the plants
2. Take out bins

The last line`),
  );
  /** Lists, items, rows and cells that a line outside them splits, or that sit in two places. */
  const split = (doc: Y.Doc) => {
    const all = paths(doc);
    return [...new Set(all.flat())].filter((id) => {
      const at = all.flatMap((path, line) => (path.includes(id) ? [line] : []));
      const to = (line: number) => all[line]!.slice(0, all[line]!.indexOf(id)).join("/");
      return at.at(-1)! - at[0]! >= at.length || at.some((line) => to(line) !== to(at[0]!));
    });
  };
  /** How many cells each row of the table has. */
  const rowSizes = (doc: Y.Doc) => {
    const sizes = new Map<string, Set<string>>();
    const tableId = tableOf(doc);
    for (const path of paths(doc))
      if (path[0] === tableId)
        sizes.set(path[1]!, (sizes.get(path[1]!) ?? new Set()).add(path[2]!));
    return new Set([...sizes.values()].map((cells) => cells.size));
  };
  const tableOf = (doc: Y.Doc) =>
    [...doc.getMap("containers").entries()].find(([, type]) => type === "table")![0];
  let back = 0;
  let shown = 0;
  let apart = 0;
  for (let round = 0; round < 1000; round += 1) {
    const [phone, server] = [new Y.Doc(), new Y.Doc()];
    // Where both type in one place, Yjs puts the lower number first.
    phone.clientID = 1 + random(1_000_000);
    server.clientID = 1_000_001 - phone.clientID + random(1_000_000);
    if (phone.clientID === server.clientID) server.clientID += 1;
    const updates: Uint8Array[] = [];
    Y.applyUpdate(phone, start);
    Y.applyUpdate(server, start);
    phone.on("update", (update: Uint8Array) => updates.push(update));
    /** One to three edits. Answers the lines changed, and each word typed with the one it was typed beside. */
    const change = (doc: Y.Doc, name: string) => {
      const typed: [word: string, beside: string][] = [];
      const changed = new Set<number>();
      const steps = 1 + random(3);
      for (let step = 0; step < steps; step += 1) {
        const text = doc.getText("sequence");
        const rows = body(doc).split("\n").slice(1);
        const all = paths(doc);
        const line = random(rows.length);
        const words = [...rows[line]!.matchAll(/\S+/g)];
        if (words.length === 0) continue;
        const { 0: word, index } = words[random(words.length)]!;
        const start = (row: number) =>
          rows.slice(0, row).reduce((sum, row) => sum + row.length + 1, 0);
        const from = start(line);
        const at = from + 1 + index;
        const end = at + word.length;
        const added = `${name}${step}`;
        const path = all[line]!;
        const above = all[line - 1] ?? [];
        const below = all[line + 1] ?? [];
        const cell = path[0] === tableOf(doc);
        const type = (where: number, what: string, beside: string) => {
          text.insert(where, what);
          typed.push([added, beside]);
        };
        const newLine = (where: string[]) => {
          enter(doc, end, added, where);
          typed.push([added, ""]);
        };
        changed.add(line);
        [
          () => text.delete(at, word.length),
          () => text.delete(at - 1, word.length + 1),
          () => text.delete(at, Math.min(word.length + 1, text.length - at)),
          () => !cell && text.delete(from, rows[line]!.length + 1),
          // Joins the line to the one above.
          () => line > 0 && !cell && text.delete(from, 1),
          () => (text.delete(at, word.length), type(at, added, "")),
          () => type(end, added, word),
          () => type(end, ` ${added}${random(2) ? " " : ""}`, word),
          // A new line in the same cell or paragraph's place, a new item, or one under this item.
          () => {
            if (cell || path.length === 0) newLine(path);
            else if (below.length <= path.length) newLine([...path.slice(0, -1), `item${added}`]);
          },
          () =>
            !cell &&
            path.length > 0 &&
            below.length <= path.length &&
            newLine([...path, `list${added}`, `item${added}`]),
          // Moves the item under the one above.
          () => {
            const depth = path.length;
            if (cell || depth === 0 || above[depth - 2] !== path[depth - 2]) return;
            if (below.length > depth) return;
            const list = above[depth] ?? `list${added}`;
            lines(doc)[line]!.setAttribute("path", [
              ...above.slice(0, depth),
              list,
              path[depth - 1]!,
            ]);
          },
          // A row below this one, and a column after this one or without it.
          () => {
            if (!cell || below[1] === path[1]) return;
            const cells = [
              ...new Set(all.filter((row) => row[1] === path[1]).map((row) => row[2]!)),
            ];
            for (const [column] of cells.entries())
              enter(doc, start(line + 1) + column, "", [
                path[0]!,
                `row${added}`,
                `cell${added}${column}`,
              ]);
          },
          () => {
            if (!cell) return;
            const column = [
              ...new Set(all.filter((row) => row[1] === path[1]).map((row) => row[2]!)),
            ];
            const which = column.indexOf(path[2]!);
            const remove = random(2) === 1 && column.length > 1;
            for (const row of [
              ...new Set(all.filter((row) => row[0] === path[0]).map((row) => row[1]!)),
            ].reverse()) {
              const own = all.flatMap((path, line) => (path[1] === row ? [line] : []));
              const ids = [...new Set(own.map((line) => all[line]![2]!))];
              const there = own.filter((line) => all[line]![2] === ids[which]);
              const next = there.at(-1)! + 1;
              if (remove) text.delete(start(there[0]!), start(next) - start(there[0]!));
              else enter(doc, start(next), "", [path[0]!, row, `cell${added}${row}`]);
            }
          },
        ][random(13)]!();
      }
      return { typed, changed };
    };
    const mine = change(phone, "Mine");
    const theirs = change(server, "Theirs");
    // Rarely, one person's own edits already split something.
    if (updates.length === 0 || split(phone).length + split(server).length > 0) continue;
    const whole = fits(server, updates, Y.encodeSnapshot(Y.snapshot(phone)));
    if (mine.changed.size === 1 && theirs.changed.size === 1) {
      const [a, b] = [[...mine.changed][0]!, [...theirs.changed][0]!];
      // The first list and what is above it are far from the numbered list and the last line.
      if (Math.min(a, b) <= 5 && Math.max(a, b) >= 16) {
        apart += 1;
        expect(whole, `round ${round}`).toBe(true);
      }
    }
    if (!whole) {
      shown += 1;
      continue;
    }
    back += 1;
    const pages = [body(phone), body(server)];
    const square = rowSizes(phone).size === 1 && rowSizes(server).size === 1;
    for (const update of updates) Y.applyUpdate(server, update);
    const merged = body(server);
    const known = new Set(pages.flatMap((page) => page.split(/\s/)));
    expect(
      merged.split(/\s/).filter((word) => !known.has(word)),
      `round ${round}: words nobody wrote`,
    ).toEqual([]);
    expect(split(server), `round ${round}: split`).toEqual([]);
    if (square) expect(rowSizes(server).size, `round ${round}: table`).toBe(1);
    for (const [side, { typed }] of [mine, theirs].entries())
      for (const [added, word] of typed) {
        const at = (page: string) => page.split("\n").find((row) => row.includes(added));
        const own = at(pages[side]!);
        if (own === undefined) continue;
        const row = at(merged);
        if (own.includes(word)) expect(row, `round ${round}: ${added}`).toContain(word);
        expect(row!.startsWith(added), `round ${round}: ${added}`).toBe(own.startsWith(added));
      }
    for (const update of updates) Y.applyUpdate(server, update);
    expect(body(server)).toBe(merged);
  }
  expect(back).toBeGreaterThan(50);
  expect(shown).toBeGreaterThan(20);
  expect(apart).toBeGreaterThan(5);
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
  const draft = {
    path: LIVE_PAGE,
    lineage: "l",
    updates: ["AAA="],
    seen: "AAA=",
    markdown: "x",
    refused: false,
  };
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
  session.keep({
    path: "a.md",
    lineage: "l",
    updates: [],
    seen: "AAA=",
    markdown: "x",
    refused: false,
  });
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
    seen: "AAA=",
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
  session.keep({
    path: "a.md",
    lineage: "l",
    updates: [],
    seen: "AAA=",
    markdown: "x",
    refused: false,
  });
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
  const draft = {
    path: "a.md",
    lineage: "l",
    updates: [],
    seen: "AAA=",
    markdown: "x",
    refused: false,
  };
  mine.keep(draft);
  theirs.keep(draft);
  expect(await drafts.count(me)).toBe(1);
  held = true;
  await store.transaction((sql) => deleteAccountRows(sql, me));
  mine.keep({ ...draft, markdown: "late" });
  await tick();
  expect(disk.sql("SELECT account_id FROM page_drafts")).toEqual([{ account_id: "b" }]);
});
