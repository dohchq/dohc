import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import * as projection from "./import-export.js";
import { formatOneNote, markdownToYDoc } from "./import-export.js";
import {
  createLiveJournalReplays,
  createLiveMarkdownJournalValidator,
  type LiveMarkdownJournalResult,
} from "./liveDocumentValidation.js";
import { WORKER_LIVE_VALIDATION_POLICY } from "./liveValidationPolicy.js";
import {
  JournalReplays,
  validateJournalCutForProjection,
  type OrderedLiveUpdateCutPolicy,
} from "./orderedLiveUpdateCut.js";

const policy = WORKER_LIVE_VALIDATION_POLICY;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
afterEach(() => vi.restoreAllMocks());

function random(seed: number) {
  let state = seed >>> 0;
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

const notes = {
  "a one-sequence note": (clientID: number) =>
    markdownToYDoc(
      "---\nstatus: draft\n---\n\n# Title\n\nSome **bold** text with a [link](https://example.com) and `code`.\n\n- one\n- two\n",
      { clientID },
    ),
  "a first-format note": (clientID: number) =>
    formatOneNote(
      "---\nstatus: draft\n---\n\n# Title\n\nSome **bold** text with a [link](https://example.com) and `code`.\n\n- one\n- two\n",
      { clientID },
    ),
};
type Format = keyof typeof notes;

/** A journal of one note: its checkpoint, the rows taken since, and what a cut is asked with. */
function journalOf(note: Y.Doc, objectId = "object") {
  const checkpoint = Y.encodeStateAsUpdate(note);
  const journal = {
    checkpoint,
    suffix: [] as Uint8Array[],
    input(candidate: Uint8Array) {
      return {
        document: {
          workspaceId: "workspace",
          mainVersionId: "main",
          objectId,
          lineageClaimId: hash(checkpoint),
        },
        currentPath: "notes/example.md",
        checkpoint: journal.checkpoint,
        suffix: [...journal.suffix],
        candidate,
      };
    },
  };
  return journal;
}

/** One editor's page, whose every change is one update. */
function editorOf(note: Y.Doc, clientID: number) {
  const page = new Y.Doc({ gc: false });
  page.clientID = clientID;
  Y.applyUpdate(page, Y.encodeStateAsUpdate(note));
  return {
    page,
    change(edit: () => void): Uint8Array | undefined {
      let sent: Uint8Array | undefined;
      const hear = (update: Uint8Array) => (sent = update);
      page.on("update", hear);
      try {
        page.transact(edit);
      } finally {
        page.off("update", hear);
      }
      return sent;
    },
  };
}

function textsOf(page: Y.Doc): Y.Text[] {
  if (page.getMap("meta").get("schemaVersion") === 2) return [page.getText("sequence")];
  const texts: Y.Text[] = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlText) texts.push(child);
      else if (child instanceof Y.XmlElement) visit(child);
    }
  };
  visit(page.getXmlFragment("body"));
  return texts;
}

const KINDS = ["letters", "pair", "delete", "replace", "mark", "unmark", "key", "rekey"] as const;
/** One change: letters most often, and otherwise each other kind a page makes. */
function someChange(editor: ReturnType<typeof editorOf>, pick: (below: number) => number) {
  const texts = textsOf(editor.page);
  const text = texts[pick(texts.length)]!;
  const at = pick(text.length + 1);
  const length = Math.min(1 + pick(4), text.length - at);
  const kind = pick(10) < 5 ? "letters" : KINDS[pick(KINDS.length)]!;
  const properties = editor.page.getMap("frontmatter");
  return editor.change(() => {
    if (kind === "pair") text.insert(at, "😀");
    else if (kind === "delete" && length > 0) text.delete(at, length);
    else if (kind === "replace" && length > 0) {
      text.delete(at, length);
      text.insert(at, "r");
    } else if (kind === "mark" && length > 0) text.format(at, length, { bold: true });
    else if (kind === "unmark" && length > 0) text.format(at, length, { bold: null });
    // A key set for the first time, and a key two editors may set at once.
    else if (kind === "key") properties.set(`key${pick(1000)}`, `value ${pick(100)}`);
    else if (kind === "rekey") properties.set("status", ["draft", "ready", "done"][pick(3)]!);
    else text.insert(at, ["a", "b ", "word", "é", "\n"][pick(5)]!);
  });
}

