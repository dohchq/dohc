import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { bodySequenceNames } from "./bodySequenceIntake.js";
import { readBodySequence } from "./bodySequenceYjs.js";
import {
  anyAsWritten,
  changeMadeBy,
  contentAsWritten,
  element,
  markAsWritten,
  seededNote,
  skipOf,
  updateOf,
} from "./bodySequenceChecksTestSupport.js";
import {
  getDohcProseMirrorSchema,
  getDohcYDocFrontmatter,
  formatOneNote,
  markdownToYDoc,
  yDocToMarkdown,
} from "./import-export.js";
import {
  createLiveMarkdownHistoryValidator,
  createLiveMarkdownJournalValidator,
  createLiveMarkdownRegistrationValidator,
  liveEditFitsCopy,
  liveEditRefusal,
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
const seedsAsked = process.env.BODY_SEQUENCE_CHECK_SEEDS;
const SEEDS = seedsAsked === undefined ? 3 : Number(seedsAsked);
if (!Number.isSafeInteger(SEEDS) || SEEDS < 1)
  throw new Error(
    `BODY_SEQUENCE_CHECK_SEEDS must be a whole number of seeds, 1 or more. It is ${JSON.stringify(seedsAsked)}.`,
  );

const honest = { histories: 0, changes: 0 };
afterAll(() => {
  console.log(`people's changes: ${JSON.stringify(honest)}`);
});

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
    taken,
    vector: () => Y.encodeStateVector(note),
    missingFor: (vector: Uint8Array) => Y.encodeStateAsUpdate(note, vector),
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

describe("the names intake goes by", () => {
  it("are the format's: marks, a boundary's attributes, each inline item's, and a record's", () => {
    const names = bodySequenceNames();
    expect([...names.marks].sort()).toEqual(
      [
        "bold",
        "code",
        "highlight",
        "italic",
        "link",
        "literalPunctuation",
        "strike",
        "underline",
      ].sort(),
    );
    expect([...names.boundaryAttributes].sort()).toEqual(
      ["language", "level", "path", "source", "tex", "type"].sort(),
    );
    expect([...names.itemAttributes.keys()].sort()).toEqual(
      [
        "escapedPunctuation",
        "hardBreak",
        "image",
        "inlineAtom",
        "mathInline",
        "rawInline",
        "wikilink",
      ].sort(),
    );
    expect([...names.recordAttributes].sort()).toEqual(
      [
        "align",
        "calloutType",
        "checked",
        "colspan",
        "colwidth",
        "fold",
        "height",
        "loose",
        "rowspan",
        "start",
        "title",
        "type",
      ].sort(),
    );
  });
});

describe("a format-2 note that people edit as section 4 says, on a relay that admits such notes", () => {
  it("is registered, and reads as the document it was seeded with", () => {
    const baseline = seededNote();
    const result = register({
      document: documentFor(baseline),
      currentPath: PATH,
      checkpoint: baseline,
    });
    expect(said(result)).toBe("accepted");
    if (result.kind !== "accepted") return;
    expect(result.evidence.projectedMarkdown).toBe(
      [
        "---",
        "status: draft",
        "---",
        "",
        "# Trip plan",
        "",
        "Pack the **bags** tonight 😀",
        "",
        "- [ ] tickets",
        "- [x] passports",
        "",
        "> [!note] Note",
        "> Gate closes at $t_0$",
        "",
        "```ts",
        "const x = 1;",
        "```",
        "",
        "The end",
        "",
      ].join("\n"),
    );
  });

  it("is read, and written as Markdown, without its sequence or its records being declared", () => {
    const note = new Y.Doc({ gc: false });
    Y.applyUpdate(note, seededNote());
    readBodySequence(schema, note);
    yDocToMarkdown(note);
    for (const root of [BODY_SEQUENCE_FIELD, BODY_CONTAINERS_FIELD])
      expect(note.share.get(root)!.constructor, root).toBe(Y.AbstractType);
    note.destroy();
  });
});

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
  let boundary: Y.Item | undefined;
  for (let item = sequence._start; item !== null; item = item.right) {
    if (item.deleted) continue;
    if (item.content instanceof Y.ContentString) {
      letters ??= item;
      const at = item.content.str.search(/[\uD800-\uDBFF][\uDC00-\uDFFF]/);
      if (at >= 0) pair ??= Y.createID(item.id.client, item.id.clock + at + 1);
    } else if (item.content instanceof Y.ContentType) boundary ??= item;
  }
  const record = doc.share.get(BODY_CONTAINERS_FIELD)?._map.values().next().value;
  const attribute = (boundary?.content as Y.ContentType | undefined)?.type._map
    .values()
    .next().value;
  const ids = {
    letters: letters?.id,
    insideAPair: pair,
    boundary: boundary?.id,
    record: record?.id,
    attribute: attribute?.id,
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
/** A case's change on a note that other cases have changed, where it may have nothing to change. */

const REFUSED: readonly Case[] = [
  {
    name: "a paragraph under body",
    change: made(({ doc }) =>
      doc.getXmlFragment("body").insert(0, [new Y.XmlElement("paragraph")]),
    ),
  },
  {
    name: "a paragraph under body, deleted by the same change",
    change: made(({ doc }) => {
      doc.getXmlFragment("body").insert(0, [new Y.XmlElement("paragraph")]);
      doc.getXmlFragment("body").delete(0, 1);
    }),
  },
  {
    name: "an item under a root no note has",
    change: made(({ doc }) => doc.getMap("extra").set("k", 1)),
  },
  {
    name: "the format marker written again with the same value",
    change: made(({ doc }) => doc.getMap("meta").set("schemaVersion", 2)),
  },
  {
    name: "the format marker changed to 1",
    change: made(({ doc }) => doc.getMap("meta").set("schemaVersion", 1)),
  },
  {
    name: "the format marker deleted",
    change: made(({ doc }) => doc.getMap("meta").delete("schemaVersion")),
  },
  {
    name: "the format marker written and deleted by the same change",
    change: made(({ doc }) => {
      doc.getMap("meta").set("schemaVersion", 2);
      doc.getMap("meta").delete("schemaVersion");
    }),
  },
  {
    name: "a format marker placed before the one the note has",
    change: (_note, client) =>
      updateOf([
        { client, clock: 0, parent: "meta", key: "schemaVersion", content: new Y.ContentAny([1]) },
      ]),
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
    name: "a metadata value its key cannot hold",
    change: made(({ doc }) => doc.getMap("meta").set("dohcMarkdownCrlf", false)),
  },
  {
    name: "an embedded value in the sequence",
    change: made(({ sequence }) => sequence.insertEmbed(1, { foo: 1 })),
  },
  {
    name: "an embedded value in the sequence, deleted by the same change",
    change: made(({ sequence }) => {
      sequence.insertEmbed(1, { foo: 1 });
      sequence.delete(1, 1);
    }),
  },
  {
    name: "a text nested in the sequence",
    change: made(({ sequence }) => sequence.insertEmbed(1, new Y.XmlText("x"))),
  },
  {
    name: "a map nested in the sequence",
    change: made(({ sequence }) => sequence.insertEmbed(1, new Y.Map())),
  },
  {
    name: "an element named after a block in the sequence",
    change: made(({ sequence }) => sequence.insertEmbed(1, element("paragraph", {}))),
  },
  {
    name: "an element of an unknown name in the sequence",
    change: made(({ sequence }) => sequence.insertEmbed(1, element("script", {}))),
  },
  {
    name: "a keyed item under the sequence",
    change: made(({ sequence }) => sequence.setAttribute("k", 1)),
  },
  {
    name: "a mark the schema lacks",
    change: made(({ sequence }) => sequence.format(1, 3, { colour: "red" })),
  },
  {
    name: "a mark name with a hash",
    change: made(({ sequence }) => sequence.format(1, 3, { "bold--abcdefgh": {} })),
  },
  {
    name: "a mark whose value has a key named __proto__",
    change: made(({ sequence }) =>
      sequence.format(1, 3, { link: JSON.parse('{"href":"x","__proto__":{"a":1}}') as object }),
    ),
  },
  {
    name: "a mark whose value holds a lone surrogate",
    change: made(({ sequence }) => sequence.format(1, 3, { link: { href: "\ud83d" } })),
  },
  {
    name: "a mark whose value holds a key twice",
    change: (note, client) =>
      updateOf([
        {
          client,
          clock: 0,
          origin: idsIn(note).letters,
          content: markAsWritten("link", '{"href":"a","href":"b"}'),
        },
      ]),
  },
  {
    name: "a mark whose value holds a negative zero",
    change: (note, client) =>
      updateOf([
        {
          client,
          clock: 0,
          origin: idsIn(note).letters,
          content: markAsWritten("bold", '{"a":-0}'),
        },
      ]),
  },
  {
    name: "a mark whose value holds a number too large to keep",
    change: (note, client) =>
      updateOf([
        {
          client,
          clock: 0,
          origin: idsIn(note).letters,
          content: markAsWritten("bold", '{"a":1e400}'),
        },
      ]),
  },
  {
    name: "an attribute a boundary cannot have",
    change: made(({ sequence }) => firstOf(sequence, "block")!.setAttribute("colour", "red")),
  },
  {
    name: "an attribute an inline item cannot have",
    change: made(({ sequence }) =>
      firstOf(sequence, "mathInline")?.setAttribute("level", 2 as unknown as string),
    ),
  },
  {
    name: "a text under a boundary",
    change: made(({ sequence }) => firstOf(sequence, "block")!.insert(0, [new Y.XmlText("x")])),
  },
  {
    name: "an element under a boundary",
    change: made(({ sequence }) =>
      firstOf(sequence, "block")!.insert(0, [new Y.XmlElement("paragraph")]),
    ),
  },
  {
    name: "a nested map as a boundary's attribute",
    change: made(({ sequence }) =>
      firstOf(sequence, "block")!.setAttribute("path", new Y.Map() as unknown as string),
    ),
  },
  {
    name: "a record key that is no id",
    change: made(({ records }) => records.set("has space", "blockquote")),
  },
  {
    name: "a record of an attribute no container has",
    change: made(({ records }) => records.set("L.colour", 1)),
  },
  {
    name: "a nested list as a record",
    change: made(({ records }) => records.set("X", new Y.Array())),
  },
  {
    name: "an item under containers with no key",
    change: (_note, client) =>
      updateOf([{ client, clock: 0, parent: "containers", content: new Y.ContentAny(["x"]) }]),
  },
  {
    name: "a record that is undefined",
    change: made(({ records }) => records.set("X", undefined)),
  },
  {
    name: "a record that is bytes",
    change: made(({ records }) => records.set("X", new Uint8Array([1, 2]))),
  },
  {
    name: "a record that is not a number",
    change: made(({ records }) => records.set("X.start", NaN)),
  },
  {
    name: "a record that is infinite",
    change: made(({ records }) => records.set("X.start", Infinity)),
  },
  {
    name: "a record with a key named __proto__",
    change: made(({ records }) => records.set("X", JSON.parse('{"__proto__":{"a":1}}') as object)),
  },
  {
    name: "a record with a key twice",
    change: (_note, client) =>
      updateOf([
        {
          client,
          clock: 0,
          parent: "containers",
          key: "X",
          content: anyAsWritten([118, 2, 1, 0x61, 126, 1, 0x61, 126]),
        },
      ]),
  },
  {
    name: "a property 200 levels deep",
    change: made(({ doc }) => doc.getMap("frontmatter").set("deep", deep(200))),
  },
  {
    name: "a record placed to the left of one the note has",
    change: (note, client) =>
      updateOf([
        { client, clock: 0, rightOrigin: idsIn(note).record, content: new Y.ContentAny(["x"]) },
      ]),
  },
  {
    name: "two values under one key that both show",
    change: (_note, client) =>
      updateOf([
        { client, clock: 0, parent: "containers", key: "Z", content: new Y.ContentAny(["a", "b"]) },
      ]),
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
    name: "a delete that ends between the two units of an emoji",
    change: (note) => {
      const inside = idsIn(note).insideAPair;
      return inside && updateOf([], [[inside.client, inside.clock - 1, 1]]);
    },
  },
  {
    name: "two deletes that meet between the two units of an emoji and together cover it",
    change: (note) => {
      const inside = idsIn(note).insideAPair;
      return (
        inside &&
        updateOf(
          [],
          [
            [inside.client, inside.clock - 1, 1],
            [inside.client, inside.clock, 1],
          ],
        )
      );
    },
  },
  {
    name: "an emoji and a delete of half of it in one change",
    change: (note, client) =>
      updateOf(
        [{ client, clock: 0, origin: idsIn(note).last, content: new Y.ContentString("😀") }],
        [[client, 1, 1]],
      ),
  },
  {
    name: "content in the old JSON form",
    change: (_note, client) =>
      updateOf([
        { client, clock: 0, parent: "frontmatter", key: "old", content: new Y.ContentJSON([1]) },
      ]),
  },
  {
    name: "bytes embedded in the sequence",
    change: (note, client) =>
      updateOf([
        {
          client,
          clock: 0,
          origin: idsIn(note).last,
          content: new Y.ContentBinary(new Uint8Array([1])),
        },
      ]),
  },
  {
    name: "an item of no length",
    change: (note, client) =>
      updateOf([
        {
          client,
          clock: 0,
          origin: idsIn(note).last,
          content: contentAsWritten(4, true, (encoder) => encoder.writeString("")),
        },
      ]),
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
    name: "a lone surrogate in a key",
    change: (_note, client) =>
      updateOf(
        [
          {
            client,
            clock: 0,
            parent: "frontmatter",
            key: "LONE",
            content: new Y.ContentAny(["x"]),
          },
        ],
        [],
        LONE,
      ),
  },
  {
    name: "a lone surrogate in a key of a value",
    change: (_note, client) =>
      updateOf([
        {
          client,
          clock: 0,
          parent: "frontmatter",
          key: "k",
          content: anyAsWritten([118, 1, 3, ...LONE_SURROGATE_BYTES, 126]),
        },
      ]),
  },
  {
    name: "a lone surrogate in a key of a mark's value",
    change: (note, client) =>
      updateOf([
        {
          client,
          clock: 0,
          origin: idsIn(note).letters,
          content: markAsWritten("link", '{"\\ud83d":1}'),
        },
      ]),
  },
  {
    name: "an item under frontmatter with no key",
    change: (_note, client) =>
      updateOf([{ client, clock: 0, parent: "frontmatter", content: new Y.ContentAny(["x"]) }]),
  },
  {
    name: "a keyed item under a list that is a property",
    change: (_note, client) =>
      updateOf([
        {
          client,
          clock: 0,
          parent: "frontmatter",
          key: "tags",
          content: new Y.ContentType(new Y.Array()),
        },
        {
          client,
          clock: 1,
          parent: Y.createID(client, 0),
          key: "k",
          content: new Y.ContentAny(["x"]),
        },
      ]),
  },
  {
    name: "a value with nothing named to its left and an attribute of a line named to its right",
    change: (note, client) =>
      updateOf([
        { client, clock: 0, rightOrigin: idsIn(note).attribute, content: new Y.ContentAny(["x"]) },
      ]),
  },
  {
    name: "clocks skipped for an editor the note has not heard from",
    change: (_note, client) => skipOf(client, 0, 3),
  },
  {
    name: "a struct the note has, sent again under a root no note has",
    change: () =>
      updateOf([
        { client: 1, clock: 0, parent: "extra", key: "k", content: new Y.ContentAny([2]) },
      ]),
  },
  {
    name: "a struct the note has, sent again as an embedded value",
    change: () =>
      updateOf([
        {
          client: 1,
          clock: 0,
          parent: "meta",
          key: "schemaVersion",
          content: new Y.ContentEmbed({ a: 1 }),
        },
      ]),
  },
  {
    name: "a struct the note has, sent again as a nested text",
    change: () =>
      updateOf([
        {
          client: 1,
          clock: 0,
          parent: "meta",
          key: "schemaVersion",
          content: new Y.ContentType(new Y.XmlText()),
        },
      ]),
  },
  {
    name: "a keyed letter under the sequence",
    change: (_note, client) =>
      updateOf([
        { client, clock: 0, parent: "sequence", key: "k", content: new Y.ContentString("x") },
      ]),
  },
  {
    name: "two values under one key, the second deleted by the same change",
    change: (_note, client) =>
      updateOf(
        [
          {
            client,
            clock: 0,
            parent: "containers",
            key: "Z",
            content: new Y.ContentAny(["a", "b"]),
          },
        ],
        [[client, 1, 1]],
      ),
  },
  {
    name: "a struct that starts on a letter the note has and runs past it as a record",
    change: (note) => {
      const end = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(note)).get(1)!;
      return updateOf([
        {
          client: 1,
          clock: end - 1,
          parent: "containers",
          key: "Z",
          content: new Y.ContentAny(["over a letter", "new"]),
        },
      ]);
    },
  },
  {
    name: "a letter the note has, sent again from between the two units of an emoji",
    change: (note) => {
      const low = idsIn(note).insideAPair;
      return (
        low &&
        updateOf([
          {
            client: low.client,
            clock: low.clock,
            parent: "sequence",
            content: new Y.ContentString("x"),
          },
        ])
      );
    },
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
  {
    name: "an emoji, and a letter typed between its two units, in one change",
    change: (note, client) =>
      updateOf([
        { client, clock: 0, origin: idsIn(note).last, content: new Y.ContentString("😀") },
        {
          client,
          clock: 2,
          origin: Y.createID(client, 0),
          rightOrigin: Y.createID(client, 1),
          content: new Y.ContentString("x"),
        },
      ]),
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

const firstLine = (sequence: Y.Text) => firstOf(sequence, "block")!;

const TAKEN: readonly Case[] = [
  {
    name: "a letter with nothing named to its left and a letter named to its right",
    change: (note, client) =>
      updateOf([
        { client, clock: 0, rightOrigin: idsIn(note).letters, content: new Y.ContentString("x") },
      ]),
  },
  {
    name: "a code block whose language holds a line break",
    change: made(({ sequence }) => {
      firstLine(sequence).setAttribute("type", "codeBlock");
      firstLine(sequence).setAttribute("language", "ts\nconsole.log(1)");
    }),
  },
  {
    name: "a raw block of 130 nested quotes",
    change: made(({ sequence }) => {
      firstLine(sequence).setAttribute("type", "rawBlock");
      firstLine(sequence).setAttribute("source", `${"> ".repeat(130)}deep`);
    }),
  },
  {
    name: "a callout whose kind and title hold line breaks and deep quotes",
    change: made(({ records }) => {
      records.set("Q.calloutType", `note\n${"> ".repeat(130)}x`);
      records.set("Q.title", "one\ntwo");
    }),
  },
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
    name: "a letter after a letter of the sequence that names a record as the item to its right",
    change: (note, client) =>
      updateOf([
        {
          client,
          clock: 0,
          origin: idsIn(note).letters,
          rightOrigin: idsIn(note).record,
          content: new Y.ContentString("x"),
        },
      ]),
  },
  {
    name: "a boundary with no attribute",
    change: made(({ sequence }) => sequence.insertEmbed(1, new Y.XmlElement("block"), {})),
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
    name: "a heading of level 99 and a kind no block has",
    change: made(({ sequence }) => {
      const boundary = firstOf(sequence, "block")!;
      boundary.setAttribute("level", 99 as unknown as string);
      boundary.setAttribute("type", "nonsense");
    }),
  },
  {
    name: "records of kinds no container has, for ids no line names",
    change: made(({ records }) => {
      records.set("L", "paragraph");
      records.set("I1", 42);
      records.set("ghost", "doc");
      records.set("Q", null);
    }),
  },
  {
    name: "attribute records that break their rule",
    change: made(({ records }) => {
      records.set("I1.checked", "yes");
      records.set("L.start", -5);
      records.set("Q.fold", 7);
      records.set("Q.title", { a: [1, 2n, "x"] });
      records.set(
        "c.colwidth",
        Array.from({ length: 5_000 }, (_, index) => index),
      );
    }),
  },
  {
    name: "marks whose values are not attributes",
    change: made(({ sequence }) => {
      sequence.format(1, 4, { bold: true });
      sequence.format(3, 4, { italic: "x" });
      sequence.format(5, 9, { link: { href: 5, target: [], rel: null } });
      sequence.format(0, 30, { code: {} });
    }),
  },
  {
    name: "inline items with no attribute, or the wrong kind of one, in a code block and before the first line",
    change: made(({ sequence }) => {
      sequence.insertEmbed(0, new Y.XmlElement("hardBreak"), {});
      sequence.insertEmbed(sequence.length - 3, new Y.XmlElement("image"), {});
      sequence.insertEmbed(sequence.length - 12, element("wikilink", { target: 5 }), {});
      sequence.insertEmbed(3, element("inlineAtom", { atomId: null, params: 1 }), {});
    }),
  },
  {
    name: "letters before the first line",
    change: made(({ sequence }) => sequence.insert(0, "lead")),
  },
  {
    name: "the first line's boundary deleted",
    change: made(({ sequence }) => sequence.delete(0, 1)),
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
    name: "an attribute a boundary cannot have, removed by the same change",
    change: made(({ sequence }) => {
      const boundary = firstOf(sequence, "block")!;
      boundary.setAttribute("colour", "red");
      boundary.removeAttribute("colour");
    }),
  },
  {
    name: "a letter typed and deleted by the same change",
    change: made(({ sequence }) => {
      sequence.insert(2, "gone");
      sequence.delete(2, 4);
    }),
  },
  {
    name: "a record set three times by one change",
    change: made(({ records }) => {
      for (const kind of ["bulletList", "orderedList", "taskList"]) records.set("L", kind);
    }),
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
  it("a raw block at the top that reads as a properties block is taken, where a format-1 note is refused", () => {
    const top: Line = [{ type: "rawBlock", source: "---\na: b\n---" }];
    const { first, second } = inBothFormats([top, [{ type: "paragraph" }, "text"]]);
    expect(registered(second)).toBe("accepted");
    expect(registered(first)).toBe(REFUSED_AT_REGISTRATION);

    const note = inBothFormats([[{ type: "paragraph" }, "text"]]).second;
    const held = room(note);
    const kept = held.offer(
      changeMadeBy(note, 77, ({ sequence }) => {
        firstLine(sequence).setAttribute("type", "rawBlock");
        firstLine(sequence).setAttribute("source", "---\na: b\n---");
      })!,
    );
    expect(kept, "the room's check").toBeDefined();
    expect(held.laterChecks(kept!)).toEqual(ACCEPTED);
  });

  it("a raw inline at the top that reads as a properties block is taken too, and the saved file then reads with properties the note does not have", () => {
    const note = inBothFormats([[{ type: "paragraph" }, "text"]]).second;
    const held = room(note);
    const kept = held.offer(
      changeMadeBy(note, 77, ({ sequence }) =>
        sequence.insertEmbed(1, element("rawInline", { source: "---\na: b\n---\n\n" }), {}),
      )!,
    );
    expect(kept, "the room's check").toBeDefined();
    expect(held.laterChecks(kept!)).toEqual(ACCEPTED);
    expect(getDohcYDocFrontmatter(held.note)).toEqual({});
    const file = yDocToMarkdown(held.note);
    expect(file).toBe("---\na: b\n---\n\ntext\n");
    const read = markdownToYDoc(file);
    expect(getDohcYDocFrontmatter(read)).toEqual({ a: "b" });
    read.destroy();
  });

  it("a code block whose language holds U+2028 is saved with a plain fence, where a format-1 note that holds one is refused and writing it throws", () => {
    const language = `a${String.fromCharCode(0x2028)}b`;
    const { second } = inBothFormats([[{ type: "codeBlock", language }, "code"]]);
    expect(registered(second)).toBe("accepted");
    const note = new Y.Doc({ gc: false });
    Y.applyUpdate(note, second);
    expect(yDocToMarkdown(note)).toBe("```\ncode\n```\n");
    note.destroy();

    const first = formatOneNote("```js\ncode\n```\n", { clientID: 1 });
    (first.getXmlFragment("body").get(0) as Y.XmlElement).setAttribute("language", language);
    expect(registered(Y.encodeStateAsUpdate(first))).toBe(REFUSED_AT_REGISTRATION);
    expect(() => yDocToMarkdown(first)).toThrow(/fenced code block/);
    first.destroy();
  });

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

  it("properties text the properties do not match, which the journal check refuses, as for a format-1 note", () => {
    const other = (doc: Y.Doc) =>
      doc.getMap("meta").set("dohcFrontmatterSource", "status: other\n");
    const note = seededNote();
    const held = room(note);
    const kept = held.offer(changeMadeBy(note, 77, ({ doc }) => other(doc))!);
    expect(kept, "the room's check").toBeDefined();
    expect(held.journal(kept!)).toBe(REFUSED_AT_SAVE);
    const first = offeredToAFormat1Note(other);
    expect(first.room).toBe(true);
    expect(first.journal()).toBe(REFUSED_AT_SAVE);
  });

  it.each([
    [
      "properties nested 200 deep as shared maps",
      (doc: Y.Doc) => {
        let map = new Y.Map<unknown>();
        doc.getMap("frontmatter").set("deep", map);
        for (let level = 0; level < 200; level++) {
          const inner = new Y.Map<unknown>();
          map.set("in", inner);
          map = inner;
        }
      },
    ],
  ] as const)(
    "%s, in one change: the room refuses it, where a format-1 note takes it and its save refuses it for capacity",
    (_name, write) => {
      const note = seededNote();
      const change = changeMadeBy(note, 77, ({ doc }) => write(doc))!;
      const copy = new Y.Doc({ gc: false });
      Y.applyUpdate(copy, note);
      expect(liveEditRefusal(copy, change)?.reason).toBe("capacity-refused");
      copy.destroy();
      const first = offeredToAFormat1Note(write);
      expect(first.room).toBe(true);
      expect(first.journal()).toBe("refused: capacity-refused (final)");
    },
  );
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
    [
      "a record with a key twice",
      record([118, 2, ...text("a"), 126, ...text("a"), 120]),
      { a: true },
    ],
    ["a mark's value with a key twice", mark('{"href":"a","href":"b"}'), { href: "b" }],
    ["a mark's value with a negative zero", mark('{"a":-0}'), { a: 0 }],
    ["a mark's value with a number too large to keep", mark('{"a":1e400}'), { a: null }],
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
  const recordsOf = (doc: Y.Doc) => doc.getMap<unknown>(BODY_CONTAINERS_FIELD);

  const HELD: readonly (readonly [name: string, write: (doc: Y.Doc) => unknown])[] = [
    ["a map under containers", (doc: Y.Doc) => recordsOf(doc).set("M", new Y.Map())],
    ["a list under containers", (doc: Y.Doc) => recordsOf(doc).set("M", new Y.Array())],
    ["a record whose key is no id", (doc: Y.Doc) => recordsOf(doc).set("has space", "callout")],
    ["an embedded value in the sequence", (doc: Y.Doc) => sequenceOf(doc).insertEmbed(1, { a: 1 })],
    [
      "a text nested in the sequence",
      (doc: Y.Doc) => sequenceOf(doc).insertEmbed(1, new Y.XmlText("x")),
    ],
    [
      "an element of an unknown name in the sequence",
      (doc: Y.Doc) => sequenceOf(doc).insertEmbed(1, new Y.XmlElement("script")),
    ],
    ["a mark the schema lacks", (doc: Y.Doc) => sequenceOf(doc).format(1, 3, { colour: "red" })],
    [
      "an attribute a line cannot have",
      (doc: Y.Doc) => firstLine(sequenceOf(doc)).setAttribute("colour", "red"),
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

  it.each(HELD)("activation refuses a history whose first entry holds %s", (_name, write) => {
    const history = (checkpoint: Uint8Array) =>
      said(
        activate(
          {
            document: documentFor(checkpoint),
            currentPath: PATH,
            checkpoint,
            suffix: [],
            candidate: changeMadeBy(checkpoint, 77, ({ doc }) =>
              doc.getMap("frontmatter").set("status", "later"),
            )!,
          },
          { from: 0, visit: () => {} },
        ),
      );
    expect(history(withWritten(() => {}))).toBe("accepted");
    expect(history(withWritten(write))).toBe("refused: invalid-schema (admitted-cut)");
  });

  it("intake takes no write into a map or a list that hangs under containers", () => {
    for (const nested of [() => new Y.Map<unknown>(), () => new Y.Array<unknown>()]) {
      const note = withWritten((doc) => recordsOf(doc).set("M", nested()));
      const held = room(note);
      const write = changeMadeBy(note, 77, ({ records }) => {
        const held = records.get("M");
        if (held instanceof Y.Map) held.set("k", "v");
        else (held as Y.Array<unknown>).push(["v"]);
      })!;
      expect(held.fitsAsSent(write)).toBe(false);
      expect(held.offer(write)).toBeUndefined();
    }
  });
});

describe("the format marker of a format-1 note", () => {
  const fits = (note: Uint8Array, change: Uint8Array) => {
    const copy = new Y.Doc({ gc: false });
    Y.applyUpdate(copy, note);
    const taken = liveEditFitsCopy(copy, change);
    copy.destroy();
    return taken;
  };
  const sentBy = (note: Uint8Array, change: (page: Y.Doc) => void) => {
    const page = new Y.Doc({ gc: false });
    page.clientID = 77;
    Y.applyUpdate(page, note);
    let sent: Uint8Array | undefined;
    page.on("update", (update: Uint8Array) => {
      sent = update;
    });
    page.transact(() => change(page));
    page.destroy();
    return sent!;
  };

  it("no change replaces or deletes it, and other changes are taken as before", () => {
    expect(
      offeredToAFormat1Note((page) => page.getMap("frontmatter").set("status", "done")).room,
    ).toBe(true);
    for (const change of [
      (page: Y.Doc) => page.getMap("meta").set("schemaVersion", 2),
      (page: Y.Doc) => page.getMap("meta").set("schemaVersion", 1),
      (page: Y.Doc) => page.getMap("meta").delete("schemaVersion"),
      (page: Y.Doc) => {
        page.getMap("meta").set("schemaVersion", 2);
        page.getMap("meta").set("schemaVersion", 1);
      },
    ])
      expect(offeredToAFormat1Note(change).room).toBe(false);
  });

  it("a note that has none may be given the number 1, as the engine and the importer do, and nothing else", () => {
    const empty = Y.encodeStateAsUpdate(new Y.Doc());
    const imported = formatOneNote("Body\n", { clientID: 1 });
    expect(fits(empty, Y.encodeStateAsUpdate(imported))).toBe(true);
    imported.getMap("meta").delete("schemaVersion");
    const without = Y.encodeStateAsUpdate(imported);
    imported.destroy();
    expect(
      fits(
        without,
        sentBy(without, (page) => page.getMap("meta").set("schemaVersion", 1)),
      ),
    ).toBe(true);
    for (const value of [2, "1", 1n, true, null])
      expect(
        fits(
          without,
          sentBy(without, (page) => page.getMap("meta").set("schemaVersion", value)),
        ),
        String(value),
      ).toBe(false);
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

  it("every line of its sequence deleted and a paragraph under body: the file is the emptied note, since its sequence still holds items", () => {
    const doc = new Y.Doc({ gc: false });
    Y.applyUpdate(doc, seededNote());
    const sequence = doc.getText(BODY_SEQUENCE_FIELD);
    sequence.delete(0, sequence.length);
    const emptied = yDocToMarkdown(doc);
    stray(doc);
    expect(yDocToMarkdown(doc)).toBe(emptied);
    expect(emptied).not.toContain("stray");
    doc.destroy();
  });
});

describe("a note a conflict resolve began, which holds its lineage tag in both formats", () => {
  const TAG = "e".repeat(64);
  const typing = {
    first: (doc: Y.Doc) =>
      ((doc.getXmlFragment("body").get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(4, "!"),
    second: (doc: Y.Doc) => {
      const sequence = doc.getText(BODY_SEQUENCE_FIELD);
      sequence.insert(sequence.length, "!", {});
    },
  };
  for (const format of ["first", "second"] as const) {
    const note = inBothFormats([[{ type: "paragraph" }, "text"]], { dohcLineageEpoch: TAG })[
      format
    ];

    it(`registers it and saves typing into it (${format} format)`, () => {
      expect(registered(note)).toBe("accepted");
      const held = room(note);
      const kept = held.offer(changeMadeBy(note, 77, ({ doc }) => typing[format](doc))!);
      expect(kept, "the room's check").toBeDefined();
      expect(held.journal(kept!)).toBe("accepted");
    });

    it(`refuses an edit that writes or removes the tag (${format} format)`, () => {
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
  }

  it("refuses a tag that is not a lineage digest", () => {
    for (const tag of ["epoch", "E".repeat(64), 1])
      for (const format of ["first", "second"] as const)
        expect(
          registered(
            inBothFormats([[{ type: "paragraph" }, "text"]], { dohcLineageEpoch: tag })[format],
          ),
        ).toBe(REFUSED_AT_REGISTRATION);
  });
});
