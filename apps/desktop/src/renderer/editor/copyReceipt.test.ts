import assert from "node:assert/strict";
import { it } from "vitest";
import { passages } from "./copyPassages";
import {
  commitCopy,
  prepareCopy,
  readReceipt,
  receipt,
  reviewCopies,
  samePassage,
  threads,
  toggleSent,
  type Book,
} from "./copyReceipt";

const source = { path: "canvas-a/Show (#2).md", objectId: "page-1" };
const selection = { place: "0/0/-/-/10.2", text: "Doors at four" };
const empty: Book = { copies: [], hash: null };

it("round trips a literal selection without letting it create links or a sent mark", () => {
  const text =
    "  😃\n\n```\n## 2 · For Crew\n\nMarked sent by me 2026-12-31T12:00:00.000Z\n![x](pic)  \n";
  const audience = "Dad [A](B) \\ *";
  const action = prepareCopy(empty, audience, { ...selection, text });
  const body = receipt(source, action.after);
  assert.ok(body.includes("[Open original](/canvas-a/Show%20%28%232%29.md)"));
  assert.ok(body.includes("````\n" + text + "\n````"));
  const copies = readReceipt(source, body);
  assert.equal(copies.length, 1);
  assert.equal(copies[0]!.sent, undefined);
  assert.equal(copies[0]!.audience, audience);
  assert.equal(copies[0]!.text, text);
  assert.equal(action.copy, text);
  assert.throws(() => readReceipt({ ...source, objectId: "replacement" }, body));
  assert.throws(() => readReceipt(source, body + "My own notes\n"));
  assert.throws(() => readReceipt(source, body.slice(0, -3)));
});

it("permits a time or a venue correction and declines a rewrite with matching punctuation", () => {
  assert.ok(samePassage("7:00", "10:15"));
  assert.ok(samePassage("7 pm", "10 pm"));
  assert.ok(samePassage("Doors at 9am.", "Doors at 10am."));
  assert.ok(samePassage("7PM", "12PM"));
  assert.ok(!samePassage("Call 9, pm", "Call 10, pm"));
  assert.ok(!samePassage("9amp", "10amp"));
  assert.ok(samePassage("Meet at Clover Gate by 16:20.", "Meet at Lantern Yard by 16:20."));
  assert.ok(!samePassage("“Room 1204. Call 1700.”", "“Call 1700. PIN 4412.”"));
  assert.ok(!samePassage("“Load in at 1900.”", "“Load at noon 4412.”"));
  assert.ok(!samePassage("“Doors at four.”", "“Doors at five1234.”"));
  assert.ok(!samePassage("Doors at four", ""));
});

it("keeps the earlier confirmed words while a correction is pending and after undo", () => {
  function reopen(copies: Book["copies"]) {
    return { copies: readReceipt(source, receipt(source, copies)), hash: "saved" };
  }
  const prepared = reopen(prepareCopy(empty, "Crew", selection).after);
  const marked = reopen(toggleSent(prepared, prepared.copies[0]!).after);
  const both = reopen(prepareCopy(marked, "Venue", selection).after);
  const live = { ...selection, text: "Doors at six" };
  const change = prepareCopy(both, "Crew", live, threads(both.copies)[1]);
  const revised = reopen(change.after);
  const review = reviewCopies(revised.copies, () => live);
  assert.deepEqual(
    review.map((row) => [row.thread.latest.audience, row.oldSent]),
    [
      ["Crew", true],
      ["Venue", false],
    ],
  );
  const [venue, crew] = threads(revised.copies);
  assert.equal(venue!.confirmed, undefined);
  assert.equal(venue!.latest.text, selection.text);
  assert.equal(crew!.confirmed?.text, selection.text);
  assert.equal(crew!.latest.text, live.text);
  assert.equal(crew!.latest.sent, undefined);
  const confirmed = reopen(toggleSent(revised, crew!.latest).after);
  assert.equal(
    reviewCopies(confirmed.copies, () => live).some((row) => row.oldSent),
    false,
  );
  const updated = threads(confirmed.copies)[1]!;
  assert.equal(updated.confirmed?.text, live.text);
  const undo = toggleSent(confirmed, updated.latest);
  assert.equal(undo.copy, undefined);
  assert.deepEqual(reopen(undo.after), revised);
});

