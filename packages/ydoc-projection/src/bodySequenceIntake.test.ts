import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { readBodySequence } from "./bodySequenceYjs.js";
import {
  anyAsWritten,
  changeMadeBy,
  element,
  markAsWritten,
  seededNote,
  skipOf,
  updateOf,
} from "./bodySequenceChecksTestSupport.js";
import {
  getDohcProseMirrorSchema,
  formatOneNote,
  markdownToYDoc,
  yDocToMarkdown,
} from "./import-export.js";
import {
  createLiveMarkdownHistoryValidator,
  createLiveMarkdownJournalValidator,
  createLiveMarkdownRegistrationValidator,
  liveEditFitsCopy,
} from "./liveDocumentValidation.js";
import { WORKER_LIVE_VALIDATION_POLICY } from "./liveValidationPolicy.js";
import { BODY_CONTAINERS_FIELD, BODY_SEQUENCE_FIELD } from "./bodySequenceStore.js";

const schema = getDohcProseMirrorSchema();
const PATH = "notes/shared.md";
const POLICY = WORKER_LIVE_VALIDATION_POLICY;
const register = createLiveMarkdownRegistrationValidator(POLICY);
const admit = createLiveMarkdownJournalValidator(POLICY);
const engineReaderAdmit = createLiveMarkdownJournalValidator(POLICY, true);
const activate = createLiveMarkdownHistoryValidator(POLICY);

const documentFor = (checkpoint: Uint8Array) => ({
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: createHash("sha256").update(checkpoint).digest("hex"),
});
const said = (result: { kind: string; reason?: string; source?: string }) =>
  result.kind === "refused"
    ? `refused: ${String(result.reason)} (${String(result.source)})`
    : result.kind;

/** The room as the relay runs it: what it has taken, and its check of each change against a copy. */
function room(baseline: Uint8Array) {
  const note = new Y.Doc({ gc: false });
  Y.applyUpdate(note, baseline);
  const taken: Uint8Array[] = [];
  const document = documentFor(baseline);
  const input = (candidate: Uint8Array) => ({
    document,
    currentPath: PATH,
    checkpoint: baseline,
    suffix: [...taken],
    candidate,
  });
  return {
    note,
    /** What the room's check says of the bytes as they were sent, with nothing trimmed first. */
    fitsAsSent(bytes: Uint8Array): boolean {
      const copy = new Y.Doc({ gc: false });
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(note));
      const fits = liveEditFitsCopy(copy, bytes);
      copy.destroy();
      return fits;
    },
    /** What the journal check says of the bytes as a capture would submit them. */
    journal: (bytes: Uint8Array) => said(admit(input(bytes))),
    /**
     * The bytes the room keeps of a change, or undefined when its check refuses the change. The
     * room first trims what the note already holds, which writes every value again.
     */
    offer(bytes: Uint8Array): Uint8Array | undefined {
      let kept: Uint8Array;
      try {
        kept = Y.diffUpdate(bytes, Y.encodeStateVector(note));
      } catch {
        return undefined;
      }
      const copy = new Y.Doc({ gc: false });
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(note));
      const fits = liveEditFitsCopy(copy, kept);
      copy.destroy();
      return fits ? kept : undefined;
    },
    /** What every later check says of a change the room's check took. */
    laterChecks(kept: Uint8Array) {
      const journal = said(admit(input(kept)));
      const engineReader = said(engineReaderAdmit(input(kept)));
      Y.applyUpdate(note, kept);
      taken.push(kept);
      const state = Y.encodeStateAsUpdate(note);
      const registration = said(
        register({ document: documentFor(state), currentPath: PATH, checkpoint: state }),
      );
      return { journal, engineReader, registration };
    },
    activation() {
      return said(
        activate(
          {
            document,
            currentPath: PATH,
            checkpoint: baseline,
            suffix: taken.slice(0, -1),
            candidate: taken.at(-1)!,
          },
          { from: 0, visit: () => {} },
        ),
      );
    },
  };
}

