import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { bodySequenceEngineNodes } from "./bodySequenceIntake.js";
import { formatOneNote, getDohcProseMirrorSchema, markdownToYDoc } from "./import-export.js";
import {
  liveEditReads,
  liveSaveFit,
  liveSaveFitAfterEachChange,
  type LiveSaveFitWork,
} from "./liveDocumentValidation.js";
import {
  LIVE_NOTE_CAPACITY,
  LIVE_NOTE_ELEMENT_WEIGHT,
  liveNoteWeight,
  MAX_PROJECTION_NODES,
  WORKER_LIVE_VALIDATION_POLICY,
} from "./liveValidationPolicy.js";
import {
  readLiveUpdateAsTheCutDoes,
  type OrderedLiveUpdateCutPolicy,
  type OrderedLiveUpdateCutUsage,
} from "./orderedLiveUpdateCut.js";

type Fit = ReturnType<typeof liveSaveFit>;
type Reads = OrderedLiveUpdateCutUsage | undefined;
const policy = WORKER_LIVE_VALIDATION_POLICY;

function random(seed: number) {
  let state = seed >>> 0;
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

/** A room's copy of a note: it takes each change whole and is asked about after each one. */
function copyOf(note: Y.Doc) {
  const copy = new Y.Doc({ gc: false });
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(note));
  return copy;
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

function readsOf(change: Uint8Array, limits = policy): Reads {
  const reads = liveEditReads(change, limits);
  return "reason" in reads ? undefined : reads;
}

/** Every text an editor can type into: the one sequence, or each line of a first-format body. */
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

const LETTERS = ["a", "b", " ", "é", "1.", "*", "&", "\n", "word ", "[x](y)", "|"];
const OTHER = ["letters", "pair", "delete", "replace", "mark", "link", "unmark", "block"] as const;

/**
 * One change by `editor`: letters most of the time, and otherwise a surrogate pair, a deletion,
 * letters typed over a selection, a mark, a link whose attributes read the same and cost
 * differently, or a new block.
 */
function someChange(editor: ReturnType<typeof editorOf>, pick: (below: number) => number) {
  const texts = textsOf(editor.page);
  const text = texts[pick(texts.length)]!;
  const at = pick(text.length + 1);
  const kind = pick(10) < 6 ? "letters" : OTHER[pick(OTHER.length)]!;
  const length = Math.min(1 + pick(4), text.length - at);
  return editor.change(() => {
    if (kind === "letters") text.insert(at, LETTERS[pick(LETTERS.length)]!);
    else if (kind === "pair") text.insert(at, pick(2) ? "😀" : "a😀b");
    else if (kind === "delete" && length > 0) text.delete(at, length);
    else if (kind === "replace" && length > 0) {
      text.delete(at, length);
      text.insert(at, "r");
    } else if (kind === "mark" && length > 0) text.format(at, length, { bold: true });
    else if (kind === "unmark" && length > 0) text.format(at, length, { bold: null });
    else if (kind === "link" && length > 0)
      text.format(at, length, {
        link: pick(2) ? { href: "x" } : { href: "x", spelling: null },
      });
    else if (kind === "block") {
      const block = new Y.XmlElement("paragraph");
      if (text.parent instanceof Y.XmlElement || text.parent instanceof Y.XmlFragment)
        (editor.page.getXmlFragment("body") as Y.XmlFragment).insert(0, [block]);
      else text.insertEmbed(at, block);
    } else text.insert(at, "z");
  });
}

/** Asks both ways after a change and expects one answer. */
function ask(
  copy: Y.Doc,
  changes: readonly Reads[],
  limits: OrderedLiveUpdateCutPolicy,
  markdownBytes: number | undefined,
  work: LiveSaveFitWork,
  step: string,
): Fit {
  const exact = liveSaveFit(copy, changes, limits, markdownBytes);
  work.counted = undefined;
  expect(liveSaveFitAfterEachChange(copy, changes, limits, markdownBytes, work), step).toBe(exact);
  if (work.counted) expectCountedNoLess(copy, work.counted, limits, step);
  return exact;
}

/** What the note holds, read whole, is no more than it was counted as holding from one change. */
function expectCountedNoLess(
  copy: Y.Doc,
  counted: NonNullable<LiveSaveFitWork["counted"]>,
  limits: OrderedLiveUpdateCutPolicy,
  step: string,
) {
  const state = Y.encodeStateAsUpdate(copy);
  const read = readLiveUpdateAsTheCutDoes(state, limits);
  if (read.kind !== "read") throw new Error(`${step}: the note was not read`);
  let marks = 0;
  for (const list of copy.store.clients.values())
    for (const struct of list) {
      const content = struct instanceof Y.Item ? struct.content : undefined;
      if (content instanceof Y.ContentFormat)
        marks += Buffer.byteLength(JSON.stringify(content.value) ?? "");
      else if (content instanceof Y.ContentEmbed)
        marks += Buffer.byteLength(JSON.stringify(content.embed) ?? "");
    }
  const holds = {
    structs: read.usage.structVisits,
    elements: liveNoteWeight(copy).elements,
    values: read.usage.valueNodeVisits,
    bytes: read.usage.decodedPayloadByteVisits,
    structClients: read.usage.structClientGroupVisits,
    deleteClients: read.usage.deleteClientGroupVisits,
    deleteIntervals: read.usage.deleteIntervalVisits,
    indexOperations: read.usage.indexOperations,
    body:
      copy.getMap("meta").get("schemaVersion") === 2
        ? bodySequenceEngineNodes(copy)
        : read.usage.structVisits,
    marks,
    stateBytesNow: state.byteLength,
  };
  for (const [count, held] of Object.entries(holds))
    expect(counted[count as keyof typeof holds], `${step}: ${count}`).toBeGreaterThanOrEqual(held);
  // The stored note is no smaller than the least it was counted as.
  expect(state.byteLength, `${step}: stored bytes`).toBeGreaterThanOrEqual(counted.stateBytes);
}

const notes = {
  "a one-sequence note": (clientID: number) =>
    markdownToYDoc(
      "# Title\n\nSome **bold** text with a [link](https://example.com) and `code`.\n\n- one\n- two\n\n| a | b |\n| - | - |\n| 1 | 2 |\n",
      { clientID },
    ),
  "a first-format note": (clientID: number) =>
    formatOneNote(
      "# Title\n\nSome **bold** text with a [link](https://example.com) and `code`.\n\n- one\n- two\n",
      { clientID },
    ),
};

for (const [name, make] of Object.entries(notes))
  it(`answers as liveSaveFit does after every kind of change to ${name}`, () => {
    for (let seed = 1; seed <= 12; seed++) {
      const pick = random(seed);
      const note = make(7);
      const copy = copyOf(note);
      const editors = [editorOf(note, 8), editorOf(note, 9)];
      const work: LiveSaveFitWork = { wholeNoteReads: 0 };
      let changes: Reads[] = [];
      ask(copy, changes, policy, 100, work, `seed ${seed} at first`);
      for (let step = 0; step < 120; step++) {
        const editor = editors[pick(editors.length)]!;
        const change = someChange(editor, pick);
        if (!change) continue;
        for (const other of editors) if (other !== editor) Y.applyUpdate(other.page, change);
        Y.applyUpdate(copy, change);
        // A change from elsewhere reaches the copy between two answers once in a while.
        if (pick(12) === 0) {
          const outside = someChange(editors[0]!, pick);
          if (outside) {
            Y.applyUpdate(editors[1]!.page, outside);
            Y.applyUpdate(copy, outside);
          }
        }
        if (pick(15) === 0) changes = [];
        changes.push(pick(40) === 0 ? undefined : readsOf(change));
        const markdownBytes = [100, undefined, LIVE_MARKDOWN_MAX_BYTES / 2 + 1][
          pick(20) === 0 ? 1 + pick(2) : 0
        ];
        ask(copy, changes, policy, markdownBytes, work, `seed ${seed} step ${step}`);
      }
      for (const { page } of editors) page.destroy();
      copy.destroy();
      note.destroy();
    }
  }, 120_000);

function largeNote(format: keyof typeof notes, clientID: number) {
  const line = "The quick brown fox jumps over the lazy dog and keeps running along the river.";
  const markdown = `${line} **bold** _em_\n\n`.repeat(900);
  return format === "a one-sequence note"
    ? markdownToYDoc(markdown, { clientID })
    : formatOneNote(markdown, { clientID });
}

for (const format of Object.keys(notes) as (keyof typeof notes)[])
  it(`reads ${format} past 64 KiB whole once while letters are typed into it`, () => {
    const note = largeNote(format, 7);
    expect(Y.encodeStateAsUpdate(note).byteLength).toBeGreaterThan(64 * 1024);
    const copy = copyOf(note);
    const editor = editorOf(note, 8);
    const pick = random(3);
    const work: LiveSaveFitWork = { wholeNoteReads: 0 };
    const changes: Reads[] = [];
    expect(ask(copy, changes, policy, 80_000, work, "at first")).toBe("fits");
    for (let step = 0; step < 100; step++) {
      const texts = textsOf(editor.page);
      const text = texts[pick(texts.length)]!;
      const change = editor.change(() => text.insert(pick(text.length + 1), "x"))!;
      Y.applyUpdate(copy, change);
      changes.push(readsOf(change));
      expect(ask(copy, changes, policy, 80_000 + step, work, `step ${step}`)).toBe("fits");
    }
    expect(work.wholeNoteReads).toBe(1);
    const text = textsOf(editor.page)[0]!;
    // Past half the Markdown limit only the save's check can tell. Each such answer, and the first
    // one that fits again, reads the whole note.
    for (const [markdownBytes, fit] of [
      [LIVE_MARKDOWN_MAX_BYTES / 2 + 1, "near"],
      [undefined, "near"],
      [LIVE_MARKDOWN_MAX_BYTES / 2, "fits"],
    ] as const) {
      const change = editor.change(() => text.insert(1, "h"))!;
      Y.applyUpdate(copy, change);
      changes.push(readsOf(change));
      expect(ask(copy, changes, policy, markdownBytes, work, `Markdown ${markdownBytes}`)).toBe(
        fit,
      );
    }
    expect(work.wholeNoteReads).toBe(4);
    // A deletion, a mark and a surrogate pair are each read whole, and letters after them are not.
    for (const edit of [
      () => text.delete(3, 1),
      () => text.format(3, 2, { bold: true }),
      () => text.insert(3, "😀"),
    ]) {
      const before = work.wholeNoteReads;
      const change = editor.change(edit)!;
      Y.applyUpdate(copy, change);
      changes.push(readsOf(change));
      ask(copy, changes, policy, 80_000, work, "another kind of change");
      expect(work.wholeNoteReads).toBe(before + 1);
      const letters = editor.change(() => text.insert(1, "y"))!;
      Y.applyUpdate(copy, letters);
      changes.push(readsOf(letters));
      ask(copy, changes, policy, 80_000, work, "letters after it");
      expect(work.wholeNoteReads).toBe(before + 1);
    }
    editor.page.destroy();
    copy.destroy();
    note.destroy();
  }, 120_000);

it("reads the whole note again after two changes, a change it could not place, or another policy", () => {
  const note = largeNote("a one-sequence note", 7);
  const copy = copyOf(note);
  const editor = editorOf(note, 8);
  const text = editor.page.getText("sequence");
  const work: LiveSaveFitWork = { wholeNoteReads: 0 };
  const type = () => editor.change(() => text.insert(5, "x"))!;
  ask(copy, [], policy, 100, work, "at first");
  Y.applyUpdate(copy, type());
  Y.applyUpdate(copy, type());
  ask(copy, [], policy, 100, work, "two changes");
  expect(work.wholeNoteReads).toBe(2);
  // The second change builds on the first, which the copy does not have yet.
  const first = type();
  Y.applyUpdate(copy, type());
  expect(copy.store.pendingStructs).not.toBeNull();
  ask(copy, [], policy, 100, work, "a change it could not place");
  expect(work.wholeNoteReads).toBe(3);
  // Another editor's letters are placed while that change still waits.
  const other = editorOf(note, 9);
  const beside = other.change(() => other.page.getText("sequence").insert(2, "o"))!;
  Y.applyUpdate(copy, beside);
  expect(copy.store.pendingStructs).not.toBeNull();
  ask(copy, [], policy, 100, work, "letters beside a change that waits");
  expect(work.wholeNoteReads).toBe(4);
  Y.applyUpdate(editor.page, beside);
  other.page.destroy();
  Y.applyUpdate(copy, first);
  ask(copy, [], policy, 100, work, "the change it waited for");
  expect(work.wholeNoteReads).toBe(5);
  // The same once the note has been counted: a change that waits is in the stored note and in
  // no list, so the letters placed beside it are not counted from the lists.
  const earlier = type();
  Y.applyUpdate(copy, type());
  const again = editorOf(note, 10);
  Y.applyUpdate(
    copy,
    again.change(() => again.page.getText("sequence").insert(2, "o"))!,
  );
  again.page.destroy();
  expect(copy.store.pendingStructs).not.toBeNull();
  ask(copy, [], policy, 100, work, "letters beside a later change that waits");
  expect(work.wholeNoteReads).toBe(6);
  Y.applyUpdate(copy, earlier);
  ask(copy, [], policy, 100, work, "the later change it waited for");
  expect(work.wholeNoteReads).toBe(7);
  Y.applyUpdate(copy, type());
  ask(copy, [], { ...policy, maxIndexOperations: 99_000_000 }, 100, work, "another policy");
  expect(work.wholeNoteReads).toBe(8);
  // A note that collects what it deletes is never counted from one change.
  const collecting = new Y.Doc();
  Y.applyUpdate(collecting, Y.encodeStateAsUpdate(editor.page));
  const collected: LiveSaveFitWork = { wholeNoteReads: 0 };
  ask(collecting, [], policy, 100, collected, "a collecting note");
  Y.applyUpdate(collecting, type());
  ask(collecting, [], policy, 100, collected, "letters in a collecting note");
  expect(collected.wholeNoteReads).toBe(2);
  for (const doc of [collecting, editor.page, copy, note]) doc.destroy();
});

for (const [name, make] of Object.entries(notes))
  it(`writes the Markdown of ${name} stored in 64 KiB or less, which letters alone take past its limit`, () => {
    // Each new line typed 60 quotes deep is written with all 60 marks before it.
    const note = make(7);
    const quoted = editorOf(note, 8);
    const deep = name === "a one-sequence note" ? markdownToYDoc : formatOneNote;
    const nested = deep(`${"> ".repeat(60)}quoted\n`, { clientID: 7 });
    const copy = copyOf(nested);
    const editor = editorOf(nested, 8);
    const text = textsOf(editor.page)[0]!;
    const work: LiveSaveFitWork = { wholeNoteReads: 0 };
    const changes: Reads[] = [];
    expect(ask(copy, changes, policy, 100, work, "at first")).toBe("fits");
    const fits: Fit[] = [];
    for (const lines of [17_300, 100, 100, 100]) {
      const change = editor.change(() => text.insert(3, "\n".repeat(lines)))!;
      Y.applyUpdate(copy, change);
      changes.push(readsOf(change));
      fits.push(ask(copy, changes, policy, 100, work, `${lines} lines`));
    }
    expect(fits).toEqual(["fits", "fits", "near", "near"]);
    expect(Y.encodeStateAsUpdate(copy).byteLength).toBeLessThan(64 * 1024);
    // The lines that fitted were counted from the change, with the Markdown written each time.
    expect(work.wholeNoteReads).toBe(3);
    for (const doc of [copy, editor.page, nested, quoted.page, note]) doc.destroy();
  }, 120_000);

it("stops writing a note's Markdown once the letters typed surely take it past 64 KiB", () => {
  const line = "The quick brown fox jumps over the lazy dog and keeps running along the river.";
  const note = markdownToYDoc(`${line}\n\n`.repeat(300), { clientID: 7 });
  const seeded = editorOf(note, 8);
  const body = seeded.page.getText("sequence");
  const stored = () => Y.encodeStateAsUpdate(seeded.page).byteLength;
  // Just under the size: a dozen letters take it past.
  seeded.change(() => body.insert(1, "p".repeat(64 * 1024 - 200 - stored())));
  while (stored() <= 64 * 1024 - 12) seeded.change(() => body.insert(1, "p"));
  expect(stored()).toBeLessThanOrEqual(64 * 1024);
  const copy = copyOf(seeded.page);
  const editor = editorOf(seeded.page, 9);
  const text = editor.page.getText("sequence");
  const work: LiveSaveFitWork = { wholeNoteReads: 0 };
  const changes: Reads[] = [];
  // More saved Markdown than a note past the size may have: only a note at or under it fits.
  const saved = LIVE_MARKDOWN_MAX_BYTES / 2;
  const fits = [ask(copy, changes, policy, saved, work, "at first")];
  for (let step = 0; step < 40; step++) {
    const change = editor.change(() => text.insert(5 + 3 * step, "wxyz"))!;
    Y.applyUpdate(copy, change);
    changes.push(readsOf(change));
    fits.push(ask(copy, changes, policy, saved + (step < 30 ? 0 : 1), work, `letters ${step}`));
  }
  expect(Y.encodeStateAsUpdate(copy).byteLength).toBeGreaterThan(64 * 1024);
  // Past the size the saved Markdown decides, so one byte more of it is near.
  expect(fits.slice(0, 31).every((fit) => fit === "fits")).toBe(true);
  expect(fits.slice(31).every((fit) => fit === "near")).toBe(true);
  for (const doc of [copy, editor.page, seeded.page, note]) doc.destroy();
}, 120_000);

it("refuses letters that take a note past its capacity, as liveSaveFit does", () => {
  const note = formatOneNote("Body text to type into\n", { clientID: 7 });
  const seeded = editorOf(note, 8);
  // Each empty paragraph is one struct and one element, which weighs six more.
  const weigh = () => {
    const { structs, elements } = liveNoteWeight(seeded.page);
    return structs + LIVE_NOTE_ELEMENT_WEIGHT * elements;
  };
  const room = 12;
  const paragraphs = Math.floor(
    (LIVE_NOTE_CAPACITY - room - weigh()) / (1 + LIVE_NOTE_ELEMENT_WEIGHT),
  );
  seeded.change(() =>
    seeded.page.getXmlFragment("body").insert(
      1,
      Array.from({ length: paragraphs }, () => new Y.XmlElement("paragraph")),
    ),
  );
  expect(LIVE_NOTE_CAPACITY - weigh()).toBeGreaterThanOrEqual(room);
  expect(LIVE_NOTE_CAPACITY - weigh()).toBeLessThan(room + 1 + LIVE_NOTE_ELEMENT_WEIGHT);
  const copy = copyOf(seeded.page);
  const editor = editorOf(seeded.page, 9);
  const text = textsOf(editor.page)[0]!;
  const work: LiveSaveFitWork = { wholeNoteReads: 0 };
  const changes: Reads[] = [];
  const fits = [ask(copy, changes, policy, 100, work, "at first")];
  // Each letter typed inside the text is one struct and splits another.
  for (let step = 0; step < 12 && fits.at(-1) === "fits"; step++) {
    const change = editor.change(() => text.insert(1 + 2 * step, "x"))!;
    Y.applyUpdate(copy, change);
    changes.push(readsOf(change));
    fits.push(ask(copy, changes, policy, 100, work, `letter ${step}`));
  }
  expect(fits.at(-1)).toBe("full");
  expect(fits.length).toBeGreaterThan(3);
  // The letters that fitted were counted from the change.
  expect(work.wholeNoteReads).toBe(2);
  for (const doc of [copy, editor.page, seeded.page, note]) doc.destroy();
}, 120_000);

it("agrees with liveSaveFit as letters take a note past the projection's nodes", () => {
  // A first-format body costs the projection a node for each struct, and a property each value.
  const note = formatOneNote("Body text to type into\n", { clientID: 7 });
  const nodesOf = (doc: Y.Doc) => {
    const read = readLiveUpdateAsTheCutDoes(Y.encodeStateAsUpdate(doc), policy);
    if (read.kind !== "read") throw new Error("The note was not read.");
    return read.usage.valueNodeVisits + read.usage.structVisits;
  };
  const withNumbers = (count: number) => {
    const seeded = editorOf(note, 8);
    seeded.change(() =>
      seeded.page.getMap("frontmatter").set(
        "numbers",
        Array.from({ length: count }, () => 1),
      ),
    );
    return seeded.page;
  };
  const sample = withNumbers(10);
  const room = 9;
  const held = withNumbers(MAX_PROJECTION_NODES - room - (nodesOf(sample) - 10));
  sample.destroy();
  expect(MAX_PROJECTION_NODES - nodesOf(held)).toBe(room);
  const copy = copyOf(held);
  const editor = editorOf(held, 9);
  const text = textsOf(editor.page)[0]!;
  const work: LiveSaveFitWork = { wholeNoteReads: 0 };
  const changes: Reads[] = [];
  const fits = [ask(copy, changes, policy, 100, work, "at first")];
  // Each letter typed inside the text is one struct and splits another.
  for (let step = 0; step < 12 && fits.at(-1) === "fits"; step++) {
    const change = editor.change(() => text.insert(1 + 2 * step, "x"))!;
    Y.applyUpdate(copy, change);
    changes.push(readsOf(change));
    fits.push(ask(copy, changes, policy, 100, work, `letter ${step}`));
  }
  expect(fits).toEqual(["fits", "fits", "fits", "fits", "fits", "near"]);
  expect(work.wholeNoteReads).toBe(2);
  for (const doc of [copy, editor.page, held, note]) doc.destroy();
}, 120_000);

it("counts the searches among an editor's surrogate pairs that letters add", () => {
  // One editor's text holds many pairs. Each struct of that editor is searched for among them.
  const note = markdownToYDoc("Body\n", { clientID: 7 });
  const editor = editorOf(note, 8);
  const text = editor.page.getText("sequence");
  editor.change(() => text.insert(1, "😀".repeat(64)));
  const copy = copyOf(editor.page);
  const state = Y.encodeStateAsUpdate(copy);
  const read = readLiveUpdateAsTheCutDoes(state, policy);
  if (read.kind !== "read") throw new Error("The note was not read.");
  // Room for the searches a few more structs take, and for no more.
  const limits = { ...policy, maxIndexOperations: read.usage.indexOperations + 40 };
  const work: LiveSaveFitWork = { wholeNoteReads: 0 };
  const changes: Reads[] = [];
  const fits = [ask(copy, changes, limits, 100, work, "at first")];
  for (let step = 0; step < 12 && fits.at(-1) === "fits"; step++) {
    // Between two pairs of that editor's text, so its struct is split each time.
    const change = editor.change(() => text.insert(3 + 4 * step, "x"))!;
    Y.applyUpdate(copy, change);
    changes.push(readsOf(change, limits));
    fits.push(ask(copy, changes, limits, 100, work, `letter ${step}`));
  }
  expect(fits.at(-1)).toBe("near");
  expect(fits.length).toBeGreaterThan(2);
  for (const doc of [copy, editor.page, note]) doc.destroy();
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

/** The changes of one run of typing, the same for every policy it is replayed under. */
function typing(format: keyof typeof notes, seed: number, steps: number) {
  const pick = random(seed);
  const note = notes[format](7);
  const editors = [editorOf(note, 8), editorOf(note, 9), editorOf(note, 10)];
  const sent: Uint8Array[] = [];
  // A deletion and a surrogate pair first, so the note holds both before the letters.
  const opening = [
    (text: Y.Text) => text.insert(1, "😀"),
    (text: Y.Text) => text.delete(4, 2),
    (text: Y.Text) => text.format(2, 3, { bold: true }),
  ];
  for (let step = 0; step < steps; step++) {
    const editor = editors[pick(editors.length)]!;
    const texts = textsOf(editor.page);
    const longest = texts.reduce((a, b) => (b.length > a.length ? b : a));
    const text = step < opening.length ? longest : texts[pick(texts.length)]!;
    const change = editor.change(() =>
      step < opening.length
        ? opening[step]!(text)
        : text.insert(pick(text.length + 1), LETTERS[pick(LETTERS.length)]!),
    );
    if (!change) continue;
    for (const other of editors) if (other !== editor) Y.applyUpdate(other.page, change);
    sent.push(change);
  }
  for (const { page } of editors) page.destroy();
  return { note, sent };
}

/** Replays the typing under `limits`, asking both ways after each change. */
function replay(
  run: ReturnType<typeof typing>,
  limits: OrderedLiveUpdateCutPolicy,
  label: string,
): Fit[] {
  const copy = copyOf(run.note);
  const work: LiveSaveFitWork = { wholeNoteReads: 0 };
  const changes: Reads[] = [];
  const fits = [ask(copy, changes, limits, 100, work, `${label} at first`)];
  for (const [step, change] of run.sent.entries()) {
    Y.applyUpdate(copy, change);
    changes.push(readsOf(change, limits));
    fits.push(ask(copy, changes, limits, 100, work, `${label} step ${step}`));
  }
  copy.destroy();
  return fits;
}

for (const format of Object.keys(notes) as (keyof typeof notes)[])
  it(`agrees with liveSaveFit at every limit ${format} crosses while letters are typed`, () => {
    const run = typing(format, 11, 40);
    // The least limit under which the note still fits after `through` changes.
    const least = (counter: (typeof COUNTERS)[number], through: number) => {
      const copy = copyOf(run.note);
      for (const change of run.sent.slice(0, through)) Y.applyUpdate(copy, change);
      const fits = (limit: number) => {
        const limits = { ...policy, [counter]: limit };
        const changes = run.sent.slice(0, through).map((change) => readsOf(change, limits));
        return liveSaveFit(copy, changes, limits, 100) === "fits";
      };
      let low = 1,
        high = policy[counter];
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (fits(middle)) high = middle;
        else low = middle + 1;
      }
      copy.destroy();
      return low;
    };
    for (const counter of COUNTERS) {
      const crossed = new Set<Fit>();
      for (const through of [8, 20, 32]) {
        const limit = least(counter, through);
        for (const offset of [-1, 0, 1]) {
          const limits = { ...policy, [counter]: Math.max(1, limit + offset) };
          for (const fit of replay(run, limits, `${counter} ${limit}${offset}`)) crossed.add(fit);
        }
      }
      // Each counter's limit was fitted under and passed in some replay.
      expect([...crossed].sort(), counter).toContain("fits");
      expect(crossed.size, counter).toBeGreaterThan(1);
    }
    run.note.destroy();
  }, 240_000);

it("adds no more nodes to a one-sequence body than a change of letters is counted for", () => {
  const { marks } = getDohcProseMirrorSchema();
  // As `liveSaveFitAfterEachChange` counts one new item of letters: two runs and a paragraph.
  const counted =
    2 * (1 + Object.keys(marks).length + Object.keys(marks.link!.spec.attrs ?? {}).length) + 1;
  const MARKS = [
    { bold: {} },
    { italic: {} },
    { code: {} },
    { link: { href: "x" } },
    { link: { href: "x", spelling: null } },
    { link: { href: "y", title: "t", spelling: null } },
    { bold: null },
    { italic: null },
    { link: null },
    { code: null },
  ];
  // Yjs deletes marks nothing shows once a change arrives. The save's replay keeps them, so the
  // notes here keep them too: letters can then be typed between two marks with nothing between.
  const keepMarks = (doc: Y.Doc) =>
    doc.on("beforeObserverCalls", (transaction: Y.Transaction) =>
      Object.defineProperty(transaction, "_needFormattingCleanup", { get: () => false, set() {} }),
    );
  let most = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const pick = random(seed);
    const note = markdownToYDoc("First line of the note\n\n- an item\n\n```\ncode\n```\n", {
      clientID: 7,
    });
    const kept = copyOf(note);
    keepMarks(kept);
    const editors = [editorOf(note, 8), editorOf(note, 9), editorOf(note, 10)];
    const waiting = editors.map(() => [] as Uint8Array[]);
    for (const { page } of editors) keepMarks(page);
    for (let step = 0; step < 150; step++) {
      const who = pick(editors.length);
      const editor = editors[who]!;
      // An editor often acts before the others' changes reach it, as two people at once do.
      if (pick(2)) for (const change of waiting[who]!.splice(0)) Y.applyUpdate(editor.page, change);
      const text = editor.page.getText("sequence");
      const at = pick(text.length + 1);
      const length = Math.min(1 + pick(3), text.length - at);
      const kind = pick(5);
      const letters = kind < 2;
      const change = editor.change(() => {
        if (letters) text.insert(at, ["a", "bc", " "][pick(3)]!);
        else if (kind === 2 && length > 0) text.delete(at, length);
        else if (length > 0) text.format(at, length, MARKS[pick(MARKS.length)]!);
      });
      if (!change) continue;
      for (const [other, inbox] of waiting.entries()) if (other !== who) inbox.push(change);
      const before = bodySequenceEngineNodes(kept);
      const structs = Y.decodeUpdate(change).structs.length;
      Y.applyUpdate(kept, change);
      if (!letters || kept.store.pendingStructs !== null) continue;
      const added = bodySequenceEngineNodes(kept) - before;
      most = Math.max(most, added);
      expect(added, `seed ${seed} step ${step}`).toBeLessThanOrEqual(counted * structs);
    }
    for (const doc of [kept, note, ...editors.map((editor) => editor.page)]) doc.destroy();
  }
  // Letters between two marks start a run and end the one after it.
  expect(most).toBeGreaterThan(1);
}, 120_000);
