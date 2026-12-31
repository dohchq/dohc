import assert from "node:assert/strict";
import { test } from "node:test";
import { copyHistory, listCopyMoments } from "../src/renderer/editor/copyHistory.ts";
import { copyBlocks, passages } from "../src/renderer/editor/copyPassages.ts";
import {
  commitCopy,
  newPreparation,
  prepareCopy,
  readReceipt,
  receipt,
  reviewCopies,
  threads,
  toggleSent,
  withSavedPlace,
} from "../src/renderer/editor/copyReceipt.ts";

const note = { workspaceId: "home", objectId: "note", path: "canvas/Run.md" };
const line = "Meet at the east gate at 7:00 pm.";
const update = line.replace("7:00", "5:45");
const first = ["Two bells before blackout.", "Guests", line, "Crew", line];
const second = [first[0] + " Leave a lamp lit.", ...first.slice(1)];
const third = [...second.slice(0, -1), update];

// Like the editor, count positions in UTF-16, including paragraph boundaries.
function documentOf(lines) {
  let pos = 0;
  const blocks = lines.map((text, index) => {
    const block = {
      pos,
      index,
      type: { name: "paragraph" },
      isTextblock: true,
      textContent: text,
      content: { size: text.length },
      forEach: (visit) => visit({ isText: true, marks: [] }),
    };
    pos += text.length + 2;
    return block;
  });
  const doc = {
    blocks,
    forEach: (visit) => blocks.forEach((b) => visit(b, b.pos, b.index)),
    descendants: (visit) => blocks.forEach((b) => visit(b, b.pos, doc, b.index)),
    textBetween(from, to) {
      const block = blocks.findLast((b) => b.pos < from);
      return block.textContent.slice(from - block.pos - 1, to - block.pos - 1);
    },
  };
  return doc;
}

function editor(
  lines,
  client,
  block = 0,
  left = 0,
  right = 0,
  doc = documentOf(lines),
  clockAt = (pos) => pos,
) {
  const start = doc.blocks[block].pos + 1;
  const selection = { from: start + left, to: start + lines[block].length - right, ranges: [{}] };
  const anchor = (_, clock) => ({ item: { client, clock } });
  return passages(
    { doc, selection },
    {
      bodySequenceAnchor: (state, pos, side) => anchor(state, clockAt(pos, side)),
      bodySequenceBlockAnchor: anchor,
    },
    () => "",
  );
}

function book(copies = []) {
  return { hash: "saved", copies: readReceipt(note, receipt(note, copies)) };
}

function history(...saves) {
  const moments = saves.map((lines, i) => ({
    id: "save/" + i,
    path: note.path,
    objectId: note.objectId,
    versionId: "main",
    operation: "write",
    origin: "ydoc",
    momentOrder: i,
    afterText: lines.join("\n\n"),
    beforeText: saves[i - 1]?.join("\n\n") ?? null,
  }));
  const reads = [];
  const pages = [];
  const byId = new Map(moments.map((m) => [m.id, m]));
  return {
    moments,
    reads,
    pages,
    async listEngineMoments({ objectId, workspaceId, limit, cursor }) {
      assert.equal(objectId, note.objectId);
      assert.equal(workspaceId, note.workspaceId);
      assert.ok(limit <= 50);
      const end = cursor?.text.momentOrder ?? moments.length;
      const start = Math.max(0, end - limit);
      pages.push(end);
      return {
        moments: moments.slice(start, end).reverse(),
        activeVersionId: "main",
        nextCursor: start ? { objectId, workspaceId, text: { momentOrder: start } } : null,
      };
    },
    async readEngineMoment({ momentId }) {
      reads.push(momentId);
      const { objectId, ...moment } = byId.get(momentId);
      return { moment };
    },
  };
}

const parse = (markdown) => copyBlocks(documentOf(markdown.split("\n\n")));
const signal = new AbortController().signal;

async function save(api, index, action) {
  const next = newPreparation(action);
  const { saved } = await copyHistory(api, note, signal, index, parse, [], next);
  assert.ok(saved);
  return book(withSavedPlace(action, saved).after);
}