const ACCEPTED = { journal: "accepted", engineReader: "accepted", registration: "accepted" };

type Line = readonly [attrs: Record<string, unknown>, text?: string];

/** One document as a format-2 note and as a format-1 note, with the same metadata and no properties. */
function inBothFormats(lines: readonly Line[], meta: Record<string, unknown> = {}) {
  const second = new Y.Doc({ gc: false });
  const first = new Y.Doc({ gc: false });
  for (const [doc, version] of [
    [second, 2],
    [first, 1],
  ] as const) {
    doc.clientID = 1;
    doc.getMap("meta").set("schemaVersion", version);
    doc.getMap("frontmatter");
    for (const [key, value] of Object.entries(meta)) doc.getMap("meta").set(key, value);
  }
  const sequence = second.getText(BODY_SEQUENCE_FIELD);
  for (const [attrs, text] of lines) {
    sequence.insertEmbed(sequence.length, element("block", { path: [], ...attrs }), {});
    if (text) sequence.insert(sequence.length, text, {});
  }
  prosemirrorJSONToYXmlFragment(
    schema,
    readBodySequence(schema, second).toJSON(),
    first.getXmlFragment("body"),
  );
  const notes = { first: Y.encodeStateAsUpdate(first), second: Y.encodeStateAsUpdate(second) };
  first.destroy();
  second.destroy();
  return notes;
}

/** One change to a format-1 note with a property, as the room's check and the journal check see it. */
function offeredToAFormat1Note(change: (page: Y.Doc) => void) {
  const doc = formatOneNote("---\nstatus: draft\n---\n\nBody\n", { clientID: 1 });
  const note = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  const page = new Y.Doc({ gc: false });
  page.clientID = 77;
  Y.applyUpdate(page, note);
  let sent: Uint8Array | undefined;
  page.on("update", (update: Uint8Array) => {
    sent = update;
  });
  page.transact(() => change(page));
  page.destroy();
  const copy = new Y.Doc({ gc: false });
  Y.applyUpdate(copy, note);
  const taken = liveEditFitsCopy(copy, sent!);
  copy.destroy();
  return {
    room: taken,
    journal: () =>
      said(
        admit({
          document: documentFor(note),
          currentPath: PATH,
          checkpoint: note,
          suffix: [],
          candidate: sent!,
        }),
      ),
  };
}

const registered = (note: Uint8Array) =>
  said(register({ document: documentFor(note), currentPath: PATH, checkpoint: note }));
const REFUSED_AT_REGISTRATION = "refused: invalid-schema (registration-input)";
const REFUSED_AT_SAVE = "refused: invalid-schema (final)";

interface Case {
  readonly name: string;
  /** The change, built on the note as it stands. Undefined when it would change nothing there. */
  readonly change: (note: Uint8Array, client: number) => Uint8Array | undefined;
}

const firstOf = (sequence: Y.Text, name: string) => {
  for (let item = sequence._start; item !== null; item = item.right)
    if (
      !item.deleted &&
      item.content instanceof Y.ContentType &&
      item.content.type instanceof Y.XmlElement &&
      item.content.type.nodeName === name
    )
      return item.content.type;
  return undefined;
};

/** Ids in the note as stored, for changes that name an item no editor would name. */
function idsIn(note: Uint8Array) {
  const doc = new Y.Doc({ gc: false });
  Y.applyUpdate(doc, note);
  const sequence = doc.share.get(BODY_SEQUENCE_FIELD)!;
  let letters: Y.Item | undefined;
  let pair: Y.ID | undefined;
  for (let item = sequence._start; item !== null; item = item.right) {
    if (item.deleted) continue;
    if (item.content instanceof Y.ContentString) {
      letters ??= item;
      const at = item.content.str.search(/[\uD800-\uDBFF][\uDC00-\uDFFF]/);
      if (at >= 0) pair ??= Y.createID(item.id.client, item.id.clock + at + 1);
    }
  }
  const ids = {
    letters: letters?.id,
    insideAPair: pair,
    last: sequence._start ? lastOf(sequence._start).lastId : undefined,
  };
  doc.destroy();
  return ids;
}
const lastOf = (item: Y.Item): Y.Item => (item.right ? lastOf(item.right) : item);

