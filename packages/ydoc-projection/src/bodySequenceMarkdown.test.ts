import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { newBodyWeight, writeNewBody } from "./bodySequenceWriter.js";
import { engineReadOfFrontmatter } from "./frontmatter-map.js";
import { parseFrontmatter } from "./frontmatter.js";
import {
  getDohcProseMirrorSchema,
  markdownToYDoc,
  NoteDoesNotFitError,
  parseRichdocMarkdown,
  yDocToMarkdown,
} from "./import-export.js";
import { createLiveMarkdownRegistrationValidator } from "./liveDocumentValidation.js";
import {
  fitsNewNote,
  liveNoteWeight,
  MAX_PROJECTION_BYTES,
  MAX_PROJECTION_NODES,
  type NewNoteCounts,
  SAVE_VISITS_OUTSIDE_A_MARK,
  SAVE_VISITS_PER_READ,
  WORKER_LIVE_VALIDATION_POLICY,
} from "./liveValidationPolicy.js";
import * as ordered from "./orderedLiveUpdateCut.js";
import {
  type OrderedLiveUpdateCutUsage,
  readLiveUpdateAsTheCutDoes,
} from "./orderedLiveUpdateCut.js";
import {
  BODY_SEQUENCE_SCHEMA_VERSION,
  holdsBodySequence,
  storedValue,
} from "./bodySequenceStore.js";

const schema = getDohcProseMirrorSchema();
const register = createLiveMarkdownRegistrationValidator(WORKER_LIVE_VALIDATION_POLICY);

const made: Y.Doc[] = [];
afterEach(() => {
  for (const doc of made.splice(0)) doc.destroy();
});

const CLIENT = 7;
const kept = (doc: Y.Doc) => {
  made.push(doc);
  return doc;
};
const inFormat2 = (markdown: string) =>
  kept(markdownToYDoc(markdown, { clientID: CLIENT, reading: "source" }));
const byNumber = (_container: unknown, index: number) => index.toString(36);
const marker = (doc: Y.Doc) => storedValue(doc.share.get("meta"), "schemaVersion");

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function registered(doc: Y.Doc) {
  const checkpoint = Y.encodeStateAsUpdate(doc);
  const result = register({
    document: {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId: "object",
      lineageClaimId: sha(checkpoint),
    },
    currentPath: "notes/made.md",
    checkpoint,
  });
  return result.kind === "accepted"
    ? { kind: "accepted", markdown: result.evidence.projectedMarkdown }
    : { kind: `refused: ${result.reason}` };
}

function registeredWithVisits(doc: Y.Doc) {
  const actual = ordered.validateRegistrationCutForProjection;
  let usage: OrderedLiveUpdateCutUsage | undefined;
  const registration = vi
    .spyOn(ordered, "validateRegistrationCutForProjection")
    .mockImplementation((...args) => {
      const result = actual(...args);
      if (result.kind !== "accepted") return result;
      const finish = result.cut.finishAfterProjection;
      return {
        ...result,
        cut: {
          ...result.cut,
          finishAfterProjection: () => {
            const finished = finish();
            if (finished.kind === "accepted") usage = finished.usage;
            return finished;
          },
        },
      };
    });
  try {
    return { registered: registered(doc), usage };
  } finally {
    registration.mockRestore();
  }
}

function saveVisits(doc: Y.Doc): OrderedLiveUpdateCutUsage {
  const { registered, usage } = registeredWithVisits(doc);
  expect(registered.kind).toBe("accepted");
  return usage!;
}

function oneRead(doc: Y.Doc): OrderedLiveUpdateCutUsage {
  const read = readLiveUpdateAsTheCutDoes(
    Y.encodeStateAsUpdate(doc),
    WORKER_LIVE_VALIDATION_POLICY,
  );
  if (read.kind === "refused") throw new Error(read.reason);
  return read.usage;
}

const parsedBody = (markdown: string) =>
  schema.nodeFromJSON(
    parseRichdocMarkdown(parseFrontmatter(markdown, markdown.includes("\r\n")).body, "source"),
  );