async function review(api, index, { copies }) {
  const latest = threads(copies).map((thread) => thread.latest);
  const { restored } = await copyHistory(api, note, signal, index, parse, latest);
  return reviewCopies(copies, index.resolve, restored);
}

async function prepare(lines, block, left, right) {
  const index = editor(lines, 10, block, left, right);
  return save(history(lines), index, prepareCopy(book(), "Crew", index.selected));
}

test("restarts with identical instructions, then corrects only the marked occurrence", async () => {
  const crew = await prepare(first, 4);
  const marked = toggleSent(crew, crew.copies[0]).after;
  const guest = editor(first, 10, 2);
  const both = await save(
    history(first),
    guest,
    prepareCopy(book(marked), "Guests", guest.selected),
  );
  const before = receipt(note, both.copies);
  assert.ok(!before.includes(first[0]));
  assert.notEqual(both.copies[0].place, both.copies[1].place);
  const api = history(first, second, third);
  const reopened = editor(third, 20);
  const rows = await review(api, reopened, both);
  assert.deepEqual(api.reads, ["save/2", "save/1", "save/0"]);
  assert.deepEqual(
    rows.map(({ thread, needsReview, oldSent, live }) => [
      thread.latest.audience,
      needsReview,
      oldSent,
      live?.text,
    ]),
    [
      ["Crew", true, true, update],
      ["Guests", false, false, line],
    ],
  );
  assert.equal(receipt(note, both.copies), before);
  const action = prepareCopy(both, "Crew", rows[0].live, rows[0].thread);
  let pending;
  await assert.rejects(
    commitCopy(
      action,
      both,
      () => true,
      async () => {
        pending = await save(api, reopened, action);
      },
      async () => {
        throw Error("clipboard denied");
      },
    ),
    /Clipboard unavailable/,
  );
  const raw = receipt(note, pending.copies);
  assert.ok(raw.startsWith(before));
  assert.ok(!raw.includes(second[0]));
  assert.equal(pending.copies[2].place, both.copies[0].place);
  assert.equal(pending.copies[2].original, 1);
  const [row] = await review(api, editor(third, 30), pending);
  assert.equal(row.oldSent, true);
  const retry = prepareCopy(pending, "Crew", row.live, row.thread);
  assert.equal(withSavedPlace(retry), retry);
  assert.equal(retry.after, pending.copies);
  assert.equal(retry.copy, update);
  const confirmed = book(toggleSent(pending, row.thread.latest).after);
  assert.ok((await review(api, reopened, confirmed)).every((r) => !r.needsReview));
});

test("only the first labeled audience needs the new time and meeting place", async () => {
  const invite = "Meet us at Clover Gate by 16:20. Bring a small towel for the carrier.";
  const lines = ["Toast family", invite, "Desk only", "Private details", "Orbit family", invite];
  const toast = await prepare(lines, 1);
  const orbit = await prepare(lines, 5);
  const sent = new Date().toISOString();
  const both = book([
    { ...toast.copies[0], audience: "Toast", sent },
    { ...orbit.copies[0], audience: "Orbit", sent },
  ]);
  const moved = lines.with(1, invite.replace("Clover Gate", "Lantern Yard"));
  const later = moved.with(1, moved[1].replace("16:20", "17:05"));
  const timeOnly = lines.with(1, invite.replace("16:20", "17:05"));
  for (const saves of [
    [lines, timeOnly],
    [lines, moved, later],
  ]) {
    const latest = saves.at(-1);
    const rows = await review(history(...saves), editor(latest, 22), both);
    assert.deepEqual(
      rows.map(({ thread, oldSent, live }) => [thread.latest.audience, oldSent, live?.text]),
      [
        ["Toast", true, latest[1]],
        ["Orbit", false, invite],
      ],
    );
  }
  const extra = lines.with(1, invite.replace("Clover Gate", "Clover Gate private code"));
  const [firstRow] = await review(history(lines, extra), editor(extra, 22), both);
  assert.equal(firstRow.live, null);
});

