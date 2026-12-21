// @vitest-environment jsdom
import { AddMarkStep, RemoveMarkStep, ReplaceStep, Transform } from "@tiptap/pm/transform";
import { Fragment, Slice } from "@tiptap/pm/model";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createBodyReader } from "./bodySequenceReading.js";
import { BLOCK_ELEMENT, BODY_CONTAINERS_FIELD, BODY_SEQUENCE_FIELD } from "./bodySequenceStore.js";
import { readBodySequence } from "./bodySequenceYjs.js";
import { bodySequenceChangeLimit, bodySequenceChangeRefusal } from "./bodySequenceIntake.js";
import {
  giveBoundaries,
  howToWriteOrWhy,
  linesBroughtIntoBeing,
  linesWithNoBoundary,
  sizeLimitPast,
  writeTransaction,
  type BodyWriting,
} from "./bodySequenceWriting.js";
import { getDohcProseMirrorSchema, markdownToYDoc } from "./import-export.js";
import { WORKER_LIVE_VALIDATION_POLICY } from "./liveValidationPolicy.js";

const schema = getDohcProseMirrorSchema();

function makeWriting(doc: Y.Doc): BodyWriting {
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  const containers = doc.getMap(BODY_CONTAINERS_FIELD);
  return { sequence, reader: createBodyReader(schema, sequence, containers) };
}

function runWithTrialSpy(
  writing: BodyWriting,
  txs: readonly Transform[],
  trial: "window" | "note",
) {
  const copies = new Set<Y.Doc>();
  const orig = Y.Doc.prototype.getText;
  const spy = vi.spyOn(Y.Doc.prototype, "getText").mockImplementation(function (
    this: Y.Doc,
    name?: string,
  ) {
    if (this !== writing.sequence.doc) copies.add(this);
    return orig.call(this, name);
  });
  try {
    const result = howToWriteOrWhy(writing, txs, trial);
    return { result, trialDocs: copies.size };
  } finally {
    spy.mockRestore();
  }
}

function summarizePlan(how: ReturnType<typeof howToWriteOrWhy>) {
  if ("refused" in how) return { refused: how.refused };
  return {
    lines: how.lines,
    steps: how.transactions.map((tx) => tx.steps.length),
  };
}

/**
 * Differentially compares `"window"` (fast path eligible) against `"note"` (full-note trial oracle),
 * and when accepted executes the real write on a fresh copy asserting full CRDT/intake soundness.
 */
function assertDifferentialEquivalence(
  doc: Y.Doc,
  buildTxs: (base: ReturnType<BodyWriting["reader"]["reading"]>["doc"]) => Transform[],
  options: { expectFastPath?: boolean } = {},
) {
  const writing = makeWriting(doc);
  const base = writing.reader.reading().doc;
  const txs = buildTxs(base);

  const noteRun = runWithTrialSpy(writing, txs, "note");
  const windowRun = runWithTrialSpy(writing, txs, "window");

  expect(summarizePlan(windowRun.result)).toEqual(summarizePlan(noteRun.result));
  if (options.expectFastPath === true) {
    expect(windowRun.trialDocs).toBe(0);
  } else if (options.expectFastPath === false) {
    expect(windowRun.trialDocs).toBeGreaterThan(0);
  }

  if (!("refused" in windowRun.result)) {
    const plan = windowRun.result;
    const clone = new Y.Doc({ gc: false });
    Y.applyUpdate(clone, Y.encodeStateAsUpdate(doc));
    clone.clientID = doc.clientID;
    const live = makeWriting(clone);
    const updates: Uint8Array[] = [];
    clone.on("update", (u: Uint8Array) => updates.push(u));
    const had = linesWithNoBoundary(live);
    if (plan.lines.length > 0) {
      clone.transact(() => giveBoundaries(live, plan.lines));
    }
    let wrote = false;
    clone.transact(() => {
      wrote = plan.transactions.every((tx) => writeTransaction(live, tx));
    });
    expect(wrote).toBe(true);
    const finalDoc = txs.at(-1)!.doc;
    expect(readBodySequence(schema, clone).eq(finalDoc)).toBe(true);
    expect(linesBroughtIntoBeing(had, linesWithNoBoundary(live))).toEqual([]);

    // Verify every emitted update passes room limits and intake rules
    const checkDoc = new Y.Doc({ gc: false });
    Y.applyUpdate(checkDoc, Y.encodeStateAsUpdate(doc));
    for (const u of updates) {
      expect(sizeLimitPast(u)).toBeUndefined();
      expect(bodySequenceChangeLimit(u, WORKER_LIVE_VALIDATION_POLICY)).toBeUndefined();
      const refusal = bodySequenceChangeRefusal(checkDoc, u, () => Y.applyUpdate(checkDoc, u), {
        policy: WORKER_LIVE_VALIDATION_POLICY,
        metadata: () => true,
      });
      expect(refusal).toBeUndefined();
    }
    checkDoc.destroy();
    clone.destroy();
  }
}