/** Changes no validator takes, each for another reason: `which` is one of four. */
function refusedChange(
  editor: ReturnType<typeof editorOf>,
  pick: (below: number) => number,
  which = pick(4),
) {
  // Bytes that are no update at all.
  if (which === 0) return Uint8Array.from({ length: 12 }, () => pick(256));
  // A root a note can't have.
  if (which === 1) {
    const other = new Y.Doc();
    other.clientID = 4_000 + pick(1000);
    other.getMap("elsewhere").set("a", 1);
    return Y.encodeStateAsUpdate(other);
  }
  // A change that builds on one the journal never took.
  if (which === 2) {
    const ahead = new Y.Doc({ gc: false });
    ahead.clientID = 5_000 + pick(1000);
    Y.applyUpdate(ahead, Y.encodeStateAsUpdate(editor.page));
    ahead.getMap("frontmatter").set("first", "one");
    const before = Y.encodeStateVector(ahead);
    ahead.getMap("frontmatter").set("second", "two");
    return Y.encodeStateAsUpdate(ahead, before);
  }
  // A property the note's Markdown can't hold, which the cut takes and the projection refuses.
  const odd = new Y.Doc({ gc: false });
  odd.clientID = 6_000 + pick(1000);
  Y.applyUpdate(odd, Y.encodeStateAsUpdate(editor.page));
  const before = Y.encodeStateVector(odd);
  odd.getMap("frontmatter").set("odd", new Uint8Array([1, 2, 3]));
  return Y.encodeStateAsUpdate(odd, before);
}

/** A result with everything a caller can read of it, its state's bytes too. */
function read(result: LiveMarkdownJournalResult) {
  if (result.kind !== "accepted") return result;
  return {
    kind: result.kind,
    evidence: { ...result.evidence, stateUpdate: result.evidence.stateUpdate },
  };
}

for (const format of Object.keys(notes) as Format[])
  it(`answers every cut of ${format} as a validator that keeps nothing does`, () => {
    let resumed = 0,
      accepted = 0,
      refused = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const pick = random(seed);
      const note = notes[format](7);
      const journal = journalOf(note);
      const editors = [editorOf(note, 8), editorOf(note, 9)];
      const replays = createLiveJournalReplays();
      const keeping = createLiveMarkdownJournalValidator(policy, false, undefined, replays);
      const fresh = createLiveMarkdownJournalValidator(policy);
      for (let step = 0; step < 90; step++) {
        const editor = editors[pick(editors.length)]!;
        const bad = pick(9) === 0;
        const candidate = bad ? refusedChange(editor, pick) : someChange(editor, pick);
        if (!candidate) continue;
        const input = journal.input(candidate);
        const expected = fresh(input);
        const answer = keeping(journal.input(candidate));
        expect(read(answer), `seed ${seed} step ${step}`).toEqual(read(expected));
        if (expected.kind === "accepted") {
          accepted += 1;
          journal.suffix.push(candidate);
          if (!bad)
            for (const other of editors) if (other !== editor) Y.applyUpdate(other.page, candidate);
          // Every so often the journal's checkpoint moves up to the note as it is now.
          if (pick(25) === 0) {
            journal.checkpoint = expected.evidence.stateUpdate;
            journal.suffix = [];
          }
        } else {
          refused += 1;
          // A change its own page made and no journal took is not in the note.
          if (!bad) {
            const again = editorOf(note, editor.page.clientID);
            Y.applyUpdate(again.page, journal.checkpoint);
            for (const row of journal.suffix) Y.applyUpdate(again.page, row);
            editor.page.destroy();
            editors[editors.indexOf(editor)] = again;
          }
        }
      }
      resumed += replays.resumedCuts;
      for (const { page } of editors) page.destroy();
      note.destroy();
    }
    // Most accepted cuts began from the replay of the one before, and both kinds of answer came.
    expect(accepted).toBeGreaterThan(300);
    expect(refused).toBeGreaterThan(30);
    expect(resumed).toBeGreaterThan(0.7 * accepted);
  }, 240_000);

