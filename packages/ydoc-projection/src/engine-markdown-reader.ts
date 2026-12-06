import * as encoding from "lib0/encoding";
import { digest } from "lib0/hash/sha256";
import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import { readMarkdownSourceWitness } from "./artifact-markdown.js";
import { readsBodySequence } from "./bodySequenceStore.js";
import { readBodySequence } from "./bodySequenceYjs.js";
import { omitsFinalMarkdownNewline } from "./artifact-markdown-guard.js";
import {
  sameFrontmatterValue,
  FRONTMATTER_SOURCE_META_KEY,
  MARKDOWN_CRLF_META_KEY,
} from "./frontmatter.js";
import { recordFrontmatterSourceItems, writeFrontmatterMap } from "./frontmatter-map.js";
import {
  DOHC_SCHEMA_VERSION,
  deleteEmptyShells,
  formatOneNote,
  formatOneSchema,
  getDohcProseMirrorSchema,
  getDohcYDocFrontmatter,
  MarkdownCapacityError,
  MARKDOWN_READINGS,
  markdownToYDoc,
  NoteDoesNotFitError,
  yDocToMarkdown,
} from "./import-export.js";
import {
  createLiveMarkdownJournalValidator,
  isProseMirrorSchemaError,
  type LiveMarkdownRegistrationInput,
} from "./liveDocumentValidation.js";
import type { OrderedLiveUpdateCutPolicy } from "./orderedLiveUpdateCut.js";
import {
  LIVE_NOTE_CAPACITY,
  LIVE_NOTE_ELEMENT_WEIGHT,
  withinLiveNoteCapacity,
} from "./liveValidationPolicy.js";