test("never guesses which twin survived a deletion or insertion across a whole gap", async () => {
  for (const [long, short] of [
    [
      ["Call", line, line, "Notes"],
      ["Call", line],
    ],
    [
      ["Notes", line, line, "Call"],
      [line, "Call"],
    ],
    [
      ["Call", line, "Part two", line, "Notes", "End"],
      ["Call", line, "End"],
    ],
  ]) {
    for (const [before, after] of [
      [long, short],
      [short, long],
    ]) {
      const changed = after.with(after.indexOf(line), update);
      const api = history(before, after, changed);
      for (const [i, text] of before.entries()) {
        if (text !== line) continue;
        const [row] = await review(api, editor(changed, 22), await prepare(before, i));
        assert.equal(row.live, null, JSON.stringify({ before, after, i }));
      }
    }
  }
  const before = [line, "Notes", line, "Notes"];
  for (const block of [0, 2]) {
    const old = await prepare(before, block);
    const next = before.with(2, "A private replacement.");
    assert.equal((await review(history(before, next), editor(next, 20), old))[0].live, null);
  }
});

test("requires reselection when either open edge grows, live and after restart", async () => {
  const words = "Doors at 7 pm";
  for (const [left, right, next] of [
    [0, 0, words + " Private access code 1234"],
    [0, 0, "Private access code 1234 " + words],
    [0, 0, words + "1234"],
    [0, 0, "1234" + words],
    [6, 0, words + " code"],
    [0, 3, "code " + words],
  ]) {
    const old = await prepare([words], 0, left, right);
    for (const client of [10, 20]) {
      const index = editor([next], client);
      const [row] = await review(history([words], [next]), index, old);
      assert.equal(row.live, null, JSON.stringify({ client, left, right, next }));
      assert.equal(index.resolve(old.copies[0].place), null);
    }
  }
  // Legacy receipts had no character ids for whole paragraphs.
  const old = await prepare([words], 0);
  const legacy = book([{ ...old.copies[0], place: "0/0/-/-/10.0" }]);
  const wider = [words + " private"];
  assert.equal((await review(history([words], wider), editor(wider, 10), legacy))[0].live, null);
  const doors = await prepare(["Doors at four"], 0);
  for (const client of [10, 20]) {
    const next = ["Doors at six"];
    const [row] = await review(history(["Doors at four"], next), editor(next, client), doors);
    assert.equal(row.live?.text, next[0]);
  }
});

test("checks both quotation edges even when both outside letters survive", async () => {
  for (const [prefix, selected, suffix, offset, extra] of [
    ["", "Doors at four.", " Pay Sam.", 14, " Alarm code 4412."],
    ["Crew: ", "Doors at four", ".", 13, " PIN 1234"],
    ["Crew: ", "Doors at four.", "", 0, "PIN 1234 "],
    ["(", "Doors at four", ") Pay Sam.", 0, "PIN 1234 "],
    ["Crew: ", "“Doors at four.”", " Pay Sam.", 1, "1234"],
    ["Crew: ", "“Doors at four.”", " Pay Sam.", 14, "1234"],
    ["", "“Doors at four.”", "", 14, "1234"],
  ]) {
    const before = [prefix + selected + suffix];
    const old = await prepare(before, 0, prefix.length, suffix.length);
    const marked = book(toggleSent(old, old.copies[0]).after);
    const at = prefix.length + offset;
    const after = [before[0].slice(0, at) + extra + before[0].slice(at)];
    // An insertion moves the suffix in ProseMirror, but its Yjs items
    // still have their original clocks. Positions start at 1.
    const live = editor(after, 10, 0, prefix.length, suffix.length, undefined, (pos, side) => {
      const letter = pos - 1 + side;
      if (letter < at) return pos;
      return letter < at + extra.length ? pos + 100 : pos - extra.length;
    });
    assert.equal(live.selected.place, marked.copies[0].place);
    // Another reader may have explicitly received the longer selection
    // at the very same place. Only their copy still matches.
    const both = prepareCopy(marked, "Stage manager", live.selected);
    const [crew, stage] = reviewCopies(both.after, live.resolve);
    assert.equal(crew.thread.latest.audience, "Crew");
    assert.equal(crew.live, null);
    assert.equal(stage.live.text, live.selected.text);
    const api = history(before, after);
    for (const index of [live, editor(after, 20)]) {
      const [row] = await review(api, index, marked);
      assert.equal(row.live, null, after[0]);
      assert.equal(row.oldSent, false);
      assert.equal(row.needsReview, true);
    }
    // The next edit can hide the fact that the selection grew in an earlier save.
    const later = [after[0].replace("four", "five")];
    const [row] = await review(history(before, after, later), editor(later, 20), marked);
    assert.equal(row.live, null, later[0]);
  }
});