it("reads a cut from nothing unless it is the kept cut and one row more, byte for byte", () => {
  const note = notes["a one-sequence note"](7);
  const journal = journalOf(note);
  const editor = editorOf(note, 8);
  const type = () =>
    editor.change(() => editor.page.getText("sequence").insert(1, "x")) as Uint8Array;
  const replays = createLiveJournalReplays();
  const keeping = createLiveMarkdownJournalValidator(policy, false, undefined, replays);
  const fresh = createLiveMarkdownJournalValidator(policy);
  const take = (input: ReturnType<typeof journal.input>, validate = keeping) => {
    const before = replays.resumedCuts;
    const answer = validate(input);
    expect(read(answer)).toEqual(read(fresh(input)));
    if (answer.kind === "accepted" && input.suffix.length === journal.suffix.length)
      journal.suffix.push(input.candidate);
    return { resumed: replays.resumedCuts > before, kind: answer.kind };
  };
  // The first cut reads everything, and each after it only its candidate.
  expect(take(journal.input(type()))).toEqual({ resumed: false, kind: "accepted" });
  expect(take(journal.input(type()))).toEqual({ resumed: true, kind: "accepted" });
  expect(take(journal.input(type()))).toEqual({ resumed: true, kind: "accepted" });
  // The same cut asked again is not the kept cut and one row more. It is read from nothing, and
  // the replay it leaves is the same cut's, so the next cut begins from it.
  const again = journal.input(type());
  expect(take(again)).toEqual({ resumed: true, kind: "accepted" });
  expect(take({ ...again, suffix: again.suffix })).toEqual({ resumed: false, kind: "accepted" });
  expect(take(journal.input(type()))).toEqual({ resumed: true, kind: "accepted" });
  // A caller that changes its own bytes afterwards changes nothing that was kept.
  const typed = journal.input(type());
  const mine = {
    ...typed,
    checkpoint: Uint8Array.from(typed.checkpoint),
    suffix: typed.suffix.map((row) => Uint8Array.from(row)),
    candidate: Uint8Array.from(typed.candidate),
  };
  expect(take(mine)).toEqual({ resumed: true, kind: "accepted" });
  journal.suffix[journal.suffix.length - 1] = typed.candidate;
  for (const bytes of [mine.checkpoint, ...mine.suffix, mine.candidate]) bytes.fill(0);
  expect(take(journal.input(type()))).toEqual({ resumed: true, kind: "accepted" });
  // A cut that is not the kept cut and one row more is read from nothing: one byte of a kept
  // row another value, a row left out, a row twice, and another checkpoint of the same length.
  const flipped = (bytes: Uint8Array, at: number) => {
    const other = Uint8Array.from(bytes);
    other[other.length - at]! ^= 1;
    return other;
  };
  type Input = ReturnType<typeof journal.input>;
  const others: Record<string, (input: Input) => Input> = {
    "one byte of a kept row": (input) => ({
      ...input,
      suffix: input.suffix.map((row, index) => (index === 2 ? flipped(row, 2) : row)),
    }),
    "the last row left out": (input) => ({ ...input, suffix: input.suffix.slice(0, -1) }),
    "the last row twice": (input) => ({
      ...input,
      suffix: [...input.suffix, input.suffix.at(-1)!],
    }),
    "another checkpoint": (input) => ({ ...input, checkpoint: flipped(input.checkpoint, 3) }),
  };
  for (const [name, alter] of Object.entries(others)) {
    const input = journal.input(type());
    const altered = alter(input);
    const before = replays.resumedCuts;
    expect(read(keeping(altered)), name).toEqual(read(fresh(altered)));
    expect(replays.resumedCuts, name).toBe(before);
    // The cut as it should be is read from nothing too, and the one after it is not.
    expect(take(input), name).toEqual({ resumed: false, kind: "accepted" });
    expect(take(journal.input(type())), name).toEqual({ resumed: true, kind: "accepted" });
  }
  // Another policy, another note, and a store that was cleared.
  const stricter = createLiveMarkdownJournalValidator(
    { ...policy, maxIndexOperations: policy.maxIndexOperations - 1 },
    false,
    undefined,
    replays,
  );
  const strict = journal.input(type());
  const before = replays.resumedCuts;
  expect(stricter(strict).kind).toBe("accepted");
  expect(replays.resumedCuts).toBe(before);
  journal.suffix.push(strict.candidate);
  expect(take(journal.input(type())).resumed).toBe(false);
  expect(take(journal.input(type())).resumed).toBe(true);
  const elsewhere = journalOf(notes["a first-format note"](7), "another");
  const visitor = editorOf(notes["a first-format note"](7), 8);
  const theirs = visitor.change(() => visitor.page.getMap("frontmatter").set("a", "b"))!;
  const answer = keeping(elsewhere.input(theirs));
  expect(read(answer)).toEqual(read(fresh(elsewhere.input(theirs))));
  expect(take(journal.input(type())).resumed).toBe(false);
  expect(take(journal.input(type())).resumed).toBe(true);
  replays.clear();
  expect(take(journal.input(type())).resumed).toBe(false);
  expect(take(journal.input(type())).resumed).toBe(true);
  for (const doc of [editor.page, visitor.page, note]) doc.destroy();
});

