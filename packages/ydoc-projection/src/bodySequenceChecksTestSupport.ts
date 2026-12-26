import { createHash } from "node:crypto";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { recordsOfContainer } from "./bodySequenceGrammar.js";
import { getDohcProseMirrorSchema } from "./import-export.js";
import { BLOCK_ELEMENT, BODY_CONTAINERS_FIELD, BODY_SEQUENCE_FIELD } from "./bodySequenceStore.js";

const schema = getDohcProseMirrorSchema();

export function element(name: string, attrs: Record<string, unknown>): Y.XmlElement {
  const made = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(attrs)) made.setAttribute(key, value as string);
  return made;
}

/** A format-2 note as the engine seeds it: letters, marks, an inline item, a to-do list and a callout. */
export function seededNote(): Uint8Array {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = 1;
  doc.getMap("meta").set("schemaVersion", 2);
  doc.getMap("frontmatter").set("status", "draft");
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  const records = doc.getMap<unknown>(BODY_CONTAINERS_FIELD);
  const line = (attrs: Record<string, unknown>, text: string) => {
    sequence.insertEmbed(sequence.length, element(BLOCK_ELEMENT, attrs), {});
    sequence.insert(sequence.length, text, {});
  };
  const container = (id: string, type: string, attrs: Record<string, unknown> = {}) => {
    for (const [key, value] of recordsOfContainer(schema, { id, type, attrs }))
      records.set(key, value);
  };
  line({ type: "heading", level: 1, path: [] }, "Trip plan");
  line({ type: "paragraph", path: [] }, "Pack the ");
  sequence.insert(sequence.length, "bags", { bold: {} });
  sequence.insert(sequence.length, " tonight 😀", {});
  container("L", "taskList");
  container("I1", "taskItem");
  container("I2", "taskItem", { checked: true });
  line({ type: "paragraph", path: ["L", "I1"] }, "tickets");
  line({ type: "paragraph", path: ["L", "I2"] }, "passports");
  container("Q", "callout", { calloutType: "note", title: "Note", fold: "" });
  line({ type: "paragraph", path: ["Q"] }, "Gate closes at ");
  sequence.insertEmbed(sequence.length, element("mathInline", { tex: "t_0" }), {});
  line({ type: "codeBlock", language: "ts", path: [] }, "const x = 1;");
  line({ type: "paragraph", path: [] }, "The end");
  const baseline = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return baseline;
}

/** One struct as a client could send it, which no editor would. */
export type SentStruct = {
  readonly client: number;
  readonly clock: number;
  readonly origin?: Y.ID;
  readonly rightOrigin?: Y.ID;
  readonly parent?: string | Y.ID;
  readonly key?: string;
  readonly content: Y.Item["content"];
};

/** Content written to the wire as the bytes given, for values no Yjs client writes. */
export function contentAsWritten(
  ref: number,
  countable: boolean,
  write: (encoder: Y.UpdateEncoderV1) => void,
): Y.Item["content"] {
  return {
    getRef: () => ref,
    getLength: () => 1,
    isCountable: () => countable,
    write,
  } as unknown as Y.Item["content"];
}

/** A value in Yjs's `any` encoding, given as its bytes. */
export const anyAsWritten = (bytes: readonly number[]) =>
  contentAsWritten(8, true, (encoder) => {
    encoder.writeLen(1);
    encoding.writeUint8Array(encoder.restEncoder, Uint8Array.from(bytes));
  });

/** A mark whose value is the JSON text given. */
export const markAsWritten = (key: string, json: string) =>
  contentAsWritten(6, false, (encoder) => {
    encoder.writeKey(key);
    encoding.writeVarString(encoder.restEncoder, json);
  });

/**
 * An update holding exactly these structs and deletes. Each client's structs are in clock order.
 * A string named in `bytesFor` is written as those bytes, for text no encoder would write.
 */
export function updateOf(
  structs: readonly SentStruct[],
  deletes: readonly (readonly [client: number, clock: number, length: number])[] = [],
  bytesFor: ReadonlyMap<string, readonly number[]> = new Map(),
): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  const writeString = encoder.writeString.bind(encoder);
  const written = (text: string) => {
    const bytes = bytesFor.get(text);
    if (bytes) encoding.writeVarUint8Array(encoder.restEncoder, Uint8Array.from(bytes));
    else writeString(text);
  };
  encoder.writeString = written;
  encoder.writeKey = written;
  const byClient = new Map<number, SentStruct[]>();
  for (const struct of structs) {
    const held = byClient.get(struct.client);
    if (held) held.push(struct);
    else byClient.set(struct.client, [struct]);
  }
  encoding.writeVarUint(encoder.restEncoder, byClient.size);
  for (const client of [...byClient.keys()].sort((a, b) => b - a)) {
    const sent = byClient.get(client)!;
    encoding.writeVarUint(encoder.restEncoder, sent.length);
    encoder.writeClient(client);
    encoding.writeVarUint(encoder.restEncoder, sent[0]!.clock);
    for (const struct of sent)
      new Y.Item(
        Y.createID(client, struct.clock),
        null,
        struct.origin ?? null,
        null,
        struct.rightOrigin ?? null,
        (struct.parent ?? null) as Y.ID | null,
        struct.key ?? null,
        struct.content,
      ).write(encoder, 0);
  }
  const deletedBy = new Map<number, (readonly [number, number, number])[]>();
  for (const range of deletes) {
    const held = deletedBy.get(range[0]);
    if (held) held.push(range);
    else deletedBy.set(range[0], [range]);
  }
  encoding.writeVarUint(encoder.restEncoder, deletedBy.size);
  for (const [client, ranges] of deletedBy) {
    encoder.resetDsCurVal();
    encoding.writeVarUint(encoder.restEncoder, client);
    encoding.writeVarUint(encoder.restEncoder, ranges.length);
    for (const [, clock, length] of ranges) {
      encoder.writeDsClock(clock);
      encoder.writeDsLen(length);
    }
  }
  return encoder.toUint8Array();
}

/** An update that skips some of one editor's clocks and holds nothing else. */
export function skipOf(client: number, clock: number, length: number): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  encoding.writeVarUint(encoder.restEncoder, 1);
  encoding.writeVarUint(encoder.restEncoder, 1);
  encoder.writeClient(client);
  encoding.writeVarUint(encoder.restEncoder, clock);
  new Y.Skip(Y.createID(client, clock), length).write(encoder, 0);
  encoding.writeVarUint(encoder.restEncoder, 0);
  return encoder.toUint8Array();
}

/** What one transaction on a page with this client id sends, or undefined if it changes nothing. */
export function changeMadeBy(
  note: Uint8Array,
  client: number,
  change: (page: { doc: Y.Doc; sequence: Y.Text; records: Y.Map<unknown> }) => void,
): Uint8Array | undefined {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = client;
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  const records = doc.getMap<unknown>(BODY_CONTAINERS_FIELD);
  Y.applyUpdate(doc, note);
  let sent: Uint8Array | undefined;
  doc.on("update", (bytes: Uint8Array) => {
    sent = bytes;
  });
  doc.transact(() => change({ doc, sequence, records }));
  doc.destroy();
  return sent;
}

export const documentFor = (checkpoint: Uint8Array) => ({
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: createHash("sha256").update(checkpoint).digest("hex"),
});