test("never follows a surviving inline twin through a later correction", async () => {
  const quote = "7 pm";
  for (const [line, survivor] of [
    ["Calls: 7 pm for Crew, 7 pm for Guests, 9 pm for Hosts.", "Calls: 7 pm for Guests."],
    ["Calls: 9 pm for Hosts, Guests at 7 pm, Crew at 7 pm.", "Calls: Guests at 7 pm."],
  ]) {
    const changed = [survivor.replace(quote, "8 pm")];
    const api = history([line], [survivor], changed);
    api.moments[1].origin = "local-file";
    api.moments[2].origin = "local-file";
    for (const left of [line.indexOf(quote), line.lastIndexOf(quote)]) {
      const old = await prepare([line], 0, left, line.length - left - quote.length);
      const [row] = await review(api, editor(changed, 20), old);
      assert.equal(row.live, null, JSON.stringify({ line, left }));
    }
  }
});

test("canonicalizes literal punctuation in rich neighbors without losing formatting", async () => {
  const lines = ["stage_crew", line];
  const text = (value, ...marks) => ({
    type: "text",
    ...(marks.length && { marks: marks.map((type) => ({ type })) }),
    text: value,
  });
  function rich(nodes) {
    const doc = documentOf(lines);
    Object.assign(doc.blocks[0], {
      type: { name: "bulletList" },
      toJSON: () => ({
        type: "bulletList",
        content: [{ type: "listItem", content: [{ type: "paragraph", content: nodes }] }],
      }),
    });
    return doc;
  }
  const typed = rich([
    text("stage", "bold"),
    text("_", "bold", "literalPunctuation"),
    text("crew", "bold"),
  ]);
  const saved = rich([text("stage_crew", "bold")]);
  const index = editor(lines, 10, 1, 0, 0, typed);
  const next = newPreparation(prepareCopy(book(), "Crew", index.selected));
  const result = await copyHistory(
    history(lines),
    note,
    signal,
    index,
    () => copyBlocks(saved),
    [],
    next,
  );
  assert.deepEqual(result.saved, { moment: "save/0", block: 1 });
  assert.notEqual(copyBlocks(typed)[0].key, copyBlocks(rich([text("stage_crew")]))[0].key);
});

test("a deleted, duplicated, split, moved or replaced passage cannot borrow a twin", async () => {
  const twins = ["Call", line, line];
  for (const block of [1, 2]) {
    const old = await prepare(twins, block);
    for (const next of [twins.slice(0, 2), [...twins, line], twins.with(2, update)]) {
      const [row] = await review(history(twins, next), editor(next, 20), old);
      assert.equal(row.live, null);
    }
  }
  const old = await prepare(first, 4);
  for (const next of [
    first.slice(0, -1),
    [first[0], "Crew", line, "Guests", line],
    [...first.slice(0, -1), "Meet at", "the east gate at 7:00 pm."],
    [...first.slice(0, -1), "A private replacement."],
    [...first.slice(0, -1), line + " Extra private details."],
  ]) {
    const [row] = await review(history(first, next), editor(next, 20), old);
    assert.equal(row.live, null, next.join(" | "));
  }
  const removed = first.slice(0, -1);
  const [revived] = await review(history(first, removed, first), editor(first, 20), old);
  assert.equal(revived.live, null);
  // Neither instruction is unique. Swapping two of them is also consistent
  // with two independent time edits, so don't infer a new instruction.
  const calls = ["West", line, "East", update, "North", line, "South", update];
  const swapped = calls.with(1, update).with(3, line);
  const west = await prepare(calls, 1);
  assert.equal((await review(history(calls, swapped), editor(swapped, 20), west))[0].live, null);
  const source = ["Old room", line, "Old details"];
  const replacement = ["Different event", "Next month", line, "New details"];
  const only = await prepare(source, 1);
  const [stray] = await review(history(source, replacement), editor(replacement, 20), only);
  assert.equal(stray.live, null);
});