const MAX_SOURCE_BYTES = LIVE_MARKDOWN_MAX_BYTES;
const MAX_UPDATE_BYTES = 20 * 1024 * 1024;
const utf8 = new TextEncoder();
const sha = (bytes: Uint8Array) =>
  Array.from(digest(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
const textSha = (text: string) => sha(utf8.encode(text));
const schema = getDohcProseMirrorSchema();
const root = (doc: Y.Doc) =>
  readsBodySequence(doc)
    ? readBodySequence(schema, doc)
    : yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment("body"), formatOneSchema());
function checkRoot(node: ReturnType<typeof root>): void {
  try {
    if (node.childCount > 0) node.check();
  } catch (error) {
    if (!isProseMirrorSchemaError(error)) throw error;
    throw new Refusal("invalid-schema");
  }
}

/** source must be the engine's compared snapshot, never a value read from witness metadata. */
export interface EngineMarkdownInput extends LiveMarkdownRegistrationInput {
  readonly source: Uint8Array;
  readonly nativeFold?: boolean;
}
type Reason =
  | "invalid-source"
  | "invalid-update"
  | "invalid-schema"
  | "witness-mismatch"
  | "reading-mismatch"
  | "capacity-refused"
  | "journal-refused";
type Refused = { readonly kind: "refused"; readonly reason: Reason };
interface Proof {
  readonly canonical: string;
  readonly sourceSha256: string;
  readonly sourceByteLength: number;
  readonly projectionSha256: string;
  readonly stateSha256: string;
  readonly stateVector: Uint8Array;
}
export type EngineMarkdownProof = (Proof & { readonly kind: "accepted" | "expired" }) | Refused;
export type EngineMarkdownConstruction =
  | (Proof & { readonly kind: "accepted"; readonly delta: Uint8Array })
  | Refused;
class Refusal extends Error {
  constructor(readonly reason: Reason) {
    super(reason);
  }
}
function requireReading(condition: boolean, reason: Reason): asserts condition {
  if (!condition) throw new Refusal(reason);
}
function checkInput(input: EngineMarkdownInput): { source: string; input: EngineMarkdownInput } {
  const raw = input.source;
  requireReading(raw instanceof Uint8Array, "invalid-source");
  const bytes = new Uint8Array(raw);
  requireReading(bytes.length <= MAX_SOURCE_BYTES, "invalid-source");
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new Refusal("invalid-source");
  }
  const rawCheckpoint = input.checkpoint;
  requireReading(rawCheckpoint instanceof Uint8Array, "invalid-update");
  const checkpoint = new Uint8Array(rawCheckpoint);
  requireReading(checkpoint.length > 0 && checkpoint.length <= MAX_UPDATE_BYTES, "invalid-update");
  return {
    source,
    input: {
      source: bytes,
      checkpoint,
      document: input.document,
      currentPath: input.currentPath,
      nativeFold: input.nativeFold,
    },
  };
}
// ProseMirror drops hidden Yjs state; this comparison is sound only with the strict journal check afterward.
function compareReadings(actual: Y.Doc, imported: Y.Doc): void {
  const actualRoot = root(actual),
    importedRoot = root(imported);
  checkRoot(actualRoot);
  checkRoot(importedRoot);
  requireReading(
    actualRoot.eq(importedRoot) &&
      sameFrontmatterValue(getDohcYDocFrontmatter(actual), getDohcYDocFrontmatter(imported)),
    "reading-mismatch",
  );
}
/** Checked before the heaviest work, so the refusal comes before the reader's heap fills. */
function checkCapacity(doc: Y.Doc, policy: OrderedLiveUpdateCutPolicy): void {
  requireReading(withinLiveNoteCapacity(doc, policy), "capacity-refused");
}
/** Each element is also a struct, so a source past this many elements is over capacity before it is built. */
const MAX_SOURCE_ELEMENTS = Math.floor(LIVE_NOTE_CAPACITY / (LIVE_NOTE_ELEMENT_WEIGHT + 1));
function importSource(
  source: string,
  policy: OrderedLiveUpdateCutPolicy,
  like: Y.Doc,
  reading: (typeof MARKDOWN_READINGS)[number] = MARKDOWN_READINGS[0],
): Y.Doc {
  let doc: Y.Doc;
  try {
    doc = (readsBodySequence(like) ? markdownToYDoc : formatOneNote)(source, {
      maxElements: MAX_SOURCE_ELEMENTS,
      ...reading,
    });
  } catch (error) {
    if (error instanceof MarkdownCapacityError) throw new Refusal("capacity-refused");
    if (error instanceof NoteDoesNotFitError) throw new Refusal("invalid-source");
    throw error;
  }
  try {
    checkCapacity(doc, policy);
  } catch (error) {
    doc.destroy();
    throw error;
  }
  return doc;
}
function refused(error: unknown): Refused {
  if (!(error instanceof Refusal)) throw error;
  return { kind: "refused", reason: error.reason };
}
const FOLD_PLACEHOLDER_CLIENT = 4_428_881_043_807_150;
function readerFoldClientId(vector: Uint8Array, placeholder: Uint8Array): number {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, "dohc:ydoc-reader-fold-client:v1");
  encoding.writeVarUint8Array(encoder, vector);
  encoding.writeVarUint8Array(encoder, placeholder);
  const hashed = digest(encoding.toUint8Array(encoder));
  const value = new DataView(hashed.buffer, hashed.byteOffset).getBigUint64(0) & ((1n << 53n) - 1n);
  return Math.max(1, Number(value));
}
function setIfChanged(meta: Y.Map<unknown>, key: string, value: unknown): void {
  if (meta.get(key) !== value) meta.set(key, value);
}

