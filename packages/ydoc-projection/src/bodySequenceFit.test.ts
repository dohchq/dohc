import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { writeNewBody } from "./bodySequenceWriter.js";
import { storedValue } from "./bodySequenceStore.js";
import {
  getDohcProseMirrorSchema,
  markdownToYDoc,
  parseRichdocMarkdown,
  yDocToMarkdown,
} from "./import-export.js";
import { createLiveMarkdownRegistrationValidator } from "./liveDocumentValidation.js";
import {
  type IndexCounts,
  newNoteIndexOperations,
  WORKER_LIVE_VALIDATION_POLICY,
} from "./liveValidationPolicy.js";

const FIT_FILE = new URL("./fixtures/body-sequence-fit.json", import.meta.url);
const CLIENT = 7;
const schema = getDohcProseMirrorSchema();
const register = createLiveMarkdownRegistrationValidator(WORKER_LIVE_VALIDATION_POLICY);
const registerWithTightIndexLimit = createLiveMarkdownRegistrationValidator({
  ...WORKER_LIVE_VALIDATION_POLICY,
  maxIndexOperations: 10,
});

type Bound = IndexCounts & { indexOperations: number };

const BOUNDS: IndexCounts[] = [
  { structs: 0, rootEntries: 0, keySorts: 0, astral: 0 },
  { structs: 1, rootEntries: 1, keySorts: 0, astral: 0 },
  { structs: 2, rootEntries: 0, keySorts: 1, astral: 1 },
  { structs: 100_000, rootEntries: 10, keySorts: 0, astral: 0 },
  { structs: 5, rootEntries: 3, keySorts: 0, astral: 500_000 },
  { structs: 96_009, rootEntries: 7, keySorts: 17_400_000, astral: 0 },
  { structs: 0, rootEntries: 0, keySorts: 30_286_363, astral: 0 },
  { structs: 131_073, rootEntries: 65_536, keySorts: 1_234_567, astral: 123_457 },
];

const sha = (text: Uint8Array | string) => createHash("sha256").update(text).digest("hex");
const formatOf = (doc: Y.Doc) => storedValue(doc.share.get("meta"), "schemaVersion");

function withItsSource(doc: Y.Doc, markdown: string): Y.Doc {
  const meta = doc.getMap("meta");
  meta.set("dohcMarkdownSource", markdown);
  meta.set("dohcMarkdownSourceSha256", sha(markdown));
  meta.set("dohcMarkdownSourceProjectionSha256", sha(yDocToMarkdown(doc)));
  return doc;
}

function registered(checkpoint: Uint8Array, registrar = register) {
  const result = registrar({
    document: {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId: "object",
      lineageClaimId: sha(checkpoint),
    },
    currentPath: "notes/made.md",
    checkpoint,
  });
  return result.kind === "accepted" ? "accepted" : result.reason;
}

describe("the index operations a new note is counted at", () => {
  it("matches the shared bound fixture", () => {
    const retained = JSON.parse(readFileSync(FIT_FILE, "utf8")) as {
      bounds: Bound[];
    };
    const bounds: Bound[] = BOUNDS.map((counts) => ({
      ...counts,
      indexOperations: newNoteIndexOperations(counts),
    }));
    expect(bounds).toEqual(retained.bounds);
    expect(bounds.map((bound) => bound.indexOperations).slice(0, 2)).toEqual([55_000, 55_123]);
  });

  it("accepts a format-2 note within the index operation limit and refuses one past it", () => {
    const markdown = "---\ntitle: Notes\n---\n## Heading\n\nSome **bold** text.\n";
    const doc = markdownToYDoc(markdown, { clientID: CLIENT });
    expect(formatOf(doc)).toBe(2);
    const checkpoint = Y.encodeStateAsUpdate(withItsSource(doc, markdown));
    doc.destroy();

    expect(registered(checkpoint)).toBe("accepted");
    expect(registered(checkpoint, registerWithTightIndexLimit)).toBe("capacity-refused");

    const handDoc = markdownToYDoc("", { clientID: CLIENT });
    const body = schema.nodeFromJSON(parseRichdocMarkdown("a\n\nb\n"));
    writeNewBody(schema, handDoc, body, (_container, index) => index.toString(36));
    const handCheckpoint = Y.encodeStateAsUpdate(
      withItsSource(handDoc, yDocToMarkdown(handDoc).slice(0, -1)),
    );
    handDoc.destroy();
    expect(registered(handCheckpoint)).toBe("accepted");
  });
});
