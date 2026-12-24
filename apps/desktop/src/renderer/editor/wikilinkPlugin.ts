import { cursorText } from "./cursorText";
import { makeTriggerPlugin } from "./triggerPlugin";
import { documentChange, isCodeBlock, isCodeMark } from "./pmHelpers";
import { UNREAD_WIKILINK_FILES } from "./wikilinkTarget";

import type { Node as ProseMirrorNode, ResolvedPos } from "@tiptap/pm/model";
import { PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export const wikilinkPluginKey = new PluginKey<WikilinkState>("dohc-wikilink");

export type WikilinkFile = {
  path: string;
  /** Display title — derived by api.atoms.list from frontmatter
   *  name/title or the body's first H1. May be null; fallbacks to
   *  the leaf of the path (e.g. `a`). */
  title?: string | null;
  /** Rename-proof fileId from frontmatter. Consumers use it to
   *  keep references stable when the file path changes. */
  fileId?: string | null;
  /** What to write between `[[` and `]]` to link this file from the open
   *  note, when it is shorter than the path (see wikilinkTarget.ts). */
  link?: string;
  /** The folder to show beside the name, in words, such as a canvas's
   *  title in place of its folder. */
  where?: string;
};

const unread: ReadonlyMap<string, WikilinkFile> = new Map();
const lookups = new WeakMap<ReadonlyArray<WikilinkFile>, ReadonlyMap<string, WikilinkFile>>([
  [UNREAD_WIKILINK_FILES, unread],
]);

/** Every name a link can reach a file by. Editors given the same list share
 *  one lookup, since building it reads every note in the home. */
export function wikilinkLookup(
  files: ReadonlyArray<WikilinkFile>,
): ReadonlyMap<string, WikilinkFile> {
  const kept = lookups.get(files);
  if (kept) return kept;
  const map = new Map<string, WikilinkFile>();
  const stemCounts = new Map<string, number>();
  for (const file of files) {
    const stem = file.path
      .replace(/\.(md|markdown)$/i, "")
      .split("/")
      .pop();
    if (stem) stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1);
  }
  for (const file of files) {
    map.set(file.path, file);
    const withoutExt = file.path.replace(/\.(md|markdown)$/i, "");
    map.set(withoutExt, file);
    const stem = withoutExt.split("/").pop();
    if (stem && stemCounts.get(stem) === 1 && !map.has(stem)) {
      map.set(stem, file);
    }
  }
  // The link the picker writes names its file, over any other file's path.
  for (const file of files) if (file.link) map.set(file.link, file);
  lookups.set(files, map);
  return map;
}

type WikilinkRange = {
  from: number;
  to: number;
  /** The path text written between `[[` and `]]`, with `.md`
   *  stripped (matches the rename cascade's convention). */
  target: string;
};

type WikilinkPreview = WikilinkRange & {
  id: number;
  display: string;
  resolved: boolean;
  source: boolean;
};

type WikilinkState = {
  ranges: readonly WikilinkRange[];
  previews: WikilinkPreview[];
  decorations: DecorationSet;
  sourceIndices: readonly number[];
  knownFiles: ReadonlyMap<string, WikilinkFile>;
};

let nextWikilinkId = 1;

/** State surfaced to React for the autocomplete popover. `active:
 *  false` means no live `[[query` at the cursor. */
export type AutocompleteState =
  | { active: false }
  | {
      active: true;
      /** Doc position of the opening `[` (the first char of `[[`
       *  or `\[\[`). The completion transaction replaces from
       *  this position through the current cursor. */
      from: number;
      query: string;
    };

const WIKILINK_RE = /\\?\[\\?\[(!?)([^\]\n[]+)\\?\]\\?\]/g;

// Exported so other trigger surfaces (e.g. mentionTrigger.ts's `@`
// autocomplete) can reuse the same "don't fire inside code" rules
// without re-deriving them.

/** Pure: walk one textblock's text nodes, return wikilink ranges +
 *  resolved targets in absolute doc coordinates; `start` is where the
 *  block's content starts. */