const LONE_SURROGATE_BYTES = [0xed, 0xa0, 0xbd];
const LONE = new Map([["LONE", LONE_SURROGATE_BYTES]]);
const deep = (levels: number): unknown => (levels === 0 ? 1 : { in: deep(levels - 1) });
const made =
  (change: Parameters<typeof changeMadeBy>[2]): Case["change"] =>
  (note, client) =>
    changeMadeBy(note, client, change);

const REFUSED: readonly Case[] = [
  {
    name: "a paragraph under body",
    change: made(({ doc }) =>
      doc.getXmlFragment("body").insert(0, [new Y.XmlElement("paragraph")]),
    ),
  },
  {
    name: "an item under a root no note has",
    change: made(({ doc }) => doc.getMap("extra").set("k", 1)),
  },
  {
    name: "the format marker changed to 1",
    change: made(({ doc }) => doc.getMap("meta").set("schemaVersion", 1)),
  },
  {
    name: "a metadata key no note has",
    change: made(({ doc }) => doc.getMap("meta").set("htmlAtom", { a: 1 })),
  },
  {
    name: "metadata only the engine's reader writes",
    change: made(({ doc }) => doc.getMap("meta").set("dohcMarkdownSourceReader", 1)),
  },
  {
    name: "an embedded value in the sequence",
    change: made(({ sequence }) => sequence.insertEmbed(1, { foo: 1 })),
  },
  {
    name: "an element of an unknown name in the sequence",
    change: made(({ sequence }) => sequence.insertEmbed(1, element("script", {}))),
  },
  {
    name: "a mark the schema lacks",
    change: made(({ sequence }) => sequence.format(1, 3, { colour: "red" })),
  },
  {
    name: "an attribute a boundary cannot have",
    change: made(({ sequence }) => firstOf(sequence, "block")!.setAttribute("colour", "red")),
  },
  {
    name: "a text under a boundary",
    change: made(({ sequence }) => firstOf(sequence, "block")!.insert(0, [new Y.XmlText("x")])),
  },
  {
    name: "a record key that is no id",
    change: made(({ records }) => records.set("has space", "blockquote")),
  },
  {
    name: "a property 200 levels deep",
    change: made(({ doc }) => doc.getMap("frontmatter").set("deep", deep(200))),
  },
  {
    name: "an item whose parent is a letter",
    change: (note, client) =>
      updateOf([
        { client, clock: 0, parent: idsIn(note).letters, content: new Y.ContentString("x") },
      ]),
  },
  {
    name: "a delete that starts between the two units of an emoji",
    change: (note) => {
      const inside = idsIn(note).insideAPair;
      return inside && updateOf([], [[inside.client, inside.clock, 1]]);
    },
  },
  {
    name: "a change that names a struct the note lacks",
    change: (_note, client) => updateOf([], [[client, 5, 1]]),
  },
  { name: "bytes that are no update", change: () => new Uint8Array([1, 2, 3, 4, 5]) },
  {
    name: "a lone surrogate in a letter run",
    change: (note, client) =>
      updateOf(
        [{ client, clock: 0, origin: idsIn(note).last, content: new Y.ContentString("LONE") }],
        [],
        LONE,
      ),
  },
  {
    name: "clocks skipped for an editor the note has not heard from",
    change: (_note, client) => skipOf(client, 0, 3),
  },
  {
    name: "a letter typed between the two units of an emoji the note has",
    change: (note, client) => {
      const low = idsIn(note).insideAPair;
      return (
        low &&
        updateOf([
          {
            client,
            clock: 0,
            origin: Y.createID(low.client, low.clock - 1),
            rightOrigin: low,
            content: new Y.ContentString("x"),
          },
        ])
      );
    },
  },
];

