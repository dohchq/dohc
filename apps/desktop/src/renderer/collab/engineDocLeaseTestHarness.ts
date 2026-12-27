import * as Y from "yjs";
import {
  BLOCK_ELEMENT,
  BODY_SEQUENCE_FIELD,
  BODY_SEQUENCE_SCHEMA_VERSION,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { engineDocRequestKey, retainEngineDocLease, type EngineDocInput } from "./engineDocLease";

export function retainObservedEngineDocLease(input: EngineDocInput) {
  const lease = retainEngineDocLease(input, engineDocRequestKey(input), false);
  let snapshot = lease.getSnapshot();
  const unsubscribe = lease.subscribe(() => {
    snapshot = lease.getSnapshot();
  });
  let released = false;

  return {
    lease,
    get snapshot() {
      return snapshot;
    },
    boundDoc() {
      const outcome = snapshot.outcome;
      if (outcome?.kind !== "bound") throw new Error("Expected a bound lease");
      return outcome.doc;
    },
    release() {
      if (released) return;
      released = true;
      unsubscribe();
      lease.release();
    },
  };
}

export function retainRichDocument() {
  return retainObservedEngineDocLease({
    workspaceId: "ws-1",
    path: "notes/rich.md",
    enabled: true,
  });
}

export function block(type: string, attributes: Record<string, unknown> = {}): Y.XmlElement {
  const boundary = new Y.XmlElement(BLOCK_ELEMENT);
  for (const [key, value] of Object.entries({ type, path: [], ...attributes }))
    boundary.setAttribute(key, value as string);
  return boundary;
}

// The heading distinguishes plain recovery text from the later Markdown projection.
export function richInitialUpdate(): Uint8Array {
  const doc = new Y.Doc();
  doc.getMap("meta").set("schemaVersion", BODY_SEQUENCE_SCHEMA_VERSION);
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  sequence.insertEmbed(0, block("heading", { level: 1 }), {});
  sequence.insert(1, "My Heading", {});
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}