describe("bodySequence inline fast path & copyOfWindow marks equivalence", () => {
  it("takes the zero-trial fast path for ordinary inline edits in paragraphs, headings, lists, tables, code blocks, and tombstones", () => {
    const md = [
      "# Heading One",
      "",
      "Plain paragraph with **bold** and *italic* and [a link](https://example.com) and emoji 😀.",
      "",
      "- Item one",
      "- Item two",
      "",
      "| A | B |",
      "| --- | --- |",
      "| cell 1 | cell 2 |",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "",
    ].join("\n");
    const doc = markdownToYDoc(md, { clientID: 7 });
    const seq = doc.getText(BODY_SEQUENCE_FIELD);
    // Scatter tombstones before editing
    doc.transact(() => {
      for (let i = 0; i < 40; i++) {
        const at = Math.min(seq.length - 1, i * 3 + 1);
        seq.insert(at, "t");
        seq.delete(at, 1);
      }
    });

    // Insert inside heading
    assertDifferentialEquivalence(
      doc,
      (base) => [new Transform(base).insert(3, schema.text("X"))],
      {
        expectFastPath: true,
      },
    );
    // Insert & delete inside paragraph (around emoji surrogate pair)
    let emojiPos = -1;
    makeWriting(doc)
      .reader.reading()
      .doc.descendants((node, pos) => {
        if (node.isText && node.text?.includes("😀")) {
          emojiPos = pos + node.text.indexOf("😀");
          return false;
        }
        return emojiPos < 0;
      });
    expect(emojiPos).toBeGreaterThan(0);
    assertDifferentialEquivalence(
      doc,
      (base) => [new Transform(base).insert(emojiPos, schema.text("🎉"))],
      { expectFastPath: true },
    );
    assertDifferentialEquivalence(
      doc,
      (base) => [new Transform(base).delete(emojiPos, emojiPos + 2)],
      { expectFastPath: true },
    );
    // Splitting a surrogate pair must NOT take the fast path
    assertDifferentialEquivalence(
      doc,
      (base) => [new Transform(base).insert(emojiPos + 1, schema.text("a"))],
      { expectFastPath: false },
    );
    // Inverted ReplaceStep range (from > to) must NOT take the fast path
    {
      const invertedDoc = markdownToYDoc("abcdef\n", { clientID: 19 });
      assertDifferentialEquivalence(
        invertedDoc,
        (base) => {
          const tr = new Transform(base);
          tr.step(new ReplaceStep(5, 2, new Slice(Fragment.from(schema.text("x")), 0, 0)));
          tr.insert(10, schema.text("y"));
          return [tr];
        },
        { expectFastPath: false },
      );
      invertedDoc.destroy();
    }
    // Insert inside list item
    let listPos = -1;
    let tablePos = -1;
    let codePos = -1;
    makeWriting(doc)
      .reader.reading()
      .doc.descendants((node, pos) => {
        if (node.isText && node.text === "Item two") listPos = pos + 4;
        if (node.isText && node.text === "cell 2") tablePos = pos + 3;
        if (node.isText && node.text === "const x = 1;") codePos = pos + 5;
      });
    assertDifferentialEquivalence(
      doc,
      (base) => [new Transform(base).insert(listPos, schema.text(" edited"))],
      { expectFastPath: true },
    );
    assertDifferentialEquivalence(
      doc,
      (base) => [new Transform(base).insert(tablePos, schema.text(" edited"))],
      { expectFastPath: true },
    );
    assertDifferentialEquivalence(
      doc,
      (base) => [new Transform(base).insert(codePos, schema.text("2"))],
      { expectFastPath: true },
    );
    // AddMarkStep and RemoveMarkStep inside paragraph
    assertDifferentialEquivalence(
      doc,
      (base) => [
        new Transform(base).step(
          new AddMarkStep(emojiPos - 6, emojiPos - 1, schema.marks.bold!.create()),
        ),
      ],
      { expectFastPath: true },
    );
    assertDifferentialEquivalence(
      doc,
      (base) => [
        new Transform(base).step(
          new RemoveMarkStep(emojiPos - 6, emojiPos - 1, schema.marks.bold!.create()),
        ),
      ],
      { expectFastPath: true },
    );
    // Multi-step dispatch within the same textblock (replace + mark)
    assertDifferentialEquivalence(
      doc,
      (base) => {
        const tr = new Transform(base);
        tr.insert(listPos, schema.text("abc"));
        tr.step(new AddMarkStep(listPos, listPos + 3, schema.marks.italic!.create()));
        return [tr];
      },
      { expectFastPath: true },
    );
    // Deleting all text in a textblock (making it empty)
    assertDifferentialEquivalence(
      doc,
      (base) => [new Transform(base).delete(tablePos - 3, tablePos + 3)],
      { expectFastPath: true },
    );
    // Structural split (Enter) must NOT take the fast path
    assertDifferentialEquivalence(doc, (base) => [new Transform(base).split(listPos)], {
      expectFastPath: false,
    });

    doc.destroy();
  });

  it("falls back to trial and matches the full-note oracle on adversarial oversized stored formats", () => {
    // Case 1: 12,000-char URL + 200 alternating plain/bold chars in one step
    {
      const url = "https://example.com/" + "a".repeat(12_000);
      const doc = markdownToYDoc(`[ab](${url})\n`, { clientID: 11 });
      const runs = Array.from({ length: 200 }, (_, i) =>
        schema.text("x", i % 2 === 0 ? [] : [schema.marks.bold!.create()]),
      );
      assertDifferentialEquivalence(
        doc,
        (base) => [
          new Transform(base).step(
            new ReplaceStep(2, 2, new Slice(Fragment.fromArray(runs), 0, 0)),
          ),
        ],
        { expectFastPath: false },
      );
      doc.destroy();
    }

    // Case 2: Schema-recognized mark key holding huge extra attribute invisible to ProseMirror
    {
      const doc = markdownToYDoc("abcd\n", { clientID: 12 });
      const seq = doc.getText(BODY_SEQUENCE_FIELD);
      seq.format(1, 4, { bold: { extra: "x".repeat(750_000) } });
      assertDifferentialEquivalence(
        doc,
        (base) => {
          const tr = new Transform(base);
          tr.insert(2, schema.text("1"));
          tr.insert(4, schema.text("2"));
          tr.insert(6, schema.text("3"));
          return [tr];
        },
        { expectFastPath: false },
      );
      doc.destroy();
    }

    // Case 3: Code block carrying hidden large link ContentFormat in Y.Text
    {
      const doc = markdownToYDoc("```txt\nhello\n```\n", { clientID: 13 });
      const seq = doc.getText(BODY_SEQUENCE_FIELD);
      seq.format(1, 5, { link: { href: "https://example.com/" + "b".repeat(100_000) } });
      assertDifferentialEquivalence(
        doc,
        (base) => [new Transform(base).insert(3, schema.text("z"))],
        { expectFastPath: false },
      );
      doc.destroy();
    }
  });

  it("falls back on hidden unknown atoms, excessive live ContentFormat items, inline atom deletes, foreign formats, and bare/spill lines", () => {
    // Hidden unknown XmlElement between shown letters -> line.length !== 1 + node.content.size
    {
      const doc = markdownToYDoc("ab\n", { clientID: 21 });
      const seq = doc.getText(BODY_SEQUENCE_FIELD);
      seq.insertEmbed(2, new Y.XmlElement("unknownWidget"), {});
      assertDifferentialEquivalence(doc, (base) => [new Transform(base).delete(1, 3)], {
        expectFastPath: false,
      });
      doc.destroy();
    }

    // > 64 live ContentFormat items in one line
    {
      const doc = markdownToYDoc("a".repeat(200) + "\n", { clientID: 22 });
      const seq = doc.getText(BODY_SEQUENCE_FIELD);
      doc.transact(() => {
        for (let i = 0; i < 80; i++) {
          seq.format(1 + i * 2, 1, { bold: {} });
        }
      });
      assertDifferentialEquivalence(
        doc,
        (base) => [
          new Transform(base).step(new RemoveMarkStep(1, 160, schema.marks.bold!.create())),
        ],
        { expectFastPath: false },
      );
      doc.destroy();
    }

    // Deleting an inline atom (hardBreak)
    {
      const doc = markdownToYDoc("one\\\ntwo\n", { clientID: 23 });
      let breakPos = -1;
      makeWriting(doc)
        .reader.reading()
        .doc.descendants((node, pos) => {
          if (node.type.name === "hardBreak") {
            breakPos = pos;
            return false;
          }
          return breakPos < 0;
        });
      expect(breakPos).toBeGreaterThan(0);
      assertDifferentialEquivalence(
        doc,
        (base) => [new Transform(base).delete(breakPos, breakPos + 1)],
        { expectFastPath: false },
      );
      doc.destroy();
    }

    // Foreign ContentFormat key -> both 1A and 1B fall back cleanly
    {
      const doc = markdownToYDoc("First line\n\nSecond line\n", { clientID: 24 });
      const seq = doc.getText(BODY_SEQUENCE_FIELD);
      seq.format(1, 5, { customUnknownMark: { big: "ok" } });
      assertDifferentialEquivalence(
        doc,
        (base) => [new Transform(base).insert(base.content.size - 2, schema.text("!"))],
        { expectFastPath: false },
      );
      assertDifferentialEquivalence(
        doc,
        (base) => [new Transform(base).split(base.content.size - 3)],
        { expectFastPath: false },
      );
      doc.destroy();
    }

    // Text before first boundary (no boundary of its own) -> must fall back and give boundary
    {
      const doc = new Y.Doc({ gc: false });
      doc.getMap("meta").set("schemaVersion", 2);
      const seq = doc.getText(BODY_SEQUENCE_FIELD);
      doc.getMap(BODY_CONTAINERS_FIELD);
      seq.insert(0, "Bare line");
      const b = new Y.XmlElement<Record<string, object | string | number | boolean | null>>(
        BLOCK_ELEMENT,
      );
      b.setAttribute("type", "paragraph");
      b.setAttribute("path", []);
      seq.insertEmbed(seq.length, b, {});
      seq.insert(seq.length, "Bounded line");
      assertDifferentialEquivalence(
        doc,
        (base) => [new Transform(base).insert(3, schema.text("x"))],
        { expectFastPath: false },
      );
      doc.destroy();
    }
  });

  it("keeps cached line.marks identical to a full prefix walk across remote format edits, null resets, boundary deletes, and rebuilds", () => {
    const doc = markdownToYDoc("Alpha\n\nBeta\n\nGamma\n\nDelta\n", { clientID: 31 });
    const writing = makeWriting(doc);
    const seq = writing.sequence;

    const assertMarksMatchWalk = () => {
      const reading = writing.reader.reading();
      expect(reading.hasForeignFormats).toBe(false);
      for (const line of reading.lines) {
        if (!line) continue;
        const head = line.item ?? seq._start;
        const walked = new Map<string, unknown>();
        for (let item = seq._start; item !== null && item !== head; item = item.right) {
          if (!item.deleted && item.content instanceof Y.ContentFormat) {
            walked.set(item.content.key, item.content.value);
          }
        }
        const activeCached = Object.fromEntries([...line.marks].filter(([, v]) => v !== null));
        const activeWalked = Object.fromEntries([...walked].filter(([, v]) => v !== null));
        expect(activeCached).toEqual(activeWalked);
      }
    };

    assertMarksMatchWalk();
    // Apply bold spanning multiple lines
    seq.format(1, 14, { bold: {} });
    writing.reader.touch(0, seq.length);
    assertMarksMatchWalk();
    // Reset bold with null in the middle
    seq.format(3, 6, { bold: null });
    writing.reader.touch(0, seq.length);
    assertMarksMatchWalk();
    // Delete a boundary between lines (triggers rebuildAll)
    const boundaryPos = writing.reader.reading().bases[2]!;
    seq.delete(boundaryPos, 1);
    writing.reader.touch(boundaryPos - 1, boundaryPos + 1);
    assertMarksMatchWalk();
    // Verify copyOfWindow split at end matches full-note oracle
    assertDifferentialEquivalence(
      doc,
      (base) => [new Transform(base).split(base.content.size - 3)],
      { expectFastPath: false },
    );

    doc.destroy();
  });
});