it("answers a refusal from a cut read from nothing, and keeps nothing of a refused cut", () => {
  const note = notes["a one-sequence note"](7);
  const journal = journalOf(note);
  const editor = editorOf(note, 8);
  const pick = random(5);
  const type = () =>
    editor.change(() => editor.page.getText("sequence").insert(1, "x")) as Uint8Array;
  const replays = new JournalReplays();
  const keeping = createLiveMarkdownJournalValidator(policy, false, undefined, replays);
  const fresh = createLiveMarkdownJournalValidator(policy);
  for (const which of [0, 1, 2, 3]) {
    for (let step = 0; step < 2; step++) {
      const typed = journal.input(type());
      expect(read(keeping(typed))).toEqual(read(fresh(typed)));
      journal.suffix.push(typed.candidate);
    }
    // A refused candidate after two cuts that kept a replay: each kind of refusal in turn.
    const bad = refusedChange(editor, pick, which);
    const [cuts, resumed] = [replays.cuts, replays.resumedCuts];
    const expected = fresh(journal.input(bad));
    expect(expected.kind).toBe("refused");
    expect(keeping(journal.input(bad))).toEqual(expected);
    // It began from the kept replay, and what answered was a second cut, read from nothing. The
    // last of these the cut itself takes, and only the projection refuses.
    expect(replays.resumedCuts).toBe(resumed + 1);
    expect(replays.cuts).toBe(cuts + 2);
    // Nothing of a refused cut is kept.
    expect(replays.holds).toBe(false);
    // Asked again, it begins from no replay, and that one cut answers.
    expect(keeping(journal.input(bad))).toEqual(expected);
    expect([replays.cuts, replays.resumedCuts]).toEqual([cuts + 3, resumed + 1]);
    // The next cut finds no replay, and the one after it finds its own.
    for (const expectResumed of [false, true]) {
      const typed = journal.input(type());
      const before = replays.resumedCuts;
      expect(read(keeping(typed))).toEqual(read(fresh(typed)));
      expect(replays.resumedCuts > before).toBe(expectResumed);
      journal.suffix.push(typed.candidate);
    }
  }
  for (const doc of [editor.page, note]) doc.destroy();
});

it("answers a cut its projection refuses, or fails on, from a second cut read from nothing", () => {
  // A first-format note takes a change of its metadata as a cut, and its projection refuses a
  // key no note has.
  const note = notes["a first-format note"](7);
  const journal = journalOf(note);
  const editor = editorOf(note, 8);
  const type = () => editor.change(() => textsOf(editor.page)[0]!.insert(1, "x")) as Uint8Array;
  const replays = new JournalReplays();
  const keeping = createLiveMarkdownJournalValidator(policy, false, undefined, replays);
  const fresh = createLiveMarkdownJournalValidator(policy);
  const accept = () => {
    const typed = journal.input(type());
    const before = replays.resumedCuts;
    expect(read(keeping(typed))).toEqual(read(fresh(typed)));
    journal.suffix.push(typed.candidate);
    return replays.resumedCuts > before;
  };
  expect([accept(), accept()]).toEqual([false, true]);
  const stray = new Y.Doc({ gc: false });
  stray.clientID = 9;
  Y.applyUpdate(stray, Y.encodeStateAsUpdate(editor.page));
  const from = Y.encodeStateVector(stray);
  stray.getMap("meta").set("noSuchKey", 1);
  const bad = Y.encodeStateAsUpdate(stray, from);
  const expected = fresh(journal.input(bad));
  expect(expected).toEqual({ kind: "refused", reason: "invalid-schema", source: "final" });
  const [cuts, resumed] = [replays.cuts, replays.resumedCuts];
  expect(keeping(journal.input(bad))).toEqual(expected);
  // The cut began from the kept replay and was accepted as a cut. Its projection refused it, so
  // a second cut read every input, and nothing of either is kept.
  expect(replays.resumedCuts).toBe(resumed + 1);
  expect(replays.cuts).toBe(cuts + 2);
  expect(replays.holds).toBe(false);
  expect([accept(), accept()]).toEqual([false, true]);

  // A projection that fails where it began from a kept replay, and not when read from nothing:
  // the second cut answers, and its replay is kept.
  let failures = 1;
  const write = projection.yDocToMarkdown;
  vi.spyOn(projection, "yDocToMarkdown").mockImplementation((doc) => {
    if (failures-- > 0) throw new Error("The writer failed.");
    return write(doc);
  });
  const typed = journal.input(type());
  const [cutsBefore, resumedBefore] = [replays.cuts, replays.resumedCuts];
  expect(keeping(typed)).toMatchObject({ kind: "accepted" });
  expect(replays.resumedCuts).toBe(resumedBefore + 1);
  expect(replays.cuts).toBe(cutsBefore + 2);
  journal.suffix.push(typed.candidate);
  expect(replays.holds).toBe(true);
  // A projection that fails every time fails the validator, as it does without a replay, and
  // nothing is kept.
  failures = Infinity;
  const failing = journal.input(type());
  expect(() => fresh(failing)).toThrow("The writer failed.");
  expect(() => keeping(failing)).toThrow("The writer failed.");
  expect(replays.holds).toBe(false);
  failures = 0;
  journal.suffix.push(failing.candidate);
  expect([accept(), accept()]).toEqual([false, true]);
  for (const doc of [stray, editor.page, note]) doc.destroy();
});