function formatTwoProperties(): Y.Doc {
  const doc = kept(new Y.Doc());
  doc.getMap("meta").set("schemaVersion", BODY_SEQUENCE_SCHEMA_VERSION);
  return doc;
}

const saveVisitsOf = (outside: number, inside: number, perRead: number) =>
  SAVE_VISITS_OUTSIDE_A_MARK * outside + perRead * inside;

function expectTheCountsOfWhatIsWritten(markdown: string): void {
  const parsed = parsedBody(markdown);
  const counts = newBodyWeight(schema, parsed, byNumber)!;
  const bare = formatTwoProperties();
  const alone = formatTwoProperties();
  writeNewBody(schema, alone, parsed, byNumber);
  const added = <T extends object>(of: (doc: Y.Doc) => T) => {
    const [whole, properties] = [of(alone), of(bare)];
    return (key: keyof T) => (whole[key] as number) - (properties[key] as number);
  };
  const weight = added(liveNoteWeight);
  expect([counts.structs, counts.elements]).toEqual([weight("structs"), weight("elements")]);
  const read = added(oneRead);
  expect([
    counts.structs,
    counts.values + counts.markValues,
    counts.bytes + counts.markBytes,
  ]).toEqual([read("structVisits"), read("valueNodeVisits"), read("decodedPayloadByteVisits")]);
  const saved = added(saveVisits);
  expect([
    SAVE_VISITS_PER_READ.maxStructVisits * counts.structs,
    saveVisitsOf(counts.values, counts.markValues, SAVE_VISITS_PER_READ.maxValueNodeVisits),
    saveVisitsOf(counts.bytes, counts.markBytes, SAVE_VISITS_PER_READ.maxDecodedPayloadByteVisits),
  ]).toEqual([saved("structVisits"), saved("valueNodeVisits"), saved("decodedPayloadByteVisits")]);
}

function expectNoteRoundTrip(markdown: string): string {
  const second = inFormat2(markdown);
  expect(holdsBodySequence(second)).toBe(true);
  expect(second.share.has("body")).toBe(false);
  expectTheCountsOfWhatIsWritten(markdown);
  const written = yDocToMarkdown(second);
  expect(registered(second)).toEqual({ kind: "accepted", markdown: written });
  return written;
}

type Fixture = { name: string } & ({ markdown: string } | { markdownNotCompared: string });
const fixtures = (
  JSON.parse(
    readFileSync(new URL("./fixtures/body-sequence.json", import.meta.url), "utf8"),
  ) as Fixture[]
).flatMap((fixture) => ("markdown" in fixture ? [[fixture.name, fixture.markdown] as const] : []));

const NOT_GIVEN_BACK: Record<string, string> = {
  "every block that holds no blocks":
    "an empty heading above an empty paragraph is written as blank lines, which read as one empty paragraph",
  "what a tableCell holds": "a quote in a table cell is written on one row, where > reads as text",
  "what a tableHeader holds":
    "a quote in a table cell is written on one row, where > reads as text",
  "every attribute as numbers, as BigInt and as values a reader repairs":
    "a list stored as loose whose items hold one paragraph each reads back as a tight list",
  "links written short, and links whose spelling a writer cannot keep":
    "a file read today keeps no link's short spelling, so its short links come back in brackets",
  "punctuation typed as text, beside every escape":
    "a file read today keeps no punctuation typed as text, so its references come back as the characters",
};

const WRITTEN_FILE = new URL("./fixtures/body-sequence-written.json", import.meta.url);
const EVERY_PROPERTY = [
  "---",
  "title: Trip",
  "count: 3",
  "big: 12345678901234567890",
  "done: true",
  "nothing: null",
  "tags:",
  "  - a",
  "  - 12345678901234567890",
  "place:",
  "  city: Lisbon",
  "  days: [1, 2]",
  "---",
  "",
  "Body",
  "",
].join("\n");