const table = (page: { sequence: Y.Text; records: Y.Map<unknown> }, client: number) => {
  const id = (name: string) => `t${String(client)}${name}`;
  for (const [name, type] of [
    ["T", "table"],
    ["R1", "tableRow"],
    ["R2", "tableRow"],
    ["A", "tableHeader"],
    ["B", "tableCell"],
    ["C", "tableCell"],
  ] as const)
    page.records.set(id(name), type);
  for (const [path, text] of [
    [["T", "R1", "A"], "head"],
    [["T", "R1", "B"], "two"],
    [["T", "R2", "C"], "lone"],
    [["R2", "C"], "row with no table"],
  ] as const) {
    page.sequence.insertEmbed(
      page.sequence.length,
      element("block", { type: "paragraph", path: path.map(id) }),
      {},
    );
    page.sequence.insert(page.sequence.length, text, {});
  }
};

const TAKEN: readonly Case[] = [
  {
    name: "CRLF line ends in a code block, a raw block, a math block and a raw inline item",
    change: made(({ sequence }) => {
      const line = (attrs: Record<string, unknown>) =>
        sequence.insertEmbed(sequence.length, element("block", { path: [], ...attrs }), {});
      line({ type: "codeBlock", language: null });
      sequence.insert(sequence.length, "a\r\nb");
      line({ type: "rawBlock", source: "<p>\r\n</p>" });
      line({ type: "mathBlock", tex: "x\r\ny" });
      line({ type: "paragraph" });
      sequence.insertEmbed(sequence.length, element("rawInline", { source: "<b>\r\n</b>" }), {});
    }),
  },
  {
    name: "a boundary whose attributes hold the wrong kinds of value",
    change: made(({ sequence }) =>
      sequence.insertEmbed(
        2,
        element("block", { type: 5, path: "x", level: "x", language: 7, tex: [], source: {} }),
        {},
      ),
    ),
  },
  {
    name: "a path of ids no record names, twice the same, and not all strings",
    change: made(({ sequence }) =>
      firstOf(sequence, "block")!.setAttribute("path", [
        "nobody",
        "L",
        "L",
        5,
        null,
        ...Array.from({ length: 200 }, (_, index) => `i${String(index)}`),
      ] as unknown as string),
    ),
  },
  {
    name: "everything deleted",
    change: made(({ sequence }) => sequence.delete(0, sequence.length)),
  },
  {
    name: "a table with uneven rows, and a row with no table",
    change: (note, client) => changeMadeBy(note, client, (page) => table(page, client)),
  },
  {
    name: "an emoji typed, and another deleted whole",
    change: made(({ sequence }) => {
      sequence.insert(sequence.length, "😀🎉");
      sequence.delete(sequence.length - 2, 2);
    }),
  },
  {
    name: "20,000 letters typed at once",
    change: made(({ sequence }) => sequence.insert(sequence.length, "many ".repeat(4_000))),
  },
  {
    name: "a list and a nested map as properties",
    change: made(({ doc }) => {
      doc.getMap("frontmatter").set("tags", Y.Array.from(["a", "b"]));
      doc.getMap("frontmatter").set("count", 3);
    }),
  },
];

describe("single changes no editor would send", () => {
  it.each(REFUSED)(
    "intake and the journal check refuse $name as sent, and no later check refuses what the room keeps of it",
    ({ change }) => {
      const baseline = seededNote();
      const held = room(baseline);
      const bytes = change(baseline, 77);
      expect(bytes, "the change exists").toBeDefined();
      expect(held.fitsAsSent(bytes!), "the room's check").toBe(false);
      expect(held.journal(bytes!)).not.toBe("accepted");
      const kept = held.offer(bytes!);
      if (kept) expect(held.laterChecks(kept)).toEqual(ACCEPTED);
    },
  );

  it.each(TAKEN)("intake takes $name, and no later check refuses it", ({ change }) => {
    const baseline = seededNote();
    const held = room(baseline);
    const bytes = change(baseline, 77);
    expect(bytes, "the change exists").toBeDefined();
    const kept = held.offer(bytes!);
    expect(kept, "the room's check").toBeDefined();
    expect(held.laterChecks(kept!)).toEqual(ACCEPTED);
    expect(held.activation()).toBe("accepted");
    expect(() => yDocToMarkdown(held.note)).not.toThrow();
  });
});