it("reads a cut again from nothing when it began from a replay and may leave none", () => {
  // The first cut past a bound still begins from the last replay kept. Refused or failed in
  // projection, it is answered by a second cut like any other.
  for (const bounds of [
    { maxBytes: 1_200, maxStructs: 1_000_000 },
    { maxBytes: 1_000_000, maxStructs: 60 },
  ]) {
    for (const failure of ["refused", "failed"] as const) {
      const note = notes["a first-format note"](7);
      const journal = journalOf(note);
      const editor = editorOf(note, 8);
      const replays = new JournalReplays(bounds.maxBytes, bounds.maxStructs);
      const keeping = createLiveMarkdownJournalValidator(policy, false, undefined, replays);
      const fresh = createLiveMarkdownJournalValidator(policy);
      // Typed while a small cut still leaves a replay, with room to spare.
      for (let step = 0; step < 60; step++) {
        const bytes = [journal.checkpoint, ...journal.suffix].reduce(
          (sum, row) => sum + row.byteLength,
          0,
        );
        let structs = 0;
        for (const list of editor.page.store.clients.values()) structs += list.length;
        if (bytes + 60 > bounds.maxBytes || structs + 6 > bounds.maxStructs) break;
        const typed = journal.input(
          editor.change(() => textsOf(editor.page)[0]!.insert(1 + 2 * step, "letters "))!,
        );
        expect(read(keeping(typed))).toEqual(read(fresh(typed)));
        journal.suffix.push(typed.candidate);
      }
      expect(journal.suffix.length).toBeGreaterThan(1);
      expect(replays.holds).toBe(true);
      const label = `${JSON.stringify(bounds)} ${failure}`;
      if (failure === "refused") {
        const stray = new Y.Doc({ gc: false });
        stray.clientID = 9;
        Y.applyUpdate(stray, Y.encodeStateAsUpdate(editor.page));
        const from = Y.encodeStateVector(stray);
        // Enough to pass either bound, and a key no note has.
        stray.getMap("meta").set("noSuchKey", "x".repeat(1_200));
        for (let key = 0; key < 70; key++) stray.getMap("frontmatter").set(`k${key}`, key);
        const bad = journal.input(Y.encodeStateAsUpdate(stray, from));
        const expected = fresh(bad);
        expect(expected, label).toEqual({
          kind: "refused",
          reason: "invalid-schema",
          source: "final",
        });
        const [cuts, resumed] = [replays.cuts, replays.resumedCuts];
        expect(keeping(bad), label).toEqual(expected);
        expect([replays.cuts - cuts, replays.resumedCuts - resumed], label).toEqual([2, 1]);
        stray.destroy();
      } else {
        // Enough letters, in enough places, to pass either bound.
        const many = journal.input(
          editor.change(() => {
            const text = textsOf(editor.page)[0]!;
            text.insert(0, "x".repeat(1_200));
            for (let place = 0; place < 70; place++) text.insert(2 * place + 1, "y");
          })!,
        );
        expect(fresh(many).kind, label).toBe("accepted");
        let failures = 1;
        const write = projection.yDocToMarkdown;
        vi.spyOn(projection, "yDocToMarkdown").mockImplementation((doc) => {
          if (failures-- > 0) throw new Error("The writer failed.");
          return write(doc);
        });
        const [cuts, resumed] = [replays.cuts, replays.resumedCuts];
        expect(keeping(many), label).toMatchObject({ kind: "accepted" });
        expect([replays.cuts - cuts, replays.resumedCuts - resumed], label).toEqual([2, 1]);
        vi.restoreAllMocks();
      }
      expect(replays.holds, label).toBe(false);
      for (const doc of [editor.page, note]) doc.destroy();
    }
  }
});

