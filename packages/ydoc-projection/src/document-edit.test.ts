import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { BODY_SEQUENCE_FIELD, readsBodySequence } from "./bodySequenceStore.js";
import { oldFormatNote, tokensOf } from "./bodySequenceTestSupport.js";
import {
  FRONTMATTER_REFUSAL,
  documentCreateUpdate,
  documentEditUpdate,
  documentMarkdown,
  documentMarkdownOf,
  settledDocumentMarkdown,
  type DocumentEdit,
} from "./document-edit.js";
import { markdownToYDoc, startsWithFrontmatter, yDocToMarkdown } from "./import-export.js";
import { liveEditRefusal } from "./liveDocumentValidation.js";

const open = { keepBlocks: true };
const closed = { keepBlocks: false };

const state = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc);
const markdownOf = (doc: Y.Doc) => documentMarkdown(state(doc));

function edited(doc: Y.Doc, edit: DocumentEdit, options = open): Y.Doc {
  const update = documentEditUpdate(state(doc), edit, options);
  if (update) Y.applyUpdate(doc, update);
  return doc;
}

describe("documentMarkdown", () => {
  test("reads an ordinary document as its file does", () => {
    const markdown = "---\ntitle: Trip\n---\n\n# Kyoto\n\n- Day one\n- Day two\n\nA **bold** plan.";
    const doc = markdownToYDoc(markdown);
    expect(markdownOf(doc)).toBe(`${markdown}\n`);
    expect(markdownOf(doc)).toBe(yDocToMarkdown(doc));
    expect(settledDocumentMarkdown("# Kyoto\n\n* Day one\n")).toBe("# Kyoto\n\n- Day one\n");
    expect(markdownOf(markdownToYDoc(""))).toBe("");
  });

  test("refuses a list edit that changes text outside the match", () => {
    const markdown = "- a *b*\n- [ ] c\n";
    const find = "a *";
    const replacement = "a ";

    const doc = markdownToYDoc(markdown);
    expect(() => documentEditUpdate(state(doc), { find, replacement }, open)).toThrow();
    expect(yDocToMarkdown(doc)).toBe(markdown);
  });
});

describe("documentEditUpdate", () => {
  test("keeps raw HTML, references and images as the file spells them", () => {
    const sealed = [
      "<details>\n<summary>Setup</summary>\n\nRun it.\n\n</details>",
      "![build](https://img.example/b.svg) see [the docs][docs].",
      "[docs]: https://example.com/docs",
    ];
    const doc = markdownToYDoc(["Status: draft.", ...sealed].join("\n\n"));
    edited(doc, { find: "draft", replacement: "ready" });
    expect(markdownOf(doc)).toBe(`${["Status: ready.", ...sealed].join("\n\n")}\n`);
    edited(doc, { find: "[the docs][docs]", replacement: "[the guide][docs]" });
    expect(markdownOf(doc)).toBe(
      `${["Status: ready.", ...sealed].join("\n\n").replace("the docs", "the guide")}\n`,
    );
  });

  test("refuses text it cannot find once", () => {
    const doc = state(markdownToYDoc("Tea.\n\nTea."));
    expect(() => documentEditUpdate(doc, { find: "Coffee", replacement: "x" }, open)).toThrow(
      "not in the document",
    );
    expect(() => documentEditUpdate(doc, { find: "Tea", replacement: "x" }, open)).toThrow(
      "occurs 2 times",
    );
  });

  test("refuses an edit of the frontmatter", () => {
    const doc = state(markdownToYDoc("---\ntitle: Trip\n---\n\nBody."));
    expect(() =>
      documentEditUpdate(doc, { find: "title: Trip", replacement: "title: Tour" }, open),
    ).toThrow("frontmatter");
  });
});

describe("documentCreateUpdate", () => {
  test("refuses frontmatter that would land as body blocks", () => {
    const markdown = "---\ntitle: Trip\n---\n\nBody.";

    expect(startsWithFrontmatter(markdown)).toBe(true);
    expect(() => documentCreateUpdate(state(markdownToYDoc("")), markdown, open)).toThrow(
      FRONTMATTER_REFUSAL,
    );
  });
});