test("follows a partial selection through shifts without widening its edges", async () => {
  const paragraph = "🌙 House 7:00 pm, crew 7:00 pm.";
  const start = paragraph.lastIndexOf("7:00");
  const old = await prepare([paragraph], 0, start, paragraph.length - start - 4);
  const moved = ["Private", "Reminder: " + paragraph];
  const final = [moved[0], moved[1].replace("crew 7:00", "crew 10:15")];
  const [row] = await review(
    history([paragraph], ["Private", paragraph], moved, final),
    editor(final, 21),
    old,
  );
  assert.equal(row.live?.text, "10:15");
  for (const next of [
    paragraph.replace("crew 7:00", "crew 7:00 secret"),
    paragraph.replace("crew 7:00", "personal 10:15"),
    paragraph.replace("crew 7:00", "crew "),
  ]) {
    const [unsafe] = await review(history([paragraph], [next]), editor([next], 22), old);
    assert.equal(unsafe.live, null);
  }
});

test("refuses a broken chain, stale editor or saves outside this note", async () => {
  const old = await prepare(first, 4);
  for (const change of [
    (m) => (m[1].beforeText = "unrelated"),
    (m) => (m[1].versionId = "draft"),
    (m) => (m[1].objectId = "other"),
    (m) => (m[1].path = "somewhere/else.md"),
    (m) => (m[1].protected = true),
    (m) => (m[1].fromOutsideFolder = true),
    (m) => (m[1].origin = "restore"),
    (m) => (m[1].operation = "delete"),
    (m) => (m[1].momentOrder = 7),
    (m) => (m[1].afterBinary = {}),
    (m) => (m[1].beforeBinary = {}),
    (m) => (m[2].afterText = "out of date"),
  ]) {
    const api = history(first, second, third);
    change(api.moments);
    const [row] = await review(api, editor(third, 20), old);
    assert.equal(row.live, null, String(change));
  }
  const api = history(first, second, third);
  const wrong = book([{ ...old.copies[0], text: "wrong quotation" }]);
  assert.equal((await review(api, editor(third, 20), wrong))[0].live, null);
  const outside = book([{ ...old.copies[0], saved: { moment: "unlisted", block: 4 } }]);
  api.reads.length = 0;
  assert.equal((await review(api, editor(third, 20), outside))[0].live, null);
  assert.deepEqual(api.reads, []);
  for (const detail of [
    { path: "other.md" },
    { objectId: "other" },
    { versionId: "draft" },
    { origin: "api" },
    { operation: "rename" },
    { syncRecordOnly: true },
    { protected: true },
    { fromOutsideFolder: true },
    { id: "unlisted" },
  ]) {
    const mismatch = history(first, second, third);
    const read = mismatch.readEngineMoment;
    mismatch.readEngineMoment = async (input) => {
      const { moment } = await read(input);
      if (moment.id === "save/1") Object.assign(moment, detail);
      return { moment };
    };
    assert.equal((await review(mismatch, editor(third, 20), old))[0].live, null);
  }
});

test("follows exact outside saves and explicit same-object renames only", async () => {
  const old = await prepare(first, 4);
  for (const origin of ["local-file", "api"]) {
    const outside = history(first, second, third);
    outside.moments[1].origin = origin;
    outside.moments[2].origin = origin;
    assert.equal((await review(outside, editor(third, 20), old))[0].live?.text, update);
    outside.moments[1].beforeText += "\n";
    assert.equal((await review(outside, editor(third, 20), old))[0].live, null);

    const moved = history(first, first, third);
    moved.moments[0].path = "canvas/Old.md";
    Object.assign(moved.moments[1], { operation: "rename", origin });
    assert.equal((await review(moved, editor(third, 20), old))[0].live?.text, update);
    moved.moments[1].operation = "write";
    assert.equal((await review(moved, editor(third, 20), old))[0].live, null);
    moved.moments[1].operation = "rename";
    moved.moments[1].beforeText = null;
    assert.equal((await review(moved, editor(third, 20), old))[0].live, null);
    const renamed = history(first, first);
    renamed.moments[0].path = "canvas/Old.md";
    Object.assign(renamed.moments[1], { operation: "rename", origin });
    const here = editor(first, 20, 4);
    const next = newPreparation(prepareCopy(book(), "Crew", here.selected));
    const result = await copyHistory(renamed, note, signal, here, parse, old.copies, next);
    assert.deepEqual(result.saved, { moment: "save/1", block: 4 });
    assert.equal(result.restored.get(old.copies[0])?.text, line);
  }
});

