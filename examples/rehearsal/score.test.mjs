import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { clock, holdMap, parseCues, pier, run, sheet } from "./app/score.js";

test("the ferry splits the story, and a moved cue runs once without rewriting the first take", () => {
  const before = run({ plan: pier, choice: "wait" });
  const other = run({ plan: pier, choice: 2 });
  assert.equal(before.finish - pier.limit, 10);
  assert.equal(other.finish, pier.limit);
  assert.equal(other.waited, 4);
  assert.deepEqual(
    other.parts.map(({ index, kind, start, end }) => [index, kind, clock(start), clock(end)]),
    [
      [0, "play", "18:45", "18:51"],
      [1, "play", "18:51", "18:57"],
      [2, "cover", "18:57", "19:07"],
      [null, "wait", "19:07", "19:11"],
      [1, "resume", "19:11", "19:19"],
      [3, "play", "19:19", "19:36"],
      [4, "play", "19:36", "19:45"],
    ],
  );
  assert.deepEqual(run({ plan: structuredClone(pier), choice: "wait" }), before);
  assert.match(sheet(other, before), /19:11–19:19  Resume · Keeper’s tale/);
  assert.match(sheet(other, before), /19:55 · 10 min over/);
  const cut = run({ plan: pier, choice: "cut" });
  assert.equal(cut.finish, pier.limit - 8);
  assert.match(sheet(cut), /cut 8 min/);
  assert.equal(run({ plan: pier, choice: 4 }).finish, pier.limit + 1);
});

test("pressure uses half-open intervals, ignores cover work and changes with the rule", () => {
  for (const minutes of [0, 1, 4, 6, 9, 14, 22]) {
    for (let offset = 0; offset < 60; offset++) {
      const plan = { ...pier, at: pier.start + offset, minutes };
      const waiting = run({ plan });
      const { late } = holdMap(plan);
      assert.equal(
        late.some(([start, end]) => start <= plan.at && plan.at < end),
        waiting.finish > plan.limit,
      );
      for (const choice of waiting.fork ? ["wait", "cut", ...waiting.fork.covers] : [null]) {
        const score = run({ plan, choice });
        const played = plan.cues.map(() => 0);
        let time = plan.start;
        for (const part of score.parts) {
          assert.equal(part.start, time);
          assert.ok(part.end > part.start);
          time = part.end;
          if (part.index === null) continue;
          played[part.index] += part.end - part.start;
          if (minutes && !plan.cues[part.index].cover) {
            assert.ok(part.end <= plan.at || part.start >= plan.at + minutes);
          }
        }
        const expected = plan.cues.map((c) => c.minutes);
        if (choice === "cut") expected[waiting.fork.index] -= waiting.fork.left;
        assert.deepEqual(played, expected);
        assert.equal(score.finish, time);
      }
    }
  }
  const atStart = (minutes) => run({ plan: { ...pier, at: pier.start, minutes } });
  assert.equal(atStart(6).fork, null);
  assert.equal(atStart(7).waited, 1);
  assert.equal(run({ plan: { ...pier, minutes: 4 } }).finish, pier.limit);
});

test("pasted cues retain numbers in names, and the crew sheet marks midnight", () => {
  const cues = parseCues("  Act 2  \r\n\nQ&A 15 min\nEncore 3m ");
  assert.deepEqual(
    cues.map(({ name, minutes }) => [name, minutes]),
    [
      ["Act 2", 10],
      ["Q&A", 15],
      ["Encore", 3],
    ],
  );
  const score = run({ plan: { ...pier, start: 1430, limit: 1460, at: 1440, minutes: 0, cues } });
  assert.ok(sheet(score).includes("00:00 +1–00:15 +1  Q&A"));
  assert.equal(score.finish, 1458);
});

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the owner-only binding keeps separate, pageable takes in SQLite and refuses invalid choices", (t) => {
  const binding = JSON.parse(source("./app/app.publish.json"));
  const collection = JSON.parse(source("./list/dataset.json"));
  assert.deepEqual(
    binding.dataset.operations,
    collection.operations.map((o) => o.name),
  );
  assert.ok(collection.operations.every((o) => o.access === "owner"));
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(source("./list/schema.sql"));
  const ctx = {
    db: {
      query: (sql, args = []) => db.prepare(sql).all(...args),
      execute: (sql, args) => db.prepare(sql).run(...args),
    },
    refuse: (code) => {
      throw new Error(code);
    },
  };
  const { keep, takes } = runInNewContext(source("./list/operations.js") + "\noperations");
  assert.equal(takes(ctx, { latest: true }), null);
  const take = { plan: pier, choice: 2, note: "Use the boats." };
  for (const choice of [1, 3, -1, 2.8, "bad"]) {
    assert.throws(() => keep(ctx, { ...take, choice }), /invalid_choice/);
  }
  assert.throws(() => keep(ctx, { ...take, plan: { ...pier, minutes: 0 } }), /invalid_choice/);
  assert.throws(() => keep(ctx, { ...take, plan: { ...pier, cues: [] } }), /invalid_show/);
  for (let i = 0; i < 13; i++) {
    const { id } = keep(ctx, { ...take, choice: i ? "wait" : 2 });
    assert.equal(id, i + 1);
  }
  const page = takes(ctx, {});
  assert.equal(page.rows.length, 12);
  assert.ok(page.more);
  assert.equal(takes(ctx, { before: page.rows.at(-1).id }).rows[0].id, 1);
  assert.equal(run(takes(ctx, { id: 1 })).finish, pier.limit);
  assert.equal(takes(ctx, { id: 1 }).note, "Use the boats.");
  assert.equal(run(takes(ctx, { id: 13 })).finish, pier.limit + 10);
  const latest = takes(ctx, { latest: true });
  assert.equal(latest.id, 13);
  assert.equal(run(latest).finish, pier.limit + 10);
});