describe("an edit merged with a person typing", () => {
  function replicas(markdown: string): { person: Y.Doc; agent: Y.Doc } {
    const person = markdownToYDoc(markdown);
    const agent = new Y.Doc();
    Y.applyUpdate(agent, state(person));
    return { person, agent };
  }

  function typeAtEnd(doc: Y.Doc, blockIndex: number, text: string): Uint8Array {
    let update: Uint8Array | null = null;
    const record = (next: Uint8Array) => {
      update = next;
    };
    doc.on("update", record);
    const sequence = doc.getText(BODY_SEQUENCE_FIELD);
    let index = 0;
    let block = -1;
    for (const { insert } of sequence.toDelta() as Array<{ insert: string | Y.XmlElement }>) {
      if (insert instanceof Y.XmlElement && insert.nodeName === "block" && ++block > blockIndex)
        break;
      index += typeof insert === "string" ? insert.length : 1;
    }
    sequence.insert(index, text, {});
    doc.off("update", record);
    return update!;
  }

  function merge(markdown: string, blockIndex: number, typed: string, edit: DocumentEdit): string {
    const { person, agent } = replicas(markdown);
    const typing = typeAtEnd(person, blockIndex, typed);
    const update = documentEditUpdate(state(agent), edit, open)!;
    Y.applyUpdate(person, update);
    Y.applyUpdate(agent, update);
    Y.applyUpdate(agent, typing);
    expect(markdownOf(agent)).toBe(markdownOf(person));
    return markdownOf(person);
  }

  test("keeps the person text in the block the agent edits", () => {
    expect(
      merge("Budget: 400 dollars for food", 0, " and drinks", { find: "400", replacement: "450" }),
    ).toBe("Budget: 450 dollars for food and drinks\n");
  });

  test("keeps the person text when the agent adds a section at the end", () => {
    const merged = merge("Intro.\n\nLast paragraph.", 1, " Still typing.", {
      replacement: "## Added\n\nBy the agent.",
    });
    expect([
      "Intro.\n\nLast paragraph. Still typing.\n\n## Added\n\nBy the agent.\n",
      "Intro.\n\nLast paragraph.\n\n## Added\n\nBy the agent. Still typing.\n",
    ]).toContain(merged);
  });

  test("keeps the person text when the agent splits their paragraph", () => {
    const merged = merge("Budget: 400 dollars", 0, " PERSON", {
      find: "Budget: 400 dollars",
      replacement: "Budget:\n\n400 dollars",
    });
    expect(merged).toBe("Budget:\n\n400 dollars PERSON\n");
  });
});

