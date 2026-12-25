import { revisionKey, type ElementSnapshot } from "@dohc/excalidraw-scene";

// What a sketch's canvas holds that its server copy doesn't. The web page (sketch/canvas.tsx) and the screen share it.

/**
 * A sketch's unsaved changes, and the server revision each element was changed from: null for one drawn here, and
 * `SAVED_UNHEARD` once the server has had that one.
 */
export interface SketchDraft {
  readonly elements: readonly ElementSnapshot[];
  readonly base: Readonly<Record<string, string | null>>;
}

/** The server had an element drawn here, though no answer to a Save said so. If it's gone later, someone deleted it. */
const SAVED_UNHEARD = "";

export function snapshot(elements: readonly ElementSnapshot[]) {
  const base = new Map<string, string>();
  for (const e of elements) {
    if (!e.isDeleted) base.set(e.id, revisionKey(e.id, e.version, e.versionNonce));
  }
  return base;
}

export function isChangedElement(e: ElementSnapshot, base: ReadonlyMap<string, string>) {
  if (e.type === "text" && e.isDeleted !== true && (typeof e.text !== "string" || !e.text))
    return false;
  const prev = base.get(e.id);
  if (prev === undefined && e.isDeleted) return false;
  return prev !== revisionKey(e.id, e.version, e.versionNonce);
}

export function collectDelta(
  elements: readonly ElementSnapshot[],
  base: ReadonlyMap<string, string>,
) {
  const changed: ElementSnapshot[] = [];
  for (const e of elements) {
    if (isChangedElement(e, base)) changed.push(JSON.parse(JSON.stringify(e)) as ElementSnapshot);
  }
  return changed;
}

/** An element's revision. */
export const serverKey = (e: ElementSnapshot) => JSON.stringify([e.id, e.version, e.versionNonce]);

/**
 * Each element's revision as the server sent it. Excalidraw's restore can raise a version to repair an element's order,
 * with a new nonce each time, so only these compare across two loads.
 */
export const serverRevisions = (elements: readonly ElementSnapshot[]): Map<string, string> =>
  new Map(elements.flatMap((e) => (e.isDeleted ? [] : [[e.id, serverKey(e)]])));

/** The changed elements with where each was changed from: what `kept` recorded, or else this load's server copy. */
export function draftOf(
  elements: readonly ElementSnapshot[],
  server: ReadonlyMap<string, string>,
  kept: SketchDraft | null,
): SketchDraft {
  const base: Record<string, string | null> = {};
  for (const { id } of elements) {
    const from = kept?.base[id];
    if (from === undefined) base[id] = server.get(id) ?? null;
    else base[id] = from === null && server.has(id) ? SAVED_UNHEARD : from;
  }
  return { elements, base };
}

/**
 * The draft's elements that someone else changed or deleted since the draft changed them: each as the server's revision
 * of it, or its ID once deleted. One the server already holds as the draft has it was saved, though this phone never
 * heard so.
 */
export const changedElsewhere = (
  draft: SketchDraft,
  server: ReadonlyMap<string, string>,
): string[] =>
  draft.elements.flatMap((e) => {
    const now = server.get(e.id) ?? null;
    const same = now === (draft.base[e.id] ?? null) || now === (e.isDeleted ? null : serverKey(e));
    return same ? [] : [now ?? e.id];
  });

/**
 * The server's elements with the draft's in their place, in Excalidraw's own order: out of order, it would raise the
 * versions of elements nobody touched. Where two share a place, the server's goes first, so the draft's is the one moved.
 */
export function withDraft(
  remote: readonly ElementSnapshot[],
  draft: SketchDraft | null,
): readonly ElementSnapshot[] {
  if (!draft || draft.elements.length === 0) return remote;
  const kept = new Set(draft.elements.map((e) => e.id));
  return [...remote.filter((e) => !kept.has(e.id)), ...draft.elements].sort((a, b) => {
    const left = a.index ?? "";
    const right = b.index ?? "";
    if (left !== right) return left < right ? -1 : 1;
    return Number(kept.has(a.id)) - Number(kept.has(b.id)) || (a.id < b.id ? -1 : 1);
  });
}
