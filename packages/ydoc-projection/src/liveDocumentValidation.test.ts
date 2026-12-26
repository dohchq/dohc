import { createHash } from "node:crypto";
import * as encoding from "lib0/encoding";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import * as projection from "./import-export.js";
import { formatOneNote } from "./import-export.js";
import { type OrderedLiveUpdateCutPolicy } from "./orderedLiveUpdateCut.js";
import {
  createLiveMarkdownJournalValidator,
  createLiveMarkdownRegistrationValidator,
  liveEditRefusal,
  liveEditReads,
  type LiveMarkdownRegistrationEvidence,
} from "./liveDocumentValidation.js";
import { WORKER_LIVE_VALIDATION_POLICY } from "./liveValidationPolicy.js";

const fixturePolicy: OrderedLiveUpdateCutPolicy = {
  maxStructVisits: 1_000_000,
  maxValueNodeVisits: 5_000_000,
  maxDecodedPayloadByteVisits: 100_000_000,
  maxStructClientGroupVisits: 1_000_000,
  maxDeleteClientGroupVisits: 1_000_000,
  maxDeleteIntervalVisits: 1_000_000,
  maxIndexOperations: 10_000_000,
};

const document = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "lineage",
};
const validate = createLiveMarkdownRegistrationValidator(fixturePolicy);
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function input(checkpoint: Uint8Array = new Uint8Array([0, 0])) {
  return { document: { ...document }, currentPath: "notes/example.md", checkpoint };
}
function encode(markdown: string, edit?: (doc: Y.Doc) => void): Uint8Array {
  const doc = formatOneNote(markdown);
  try {
    edit?.(doc);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}
function accepted(checkpoint: Uint8Array): LiveMarkdownRegistrationEvidence {
  const result = validate(input(checkpoint));
  expect(
    result,
    JSON.stringify(result.kind === "refused" ? result : { kind: result.kind }),
  ).toHaveProperty("kind", "accepted");
  if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
  return result.evidence;
}
function refused(checkpoint: Uint8Array, reason = "invalid-schema") {
  const result = validate(input(checkpoint));
  expect(result.kind).toBe("refused");
  if (result.kind === "refused")
    expect(result).toEqual({ kind: "refused", reason, source: "registration-input" });
}

it.each(["\n", "\r\n"])("registers the captured bytes with or without a final %j", (newline) => {
  const body = ["- &amp;", "  - child"].join(newline);
  const canonical = body + newline;
  const utf8 = new TextEncoder();
  for (const markdown of [body, canonical]) {
    const checkpoint = encode(markdown, (doc) => {
      const meta = doc.getMap("meta");
      meta.set("dohcMarkdownSource", markdown);
      meta.set("dohcMarkdownSourceSha256", hash(utf8.encode(markdown)));
      meta.set("dohcMarkdownSourceProjectionSha256", hash(utf8.encode(canonical)));
    });
    const { projectedMarkdown, projectedMarkdownSha256, projectedMarkdownByteLength } =
      accepted(checkpoint);
    expect(projectedMarkdown).toBe(markdown);
    expect(projectedMarkdownSha256).toBe(hash(utf8.encode(markdown)));
    expect(projectedMarkdownByteLength).toBe(utf8.encode(markdown).length);
  }
});

describe("call and byte ownership", () => {
  it("requires exact own enumerable data fields and canonical main Markdown paths", () => {
    const getter = vi.fn(() => document);
    const accessor = Object.defineProperty(input(), "document", { get: getter });
    for (const call of [
      null,
      [],
      accessor,
      { ...input(), extra: true },
      { ...input(), updates: [] },
      { ...input(), document: { ...document, extra: 1 } },
      { ...input(), document: { ...document, mainVersionId: "branch" } },
      { ...input(), document: Object.create(document) },
      ...["a/../b.md", "/a.md", "a\\b.md", "a.txt", "../a.md", " a.md "].map((currentPath) => ({
        ...input(),
        currentPath,
      })),
    ])
      expect(validate(call)).toEqual({ kind: "refused", reason: "invalid-input", source: "call" });
    expect(getter).not.toHaveBeenCalled();
    expect(validate({ ...input(), currentPath: `${"a/".repeat(520)}note.md` }).kind).toBe(
      "accepted",
    );
  });
});

describe("public Markdown schema", () => {
  function nodeCheckpoint(name: string, attributes: Record<string, unknown>): Uint8Array {
    const schema = projection.getDohcProseMirrorSchema();
    const node = structuredClone(schema.nodes[name].create().toJSON());
    Object.assign(node.attrs, attributes);
    const paragraph = { type: "paragraph", content: [{ type: "text", text: "Text" }] };
    if (["callout", "taskItem", "tableCell", "tableHeader"].includes(name))
      node.content = [paragraph];
    if (name === "orderedList") node.content = [{ type: "listItem", content: [paragraph] }];
    if (name === "tableRow") node.content = [{ type: "tableCell", content: [paragraph] }];
    if (name === "heading" || name === "codeBlock") node.content = [{ type: "text", text: "Text" }];
    let child = node;
    if (schema.nodes[name].isInline) child = { type: "paragraph", content: [node] };
    if (name === "taskItem") child = { type: "taskList", content: [node] };
    if (name === "tableCell" || name === "tableHeader")
      child = { type: "table", content: [{ type: "tableRow", content: [node] }] };
    if (name === "tableRow") child = { type: "table", content: [node] };
    return encode("", (doc) =>
      prosemirrorJSONToYXmlFragment(
        schema,
        { type: "doc", content: [child] },
        doc.getXmlFragment("body"),
      ),
    );
  }

  it.each([
    ["heading", "level"],
    ["taskItem", "checked"],
  ])("refuses malformed scalar %s.%s without coercion", (name, key) => {
    const malformed = name === "taskItem" || ["level", "colwidth"].includes(key) ? "wrong" : 5;
    refused(nodeCheckpoint(name, { [key]: malformed }));
  });

  it("rejects topology-hidden keyed body and active unknown roots", () => {
    const keyed = new Y.Doc();
    try {
      keyed.getMap("body").set("hidden", "value");
      keyed.getMap("meta").set("schemaVersion", 1);
      refused(Y.encodeStateAsUpdate(keyed));
    } finally {
      keyed.destroy();
    }
    refused(encode("Text", (doc) => doc.getMap("unknown").set("hidden", true)));
  });
  it("rejects invalid children, attributes and marks that the schema drops", () => {
    refused(
      encode("Text", (doc) => doc.getXmlFragment("body").insert(0, [new Y.XmlElement("unknown")])),
    );
    refused(
      encode("Text", (doc) =>
        (doc.getXmlFragment("body").get(0) as Y.XmlElement).setAttribute("unknown", "hidden"),
      ),
    );
    refused(
      encode("Text", (doc) =>
        ((doc.getXmlFragment("body").get(0) as Y.XmlElement).get(0) as Y.XmlText).format(0, 1, {
          unknown: {},
        }),
      ),
    );
  });
  const first = (parent: Y.XmlFragment) => parent.get(0) as Y.XmlElement;
  // Each would still change the Markdown file the engine writes, though a reading leaves it out.
  it.each<[string, string, (body: Y.XmlFragment) => void]>([
    [
      "an empty item at the top of a numbered list, which renumbers it",
      "1. alpha\n2. bravo",
      (body) => first(body).insert(0, [new Y.XmlElement("listItem")]),
    ],
    [
      "an empty callout, whose title the file keeps",
      "alpha",
      (body) => {
        const callout = new Y.XmlElement("callout");
        callout.setAttribute("calloutType", "note");
        callout.setAttribute("title", "hidden");
        body.insert(1, [callout]);
      },
    ],
  ])("refuses %s", (_, markdown, change) => {
    accepted(encode(markdown));
    refused(encode(markdown, (doc) => change(doc.getXmlFragment("body"))));
  });
  it("accepts a full 2 MiB file, and refuses one UTF-8 byte over", () => {
    // The limit counts the projected file, final newline included.
    const limit = 2 * 1024 * 1024;
    expect(accepted(encode(`${"é".repeat(limit / 2 - 1)}x`)).projectedMarkdownByteLength).toBe(
      limit,
    );
    refused(encode("é".repeat(limit / 2)), "capacity-refused");
  }, 60_000);
});

function journalFixture(edits: ((doc: Y.Doc) => void)[] = [], markdown = "Text") {
  const doc = formatOneNote(markdown);
  try {
    const checkpoint = Y.encodeStateAsUpdate(doc);
    const updates = edits.map((edit) => {
      const vector = Y.encodeStateVector(doc);
      edit(doc);
      return Y.encodeStateAsUpdate(doc, vector);
    });
    return {
      ...input(checkpoint),
      suffix: updates.slice(0, -1),
      candidate: updates.at(-1) ?? new Uint8Array([0, 0]),
    };
  } finally {
    doc.destroy();
  }
}
const journal = createLiveMarkdownJournalValidator(fixturePolicy);
const editText = (text: string) => (doc: Y.Doc) => {
  ((doc.getXmlFragment("body").get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, text);
};

it("refuses an update that binds a source the document does not import as, and drops one in a baseline", () => {
  const digest = (text: string) => hash(new TextEncoder().encode(text));
  const forge = (doc: Y.Doc) => {
    const meta = doc.getMap("meta");
    meta.set("dohcMarkdownSource", "- # Title\n");
    meta.set("dohcMarkdownSourceSha256", digest("- # Title\n"));
    meta.set("dohcMarkdownSourceProjectionSha256", digest(projection.yDocToMarkdown(doc)));
  };
  expect(journal(journalFixture([forge]))).toEqual({
    kind: "refused",
    reason: "invalid-schema",
    source: "final",
  });
  expect(accepted(encode("Text", forge)).projectedMarkdown).toBe("Text\n");
});

it("never projects a preserved source that holds text the document lacks", () => {
  const table = "| a | b |\n|---|---|\n| c | d |\n";
  const codeTable = "| `a|b` | c |\n|---|---|---|\n| x | `y|z` |\n";
  const digest = (text: string) => hash(new TextEncoder().encode(text));
  for (const [document, source] of [
    [table, "| a | b |\n|---|---|\n| c | d | hidden |\n"],
    [table, "a | b\n--- | ---\nc | d | hidden\n"],
    // A header with a pipe inside a code span makes the importer read the
    // table from the raw text, where the row's code span splits too.
    [codeTable, "| `a|b` | c |\n|---|---|---|\n| x | `y|z` | hidden |\n"],
    ["Hello\n", 'Hello\n\n[x]: https://h.example "hidden"\n'],
    ["Hello\n", 'Hello[](https://h.example "hidden")\n'],
    ["[x]: https://a.example\n", '[x]: https://a.example\n[x]: https://b.example "hidden"\n'],
  ]) {
    const canonical = projection.yDocToMarkdown(formatOneNote(document));
    const result = validate(
      input(
        encode(document, (doc) => {
          doc.getMap("meta").set("dohcMarkdownSource", source);
          doc.getMap("meta").set("dohcMarkdownSourceSha256", digest(source));
          doc.getMap("meta").set("dohcMarkdownSourceProjectionSha256", digest(canonical));
        }),
      ),
    );
    expect(result.kind === "accepted" ? result.evidence.projectedMarkdown : canonical, source).toBe(
      canonical,
    );
  }
});

describe("notes the save threw on or refused by mistake (#4475, #4601)", () => {
  const emptyText = (doc: Y.Doc) => {
    const text = (doc.getXmlFragment("body").get(0) as Y.XmlElement).get(0) as Y.XmlText;
    text.delete(0, text.length);
  };

  it("refuses properties text that no longer reads as the properties", () => {
    const call = journalFixture(
      [(doc) => doc.getMap("meta").set("dohcFrontmatterSource", "status: other")],
      "---\nstatus: draft\n---\n\nText\n",
    );
    expect(journal(call)).toEqual({ kind: "refused", reason: "invalid-schema", source: "final" });
  });

  it("takes emptying a note with CRLF line ends, and typing into it again", () => {
    const emptied = journal(journalFixture([emptyText], "Text\r\n"));
    expect(emptied.kind).toBe("accepted");
    if (emptied.kind !== "accepted") return;
    expect(emptied.evidence.projectedMarkdownByteLength).toBe(0);
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, emptied.evidence.stateUpdate);
      const before = Y.encodeStateVector(doc);
      editText("Again")(doc);
      const candidate = Y.encodeStateAsUpdate(doc, before);
      const checkpoint = emptied.evidence.stateUpdate;
      const typed = journal({ ...input(checkpoint), suffix: [], candidate });
      expect(typed.kind).toBe("accepted");
      if (typed.kind === "accepted")
        expect(accepted(typed.evidence.stateUpdate).projectedMarkdown).toBe("Again\r\n");
    } finally {
      doc.destroy();
    }
  });
});