describe("an edit to a note whose body is one sequence", () => {
  function sequenceNote(markdown: string): Y.Doc {
    const doc = markdownToYDoc(markdown);
    expect(readsBodySequence(doc)).toBe(true);
    return doc;
  }

  const copyOf = (doc: Y.Doc) => {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, state(doc));
    return copy;
  };

  function landed(doc: Y.Doc, update: Uint8Array | null): Y.Doc {
    expect(update).not.toBeNull();
    expect(liveEditRefusal(copyOf(doc), update!)).toBeUndefined();
    Y.applyUpdate(doc, update!);
    expect(readsBodySequence(doc)).toBe(true);
    return doc;
  }

  const editedNote = (doc: Y.Doc, edit: DocumentEdit) =>
    landed(doc, documentEditUpdate(state(doc), edit, open));
  const tokens = (doc: Y.Doc) => tokensOf(doc.getText(BODY_SEQUENCE_FIELD));
  const ids = (doc: Y.Doc) => tokens(doc).map((token) => token.id);
  const boundaries = (doc: Y.Doc) =>
    tokens(doc)
      .filter((token) => token.kind === "boundary")
      .map((token) => token.id);

  const TRIP = "# Kyoto\n\nDay one: temples.\n\nDay two: markets.";
  const TWO = "Day two: markets.";
  test.each([
    [
      "adds a block",
      TRIP,
      { find: "temples.", replacement: "temples.\n\nLunch." },
      "# Kyoto\n\nDay one: temples.\n\nLunch.\n\nDay two: markets.\n",
    ],
    [
      "removes a block",
      TRIP,
      { find: "\n\nDay two: markets.", replacement: "" },
      "# Kyoto\n\nDay one: temples.\n",
    ],
    [
      "joins two blocks",
      TRIP,
      { find: "temples.\n\nDay two", replacement: "temples. Day two" },
      "# Kyoto\n\nDay one: temples. Day two: markets.\n",
    ],
    [
      "splits a block",
      TRIP,
      { find: "one: temples", replacement: "one:\n\ntemples" },
      "# Kyoto\n\nDay one:\n\ntemples.\n\nDay two: markets.\n",
    ],
    [
      "edits one table cell",
      "| a | b |\n| - | - |\n| c | d |",
      { find: "c", replacement: "xyz" },
      "| a   | b   |\n| --- | --- |\n| xyz | d   |\n",
    ],
  ])("%s", (_case, markdown, edit, expected) => {
    expect(markdownOf(editedNote(sequenceNote(markdown), edit))).toBe(expected);
  });

  test("changes only the letters and kinds the edit names", () => {
    const doc = sequenceNote(TRIP);
    const before = tokens(doc);
    editedNote(doc, { find: "# Kyoto", replacement: "## Kyoto" });
    expect(ids(doc)).toEqual(before.map((token) => token.id));
    editedNote(doc, { find: "temples", replacement: "shrines" });
    const kept = new Set(ids(doc));
    const gone = before.filter((token) => !kept.has(token.id));
    expect(gone.map((token) => (token.kind === "letter" ? token.text : "")).join("")).toBe("templ");
    editedNote(doc, { find: "Day one: shrines.", replacement: "- Day one: shrines." });
    expect(boundaries(doc)).toEqual(
      before.filter((token) => token.kind === "boundary").map((token) => token.id),
    );
  });

  test("keeps what a peer types through a join and a kind change", () => {
    for (const edit of [
      { find: "temples.\n\nDay two", replacement: "temples. Day two" },
      { find: TWO, replacement: `## ${TWO}` },
    ]) {
      const doc = sequenceNote(TRIP);
      const peer = copyOf(doc);
      const typed = documentEditUpdate(
        state(peer),
        { find: "markets.", replacement: "markets. More" },
        open,
      )!;
      const ours = documentEditUpdate(state(doc), edit, open)!;
      landed(doc, ours);
      Y.applyUpdate(doc, typed);
      Y.applyUpdate(peer, typed);
      Y.applyUpdate(peer, ours);
      expect(markdownOf(peer)).toBe(markdownOf(doc));
      expect(markdownOf(doc)).toContain("markets. More");
    }
  });

  test("writes the first text of an empty note", () => {
    const doc = sequenceNote("");
    landed(doc, documentCreateUpdate(state(doc), "# Hi\n\nThere.", open));
    expect(markdownOf(doc)).toBe("# Hi\n\nThere.\n");
  });

  test("refuses a match starting inside a surrogate pair", () => {
    const edit = { find: "\uDE00 now", replacement: "\uDE03 now" };

    const doc = sequenceNote("Smile 😀 now");
    expect(() => documentEditUpdate(state(doc), edit, open)).toThrow("half of a character");
  });

  test("replaces only the middle emoji in a marked run between code blocks", () => {
    const doc = sequenceNote("~~~js\nx()\n~~~\n\n**😀😀😀** and `same`.\n\n~~~js\nx()\n~~~");
    const before = tokens(doc);
    const markdown = markdownOf(doc);
    const edit = { find: "😀😀😀", replacement: "😀😃😃😀" };
    editedNote(doc, edit);
    expect(markdownOf(doc)).toBe(markdown.replace(edit.find, edit.replacement));
    const kept = new Set(ids(doc));
    const emoji = before.filter((token) => token.kind === "letter" && "😀".includes(token.text));
    expect(before.filter((token) => !kept.has(token.id))).toEqual(emoji.slice(2, 4));
  });

  test("checks marks even when the text of an entire run is unchanged", () => {
    const doc = sequenceNote("Read [same](https://example.com) and **same**.");
    const edit = { find: "example.com", replacement: "example.org" };
    expect(() => documentEditUpdate(state(doc), edit, open)).toThrow("changes the formatting");
    editedNote(doc, { find: "**same**", replacement: "*same*" });
    expect(markdownOf(doc)).toBe("Read [same](https://example.com) and *same*.\n");
  });

  test("refuses an attribute a note can't hold instead of dropping it", () => {
    const doc = sequenceNote("```js\nx\n```");
    expect(() =>
      documentEditUpdate(state(doc), { find: "js", replacement: "foo\u2028bar" }, open),
    ).toThrow("a value a note can't hold");
    editedNote(doc, { find: "js", replacement: "foo bar" });
    expect(markdownOf(doc)).toBe("```foo bar\nx\n```\n");
  });

  const TABLE = "| a | b |\n| - | - |\n| c | d |\n| e | f |";
  test("inserts a table row and keeps the other rows", () => {
    const edit = { find: "| c   | d   |", replacement: "| c   | d   |\n| x   | y   |" };
    const kept = "abcdef";
    const expected = "| a   | b   |\n| --- | --- |\n| c   | d   |\n| x   | y   |\n| e   | f   |\n";

    const doc = sequenceNote(TABLE);
    const letter = (text: string) =>
      tokens(doc).find((token) => token.kind === "letter" && token.text === text)?.id;
    const before = [...kept].map(letter);
    expect(before.every((id) => id !== undefined)).toBe(true);
    expect(markdownOf(editedNote(doc, edit))).toBe(expected);
    expect([...kept].map(letter)).toEqual(before);
  });

  test("refuses adding a table column and says what to do instead", () => {
    const markdown = TABLE;
    const edit = {
      find: "| a   | b   |\n| --- | --- |",
      replacement: "| a   | b   | z   |\n| --- | --- | --- |",
    };
    const said = "adding or removing a table column";

    expect(() => documentEditUpdate(state(sequenceNote(markdown)), edit, open)).toThrow(said);
  });

  test("keeps a peer's edit to a cell that an edit to parts of several cells would retype", () => {
    const COLUMNS = "| col1  | col2 | col3  |\n| ----- | ---- | ----- |\n| alpha | beta | gamma |";
    for (const [peer, expected] of [
      [
        { find: "beta", replacement: "BEta" },
        "| col1  | col2 | col3  |\n| ----- | ---- | ----- |\n| alpha | BEta | gamma |\n",
      ],
      [
        { find: "beta", replacement: "bXeta" },
        "| col1  | col2  | col3  |\n| ----- | ----- | ----- |\n| alpha | bXeta | gamma |\n",
      ],
    ] as const) {
      const doc = sequenceNote(COLUMNS);
      const agent = () =>
        documentEditUpdate(state(doc), { find: "ta | gam", replacement: "TA | GAM" }, open);
      expect(agent).toThrow("editing parts of several table cells");
      expect(markdownOf(editedNote(doc, peer))).toBe(expected);
    }
  });

  test("refuses formatting a note can't hold together, and keeps bold around inline items", () => {
    const link = "[`npm install`](https://docs.example/install)";
    expect(() =>
      documentEditUpdate(state(sequenceNote("Run it.")), { find: "it", replacement: link }, open),
    ).toThrow("a link on inline code");
    const edit = { find: "it", replacement: "**[[Wiki]]** and **a  \nb**" };
    expect(markdownOf(editedNote(sequenceNote("Run it."), edit))).toBe(
      "Run [[Wiki]] and **a**  \n**b**.\n",
    );
  });

  test("refuses to read or edit a note in format 1, and says dohc rebuilds it", () => {
    const old = oldFormatNote("Hi");
    expect(() => documentMarkdownOf(old)).toThrow("rebuilds it");
    expect(() => documentMarkdown(state(old))).toThrow("rebuilds it");
    expect(() => documentEditUpdate(state(old), { find: "Hi", replacement: "Bye" }, open)).toThrow(
      "older note format",
    );
    expect(() => documentEditUpdate(state(old), { replacement: "More" }, closed)).toThrow(
      "older note format",
    );
  });

  const PAST =
    /^dohc can't save this edit in a live note, so nothing changed\. .*\d.*\. Split it into smaller edits\.$/;

  test("names the limit an edit is past", () => {
    const doc = sequenceNote("Top.");
    expect(() =>
      documentEditUpdate(state(doc), { replacement: "w\n\n".repeat(30_000) }, open),
    ).toThrow(PAST);
  });
});