describe("the notes made in format 2 from each fixture's Markdown", () => {
  it("are kept with the nodes and bytes of text the engine's Markdown writer spends reading each", () => {
    const notes = [
      ...fixtures,
      ["properties of each kind Markdown gives", EVERY_PROPERTY] as const,
    ];
    const written = notes.map(([name, markdown]) => {
      const counts = newBodyWeight(schema, parsedBody(markdown), byNumber)!;
      const doc = inFormat2(markdown);
      expect(marker(doc)).toBe(BODY_SEQUENCE_SCHEMA_VERSION);
      const read = oneRead(doc);
      return {
        name,
        update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
        engineNodes: counts.engineNodes,
        engineBytes: counts.engineBytes,
        noteNodes: counts.engineNodes + engineReadOfFrontmatter(doc.getMap("frontmatter")).nodes,
        ...liveNoteWeight(doc),
        valueNodeVisits: read.valueNodeVisits,
        decodedPayloadByteVisits: read.decodedPayloadByteVisits,
      };
    });
    expect(written.at(-1)!.noteNodes).toBeGreaterThan(written.at(-1)!.engineNodes);
    if (process.env.BODY_SEQUENCE_WRITE_FIXTURES === "1")
      writeFileSync(WRITTEN_FILE, `${JSON.stringify(written, null, 2)}\n`);
    expect(JSON.parse(readFileSync(WRITTEN_FILE, "utf8"))).toEqual(written);
  });
});

describe("the Markdown each stored fixture note is written as, read into a format-2 note", () => {
  it.each(fixtures)("%s: round-trips through Markdown and registers", (name, markdown) => {
    const written = expectNoteRoundTrip(markdown);
    if (!Object.hasOwn(NOT_GIVEN_BACK, name)) expect(written).toBe(markdown);
    else expect(written).not.toBe(markdown);
  });
});

describe("what format 2 cannot hold", () => {
  it.each([
    ["inline code under a link", "Run [`npm install`](https://docs.example/install) first.\n"],
  ])("refuses %s", (_what, markdown) => {
    expect(newBodyWeight(schema, parsedBody(markdown), byNumber)).toBeNull();
    expect(() => inFormat2(markdown)).toThrow(NoteDoesNotFitError);
  });
});

describe("a note made in format 2 only where the save's check and the engine's Markdown writer take it with its source text", () => {
  it("is refused one value, one byte of text, one engine node or one key sort past each limit", () => {
    const none: NewNoteCounts = {
      structs: 0,
      elements: 0,
      rootEntries: 0,
      keySorts: 0,
      astral: 0,
      values: 0,
      markValues: 0,
      bytes: 0,
      markBytes: 0,
      engineNodes: 0,
      engineBytes: 0,
    };
    const fits = (counts: Partial<NewNoteCounts>) =>
      fitsNewNote({ ...none, ...counts }, WORKER_LIVE_VALIDATION_POLICY);
    const { maxValueNodeVisits, maxDecodedPayloadByteVisits } = WORKER_LIVE_VALIDATION_POLICY;
    expect(4 * 1_250_000).toBe(maxValueNodeVisits);
    expect([fits({ values: 1_250_000 }), fits({ values: 1_250_001 })]).toEqual([true, false]);
    expect(4 * 3 + 7 * 714_284).toBe(maxValueNodeVisits);
    expect([
      fits({ values: 3, markValues: 714_284 }),
      fits({ values: 4, markValues: 714_284 }),
    ]).toEqual([true, false]);
    expect(4 * 4 + 7 * 14_285_712).toBe(maxDecodedPayloadByteVisits);
    expect([
      fits({ bytes: 4, markBytes: 14_285_712 }),
      fits({ bytes: 5, markBytes: 14_285_712 }),
    ]).toEqual([true, false]);
    expect([
      fits({ engineNodes: MAX_PROJECTION_NODES }),
      fits({ engineNodes: MAX_PROJECTION_NODES + 1 }),
    ]).toEqual([true, false]);
    expect([
      fits({ engineBytes: MAX_PROJECTION_BYTES }),
      fits({ engineBytes: MAX_PROJECTION_BYTES + 1 }),
    ]).toEqual([true, false]);
    expect([fits({ keySorts: 30_286_363 }), fits({ keySorts: 30_286_364 })]).toEqual([true, false]);
  });
});
