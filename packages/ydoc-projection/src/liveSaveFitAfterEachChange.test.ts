import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { bodySequenceEngineNodes } from "./bodySequenceIntake.js";
import { formatOneNote, markdownToYDoc } from "./import-export.js";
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
    pairs: [...read.insidePairs.values()].reduce((sum, points) => sum + points.length, 0),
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
    for (let seed = 1; seed <= 2; seed++) {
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
function typing(seed: number, steps: number) {
  const pick = random(seed);
  const note = notes["a one-sequence note"](7);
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

it("agrees with liveSaveFit at every limit a note crosses while letters are typed", () => {
  const run = typing(11, 40);
  // The least limit under which the note still fits after half of the changes.
  const through = 20;
  const least = (counter: (typeof COUNTERS)[number]) => {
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
    const limit = least(counter);
    for (const offset of [-1, 0]) {
      const limits = { ...policy, [counter]: Math.max(1, limit + offset) };
      for (const fit of replay(run, limits, `${counter} ${limit}${offset}`)) crossed.add(fit);
    }
    // Each counter's limit was fitted under and passed in some replay.
    expect([...crossed].sort(), counter).toContain("fits");
    expect(crossed.size, counter).toBeGreaterThan(1);
  }
  run.note.destroy();
}, 240_000);