describe("what a format-2 note's body holds never decides a save", () => {
  it("a note marked as using CRLF line ends may be emptied, as a format-1 note may", () => {
    const { first, second } = inBothFormats([], { dohcMarkdownCrlf: true });
    expect(registered(second)).toBe("accepted");
    expect(registered(first)).toBe("accepted");

    const note = inBothFormats([[{ type: "paragraph" }, "one"]], { dohcMarkdownCrlf: true }).second;
    const held = room(note);
    const kept = held.offer(
      changeMadeBy(note, 77, ({ sequence }) => sequence.delete(0, sequence.length))!,
    );
    expect(kept, "the room's check").toBeDefined();
    expect(held.laterChecks(kept!)).toEqual(ACCEPTED);
  });
});

describe("what a later check still refuses of a note whose every change intake took: capacity, and the rules for properties and metadata", () => {
  it("the file's text kept in the note with no hashes beside it, as for a format-1 note", () => {
    const alone = (doc: Y.Doc) => doc.getMap("meta").set("dohcMarkdownSource", "Body\n");
    const note = seededNote();
    const held = room(note);
    const kept = held.offer(changeMadeBy(note, 77, ({ doc }) => alone(doc))!);
    expect(kept, "the room's check").toBeDefined();
    expect(held.journal(kept!)).toBe(REFUSED_AT_SAVE);
    const first = offeredToAFormat1Note(alone);
    expect(first.room).toBe(true);
    expect(first.journal()).toBe(REFUSED_AT_SAVE);
  });
});

describe("what the room keeps of a value no encoder writes", () => {
  const record =
    (bytes: readonly number[]): Case["change"] =>
    (_note, client) =>
      updateOf([
        { client, clock: 0, parent: "containers", key: "X", content: anyAsWritten(bytes) },
      ]);
  const mark =
    (json: string): Case["change"] =>
    (note, client) =>
      updateOf([
        { client, clock: 0, origin: idsIn(note).letters, content: markAsWritten("link", json) },
      ]);
  const text = (value: string) => [
    value.length,
    ...Array.from(value, (unit) => unit.charCodeAt(0)),
  ];
  const stored = (kept: Uint8Array) => {
    const item = Y.decodeUpdate(kept).structs.find(
      (struct): struct is Y.Item => struct instanceof Y.Item,
    )!;
    return item.content instanceof Y.ContentFormat
      ? (item.content.value as unknown)
      : (item.content.getContent()[0] as unknown);
  };

  it.each([
    ["a record with a key named __proto__", record([118, 1, ...text("__proto__"), 118, 0]), {}],
  ] as const)(
    "%s: both checks refuse it as sent, and the room's trim rewrites it to a value it then takes",
    (_name, change, rewritten) => {
      const note = seededNote();
      const held = room(note);
      const bytes = change(note, 77)!;
      expect(held.fitsAsSent(bytes)).toBe(false);
      expect(held.journal(bytes)).not.toBe("accepted");
      const kept = held.offer(bytes);
      expect(kept, "the room's check, after its trim").toBeDefined();
      expect(stored(kept!)).toEqual(rewritten);
      expect(Object.keys(stored(kept!) as object)).toEqual(Object.keys(rewritten));
      expect(held.laterChecks(kept!)).toEqual(ACCEPTED);
    },
  );

  it("a mark's value with a key named __proto__ comes through the trim as sent, and the room refuses it", () => {
    const note = seededNote();
    const held = room(note);
    const bytes = mark('{"href":"x","__proto__":{"a":1}}')(note, 77)!;
    expect(held.fitsAsSent(bytes)).toBe(false);
    expect(held.journal(bytes)).not.toBe("accepted");
    expect(held.offer(bytes)).toBeUndefined();
  });
});