/** Construction requires version-1 checkpoints. Snapshot authority and the 50 KB admission cap belong to the engine. */
export function createEngineMarkdownReader(policy: OrderedLiveUpdateCutPolicy) {
  const journal = createLiveMarkdownJournalValidator(policy, true);
  function validate(
    input: EngineMarkdownInput,
    delta: Uint8Array,
    doc: Y.Doc,
    canonical: string,
    projectCanonical = false,
  ): Proof & { readonly kind: "accepted" } {
    requireReading(delta.length <= MAX_UPDATE_BYTES, "capacity-refused");
    const result = journal({
      document: input.document,
      currentPath: input.currentPath,
      checkpoint: input.checkpoint,
      suffix: [],
      candidate: delta,
    });
    if (result.kind === "refused")
      throw new Refusal(
        result.reason === "capacity-refused" ? "capacity-refused" : "journal-refused",
      );
    const sourceSha256 = sha(input.source);
    const expected = projectCanonical ? utf8.encode(canonical) : input.source;
    requireReading(
      result.evidence.projectedMarkdownSha256 === sha(expected) &&
        result.evidence.projectedMarkdownByteLength === expected.length,
      "witness-mismatch",
    );
    return {
      kind: "accepted",
      canonical,
      sourceSha256,
      sourceByteLength: input.source.length,
      projectionSha256: textSha(canonical),
      stateSha256: result.evidence.stateUpdateSha256,
      stateVector: Y.encodeStateVector(doc),
    };
  }
  function constructed<T>(
    input: EngineMarkdownInput,
    source: string,
    clientID: number | undefined,
    finish: (delta: Uint8Array, doc: Y.Doc, canonical: string, native: boolean) => T,
  ): T {
    let doc: Y.Doc | undefined, imported: Y.Doc | undefined;
    try {
      doc = new Y.Doc({ gc: false });
      if (clientID !== undefined) doc.clientID = clientID;
      Y.applyUpdate(doc, input.checkpoint);
      checkCapacity(doc, policy);
      requireReading(
        doc.getMap("meta").get("schemaVersion") === DOHC_SCHEMA_VERSION,
        "invalid-schema",
      );
      const before = Y.encodeStateVector(doc);
      const updates: Uint8Array[] = [];
      doc.on("update", (update: Uint8Array) => updates.push(update));
      // The blocks pair with the elements, and a reading leaves empty shells out.
      deleteEmptyShells(doc.getXmlFragment("body"));
      imported = importSource(source, policy, doc);
      const target = root(imported);
      checkRoot(target);
      const beforeRoot = root(doc),
        fragment = doc.getXmlFragment("body");
      // Reuse equal prefix/suffix blocks, as document-edit does outside its changed range.
      const mapping = new Map<Y.XmlElement, typeof target>();
      const elements = fragment.toArray();
      let prefix = 0,
        suffix = 0;
      while (
        prefix < Math.min(beforeRoot.childCount, target.childCount) &&
        beforeRoot.child(prefix).eq(target.child(prefix))
      ) {
        mapping.set(elements[prefix] as Y.XmlElement, target.child(prefix));
        prefix++;
      }
      while (
        suffix < Math.min(beforeRoot.childCount, target.childCount) - prefix &&
        beforeRoot
          .child(beforeRoot.childCount - suffix - 1)
          .eq(target.child(target.childCount - suffix - 1))
      ) {
        mapping.set(
          elements[elements.length - suffix - 1] as Y.XmlElement,
          target.child(target.childCount - suffix - 1),
        );
        suffix++;
      }
      const sourceValues = getDohcYDocFrontmatter(imported),
        oldValues = getDohcYDocFrontmatter(doc);
      const meta = doc.getMap("meta"),
        sourceMeta = imported.getMap("meta"),
        frontmatter = doc.getMap("frontmatter");
      const canonical = yDocToMarkdown(imported);
      const native = input.nativeFold === true;
      if (native)
        requireReading(
          !meta.has("dohcMarkdownSourceReader") &&
            (source === canonical || omitsFinalMarkdownNewline(source, canonical)),
          "reading-mismatch",
        );
      doc.transact(() => {
        updateYFragment(doc!, fragment, target, { mapping, isOMark: new Map() });
        for (const key of frontmatter.keys())
          if (!Object.hasOwn(sourceValues, key)) frontmatter.delete(key);
        writeFrontmatterMap(
          frontmatter,
          Object.fromEntries(
            Object.entries(sourceValues).filter(
              ([key, value]) =>
                !Object.hasOwn(oldValues, key) || !sameFrontmatterValue(value, oldValues[key]),
            ),
          ),
        );
        for (const key of [FRONTMATTER_SOURCE_META_KEY, MARKDOWN_CRLF_META_KEY]) {
          if (sourceMeta.has(key)) setIfChanged(meta, key, sourceMeta.get(key));
          else meta.delete(key);
        }
        recordFrontmatterSourceItems(frontmatter, meta);
        if (native) {
          for (const key of [
            "dohcMarkdownSource",
            "dohcMarkdownSourceSha256",
            "dohcMarkdownSourceProjectionSha256",
            "dohcMarkdownSourceReader",
          ])
            meta.delete(key);
        } else {
          setIfChanged(meta, "dohcMarkdownSource", source);
          setIfChanged(meta, "dohcMarkdownSourceSha256", sha(input.source));
          setIfChanged(meta, "dohcMarkdownSourceProjectionSha256", textSha(canonical));
          setIfChanged(meta, "dohcMarkdownSourceReader", 1);
        }
      });
      // The changed blocks add to the note; refuse before the journal copies it again.
      checkCapacity(doc, policy);
      compareReadings(doc, imported);
      // Full-state encoding repeats historical deletes even for a no-op; keep only this construction's updates.
      const delta = Y.diffUpdate(Y.mergeUpdates(updates), before);
      return finish(delta, doc, canonical, native);
    } finally {
      doc?.destroy();
      imported?.destroy();
    }
  }
  return {
    construct(input: EngineMarkdownInput): EngineMarkdownConstruction {
      try {
        const { source, input: checked } = checkInput(input);
        const taken = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(checked.checkpoint));
        const vector = Y.encodeStateVector(taken);
        const placeholder = constructed(checked, source, FOLD_PLACEHOLDER_CLIENT, (delta) => delta);
        const derived = readerFoldClientId(vector, placeholder);
        const free = !taken.has(FOLD_PLACEHOLDER_CLIENT) && !taken.has(derived);
        return constructed(
          checked,
          source,
          free ? derived : undefined,
          (delta, doc, canonical, native) => ({
            ...validate(checked, delta, doc, canonical, native),
            delta,
          }),
        );
      } catch (error) {
        return refused(error);
      }
    },
    prove(input: EngineMarkdownInput): EngineMarkdownProof {
      let doc: Y.Doc | undefined, imported: Y.Doc | undefined, earlier: Y.Doc | undefined;
      try {
        const checked = checkInput(input),
          source = checked.source;
        input = checked.input;
        doc = new Y.Doc({ gc: false });
        Y.applyUpdate(doc, input.checkpoint);
        checkCapacity(doc, policy);
        const witness = readMarkdownSourceWitness(Object.fromEntries(doc.getMap("meta").entries()));
        requireReading(witness !== "absent" && witness !== "invalid", "witness-mismatch");
        const canonical = yDocToMarkdown(doc);
        imported = importSource(source, policy, doc);
        if (
          doc.getMap("meta").get("dohcMarkdownSourceReader") === 1 &&
          (witness.source !== source ||
            !root(doc).eq(root(imported)) ||
            !sameFrontmatterValue(getDohcYDocFrontmatter(doc), getDohcYDocFrontmatter(imported)))
        ) {
          // Expiry needs a valid old reading and a strict proof of the current state.
          requireReading(
            utf8.encode(witness.source).length <= MAX_SOURCE_BYTES,
            "capacity-refused",
          );
          // Release the current reading before building the earlier one, so only one is held.
          if (witness.source !== source) {
            imported.destroy();
            imported = undefined;
            earlier = importSource(witness.source, policy, doc);
          }
          requireReading(
            textSha(yDocToMarkdown(earlier ?? imported!)) === witness.projectionSha,
            "witness-mismatch",
          );
          return {
            ...validate(input, new Uint8Array([0, 0]), doc, canonical, true),
            kind: "expired",
          };
        }
        requireReading(witness.source === source, "witness-mismatch");
        // A note seeded since files keep their spelling reads back with it.
        for (const reading of MARKDOWN_READINGS.slice(1)) {
          if (!readsBodySequence(doc) || root(doc).eq(root(imported))) break;
          imported.destroy();
          imported = undefined;
          imported = importSource(source, policy, doc, reading);
        }
        compareReadings(doc, imported);
        // A no-op candidate gives existing state the journal's strict, non-dropping check.
        return validate(input, new Uint8Array([0, 0]), doc, canonical);
      } catch (error) {
        return refused(error);
      } finally {
        doc?.destroy();
        imported?.destroy();
        earlier?.destroy();
      }
    },
  };
}