describe("live edit format guard", () => {
  const markdown = [
    "---",
    "title: Trip",
    "tags: [a, b]",
    "---",
    "# Plan",
    "",
    "Hello **world**",
    "",
    "<div>kept as written</div>",
    "",
    "| a | b |",
    "| - | - |",
    "| 1 | 2 |",
    "",
    "- [ ] pack",
    "",
  ].join("\n");
  // The edit a page holding `note` sends after `edit`.
  function sent(note: Y.Doc, edit: (page: Y.Doc) => void) {
    const page = new Y.Doc();
    Y.applyUpdate(page, Y.encodeStateAsUpdate(note));
    const before = Y.encodeStateVector(page);
    edit(page);
    return Y.encodeStateAsUpdate(page, before);
  }
  const paragraph = (page: Y.Doc) =>
    page
      .getXmlFragment("body")
      .toArray()
      .find(
        (node) => node instanceof Y.XmlElement && node.nodeName === "paragraph",
      ) as Y.XmlElement;
  const words = (page: Y.Doc) => paragraph(page).get(0) as Y.XmlText;
  // The room's copy of `note`, kept uncollected as the room's own note is.
  const copyOf = (note: Y.Doc) => {
    const copy = new Y.Doc({ gc: false });
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(note));
    return copy;
  };
  const fits = (note: Y.Doc, edit: Uint8Array) => liveEditRefusal(copyOf(note), edit) === undefined;

  it("takes a whole note and the edits a page makes to it", () => {
    const note = formatOneNote(markdown);
    expect(fits(new Y.Doc(), Y.encodeStateAsUpdate(note))).toBe(true);
    const edits: ((page: Y.Doc) => void)[] = [
      (page) => words(page).insert(5, " there", { bold: {} }),
      (page) => words(page).format(0, 5, { italic: {} }),
      (page) => words(page).delete(0, 3),
      (page) => {
        const heading = new Y.XmlElement("heading");
        heading.setAttribute("level", 2 as never);
        heading.insert(0, [new Y.XmlText("Day one")]);
        page.getXmlFragment("body").insert(1, [heading]);
      },
      (page) => page.getMap("frontmatter").set("title", "Trip to Kyoto"),
      (page) => {
        const days = new Y.Array<unknown>();
        days.push([1, "two"]);
        page.getMap("frontmatter").set("days", days);
      },
      (page) => page.getMap("meta").set("dohcMarkdownCrlf", true),
      (page) => page.getMap("meta").set("dohcFrontmatterSourceItem:title", "x"),
    ];
    for (const edit of edits) expect(fits(note, sent(note, edit))).toBe(true);
  });

  it("refuses an edit that adds what a note can't hold", () => {
    const note = formatOneNote(markdown);
    const edits: Record<string, (page: Y.Doc) => void> = {
      root: (page) => page.getMap("extra").set("a", 1),
      element: (page) => page.getXmlFragment("body").insert(0, [new Y.XmlElement("script")]),
      top: (page) => page.getXmlFragment("body").insert(0, [new Y.XmlElement("doc")]),
      attribute: (page) => paragraph(page).setAttribute("onclick", "x"),
      mark: (page) => words(page).insert(2, "x", { blink: true }),
      "mark on existing words": (page) => words(page).format(0, 2, { blink: true }),
      embed: (page) => words(page).insertEmbed(1, { image: "x" }),
      "plain text in body": (page) =>
        page.getXmlFragment("body").insert(0, [new Y.Text("x") as never]),
      "map in body": (page) => paragraph(page).insert(0, [new Y.Map() as never]),
      "binary value": (page) => page.getMap("frontmatter").set("blob", new Uint8Array([1])),
      "nested note": (page) => page.getMap("frontmatter").set("doc", new Y.Doc()),
      hook: (page) => page.getMap("frontmatter").set("hook", new Y.XmlHook("h") as never),
      "meta key": (page) => page.getMap("meta").set("owner", "me"),
      "meta type": (page) => page.getMap("meta").set("schemaVersion", new Y.Map() as never),
    };
    for (const [name, edit] of Object.entries(edits))
      expect(fits(note, sent(note, edit)), name).toBe(false);
    expect(fits(note, new Uint8Array([1, 2, 3]))).toBe(false);
  });

  // Proves: a live edit is held to the clocks the engine takes: where its blocks and deletions end,
  // as a room reads it and as the save does, and the positions it names, as a room reads it.
  it("takes blocks and deletions up to the engine's last clock, and refuses any past it", () => {
    const last = 0x7fff_ffff;
    const update = (block: number, deleted?: number) => {
      const encoder = new Y.UpdateEncoderV1();
      const rest = encoder.restEncoder;
      for (const value of [1, 1, 7, 0]) encoding.writeVarUint(rest, value);
      new Y.GC(Y.createID(7, 0), block).write(encoder, 0);
      encoding.writeVarUint(rest, deleted === undefined ? 0 : 1);
      if (deleted !== undefined)
        for (const value of [7, 1, 0, deleted]) encoding.writeVarUint(rest, value);
      return encoder.toUint8Array();
    };
    for (const note of [formatOneNote(markdown), projection.markdownToYDoc(markdown)]) {
      const checkpoint = Y.encodeStateAsUpdate(note);
      const answers = (edit: Uint8Array) => {
        const reads = liveEditReads(edit);
        const saved = createLiveMarkdownJournalValidator(WORKER_LIVE_VALIDATION_POLICY)({
          document: { ...document },
          currentPath: "notes/example.md",
          checkpoint,
          suffix: [],
          candidate: edit,
        });
        return [
          "reason" in reads ? reads.reason : "taken",
          saved.kind === "refused" ? saved.reason : "taken",
        ];
      };
      expect(answers(update(last))).toEqual(["taken", "taken"]);
      expect(answers(update(last, last))).toEqual(["taken", "taken"]);
      expect(answers(update(last + 1))).toEqual(["invalid-update", "invalid-update"]);
      expect(answers(update(last, last + 1))).toEqual(["invalid-update", "invalid-update"]);
    }
    const beside = (place: "left" | "right" | "parent", clock: number) => {
      const encoder = new Y.UpdateEncoderV1();
      for (const value of [1, 1, 8, 0]) encoding.writeVarUint(encoder.restEncoder, value);
      const at = (name: typeof place) => (name === place ? Y.createID(7, clock) : null);
      const word = new Y.ContentString("x");
      new Y.Item(
        Y.createID(8, 0),
        null,
        at("left"),
        null,
        at("right"),
        at("parent"),
        null,
        word,
      ).write(encoder, 0);
      encoding.writeVarUint(encoder.restEncoder, 0);
      return liveEditReads(encoder.toUint8Array());
    };
    for (const place of ["left", "right", "parent"] as const) {
      expect(beside(place, last - 1), place).not.toHaveProperty("reason");
      expect(beside(place, last), place).toEqual({ reason: "invalid-update" });
    }
  });

  // Proves: a long mark name is refused in time linear in its length, so it can't hold up admission.
  it("refuses a long unknown mark name without stalling", () => {
    const note = formatOneNote(markdown);
    const edit = sent(note, (page) => words(page).format(0, 2, { ["x".repeat(1 << 18)]: true }));
    expect(fits(note, edit)).toBe(false);
    // The name is read from the key's start: a line break before a known mark's name keeps it unknown.
    const split = sent(note, (page) => words(page).format(0, 2, { "x\nbold--12345678": {} }));
    expect(fits(note, split)).toBe(false);
  });

  it("refuses an edit whose run past the note's text would sit somewhere else", () => {
    // The note: two paragraphs and a list of days in its frontmatter.
    const start = new Y.Doc();
    start.clientID = 7;
    for (const index of [0, 1]) {
      const block = new Y.XmlElement("paragraph");
      block.insert(0, [new Y.XmlText()]);
      start.getXmlFragment("body").insert(index, [block]);
    }
    start.getMap("frontmatter").set("days", new Y.Array());
    const text = (doc: Y.Doc, index: number) =>
      (doc.getXmlFragment("body").get(index) as Y.XmlElement).get(0) as Y.XmlText;
    // One run from client 9, made from the note's start.
    const run = (write: (doc: Y.Doc) => void) => {
      const doc = new Y.Doc();
      doc.clientID = 9;
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(start));
      const before = Y.encodeStateVector(doc);
      write(doc);
      return Y.encodeStateAsUpdate(doc, before);
    };
    const holding = (taken: Uint8Array) => {
      const note = new Y.Doc();
      Y.applyUpdate(note, Y.encodeStateAsUpdate(start));
      Y.applyUpdate(note, taken);
      return note;
    };
    const abc = run((doc) => text(doc, 0).insert(0, "abc"));

    // The note took "abc" into the first paragraph, which is then removed and collected. The run
    // goes on in the second paragraph, beside an item that is gone.
    const collected = holding(abc);
    collected.getXmlFragment("body").delete(0, 1);
    expect(Y.getItem(collected.store, Y.createID(9, 2))).toBeInstanceOf(Y.GC);
    expect(
      fits(
        collected,
        run((doc) => text(doc, 1).insert(0, "abcdef")),
      ),
    ).toBe(false);

    // The note took three paragraphs. Text claimed under their ids would be linked after the
    // third paragraph, in the body itself.
    const blocks = holding(
      run((doc) =>
        doc.getXmlFragment("body").insert(
          2,
          [0, 1, 2].map(() => new Y.XmlElement("paragraph")),
        ),
      ),
    );
    expect(
      fits(
        blocks,
        run((doc) => text(doc, 0).insert(0, "XXXXXXXXX")),
      ),
    ).toBe(false);

    // Values claimed under "abc"'s ids would be linked into the text, not the list of days.
    const days = run((doc) =>
      (doc.getMap("frontmatter").get("days") as Y.Array<number>).push([1, 2, 3, 4, 5, 6]),
    );
    expect(fits(holding(abc), days)).toBe(false);

    // The note took a title and "ab". A title set five times under those ids sends the first four
    // as one deleted struct, whose new part would be linked into the text as the title's value.
    const titled = holding(
      run((doc) => {
        doc.getMap("frontmatter").set("title", "t");
        text(doc, 0).insert(0, "ab");
      }),
    );
    const retitled = run((doc) => {
      for (const value of ["a", "b", "c", "d", "v"]) doc.getMap("frontmatter").set("title", value);
    });
    expect(
      Y.decodeUpdate(retitled).structs.some(
        (struct) => struct.length === 4 && (struct as Y.Item).content instanceof Y.ContentDeleted,
      ),
    ).toBe(true);
    expect(fits(titled, retitled)).toBe(false);
  });

  // Proves: an edit that needs something the copy doesn't have is refused, not held for later.
  it("refuses an edit that builds on what the copy doesn't have", () => {
    const note = formatOneNote(markdown);
    const page = copyOf(note);
    const first = sent(page, (doc) => words(doc).insert(1, "ab"));
    Y.applyUpdate(page, first);
    const second = sent(page, (doc) => words(doc).insert(3, "cd"));
    expect(fits(note, second)).toBe(false);
    // Removing words the copy never had.
    expect(
      fits(
        note,
        sent(page, (doc) => words(doc).delete(1, 2)),
      ),
    ).toBe(false);
  });

  // Proves: an item the same edit removes is still refused where it would leave a root or key a
  // note can't have, from a page that collects removed items or one that keeps them.
  it("refuses a removed item under a root or key a note can't have", () => {
    const note = formatOneNote(markdown);
    for (const gc of [false, true]) {
      const page = new Y.Doc({ gc });
      Y.applyUpdate(page, Y.encodeStateAsUpdate(note));
      const removed = (edit: (doc: Y.Doc) => void) => {
        const before = Y.encodeStateVector(page);
        page.transact(() => edit(page));
        return Y.encodeStateAsUpdate(page, before);
      };
      const root = removed((doc) => {
        doc.getMap("evil").set("x", 1);
        doc.getMap("evil").delete("x");
      });
      expect(fits(note, root), `root, gc ${gc}`).toBe(false);
      // A page that reads the body as a map sets a key in it and removes it.
      const keyed = new Y.Doc({ gc });
      keyed.transact(() => {
        keyed.getMap("body").set("x", 1);
        keyed.getMap("body").delete("x");
      });
      expect(fits(note, Y.encodeStateAsUpdate(keyed)), `body key, gc ${gc}`).toBe(false);
    }
  });
});