describe("a whole history, checked at activation", () => {
  const history = (checkpoint: Uint8Array, rows: readonly Uint8Array[]) =>
    said(
      activate(
        {
          document: documentFor(checkpoint),
          currentPath: PATH,
          checkpoint,
          suffix: rows.slice(0, -1),
          candidate: rows.at(-1)!,
        },
        { from: 0, visit: () => {} },
      ),
    );
  const rowsOf = (checkpoint: Uint8Array, ...changes: ((doc: Y.Doc) => void)[]) => {
    const page = new Y.Doc({ gc: false });
    page.clientID = 77;
    Y.applyUpdate(page, checkpoint);
    const rows: Uint8Array[] = [];
    page.on("update", (update: Uint8Array) => rows.push(update));
    for (const change of changes) page.transact(() => change(page));
    page.destroy();
    return rows;
  };
  const property = (doc: Y.Doc) => doc.getMap("frontmatter").set("status", "later");

  it("is refused when an entry before the last makes a format-1 note a format-2 note", () => {
    const doc = markdownToYDoc("---\nstatus: draft\n---\n\nBody\n", { clientID: 1 });
    const note = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    expect(history(note, rowsOf(note, property))).toBe("accepted");
    expect(
      history(
        note,
        rowsOf(note, (page) => page.getMap("meta").set("schemaVersion", 2), property),
      ),
    ).toBe("refused: invalid-schema (admitted-cut)");
  });

  it("is refused when an entry before the last breaks an intake rule of a format-2 note", () => {
    const note = seededNote();
    expect(history(note, rowsOf(note, property))).toBe("accepted");
    for (const broken of [
      (page: Y.Doc) => page.getText(BODY_SEQUENCE_FIELD).insertEmbed(1, { foo: 1 }),
      (page: Y.Doc) => page.getMap("meta").set("schemaVersion", 1),
      (page: Y.Doc) => page.getMap(BODY_CONTAINERS_FIELD).set("M", new Y.Map()),
    ])
      expect(history(note, rowsOf(note, broken, property))).toBe(
        "refused: invalid-schema (admitted-cut)",
      );
  });
});

describe("the items a format-2 note is registered with", () => {
  const withWritten = (write: (doc: Y.Doc) => unknown) => {
    const doc = new Y.Doc({ gc: false });
    Y.applyUpdate(doc, seededNote());
    doc.clientID = 5;
    doc.transact(() => write(doc));
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return state;
  };
  const sequenceOf = (doc: Y.Doc) => doc.getText(BODY_SEQUENCE_FIELD);

  const HELD: readonly (readonly [name: string, write: (doc: Y.Doc) => unknown])[] = [
    [
      "an element of an unknown name in the sequence",
      (doc: Y.Doc) => sequenceOf(doc).insertEmbed(1, new Y.XmlElement("script")),
    ],
    [
      "a paragraph under body",
      (doc: Y.Doc) => doc.getXmlFragment("body").insert(0, [new Y.XmlElement("paragraph")]),
    ],
    ["a metadata key no note has", (doc: Y.Doc) => doc.getMap("meta").set("owner", "me")],
  ];

  it.each(HELD)("registration refuses a note that holds %s", (_name, write) => {
    expect(registered(withWritten(() => {}))).toBe("accepted");
    expect(registered(withWritten(write))).toBe(REFUSED_AT_REGISTRATION);
  });
});

