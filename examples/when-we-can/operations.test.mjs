import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const definition = JSON.parse(read("list/dataset.json"));
const { operations, match } = runInNewContext(
  read("list/operations.js") + "\n;({ operations, match })",
);

// Exercise the actual SQL and action code offline. Access checks themselves belong to dohc.
function gathering(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(read("list/schema.sql"));
  const call = (caller, name, input = {}) => {
    const ctx = {
      db: {
        query: (sql, args = []) => db.prepare(sql).all(...args),
        execute: (sql, args = []) => db.prepare(sql).run(...args),
      },
      caller,
      secret: randomUUID(),
      requestId: randomUUID(),
      sha256: (s) => createHash("sha256").update(s).digest("hex"),
      refuse(code, message) {
        throw Object.assign(new Error(message), { code });
      },
    };
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = structuredClone(operations[name](ctx, input));
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const owner = { kind: "owner", userId: "host" };
  const desk = () => call(owner, "desk");
  const act = (name, patch = {}) => {
    const { version, title, details, jobs } = desk();
    const editing = ["openPlan", "saveDraft"].includes(name);
    return call(owner, name, { version, ...(editing && { title, details, jobs }), ...patch });
  };
  function visitor(id, restored = null) {
    const who = id ? { kind: "link", grantId: "invitation", principalId: id } : owner;
    let ticket = restored;
    const see = () => call(who, "invitation", { ticket });
    const ref = () => {
      const { id, edition, version } = see();
      return { id, edition, version, ticket };
    };
    return {
      see,
      ref,
      send(nickname, choices, patch = {}) {
        ticket = call(who, "offer", { ...ref(), nickname, choices, ...patch }).ticket;
        return ticket;
      },
      withdraw: (patch = {}) => call(who, "withdraw", { ...ref(), ...patch }),
    };
  }
  return { desk, act, visitor };
}

test("the shareable folder contains only the invitation and requests only guest actions", () => {
  const guest = ["invitation", "offer", "withdraw"];
  for (const app of ["guest", "host"]) {
    const { dataset, inputs, entryPath } = JSON.parse(read(app + "/app.publish.json"));
    assert.equal(dataset.datasetPath, "when-we-can/list/dataset.json");
    assert.ok(inputs.includes(entryPath));
    const files = readdirSync(new URL(app + "/", import.meta.url));
    assert.deepEqual(files.sort(), [...inputs, "app.publish.json", "dohc.json"].sort());
    assert.deepEqual(
      dataset.operations,
      definition.operations
        .filter((op) => op.access === (app === "guest" ? "link" : "owner"))
        .map((op) => op.name),
    );
    if (app === "guest") {
      assert.deepEqual(dataset.operations, guest);
      for (const file of inputs)
        assert.doesNotMatch(
          read(app + "/" + file),
          /\.\.\/|openPlan|confirmPlan|Rooftop cinema|fetch\(/,
        );
    }
  }
  assert.deepEqual(
    Object.keys(operations).sort(),
    definition.operations.map((op) => op.name).sort(),
  );
});

test("a chain of swaps beats first-come allocation, confirmation is exact, and a backup never silently inherits a job", (t) => {
  const { desk, act, visitor } = gathering(t);
  const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => visitor(id));
  act("saveDraft", { details: "Private until opened" });
  assert.deepEqual(a.see(), { stage: "waiting" });
  act("openPlan");
  a.send("One", [1, 0]);
  b.send("Two", [1, 2]);
  assert.deepEqual(desk().slots, [1, 2, null]);
  assert.deepEqual(desk().paths, [[0, 1, 2], [1, 2], [2]]);
  assert.deepEqual(c.see().helps, [true, true, true]);
  assert.throws(() => act("confirmPlan"), { code: "invalid_input" });
  c.send("Three", [0]);
  const ready = desk();
  assert.deepEqual(ready.slots, [3, 1, 2]);
  assert.equal(a.see().mine.assignment, null);
  d.send("Four", [1]);
  assert.throws(() => act("confirmPlan", { version: ready.version }), { code: "stale" });
  act("confirmPlan");
  assert.deepEqual(
    [a, b, c, d].map((g) => g.see().mine.assignment),
    [1, 2, 0, -1],
  );
  assert.throws(() => b.send("Two", [0]), { code: "stale" });
  d.withdraw();
  assert.equal(a.see().stage, "confirmed");
  a.withdraw();
  assert.equal(c.see().stage, "reopened");
  assert.equal(c.see().mine.assignment, null);
  a.send("One", [1]);
  d.send("Four", [1]);
  act("confirmPlan");
  a.withdraw();
  assert.equal(d.see().stage, "reopened");
  assert.equal(d.see().covered, 3);
  assert.equal(d.see().mine.assignment, null);
  act("confirmPlan");
  assert.equal(d.see().mine.assignment, 1);
});

test("a returning visitor sees what changed, strangers never receive the old text, and even a reversion needs fresh consent", (t) => {
  const { act, desk, visitor } = gathering(t);
  const a = visitor("same-browser");
  const b = visitor("another-browser");
  act("openPlan", { title: "Earlier venue" });
  a.send("Private nickname", [0, 1]);
  const first = a.ref();
  act("openPlan", { title: "New venue" });
  assert.equal(a.see().previous.title, "Earlier venue");
  assert.equal(a.see().mine, null);
  assert.equal(b.see().previous, null);
  assert.doesNotMatch(JSON.stringify(b.see()), /Earlier venue|Private nickname/);
  assert.deepEqual(desk().hands, []);
  act("openPlan", { title: "Earlier venue" });
  assert.equal(a.see().covered, 0);
  assert.throws(() => a.send("Stale", [0], first), { code: "stale" });
  a.send("New decision", [2]);
  assert.equal(a.see().previous, null);
  const last = a.ref();
  act("retirePlan");
  assert.deepEqual(a.see(), { stage: "waiting" });
  act("openPlan");
  assert.throws(() => a.withdraw(last), { code: "stale" });
  assert.equal(a.see().previous, null);
  assert.equal(a.see().version, 0);
});

test("personal versions protect competing tabs without blocking a different visitor", (t) => {
  const { act, desk, visitor } = gathering(t);
  act("openPlan");
  const a = visitor("a");
  const b = visitor("b");
  const start = b.ref();
  for (const choices of [[-1], [3], [0.1], [], [2, 2], ["0"], null]) {
    assert.throws(() => a.send("One", choices), { code: "invalid_input" });
  }
  for (const extra of [{ caller: "other" }, { ticket: "0".repeat(16) }, { nickname: "  " }])
    assert.throws(() => a.send("One", [0], extra), { code: "invalid_input" });
  assert.equal(a.send("One", [0]), null);
  assert.equal(b.see().mine, null);
  assert.deepEqual(b.see().helps, [false, true, true]);
  assert.throws(() => b.withdraw(), { code: "invalid_input" });
  b.send("One", [0], start);
  assert.equal(a.see().covered, 1);
  const old = a.ref();
  visitor("a").send("Renamed", [1]);
  assert.throws(() => a.withdraw(old), { code: "stale" });
  a.withdraw();
  assert.throws(() => a.send("Old tab", [2], start), { code: "stale" });
  assert.equal(desk().hands.length, 1);
  assert.equal(b.see().mine.nickname, "One");
});

test("passing the local device hides the last hand and a private ticket restores exactly that hand", (t) => {
  const { act, visitor } = gathering(t);
  act("openPlan");
  const first = visitor().send("First hand", [0, 1]);
  assert.equal(visitor().see().mine, null);
  const other = visitor().send("Second hand", [0]);
  assert.notEqual(first, other);
  assert.throws(() => visitor("link", first).see(), { code: "invalid_input" });
  const back = visitor(null, first);
  assert.deepEqual(back.see().mine.choices, [0, 1]);
  back.withdraw();
  assert.equal(visitor(null, other).see().mine.nickname, "Second hand");
  act("retirePlan");
  act("openPlan");
  assert.throws(back.see, { code: "ticket" });
});

// Compare against an independent exhaustive search including duplicate and empty hands.
test("every one of 4,096 three-job groups gets maximum coverage and accurate one-more-hand hints", () => {
  function best(hands, taken = 0, i = 0) {
    if (i === hands.length) return 0;
    let n = best(hands, taken, i + 1);
    for (const job of hands[i].choices)
      if (!(taken & (1 << job))) n = Math.max(n, 1 + best(hands, taken | (1 << job), i + 1));
    return n;
  }
  for (let code = 0; code < 4096; code++) {
    const hands = [0, 1, 2, 3].map((i) => ({
      id: i,
      choices: [0, 1, 2].filter((j) => (code >> (i * 3 + j)) & 1),
    }));
    const { covered, slots, paths } = match(3, hands);
    assert.equal(covered, best(hands));
    assert.equal(new Set(slots.filter(Boolean)).size, covered);
    slots.forEach((hand, j) => {
      if (hand) assert.ok(hand.choices.includes(j));
      const path = paths[j];
      assert.equal(Boolean(path), best([...hands, { choices: [j] }]) > covered);
      if (path) {
        assert.equal(path[0], j);
        assert.equal(slots[path.at(-1)], null);
        assert.equal(new Set(path).size, path.length);
        for (let k = 1; k < path.length; k++)
          assert.ok(slots[path[k - 1]].choices.includes(path[k]));
      }
    });
  }
});