test("an older broken chain cannot cancel a more recent copy", async () => {
  const old = await prepare(first, 2);
  const recent = await prepare(second, 4);
  const all = book([old.copies[0], { ...recent.copies[0], saved: { moment: "save/2", block: 4 } }]);
  for (const problem of [
    { origin: "restore" },
    { origin: "unknown" },
    { syncRecordOnly: true },
    { beforeText: "unrelated" },
    { afterText: null },
    "unreadable",
  ]) {
    const api = history(first, first, second, third);
    if (problem === "unreadable") {
      const read = api.readEngineMoment;
      api.readEngineMoment = (input) => {
        if (input.momentId === "save/1") throw Error("unavailable");
        return read(input);
      };
    } else Object.assign(api.moments[1], problem);
    const { restored } = await copyHistory(api, note, signal, editor(third, 20), parse, all.copies);
    assert.equal(restored.has(all.copies[0]), false);
    assert.equal(restored.get(all.copies[1])?.text, update, JSON.stringify(problem));
  }
});

test("walks a month of saves once and keeps newer copies at both limits", async (t) => {
  const lines = [...first, ...Array.from({ length: 40 }, (_, i) => "Rehearsal note " + i), "0"];
  const old = await prepare(lines, 4);
  const saves = Array.from({ length: 31 * 96 + 1 }, (_, i) => lines.with(-1, String(i)));
  saves.push(saves.at(-1).with(4, update));
  const api = history(...saves);
  const index = editor(saves.at(-1), 21);
  const started = performance.now();
  const [row] = await review(api, index, old);
  const elapsed = performance.now() - started;
  assert.equal(row.live?.text, update);
  assert.equal(api.pages.length, Math.ceil(saves.length / 50));
  assert.equal(api.reads.length, saves.length);
  assert.equal(new Set(api.reads).size, saves.length);
  t.diagnostic(
    `${saves.length} saves over 31 days, ${api.pages.length} History pages, ` +
      `${api.moments.reduce((n, m) => n + m.afterText.length, 0)} UTF-16 units, ` +
      `${elapsed.toFixed(1)} ms in memory. Excludes IPC and Markdown parsing.`,
  );

  const long = history(...Array(4097).fill(first), third);
  const recent = { ...old.copies[0], saved: { moment: "save/4096", block: 4 } };
  const { restored, notice } = await copyHistory(long, note, signal, editor(third, 21), parse, [
    ...old.copies,
    recent,
  ]);
  assert.match(notice, /4,?097 saves/);
  assert.match(notice, /4,?096 saves/);
  assert.equal(restored.size, 1);
  assert.equal(restored.get(recent)?.text, update);
  assert.equal(long.reads.length, 2);

  const large = ["x".repeat(256 * 1024)];
  const big = history(...Array(64).fill(large), first, third);
  const last = { ...recent, saved: { moment: "save/64", block: 4 } };
  const limited = await copyHistory(big, note, signal, editor(third, 21), parse, [
    ...old.copies,
    last,
  ]);
  const usage = big.moments.reduce((n, m) => n + m.afterText.length, 0);
  assert.ok(limited.notice.includes(usage + " UTF-16 code units"));
  assert.ok(limited.notice.includes(16 * 1024 * 1024 + " UTF-16 code units"));
  assert.equal(limited.restored.size, 1);
  assert.equal(limited.restored.get(last)?.text, update);
});