describe("a format-1 note", () => {
  it("a format-1 note is checked as before, and no change can make it a format-2 note", () => {
    const doc = new Y.Doc({ gc: false });
    doc.clientID = 1;
    doc.getMap("meta").set("schemaVersion", 1);
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText("one")]);
    doc.getXmlFragment("body").insert(0, [paragraph]);
    const baseline = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    const offered = (change: (page: Y.Doc) => void) => {
      const page = new Y.Doc({ gc: false });
      page.clientID = 77;
      Y.applyUpdate(page, baseline);
      let sent: Uint8Array | undefined;
      page.on("update", (bytes: Uint8Array) => {
        sent = bytes;
      });
      page.transact(() => change(page));
      const copy = new Y.Doc({ gc: false });
      Y.applyUpdate(copy, baseline);
      const verdict = {
        room: liveEditFitsCopy(copy, sent!),
        journal: said(
          admit({
            document: documentFor(baseline),
            currentPath: PATH,
            checkpoint: baseline,
            suffix: [],
            candidate: sent!,
          }),
        ),
      };
      copy.destroy();
      page.destroy();
      return verdict;
    };
    expect(
      offered((page) => {
        const text = (page.getXmlFragment("body").get(0) as Y.XmlElement).get(0) as Y.XmlText;
        text.insert(3, " two");
      }),
    ).toEqual({ room: true, journal: "accepted" });
    expect(offered((page) => page.getMap("meta").set("schemaVersion", 2))).toEqual({
      room: false,
      journal: "refused: invalid-schema (candidate)",
    });
    expect(offered((page) => page.getText(BODY_SEQUENCE_FIELD).insert(0, "x"))).toEqual({
      room: false,
      journal: "refused: invalid-schema (final)",
    });
  });
});

describe("which root a note that says its body is one sequence is read from", () => {
  const stray = (doc: Y.Doc) => {
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText("stray")]);
    doc.getXmlFragment("body").insert(0, [paragraph]);
  };

  it("its text under body and no item in its sequence, as a first-format note a change marked: the file holds that text, not a blank body", () => {
    const doc = markdownToYDoc("---\nstatus: draft\n---\n\nKept line\n");
    doc.getMap("meta").set("schemaVersion", 2);
    expect(yDocToMarkdown(doc)).toBe("---\nstatus: draft\n---\n\nKept line\n");
    doc.destroy();
  });

  it("its lines in its sequence and a paragraph a writer that does not know the format put under body: the file holds its lines", () => {
    const doc = new Y.Doc({ gc: false });
    Y.applyUpdate(doc, seededNote());
    const lines = yDocToMarkdown(doc);
    expect(lines.split("\n").filter((line) => line !== "").length).toBeGreaterThan(5);
    stray(doc);
    expect(yDocToMarkdown(doc)).toBe(lines);
    doc.destroy();
  });
});

describe("a note a conflict resolve began, which holds its lineage tag", () => {
  const TAG = "e".repeat(64);
  const note = inBothFormats([[{ type: "paragraph" }, "text"]], { dohcLineageEpoch: TAG }).second;

  it("registers it and saves typing into it", () => {
    expect(registered(note)).toBe("accepted");
    const held = room(note);
    const kept = held.offer(
      changeMadeBy(note, 77, ({ sequence }) => sequence.insert(sequence.length, "!", {}))!,
    );
    expect(kept, "the room's check").toBeDefined();
    expect(held.journal(kept!)).toBe("accepted");
  });

  it("refuses an edit that writes or removes the tag", () => {
    const held = room(note);
    for (const change of [
      (doc: Y.Doc) => doc.getMap("meta").set("dohcLineageEpoch", "d".repeat(64)),
      (doc: Y.Doc) => doc.getMap("meta").set("dohcLineageEpoch", TAG),
      (doc: Y.Doc) => doc.getMap("meta").delete("dohcLineageEpoch"),
    ]) {
      const sent = changeMadeBy(note, 77, ({ doc }) => change(doc))!;
      expect(held.fitsAsSent(sent), "the room's check").toBe(false);
      expect(held.journal(sent)).toMatch(/^refused/);
    }
  });
});