it("answers for the bytes it was asked with, whatever its caller's timing does when it is written", () => {
  const note = notes["a first-format note"](7);
  const journal = journalOf(note);
  const editor = editorOf(note, 8);
  const replays = new JournalReplays();
  const fresh = createLiveMarkdownJournalValidator(policy);
  for (let step = 0; step < 2; step++) {
    const typed = journal.input(editor.change(() => textsOf(editor.page)[0]!.insert(1, "x"))!);
    expect(createLiveMarkdownJournalValidator(policy, false, undefined, replays)(typed).kind).toBe(
      "accepted",
    );
    journal.suffix.push(typed.candidate);
  }
  const stray = new Y.Doc({ gc: false });
  stray.clientID = 9;
  Y.applyUpdate(stray, Y.encodeStateAsUpdate(editor.page));
  const from = Y.encodeStateVector(stray);
  stray.getMap("meta").set("noSuchKey", 1);
  const bad = journal.input(Y.encodeStateAsUpdate(stray, from));
  const expected = fresh(bad);
  expect(expected).toEqual({ kind: "refused", reason: "invalid-schema", source: "final" });
  // A caller's own copy of the inputs, and a timing object that changes every byte of them
  // whenever it is written.
  const asked = () => {
    const mine = {
      ...bad,
      checkpoint: Uint8Array.from(bad.checkpoint),
      suffix: bad.suffix.map((row) => Uint8Array.from(row)),
      candidate: Uint8Array.from(bad.candidate),
    };
    let written = 0;
    const spoil = () => {
      written += 1;
      for (const bytes of [mine.checkpoint, ...mine.suffix, mine.candidate]) bytes.fill(0);
    };
    const timing = {
      set replayMs(_: number) {
        spoil();
      },
      set projectionMs(_: number) {
        spoil();
      },
    };
    return { mine, timing, written: () => written };
  };
  // With a kept replay, it is written once every cut has read the bytes: the cut that began
  // from the replay, the cut read from nothing, and the cut that tells where the refusal began.
  const warm = asked();
  const cuts = replays.cuts;
  expect(
    createLiveMarkdownJournalValidator(policy, false, warm.timing, replays)(warm.mine),
  ).toEqual(expected);
  expect(replays.cuts).toBe(cuts + 2);
  expect(warm.written()).toBeGreaterThan(0);
  // With none it is the same: nothing is written before the refusal is traced.
  const cold = asked();
  expect(createLiveMarkdownJournalValidator(policy, false, cold.timing)(cold.mine)).toEqual(
    expected,
  );
  expect(cold.written()).toBeGreaterThan(0);
  for (const doc of [stray, editor.page, note]) doc.destroy();
});

it("keeps no replay past its bytes or its structs, and answers the same", () => {
  for (const bounds of [
    { maxBytes: 1_200, maxStructs: 1_000_000 },
    { maxBytes: 1_000_000, maxStructs: 60 },
  ]) {
    const note = notes["a first-format note"](7);
    const journal = journalOf(note);
    const editor = editorOf(note, 8);
    const replays = new JournalReplays(bounds.maxBytes, bounds.maxStructs);
    const keeping = createLiveMarkdownJournalValidator(policy, false, undefined, replays);
    const fresh = createLiveMarkdownJournalValidator(policy);
    const held: boolean[] = [];
    for (let step = 0; step < 40; step++) {
      const typed = journal.input(
        editor.change(() => textsOf(editor.page)[0]!.insert(1 + 2 * step, "letters "))!,
      );
      expect(read(keeping(typed))).toEqual(read(fresh(typed)));
      journal.suffix.push(typed.candidate);
      held.push(replays.holds);
    }
    // Kept at first, and never again once the journal passed the bound. The first cut past it
    // still began from the last replay kept.
    expect(held[0]).toBe(true);
    expect(held.at(-1)).toBe(false);
    expect(held.lastIndexOf(true)).toBeLessThan(held.indexOf(false));
    expect(replays.resumedCuts).toBe(held.lastIndexOf(true) + 1);
    for (const doc of [editor.page, note]) doc.destroy();
  }
});

const COUNTERS = [
  "maxStructVisits",
  "maxValueNodeVisits",
  "maxDecodedPayloadByteVisits",
  "maxStructClientGroupVisits",
  "maxDeleteClientGroupVisits",
  "maxDeleteIntervalVisits",
  "maxIndexOperations",
] as const;

/** A cut read as the validator reads it, and what it took, with its document kept or let go. */
function cut(
  input: { checkpoint: Uint8Array; suffix: Uint8Array[]; candidate: Uint8Array },
  limits: OrderedLiveUpdateCutPolicy,
  replays?: JournalReplays,
) {
  const result = validateJournalCutForProjection(
    { mode: "journal-candidate", ...input },
    limits,
    false,
    undefined,
    undefined,
    replays,
  );
  if (result.kind !== "accepted")
    return { kind: result.kind, reason: result.reason, stage: result.stage, usage: result.usage };
  const { cut: read } = result;
  const finished = read.finishAfterProjection();
  if (!replays?.keep(read)) read.document.destroy();
  return {
    kind: result.kind,
    usage: read.usage,
    topology: result.topology,
    checkpointDigest: read.checkpointDigest,
    checkpointRanges: read.checkpointRanges,
    suffixDigests: read.suffixDigests,
    candidate: read.candidate,
    finished,
  };
}

