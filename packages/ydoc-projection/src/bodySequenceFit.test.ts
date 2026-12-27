import { createHash } from "node:crypto";
import { documentFor } from "./bodySequenceChecksTestSupport.js";
import { bounds } from "./fixtures/body-sequence-fit.json";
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
import { newNoteIndexOperations, WORKER_LIVE_VALIDATION_POLICY } from "./liveValidationPolicy.js";

const CLIENT = 7;
const schema = getDohcProseMirrorSchema();
const register = createLiveMarkdownRegistrationValidator(WORKER_LIVE_VALIDATION_POLICY);
const registerWithTightIndexLimit = createLiveMarkdownRegistrationValidator({
  ...WORKER_LIVE_VALIDATION_POLICY,
  maxIndexOperations: 10,
});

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
    document: documentFor(checkpoint),
    currentPath: "notes/made.md",
    checkpoint,
  });
  return result.kind === "accepted" ? "accepted" : result.reason;
}

describe("the index operations a new note is counted at", () => {
  it("matches the shared bound fixture", () => {
    expect(bounds).toHaveLength(8);
    for (const { indexOperations, ...counts } of bounds)
      expect(newNoteIndexOperations(counts)).toBe(indexOperations);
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
