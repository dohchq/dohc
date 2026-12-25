import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import { createHash } from "node:crypto";
import type { JSONContent } from "@tiptap/core";
import {
  createLiveMarkdownJournalValidator,
  createLiveMarkdownRegistrationValidator,
} from "./liveDocumentValidation.js";
import {
  formatOneNote,
  markdownToYDoc,
  yDocToMarkdown,
  serializeRichdocBody,
  parseRichdocMarkdown,
  getDohcProseMirrorSchema,
} from "./import-export.js";

const corpus = JSON.parse(
  readFileSync(
    new URL("../../../tools/rust-engine-program/nested-markdown-contract.json", import.meta.url),
    "utf8",
  ),
) as {
  cases: Array<{
    name: string;
    source: string;
    canonical?: string;
    rereadCanonical?: string;
    sourceCanonical?: string;
    projectedCanonical?: string;
    witnessSeed?: boolean;
    foldRefuse?: boolean;
    refuse?: boolean;
    projected?: boolean;
    rustBase64?: string;
    stableTree?: boolean;
    itemSpaces?: number;
    later?: boolean;
    interrupts?: boolean;
    inItem?: boolean;
    markedStart?: { type: string; attrs?: Record<string, string | null> };
    markedText?: string;
  }>;
};
it.each(corpus.cases.filter((item) => item.markedStart))(
  "serializes marked leading spaces for $name",
  (item) => {
    const root = parseRichdocMarkdown(item.source, "projection");
    let paragraph: JSONContent = root;
    while (paragraph.type !== "paragraph") paragraph = paragraph.content![0];
    paragraph.content = [{ type: "text", text: item.markedText!, marks: [item.markedStart!] }];
    expect(`${serializeRichdocBody(root)}\n`).toBe(item.canonical);
    expect(parseRichdocMarkdown(serializeRichdocBody(root), "projection")).toEqual(
      parseRichdocMarkdown(item.source, "projection"),
    );
  },
);
it.each(corpus.cases)("shares the nested Markdown contract for $name", (item) => {
  if (item.refuse) {
    expect(() => formatOneNote(item.source)).toThrow(/not representable/);
    return;
  }
  const doc = formatOneNote(item.source, { reading: item.projected ? "projection" : "source" });
  try {
    expect(yDocToMarkdown(doc)).toBe(item.sourceCanonical ?? item.canonical);
  } finally {
    doc.destroy();
  }
});

it.each(corpus.cases.filter((item) => item.stableTree))(
  "preserves the native and desktop tree for $name",
  (item) => {
    const schema = getDohcProseMirrorSchema();
    const original = schema
      .nodeFromJSON(parseRichdocMarkdown(item.source, item.projected ? "projection" : "source"))
      .toJSON();
    expect(
      schema.nodeFromJSON(parseRichdocMarkdown(item.canonical!, "projection")).toJSON(),
    ).toEqual(original);
    if (item.itemSpaces) {
      const children = original.content[0].content[0].content;
      expect(children.map((node: { type: string }) => node.type)).toEqual(
        item.later ? ["paragraph", "paragraph", "blockquote"] : ["paragraph", "blockquote"],
      );
      expect(children[item.later ? 1 : 0].content[0].text).toBe(
        " ".repeat(item.itemSpaces) + "literal",
      );
    }
    if (item.interrupts !== undefined) {
      const blocks = item.inItem ? original.content[0].content[0].content : original.content;
      expect(blocks.map((node: { type: string }) => node.type)).toEqual(
        item.interrupts ? ["paragraph", "orderedList"] : ["paragraph"],
      );
    }
    const replay = new Y.Doc();
    try {
      Y.applyUpdate(replay, Buffer.from(item.rustBase64!, "base64"));
      expect(
        yXmlFragmentToProseMirrorRootNode(replay.getXmlFragment("body"), schema).toJSON(),
      ).toEqual(original);
    } finally {
      replay.destroy();
    }
  },
);