it("takes exactly what a cut read from nothing takes, at every limit a journal crosses", () => {
  const pick = random(9);
  const note = notes["a first-format note"](7);
  const editors = [editorOf(note, 8), editorOf(note, 9)];
  const checkpoint = Y.encodeStateAsUpdate(note);
  const rows: Uint8Array[] = [];
  while (rows.length < 24) {
    const editor = editors[pick(2)]!;
    const change = someChange(editor, pick);
    if (!change) continue;
    Y.applyUpdate(editors[editor === editors[0] ? 1 : 0]!.page, change);
    rows.push(change);
  }
  // The last row holds far more than any before it, so a limit one short of what its cut takes
  // still leaves every cut before it accepted, proof and all.
  rows.push(
    editors[0]!.change(() => {
      for (let key = 0; key < 60; key++)
        editors[0]!.page.getMap("frontmatter").set(`last${key}`, ["a", { b: [key, "c"] }]);
      textsOf(editors[0]!.page)[0]!.insert(0, "many letters ".repeat(40));
      textsOf(editors[0]!.page)[0]!.delete(5, 3);
    })!,
  );
  const inputAt = (step: number) => ({
    checkpoint,
    suffix: rows.slice(0, step),
    candidate: rows[step]!,
  });
  // Every count of every cut, under the worker's policy.
  const replays = new JournalReplays();
  for (let step = 0; step < rows.length; step++) {
    const expected = cut(inputAt(step), policy);
    expect(expected.kind, `step ${step}`).toBe("accepted");
    expect(cut(inputAt(step), policy, replays), `step ${step}`).toEqual(expected);
  }
  expect(replays.resumedCuts).toBe(rows.length - 1);
  const refusedFromAReplay: string[] = [];
  // For each limit, the least under which the last cut and its proof after projection are both
  // accepted, and one fewer.
  const whole = (read: ReturnType<typeof cut>) =>
    read.kind === "accepted" && read.finished?.kind === "accepted";
  for (const counter of COUNTERS) {
    const last = rows.length - 1;
    let low = 1,
      high = policy[counter];
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (whole(cut(inputAt(last), { ...policy, [counter]: middle }))) high = middle;
      else low = middle + 1;
    }
    for (const limit of [low, low - 1]) {
      const limits = { ...policy, [counter]: limit };
      const kept = new JournalReplays();
      let accepted = 0;
      for (let step = 0; step < rows.length; step++) {
        const expected = cut(inputAt(step), limits);
        expect(cut(inputAt(step), limits, kept), `${counter} ${limit} step ${step}`).toEqual(
          expected,
        );
        if (whole(expected)) accepted += 1;
      }
      // Under the least limit the last cut is accepted, and under one fewer it is not.
      expect(whole(cut(inputAt(last), limits)), `${counter} ${limit}`).toBe(limit === low);
      expect(accepted, `${counter} ${limit}`).toBeGreaterThan(0);
      expect(kept.resumedCuts, `${counter} ${limit}`).toBeGreaterThan(0);
    }
    // And the least under which the last cut itself is accepted, before any proof of it. One
    // short of that, the cut began from the replay of the cut before and is refused.
    let least = 1,
      most = low;
    while (least < most) {
      const middle = Math.floor((least + most) / 2);
      if (cut(inputAt(last), { ...policy, [counter]: middle }).kind === "accepted") most = middle;
      else least = middle + 1;
    }
    const limits = { ...policy, [counter]: least - 1 };
    const kept = new JournalReplays();
    let before = cut(inputAt(0), limits);
    for (let step = 0; step < last; step++) {
      before = cut(inputAt(step), limits);
      expect(cut(inputAt(step), limits, kept), `${counter} step ${step}`).toEqual(before);
    }
    const expected = cut(inputAt(last), limits);
    expect(expected.kind, counter).toBe("refused");
    const [cuts, resumed] = [kept.cuts, kept.resumedCuts];
    expect(cut(inputAt(last), limits, kept), counter).toEqual(expected);
    // Where the cut before it was accepted whole, this one began from its replay, and a second
    // cut read from nothing answered. The last row adds no editor and few deletions, so a
    // limit on those leaves the cut before it short too.
    if (whole(before)) {
      refusedFromAReplay.push(counter);
      expect(kept.resumedCuts, counter).toBe(resumed + 1);
      expect(kept.cuts, counter).toBe(cuts + 2);
    }
  }
  expect(refusedFromAReplay).toEqual([
    "maxStructVisits",
    "maxValueNodeVisits",
    "maxDecodedPayloadByteVisits",
    "maxIndexOperations",
  ]);
  for (const doc of [...editors.map((editor) => editor.page), note]) doc.destroy();
}, 240_000);

