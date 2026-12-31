import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { blank, display, nextMorning, path, simplify } from "./app/model.ts";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const seed = new Date(2027, 0, 1, 7, 59).getTime();

function home(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(source("./list/schema.sql"));
  const guest = {};
  runInNewContext(source("./list/operations.js"), guest);
  let request = 0;
  const ctx = {
    db: {
      query: (sql, values = []) => db.prepare(sql).all(...values),
      execute: (sql, values = []) => db.prepare(sql).run(...values),
    },
    refuse(code, message) {
      throw Object.assign(new Error(message), { code });
    },
  };
  const read = (id) => structuredClone(guest.operations.readCards(ctx, { id }).card);
  const save = (input, nowMs = seed) => {
    const reply = guest.operations.saveCard(
      { ...ctx, nowMs, requestId: "card-" + ++request },
      { nextMorning: nextMorning(nowMs), ...input },
    );
    return structuredClone(reply.card);
  };
  return { read, save };
}

const drawn = {
  action: "draw",
  version: 0,
  title: "Window",
  front: "Shut",
  back: "Open",
  art: [blank(), { cat: null, lines: [[3, 7, 0, 0, 400, 300]] }],
  morning: true,
};
const versionOf = ({ id, version }) => ({ id, version });

test("a fresh home opens the illustrated card with just the two owner operations", (t) => {
  const app = JSON.parse(source("./app/app.publish.json"));
  const list = JSON.parse(source("./list/dataset.json"));
  assert.equal(app.version, 8);
  assert.equal(app.dataset.datasetPath, "flip/list/dataset.json");
  for (const file of app.inputs) assert.ok(source("./app/" + file).length);
  assert.deepEqual(app.dataset.operations, ["readCards", "saveCard"]);
  assert.deepEqual(
    list.operations.map(({ name, access, readOnly }) => [name, access, readOnly]),
    [
      ["readCards", "owner", true],
      ["saveCard", "owner", false],
    ],
  );
  const card = home(t).read();
  assert.deepEqual(
    card.art.map((face) => face.cat),
    [0, 1],
  );
  assert.equal(card.morning, false);
  assert.equal(card.marked, null);
  assert.equal(display(card, seed).label, "Empty");
});

test("a saved drawing cannot forge a mark, and undo restores the previous time after editing", (t) => {
  const { read, save } = home(t);
  const fresh = save({ ...drawn, marked: 123, side: 1 });
  assert.deepEqual(read(fresh.id).art, drawn.art);
  assert.equal(fresh.side, 0);
  assert.equal(fresh.marked, null);
  const first = save({ action: "mark", ...versionOf(fresh), side: 1 });
  const second = save({ action: "mark", ...versionOf(first), side: 0 }, seed + 1);
  const edited = save({ ...drawn, ...versionOf(second), title: "West window" }, seed + 2);
  assert.equal(edited.marked, seed + 1);
  save({ action: "undo", ...versionOf(read(edited.id)) }, seed + 3);
  const restored = read(fresh.id);
  assert.equal(restored.marked, seed);
  assert.equal(restored.side, 1);
  assert.equal(restored.title, "West window");
  assert.equal(restored.undoable, false);
  assert.throws(() => save({ action: "undo", ...versionOf(restored) }), { code: "stale_card" });
});

test("8 am resets only the opted-in card, including after sleep and when reset is then disabled", (t) => {
  const { read, save } = home(t);
  const bowl = save({ action: "mark", ...versionOf(read()), side: 1 });
  const window = save({ action: "mark", ...versionOf(save(drawn)), side: 1 });
  const eight = new Date(2027, 0, 1, 8).getTime();
  assert.equal(window.expires, eight);
  assert.equal(display(window, eight - 1).label, "Open");
  assert.equal(display(window, eight).label, "Shut");
  assert.equal(display(read(bowl.id), eight + 86400000).label, "Full");
  assert.equal(display(read(window.id), eight + 86400000).label, "Shut");
  const off = save({ ...drawn, ...versionOf(window), morning: false }, eight + 1);
  assert.equal(display(off, eight + 1).label, "Shut");
  const manual = save({ action: "mark", ...versionOf(off), side: 1 }, eight + 2);
  assert.equal(manual.expires, null);
  const armed = save({ ...drawn, ...versionOf(manual) }, eight + 3);
  assert.equal(armed.expires, new Date(2027, 0, 2, 8).getTime());
  const cancelled = save({ ...drawn, ...versionOf(armed), morning: false }, eight + 4);
  assert.equal(display(cancelled, armed.expires).label, "Open");
  assert.equal(nextMorning(eight), new Date(2027, 0, 2, 8).getTime());
  // March 14 and November 7 straddle the clock changes in America/New_York.
  for (const [month, day] of [
    [2, 14],
    [10, 7],
  ]) {
    const evening = new Date(2027, month, day - 1, 22);
    assert.equal(nextMorning(+evening), +new Date(2027, month, day, 8));
  }
});

test("a second placement cannot overwrite a newer mark, nor store malformed ink", (t) => {
  const { read, save } = home(t);
  const earlier = read();
  const latest = save({ action: "mark", ...versionOf(earlier), side: 1 });
  assert.throws(() => save({ ...drawn, ...versionOf(earlier) }), { code: "stale_card" });
  assert.throws(() => save({ action: "undo", ...versionOf(earlier) }), { code: "stale_card" });
  for (const line of [
    [1, 3],
    [6, 3, 0, 0],
    [0, 3, 1],
    [0, 7, 0, 301],
    [2, 15, 0, "1"],
  ]) {
    assert.throws(
      () => save({ ...drawn, ...versionOf(latest), art: [blank(), { cat: null, lines: [line] }] }),
      { code: "invalid_drawing" },
    );
  }
  assert.deepEqual(read(), latest);
});

test("pen dots, sharp corners and loops survive stroke compression inside the operation budget", () => {
  const tap = [0, 3, 42, 90];
  assert.match(path(simplify(tap)), /^M42 90h/);
  const points = [1, 7];
  for (let x = 0; x <= 400; x++) points.push(x, 0);
  for (let y = 1; y <= 300; y++) points.push(400, y);
  points.push(0, 300, 0, 0);
  const loop = simplify(points);
  assert.deepEqual(loop, [1, 7, 0, 0, 400, 0, 400, 300, 0, 300, 0, 0]);
  assert.match(path(loop), /396 0Q400 0 400 4/);
  const page = { cat: null, lines: Array(500).fill(loop) };
  const bytes = Buffer.byteLength(JSON.stringify({ ...drawn, art: [page, page] }));
  assert.ok(bytes < 65536, `Two 500-stroke sides used ${bytes} bytes`);
});
