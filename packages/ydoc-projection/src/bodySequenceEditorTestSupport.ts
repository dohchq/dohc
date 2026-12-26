// @vitest-environment jsdom
import * as Y from "yjs";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { recordsOfContainer } from "./bodySequenceGrammar.js";
import { schema } from "./bodySequenceTestSupport.js";
import { BLOCK_ELEMENT, BODY_CONTAINERS_FIELD, BODY_SEQUENCE_FIELD } from "./bodySequenceStore.js";

type ContainerRun = { id: string; depth: number; first: Y.ID; above: string };

function containerRuns(doc: Y.Doc): ContainerRun[] {
  const runs: ContainerRun[] = [];
  let open: ContainerRun[] = [];
  for (let item = doc.getText(BODY_SEQUENCE_FIELD)._start; item !== null; item = item.right) {
    const type =
      item.deleted || !(item.content instanceof Y.ContentType) ? null : item.content.type;
    if (!(type instanceof Y.XmlElement) || type.nodeName !== BLOCK_ELEMENT) continue;
    const path = type.getAttribute("path") as unknown;
    let continues = true;
    open = (Array.isArray(path) ? (path as string[]) : []).map((id, depth, ids) => {
      continues &&= open[depth]?.id === id;
      if (continues) return open[depth]!;
      const run = { id, depth, first: item.id, above: ids.slice(0, depth).join() };
      runs.push(run);
      return run;
    });
  }
  return runs;
}

const FAMILY_OF: Record<string, string> = {
  bulletList: "list",
  orderedList: "list",
  taskList: "list",
  listItem: "item",
  taskItem: "item",
  blockquote: "box",
  callout: "box",
};

/**
 * The record rules a change broke, which hold after any merge: no record key goes, and every
 * container a path names has its type recorded, and each record its type is made with.
 */
export function recordRulesBroken(before: Y.Doc, after: Y.Doc): string[] {
  const broken: string[] = [];
  const records = after.getMap(BODY_CONTAINERS_FIELD);
  for (const key of before.getMap(BODY_CONTAINERS_FIELD).keys())
    if (!records.has(key)) broken.push(`the record ${key} went`);
  for (const { id } of containerRuns(after)) {
    const type = records.get(id);
    if (typeof type !== "string") broken.push(`the container ${id} has no type`);
    else
      for (const [key] of recordsOfContainer(schema, { id, type, attrs: {} }))
        if (!records.has(key)) broken.push(`the container ${id} has no record ${key}`);
  }
  return broken;
}

/**
 * The container rules one person's write broke, checked from the stored note alone, so they hold
 * whatever the writers decide: the record rules, no id comes to be shared by two containers that
 * did not share it before, and no container's id goes while the leaf that led it still leads a
 * container of its family under the same containers, unless another container shared that id or
 * that leaf led the container now there already, as when a lift takes away the one around it, or
 * a container it led shared its id and so took a fresh one. Merging two people's changes may leave one id on two containers, so these hold for a write, not
 * for a merge.
 */
export function containerRulesBroken(before: Y.Doc, after: Y.Doc): string[] {
  const broken = recordRulesBroken(before, after);
  const recordsBefore = before.getMap(BODY_CONTAINERS_FIELD);
  const records = after.getMap(BODY_CONTAINERS_FIELD);
  const runsBefore = containerRuns(before);
  const runs = containerRuns(after);
  const sharedIn = (all: ContainerRun[]) => {
    const seen = new Set<string>();
    const shared = new Set<string>();
    for (const { id } of all) (seen.has(id) ? shared : seen).add(id);
    return shared;
  };
  const sharedBefore = sharedIn(runsBefore);
  for (const id of sharedIn(runs))
    if (!sharedBefore.has(id)) broken.push(`two containers now share the id ${id}`);
  for (const was of runsBefore) {
    if (sharedBefore.has(was.id) || runs.some((run) => run.id === was.id)) continue;
    const now = runs.find(
      (run) =>
        Y.compareIDs(run.first, was.first) && run.depth === was.depth && run.above === was.above,
    );
    const family = (records: Y.Map<unknown>, id: string) => FAMILY_OF[String(records.get(id))];
    const movedUp = (id: string) =>
      runsBefore.some(
        (run) =>
          Y.compareIDs(run.first, was.first) &&
          (run.id === id ||
            (run.depth > was.depth && sharedBefore.has(run.id) && !recordsBefore.has(id))),
      );
    if (now && !movedUp(now.id) && family(records, now.id) === family(recordsBefore, was.id))
      broken.push(`the container ${was.id}, still led by its first leaf, is now ${now.id}`);
  }
  return broken;
}

export const FULL = process.env.BODY_SEQUENCE_EDITOR_FULL === "1";

export const boundariesMadeIn = (update: Uint8Array) =>
  Y.decodeUpdate(update).structs.flatMap((struct) =>
    struct instanceof Y.Item &&
    struct.content instanceof Y.ContentType &&
    struct.content.type instanceof Y.XmlElement &&
    struct.content.type.nodeName === BLOCK_ELEMENT
      ? [`${String(struct.id.client)}:${String(struct.id.clock)}`]
      : [],
  );

export function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function textPlaces(doc: ProseMirrorNode): { pos: number; size: number }[] {
  const places: { pos: number; size: number }[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) places.push({ pos: pos + 1, size: node.content.size });
    return node.isBlock && !node.isTextblock;
  });
  return places;
}