function textblockWikilinkRanges(block: ProseMirrorNode, start: number): WikilinkRange[] {
  const ranges: WikilinkRange[] = [];
  block.descendants((node, pos, parent) => {
    if (!node.isText || !node.text) return;
    if (isCodeBlock(parent)) return;
    if (node.marks.some(isCodeMark)) return;
    const text = node.text;
    WIKILINK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = WIKILINK_RE.exec(text)) !== null) {
      const raw = m[2]!;
      const target = raw.replace(/\.md$/i, "");
      ranges.push({
        from: start + pos + m.index,
        to: start + pos + m.index + m[0].length,
        target,
      });
    }
  });
  return ranges;
}

/** Pure: every wikilink range in the doc, in document order. */
export function computeWikilinkRanges(doc: ProseMirrorNode): WikilinkRange[] {
  const ranges: WikilinkRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return;
    ranges.push(...textblockWikilinkRanges(node, pos + 1));
    return false;
  });
  return ranges;
}

/** Pure: detect an incomplete wikilink at the cursor. Looks at the
 *  text in the current text node UP TO the selection start; if the
 *  trailing characters match `\?[\?[query` (no closing `]]`), we
 *  emit the autocomplete state. */
export function detectAutocomplete(
  doc: ProseMirrorNode,
  cursorPos: number,
  position?: ResolvedPos,
): AutocompleteState {
  const run = cursorText(doc, cursorPos, position);
  if (!run) return { active: false };
  const before = run.text;
  // Reject if the slice contains `]]` After the opener — that
  // means the `[[` already closed (it's a complete wikilink).
  const re = /\\?\[\\?\[([^\]\n[]*)$/;
  const m = re.exec(before);
  if (!m) return { active: false };
  return {
    active: true,
    from: run.from + before.length - m[0].length,
    query: m[1] ?? "",
  };
}

function makePillElement(target: string, display: string, resolved: boolean): HTMLElement {
  const span = document.createElement("span");
  span.className = "dohc-wikilink-pill" + (resolved ? "" : " dohc-wikilink-pill--broken");
  span.setAttribute("data-wikilink-target", target);
  // The pill is not editable. PM treats contentEditable=false as
  // an atom — clicks land on the widget itself; cursor skips past.
  span.contentEditable = "false";

  const icon = document.createElement("span");
  icon.className = "dohc-wikilink-pill__icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML =
    '<svg viewBox="0 0 24 24" width="11" height="11" stroke="currentColor" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7"/><path d="M7 7h10v10"/></svg>';
  span.appendChild(icon);

  const label = document.createElement("span");
  label.className = "dohc-wikilink-pill__label";
  label.textContent = display;
  span.appendChild(label);
  return span;
}

/** Resolve display title from the known-files map. Falls back to
 *  the leaf segment of the path (e.g. `playground/a` → `a`). */
function displayFor(
  target: string,
  knownFiles: ReadonlyMap<string, WikilinkFile>,
): { display: string; resolved: boolean } {
  const file = knownFiles.get(target) ?? knownFiles.get(`${target}.md`) ?? null;
  if (file) {
    const t = (file.title ?? "").trim();
    if (t) return { display: t, resolved: true };
    const leaf =
      file.path
        .replace(/\.(md|markdown)$/i, "")
        .split("/")
        .pop() ?? file.path;
    return { display: leaf, resolved: true };
  }
  if (knownFiles === unread)
    return { display: target.slice(target.lastIndexOf("/") + 1) || target, resolved: true };
  // Broken — display the bare path; the dashed style signals brokenness.
  return { display: target, resolved: false };
}

type WikilinkDecoSpec = { wikilinkId?: number };

function decorationsForPreview(r: WikilinkPreview): Decoration[] {
  // Obsidian-style live preview toggle. When the cursor
  // is inside the wikilink range, render it as source (the raw
  // [[path]] text styled lightly) so the user can see and edit
  // the link in place. When the cursor is outside, render the
  // pill (preview mode). Without this toggle, the cursor is
  // invisible whenever it lands inside the hidden-text region.
  if (r.source) {
    return [
      Decoration.inline(
        r.from,
        r.to,
        {
          class: "dohc-wikilink-source",
          "data-wikilink-target": r.target,
        } as Record<string, string>,
        { wikilinkId: r.id } satisfies WikilinkDecoSpec,
      ),
    ];
  }
  return [
    Decoration.widget(
      r.from,
      () => makePillElement(r.target, r.display, r.resolved),
      // side:-1 places the widget before the underlying text so
      // clicks land on the widget, not on the hidden text behind.
      {
        side: -1,
        ignoreSelection: true,
        key: JSON.stringify([r.target, r.display, r.resolved]),
        wikilinkId: r.id,
      },
    ),
    Decoration.inline(
      r.from,
      r.to,
      {
        class: "dohc-wikilink-hidden",
        "data-wikilink-source": r.target,
      } as Record<string, string>,
      { wikilinkId: r.id } satisfies WikilinkDecoSpec,
    ),
  ];
}

function buildWikilinkDecorations(
  doc: ProseMirrorNode,
  previews: readonly WikilinkPreview[],
): DecorationSet {
  const decorations: Decoration[] = [];
  for (const r of previews) {
    decorations.push(...decorationsForPreview(r));
  }
  return DecorationSet.create(doc, decorations);
}

/** Pure: binary-search sorted non-overlapping ranges for all indices whose
 *  inclusive span [from, to] contains `cursorPos` (at most 2 for adjacent links). */
function findSourceIndices(previews: readonly WikilinkPreview[], cursorPos: number): number[] {
  let lo = 0;
  let hi = previews.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (previews[mid]!.to < cursorPos) lo = mid + 1;
    else hi = mid;
  }
  const indices: number[] = [];
  for (let i = lo; i < previews.length; i++) {
    const r = previews[i]!;
    if (r.from > cursorPos) break;
    if (cursorPos >= r.from && cursorPos <= r.to) indices.push(i);
  }
  return indices;
}

function sameIndices(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function findDecorationsById(
  decorations: DecorationSet,
  from: number,
  to: number,
  id: number,
): Decoration[] {
  return decorations.find(from, to, (spec: WikilinkDecoSpec) => spec.wikilinkId === id);
}

function initWikilinkState(
  doc: ProseMirrorNode,
  ranges: WikilinkRange[],
  knownFiles: ReadonlyMap<string, WikilinkFile>,
  cursorPos: number,
): WikilinkState {
  const sourceIndices: number[] = [];
  const previews = ranges.map((range, index) => {
    const source = cursorPos >= range.from && cursorPos <= range.to;
    if (source) sourceIndices.push(index);
    return {
      ...range,
      id: nextWikilinkId++,
      ...displayFor(range.target, knownFiles),
      source,
    };
  });
  return {
    ranges: previews,
    previews,
    decorations: buildWikilinkDecorations(doc, previews),
    sourceIndices,
    knownFiles,
  };
}

function applySelectionOnly(
  doc: ProseMirrorNode,
  old: WikilinkState,
  cursorPos: number,
): WikilinkState {
  const nextSourceIndices = findSourceIndices(old.previews, cursorPos);
  if (sameIndices(old.sourceIndices, nextSourceIndices)) return old;
  const toggled = new Set<number>([...old.sourceIndices, ...nextSourceIndices]);
  const active = new Set<number>(nextSourceIndices);
  const previews = old.previews.slice();
  const toRemove: Decoration[] = [];
  const toAdd: Decoration[] = [];
  for (const index of toggled) {
    const prev = previews[index]!;
    const nextSource = active.has(index);
    if (prev.source === nextSource) continue;
    toRemove.push(...findDecorationsById(old.decorations, prev.from, prev.to, prev.id));
    const updated: WikilinkPreview = { ...prev, source: nextSource };
    previews[index] = updated;
    toAdd.push(...decorationsForPreview(updated));
  }
  let decorations = old.decorations;
  if (toRemove.length > 0) decorations = decorations.remove(toRemove);
  if (toAdd.length > 0) decorations = decorations.add(doc, toAdd);
  return {
    ranges: previews,
    previews,
    decorations,
    sourceIndices: nextSourceIndices,
    knownFiles: old.knownFiles,
  };
}

function applyFileRefresh(
  doc: ProseMirrorNode,
  old: WikilinkState,
  knownFiles: ReadonlyMap<string, WikilinkFile>,
  cursorPos: number,
): WikilinkState {
  const previews: WikilinkPreview[] = new Array(old.previews.length);
  const sourceIndices: number[] = [];
  const changedIndices: number[] = [];
  for (let i = 0; i < old.previews.length; i++) {
    const prev = old.previews[i]!;
    const { display, resolved } = displayFor(prev.target, knownFiles);
    const source = cursorPos >= prev.from && cursorPos <= prev.to;
    if (source) sourceIndices.push(i);
    if (prev.source === source && prev.display === display && prev.resolved === resolved) {
      previews[i] = prev;
    } else {
      previews[i] = { ...prev, display, resolved, source };
      changedIndices.push(i);
    }
  }
  if (changedIndices.length === 0) {
    return knownFiles === old.knownFiles ? old : { ...old, knownFiles };
  }
  let decorations: DecorationSet;
  if (changedIndices.length * 4 < previews.length) {
    const invalidatedIds = new Set<number>();
    let removeMin = Infinity;
    let removeMax = -1;
    const toAdd: Decoration[] = [];
    for (const i of changedIndices) {
      const prev = old.previews[i]!;
      invalidatedIds.add(prev.id);
      if (prev.from < removeMin) removeMin = prev.from;
      if (prev.to > removeMax) removeMax = prev.to;
      toAdd.push(...decorationsForPreview(previews[i]!));
    }
    const toRemove = old.decorations.find(
      removeMin,
      removeMax,
      (spec: WikilinkDecoSpec) =>
        spec.wikilinkId !== undefined && invalidatedIds.has(spec.wikilinkId),
    );
    decorations = old.decorations.remove(toRemove).add(doc, toAdd);
  } else {
    decorations = buildWikilinkDecorations(doc, previews);
  }
  return {
    ranges: previews,
    previews,
    decorations,
    sourceIndices,
    knownFiles,
  };
}

function applyDocChange(
  tr: Transaction,
  doc: ProseMirrorNode,
  old: WikilinkState,
  knownFiles: ReadonlyMap<string, WikilinkFile>,
  cursorPos: number,
  refreshFiles: boolean,
): WikilinkState {
  // Use documentChange's diff-derived mapping (not tr.mapping) so whole-doc
  // synced replacements and undos keep decorations on unchanged blocks.
  const { textblocks, mapping } = documentChange(tr.before, doc);
  const first = textblocks[0]?.pos ?? 0;
  const last = textblocks.at(-1);
  const end = last ? last.pos + last.node.nodeSize : 0;
  const rescanned = (pos: number) => pos > first && pos < end;

  const invalidatedIds = new Set<number>();
  let removeMin = Infinity;
  let removeMax = -1;
  const markInvalidated = (id: number, lo: number, hi: number) => {
    invalidatedIds.add(id);
    if (lo < removeMin) removeMin = lo;
    if (hi > removeMax) removeMax = hi;
  };

  const movedPreviews: WikilinkPreview[] = [];
  const toggledMoved: WikilinkPreview[] = [];

  for (const prev of old.previews) {
    const from = mapping.map(prev.from, 1);
    const to = mapping.map(prev.to, -1);
    const kept = to - from === prev.to - prev.from && !rescanned(from);
    if (!kept) {
      markInvalidated(
        prev.id,
        Math.min(mapping.map(prev.from, -1), from),
        Math.max(mapping.map(prev.to, 1), to),
      );
      continue;
    }
    const source = cursorPos >= from && cursorPos <= to;
    let display = prev.display;
    let resolved = prev.resolved;
    let visualChanged = source !== prev.source;
    if (refreshFiles) {
      const next = displayFor(prev.target, knownFiles);
      if (next.display !== display || next.resolved !== resolved) {
        display = next.display;
        resolved = next.resolved;
        visualChanged = true;
      }
    }
    if (visualChanged) {
      markInvalidated(prev.id, from, to);
      const updated: WikilinkPreview = { ...prev, from, to, display, resolved, source };
      movedPreviews.push(updated);
      toggledMoved.push(updated);
    } else if (from === prev.from && to === prev.to) {
      movedPreviews.push(prev);
    } else {
      movedPreviews.push({ ...prev, from, to });
    }
  }

  const foundPreviews: WikilinkPreview[] = [];
  for (const { node, pos } of textblocks) {
    for (const range of textblockWikilinkRanges(node, pos + 1)) {
      foundPreviews.push({
        ...range,
        id: nextWikilinkId++,
        ...displayFor(range.target, knownFiles),
        source: cursorPos >= range.from && cursorPos <= range.to,
      });
    }
  }

  // Merge two sorted arrays in linear O(W) time instead of O(W log W) sorting.
  const previews: WikilinkPreview[] = new Array(movedPreviews.length + foundPreviews.length);
  const sourceIndices: number[] = [];
  let mi = 0;
  let fi = 0;
  let out = 0;
  const push = (next: WikilinkPreview) => {
    previews[out] = next;
    if (next.source) sourceIndices.push(out);
    out++;
  };
  while (mi < movedPreviews.length && fi < foundPreviews.length) {
    push(
      movedPreviews[mi]!.from <= foundPreviews[fi]!.from
        ? movedPreviews[mi++]!
        : foundPreviews[fi++]!,
    );
  }
  while (mi < movedPreviews.length) push(movedPreviews[mi++]!);
  while (fi < foundPreviews.length) push(foundPreviews[fi++]!);

  // Rebuild directly when a dense paragraph or bulk edit replaces a substantial
  // share of the document's links; keep edits beside many untouched paragraphs incremental.
  const total = Math.max(old.previews.length, previews.length);
  const churn = invalidatedIds.size + foundPreviews.length;
  let decorations: DecorationSet;
  if (churn > 32 && churn * 4 >= total) {
    decorations = buildWikilinkDecorations(doc, previews);
  } else {
    decorations = old.decorations.map(mapping, doc);
    if (invalidatedIds.size > 0) {
      const toRemove = decorations.find(
        removeMin,
        removeMax,
        (spec: WikilinkDecoSpec) =>
          spec.wikilinkId !== undefined && invalidatedIds.has(spec.wikilinkId),
      );
      if (toRemove.length > 0) decorations = decorations.remove(toRemove);
    }
    if (toggledMoved.length > 0 || foundPreviews.length > 0) {
      const toAdd: Decoration[] = [];
      for (const p of toggledMoved) toAdd.push(...decorationsForPreview(p));
      for (const p of foundPreviews) toAdd.push(...decorationsForPreview(p));
      decorations = decorations.add(doc, toAdd);
    }
  }

  return { ranges: previews, previews, decorations, sourceIndices, knownFiles };
}

/** Build the plugin.
 *  - getKnownFiles: callback for the resolver (live). Callers replacing the
 *    map or dispatching `tr.setMeta(wikilinkPluginKey, true)` trigger a link
 *    title/resolved refresh.
 *  - onAutocompleteChange: called whenever the autocomplete state
 *    changes (used by the parent React component to render the
 *    popover). */
export function makeWikilinkPlugin(
  getKnownFiles: () => ReadonlyMap<string, WikilinkFile>,
  onAutocompleteChange: (s: AutocompleteState) => void,
) {
  return makeTriggerPlugin(
    {
      key: wikilinkPluginKey,
      state: {
        init(_, instance) {
          return initWikilinkState(
            instance.doc,
            computeWikilinkRanges(instance.doc),
            getKnownFiles(),
            instance.selection.from,
          );
        },
        apply(tr, old, _oldState, newState) {
          if (!tr.docChanged && !tr.selectionSet && !tr.getMeta(wikilinkPluginKey)) return old;
          const knownFiles = getKnownFiles();
          const refreshFiles =
            Boolean(tr.getMeta(wikilinkPluginKey)) || knownFiles !== old.knownFiles;
          if (tr.docChanged) {
            return applyDocChange(
              tr,
              newState.doc,
              old,
              knownFiles,
              newState.selection.from,
              refreshFiles,
            );
          }
          if (refreshFiles) {
            return applyFileRefresh(newState.doc, old, knownFiles, newState.selection.from);
          }
          return applySelectionOnly(newState.doc, old, newState.selection.from);
        },
      },
      props: {
        decorations(state) {
          return wikilinkPluginKey.getState(state)?.decorations;
        },
      },
      // We watch state in `view.update` rather than `apply` so we
      // also catch selection-only changes (the cursor moving over an
      // existing `[[query`).
    },
    detectAutocomplete,
    onAutocompleteChange,
  );
}