test("uses live anchors first and retires reads on workspace switches", async () => {
  const old = await prepare(first, 4);
  const api = history(first);
  const same = editor(first, 10);
  assert.equal((await review(api, same, old))[0].live.text, line);
  // A boundary disappeared while another block from the same client survived.
  assert.equal((await review(api, editor(second, 10), old))[0].live, null);
  const legacy = book([{ ...old.copies[0], saved: undefined }]);
  const fresh = editor(first, 11);
  assert.equal((await review(api, fresh, legacy))[0].live, null);
  assert.deepEqual(api.reads, []);
  const stop = new AbortController();
  api.listEngineMoments = async () => {
    stop.abort();
    throw Error("closed");
  };
  await assert.rejects(copyHistory(api, note, stop.signal, fresh, parse, old.copies), {
    name: "AbortError",
  });
  for (const fault of ["repeated", "out-of-order", "draft", "abort"]) {
    const paged = history(...Array(51).fill(first));
    const list = paged.listEngineMoments;
    const abort = new AbortController();
    paged.listEngineMoments = async (input) => {
      if (!input.cursor) return list(input);
      const page = await list(input);
      if (fault === "abort") abort.abort();
      if (fault === "draft") page.activeVersionId = "draft";
      if (fault === "repeated") return list({ ...input, cursor: undefined });
      if (fault === "out-of-order") page.moments[0].momentOrder = 1;
      return page;
    };
    const read = copyHistory(paged, note, abort.signal, fresh, parse, old.copies);
    if (fault === "abort") await assert.rejects(read, { name: "AbortError" });
    else assert.equal((await read).restored.size, 0);
    assert.ok(paged.pages.length >= 2);
    assert.deepEqual(paged.reads, []);
  }
  const changing = history(first, second);
  const { nextCursor } = await listCopyMoments(changing, note, signal, undefined, 1);
  const list = changing.listEngineMoments;
  let attempts = 0;
  changing.listEngineMoments = async (input) => {
    assert.equal(input.cursor, nextCursor);
    return ++attempts === 1 ? { status: "updating" } : list(input);
  };
  const retry = await listCopyMoments(changing, note, signal, nextCursor);
  assert.equal(retry.moments[0].id, "save/0");
  assert.equal(attempts, 2);
});

test("warns when a new copy cannot be bound to the actual saved document", async () => {
  const index = editor(first, 10, 4);
  const action = prepareCopy(book(), "Crew", index.selected);
  const stale = history(second);
  const { saved } = await copyHistory(
    stale,
    note,
    signal,
    index,
    parse,
    [],
    newPreparation(action),
  );
  assert.equal(saved, undefined);
  const liveOnly = withSavedPlace(action, saved);
  assert.match(liveOnly.feedback, /select this passage again/);
  assert.equal(liveOnly.copy, line);
  assert.equal(liveOnly.after[0].saved, undefined);
  assert.equal((await review(stale, editor(second, 20), book(liveOnly.after)))[0].live, null);
});

test("shares one history walk across many audiences and repeated instructions", async (t) => {
  const lines = Array.from({ length: 1024 }, (_, i) => ["Team " + i, line]).flat();
  const old = await prepare(lines, 1023);
  const copies = book(
    Array.from({ length: 256 }, (_, i) => ({ ...old.copies[0], audience: "Reader " + i })),
  );
  const saves = [lines];
  for (let i = 0; i < 10; i++) saves.push(saves.at(-1).with(2 * i + 1, "Call at " + i));
  saves.push(saves.at(-1).with(1023, update));
  const api = history(...saves);
  const fresh = editor(saves.at(-1), 21);
  const started = performance.now();
  const rows = await review(api, fresh, copies);
  const elapsed = performance.now() - started;
  assert.equal(rows.length, copies.copies.length);
  assert.ok(rows.every((row) => row.live?.text === update));
  assert.equal(api.reads.length, saves.length);
  t.diagnostic(
    `${lines.length} paragraphs, ${rows.length} audiences, ${api.reads.length} in-memory saves, ` +
      `${elapsed.toFixed(1)} ms with synthetic parsing. Excludes IPC and Markdown parsing.`,
  );
});