it("keeps a replay only once projection left the document as it was", () => {
  const note = notes["a first-format note"](7);
  const editor = editorOf(note, 8);
  const checkpoint = Y.encodeStateAsUpdate(note);
  const type = () => editor.change(() => textsOf(editor.page)[0]!.insert(1, "x")) as Uint8Array;
  const rows: Uint8Array[] = [];
  const replays = new JournalReplays();
  const read = () => {
    const candidate = type();
    const result = validateJournalCutForProjection(
      { mode: "journal-candidate", checkpoint, suffix: [...rows], candidate },
      policy,
      false,
      undefined,
      undefined,
      replays,
    );
    if (result.kind !== "accepted") throw new Error(result.reason);
    rows.push(candidate);
    return result.cut;
  };
  // Never proven: its projection did not finish.
  const unfinished = read();
  expect(replays.keep(unfinished)).toBe(false);
  expect(replays.holds).toBe(false);
  unfinished.document.destroy();
  // Changed during projection: the proof fails, and nothing is kept.
  const changed = read();
  changed.document.getMap("frontmatter").set("written", "during projection");
  expect(changed.finishAfterProjection().kind).toBe("refused");
  expect(replays.keep(changed)).toBe(false);
  changed.document.destroy();
  // A root declared during projection, which no proof of the document's state shows.
  const declared = read();
  declared.document.getMap("declared");
  expect(declared.finishAfterProjection().kind).toBe("accepted");
  expect(replays.keep(declared)).toBe(false);
  declared.document.destroy();
  // Destroyed after its proof.
  const destroyed = read();
  expect(destroyed.finishAfterProjection().kind).toBe("accepted");
  destroyed.document.destroy();
  expect(replays.keep(destroyed)).toBe(false);
  // Proven and untouched: kept, once.
  const proven = read();
  expect(proven.finishAfterProjection().kind).toBe("accepted");
  expect(replays.keep(proven)).toBe(true);
  expect(replays.keep(proven)).toBe(false);
  expect(replays.holds).toBe(true);
  expect(proven.document.isDestroyed).toBe(false);
  const next = read();
  expect(replays.resumedCuts).toBe(1);
  expect(next.document).toBe(proven.document);
  // A kept replay that is let go destroys its document.
  expect(next.finishAfterProjection().kind).toBe("accepted");
  expect(replays.keep(next)).toBe(true);
  replays.clear();
  expect(next.document.isDestroyed).toBe(true);
  for (const doc of [editor.page, note]) doc.destroy();
});

it("uses no replay for the engine's reader", () => {
  const note = notes["a one-sequence note"](7);
  const journal = journalOf(note);
  const editor = editorOf(note, 8);
  const replays = createLiveJournalReplays();
  const reader = createLiveMarkdownJournalValidator(policy, true, undefined, replays);
  for (let step = 0; step < 3; step++) {
    const typed = journal.input(
      editor.change(() => editor.page.getText("sequence").insert(1, "x"))!,
    );
    expect(reader(typed).kind).toBe("accepted");
    journal.suffix.push(typed.candidate);
  }
  expect(replays.resumedCuts).toBe(0);
  expect(replays.holds).toBe(false);
  // Nor is one used, or looked for, by a cut that projects a history's prefixes.
  const history = new JournalReplays();
  for (let step = 0; step < 3; step++) {
    const typed = journal.input(
      editor.change(() => editor.page.getText("sequence").insert(1, "x"))!,
    );
    const result = validateJournalCutForProjection(
      {
        mode: "journal-candidate",
        checkpoint: typed.checkpoint,
        suffix: typed.suffix,
        candidate: typed.candidate,
      },
      policy,
      false,
      { from: typed.suffix.length, project: () => undefined },
      undefined,
      history,
    );
    if (result.kind !== "accepted") throw new Error(result.reason);
    expect(result.cut.finishAfterProjection().kind).toBe("accepted");
    expect(history.keep(result.cut)).toBe(false);
    result.cut.document.destroy();
    journal.suffix.push(typed.candidate);
  }
  expect([history.cuts, history.holds]).toEqual([0, false]);
  expect(() =>
    createLiveMarkdownJournalValidator(policy, false, undefined, {
      clear() {},
      holds: false,
      cuts: 0,
      resumedCuts: 0,
    }),
  ).toThrow(TypeError);
  for (const doc of [editor.page, note]) doc.destroy();
});