const policy = {
  maxStructVisits: 1_000_000,
  maxValueNodeVisits: 5_000_000,
  maxDecodedPayloadByteVisits: 100_000_000,
  maxStructClientGroupVisits: 1_000_000,
  maxDeleteClientGroupVisits: 1_000_000,
  maxDeleteIntervalVisits: 1_000_000,
  maxIndexOperations: 10_000_000,
};
const registration = createLiveMarkdownRegistrationValidator(policy);
const journal = createLiveMarkdownJournalValidator(policy);
const document = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "lineage",
};
it.each(
  corpus.cases.filter(
    (item) =>
      [
        "flat",
        "mixed",
        "task-casing",
        "fence-in-item",
        "quote-in-item",
        "table-in-item",
        "collection-record",
      ].includes(item.name) || item.witnessSeed,
  ),
)("validates the Rust-seeded $name on the wire", (item) => {
  const checkpoint = Buffer.from(item.rustBase64!, "base64");
  const replay = new Y.Doc();
  try {
    Y.applyUpdate(replay, checkpoint);
    expect(replay.getMap("meta").get("schemaVersion")).toBe(1);
    expect(yDocToMarkdown(replay)).toBe(item.canonical);
    const input = { document, currentPath: "tasks/record.md", checkpoint };
    expect(replay.getMap("meta").has("dohcMarkdownSource")).toBe(!!item.witnessSeed);
    const expectedMarkdown = item.witnessSeed ? item.source : item.canonical!;
    const verdict = registration(input);
    expect(verdict, JSON.stringify(verdict)).toMatchObject({
      kind: "accepted",
      evidence: { projectedMarkdown: expectedMarkdown },
    });
    expect(
      journal({ ...input, suffix: [], candidate: Y.encodeStateAsUpdate(replay) }),
    ).toMatchObject({
      kind: "accepted",
      evidence: {
        projectedMarkdownSha256: createHash("sha256").update(expectedMarkdown).digest("hex"),
      },
    });
  } finally {
    replay.destroy();
  }
});

it.each(corpus.cases.filter((item) => item.name.startsWith("r24-")))(
  "keeps Marked item boundaries for $name in projected reading",
  (item) => {
    const doc = markdownToYDoc(item.source, { reading: "projection" });
    try {
      expect(yDocToMarkdown(doc)).toBe(
        (item as typeof item & { projectedCanonical: string }).projectedCanonical,
      );
    } finally {
      doc.destroy();
    }
  },
);

it.each(corpus.cases.filter((item) => item.name.startsWith("r25-")))(
  "keeps round 25 boundaries for $name in projected reading",
  (item) => {
    if (item.refuse) {
      expect(() => markdownToYDoc(item.source, { reading: "projection" })).toThrow(
        /not representable/,
      );
      return;
    }
    const doc = markdownToYDoc(item.source, { reading: "projection" });
    try {
      expect(yDocToMarkdown(doc)).toBe(
        (item as typeof item & { projectedCanonical: string }).projectedCanonical,
      );
    } finally {
      doc.destroy();
    }
  },
);

it.each(corpus.cases.filter((item) => item.rereadCanonical))(
  "pins the one-time canonical reread for $name",
  (item) => {
    for (const reading of ["source", "projection"] as const) {
      const second = serializeRichdocBody(parseRichdocMarkdown(item.canonical!, reading));
      expect(second).toBe(item.rereadCanonical);
      expect(serializeRichdocBody(parseRichdocMarkdown(second, reading))).toBe(second);
    }
  },
);

it.each(corpus.cases.filter((item) => item.name.startsWith("r26-")))(
  "keeps round 26 boundaries for $name in projected reading",
  (item) => {
    const doc = markdownToYDoc(item.source, { reading: "projection" });
    try {
      expect(yDocToMarkdown(doc)).toBe(item.projectedCanonical ?? item.canonical);
    } finally {
      doc.destroy();
    }
  },
);
