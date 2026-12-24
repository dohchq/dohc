import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import * as Y from "yjs";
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
    for (let seed = 1; seed <= 2; seed++) {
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
    expect(accepted).toBeGreaterThan(100);
    expect(refused).toBeGreaterThan(10);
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

it("takes exactly what a cut read from nothing takes", () => {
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
  // The last row holds far more than any before it.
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
  for (const doc of [...editors.map((editor) => editor.page), note]) doc.destroy();
});