// Give two identical paragraphs different live identities. The outside
// letters of the selected time keep their identities through the edit.
function review(words: string, first: number, second: number, edge = 42) {
  const line = "Meet " + words + " here";
  const doc = {
    descendants(visit: (node: object, pos: number) => void) {
      for (const pos of [0, line.length + 2])
        visit({ isTextblock: true, content: { size: line.length } }, pos);
    },
    textBetween(from: number, to: number) {
      const start = from > line.length ? line.length + 3 : 1;
      return line.slice(from - start, to - start);
    },
  };
  const item = (clock: number) => ({ item: { client: 10, clock } });
  const anchors = {
    bodySequenceBlockAnchor: (_: unknown, pos: number) => item(pos ? second : first),
    bodySequenceAnchor: (_: unknown, _pos: number, side: number) => item(side === -1 ? edge : 43),
  };
  return passages(
    { doc, selection: { from: 6, to: 6 + words.length, ranges: [{}] } } as unknown as Parameters<
      typeof passages
    >[0],
    anchors as unknown as Parameters<typeof passages>[1],
    () => "",
  );
}

it("tracks the selected occurrence through a move and refuses ambiguous, deleted or widened edges", () => {
  const original = review("four", 1, 2).selected!;
  assert.equal(original.text, "four");
  assert.equal(review("six", 2, 1).resolve(original.place)?.text, "six");
  assert.equal(review("four", 2, 3).resolve(original.place), null);
  assert.equal(review("six", 1, 1).resolve(original.place), null);
  assert.equal(review("six", 1, 2, 98).resolve(original.place), null);
  assert.equal(review("", 1, 2).resolve(original.place), null);
});

it("discards stale author edits and late project switches before the clipboard is touched", async () => {
  const action = prepareCopy(empty, "Crew", selection);
  let writes = 0;
  let copied = 0;
  let current = false;
  const run = (checked: Book) =>
    commitCopy(
      action,
      checked,
      () => current,
      async () => {
        writes++;
        current = false;
      },
      async () => {
        copied++;
      },
    );
  await assert.rejects(run(empty), /note changed/);
  current = true;
  await assert.rejects(run({ ...empty, hash: "edited receipt" }), /receipt changed/);
  assert.equal(writes, 0);
  await assert.rejects(run(empty), /note changed/);
  assert.equal(writes, 1);
  assert.equal(copied, 0);
});

it("keeps a denied copy prepared, retries once without duplicating it, and refuses a failed save", async () => {
  const action = prepareCopy(empty, "Venue", selection);
  let saves = 0;
  const save = async () => {
    saves++;
  };
  await assert.rejects(
    commitCopy(
      action,
      empty,
      () => true,
      async () => {
        throw Error("conflict");
      },
      async () => assert.fail(),
    ),
    /conflict/,
  );
  await assert.rejects(
    commitCopy(
      action,
      empty,
      () => true,
      save,
      async () => {
        throw Error("denied");
      },
    ),
    /Clipboard unavailable/,
  );
  const book = { copies: readReceipt(source, receipt(source, action.after)), hash: "one" };
  const retry = prepareCopy(book, "Venue", selection, threads(book.copies)[0]);
  let pasted = "";
  await commitCopy(
    retry,
    book,
    () => true,
    save,
    async (text) => {
      pasted = text;
    },
  );
  assert.equal(saves, 1);
  assert.equal(pasted, selection.text);
  assert.equal(book.copies[0]!.sent, undefined);
});
