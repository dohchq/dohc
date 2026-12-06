import {
  documentChange,
  isCodeBlockNode,
  normalizeLanguage,
  stopEditorMouseEvent,
} from "./pmHelpers";
import { CSS_TOKEN_NAMES, palette, type ThemeTokens } from "../tokens";
import { throughEdit } from "./widgetOwnership";

import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { Mappable, Mapping } from "@tiptap/pm/transform";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

/** Inserted by the `/mermaid` slash command (slashCommands.tsx) as the
 *  starter fence body. */
export const MERMAID_STARTER_SNIPPET = "graph TD;\n    A --> B;";

const MAX_MERMAID_CHARS = 10_000;
const RENDER_DEBOUNCE_MS = 400;

type MermaidBlock = {
  /** Doc position of the codeBlock's own start (before its content). */
  pos: number;
  /** Doc position immediately after the block — where the preview widget
   *  attaches. */
  end: number;
  text: string;
  language?: string;
};

const isMermaidLanguage = (language: string) => language === "mermaid";

/** Pure: walk the doc, return every `codeBlock` with `language: "mermaid"`. */
export function computeMermaidBlocks(doc: ProseMirrorNode): MermaidBlock[] {
  return mermaidBlocksBetween(doc, 0, doc.content.size).map(({ pos, end, text }) => ({
    pos,
    end,
    text,
  }));
}

export function mermaidBlocksBetween(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  matches: (language: string) => boolean = isMermaidLanguage,
): MermaidBlock[] {
  const blocks: MermaidBlock[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (!isCodeBlockNode(node)) return !node.isTextblock; // inline content holds no codeBlock
    const language = normalizeLanguage(node.attrs.language);
    if (!matches(language)) return false;
    blocks.push({ pos, end: pos + node.nodeSize, text: node.textContent, language });
    return false; // codeBlock content is plain text — nothing to descend into
  });
  return blocks;
}

/** Pure: a mermaid block's source collapses whenever the cursor sits
 *  outside its range — block-granularity version of wikilinkPlugin's
 *  cursor-inside source/preview toggle. */
export function isMermaidBlockCollapsed(
  block: { pos: number; end: number },
  cursorPos: number,
): boolean {
  return cursorPos < block.pos || cursorPos > block.end;
}

/** A mermaid block paired with a stable widget id. The id — not the doc
 *  position — is what the decoration key, the widget DOM (`data-mermaid-id`)
 *  and the render scheduler key are derived from, so a fence that merely
 *  shifts position (an edit above it) keeps its painted widget instead of
 *  having ProseMirror destroy and remint it. */
export type MermaidWidgetEntry = {
  id: string;
  pos: number;
  end: number;
  text: string;
  language?: string;
};

/** Pure: reconcile the previous frame's widget entries against the freshly
 *  computed blocks, reusing an id whenever a block's (mapped) start position
 *  matches a previous entry. `mapPos` maps an old doc position into the new
 *  document (identity when the transaction didn't change the doc), so a fence
 *  pushed down by an edit above it still matches and keeps its identity. New
 *  fences get a fresh id via `nextId`; deleted fences simply drop out (the
 *  caller prunes their scheduler state). */
export function reconcileMermaidEntries(
  previous: readonly MermaidWidgetEntry[],
  blocks: readonly MermaidBlock[],
  mapPos: (pos: number) => number | null,
  nextId: () => string,
): MermaidWidgetEntry[] {
  const byMappedPos = new Map<number, MermaidWidgetEntry>();
  for (const entry of previous) {
    const mapped = mapPos(entry.pos);
    if (mapped !== null && !byMappedPos.has(mapped)) byMappedPos.set(mapped, entry);
  }
  const placed = blocks.map((block) => {
    const found = byMappedPos.get(block.pos);
    return found && found.language === block.language ? found : undefined;
  });
  // A remote update replaces the whole document, so its steps place no fence
  // inside it. There a fence keeps the id of an unplaced fence with the same
  // text.
  const used = new Set(placed);
  const byText = new Map<string, { entries: MermaidWidgetEntry[]; next: number }>();
  for (const entry of previous) {
    if (used.has(entry)) continue;
    const key = `${entry.language ?? ""}\0${entry.text}`;
    const bucket = byText.get(key);
    if (bucket) bucket.entries.push(entry);
    else byText.set(key, { entries: [entry], next: 0 });
  }
  const sameText = (block: MermaidBlock) => {
    const bucket = byText.get(`${block.language ?? ""}\0${block.text}`);
    return bucket && bucket.next < bucket.entries.length
      ? bucket.entries[bucket.next++]
      : undefined;
  };
  return blocks.map((block, index) => {
    const match = placed[index] ?? sameText(block);
    return { ...block, id: match?.id ?? nextId() };
  });
}

/** The fences an edit read again: their ids before and after it, and where
 *  their decorations lie in the new document. */
export type MermaidRedraw = { ids: ReadonlySet<string>; from: number; to: number };

/** Pure: the entries for `doc`, given the entries for `before`. Only fences
 *  that touch the changed range are read again; the ones after it shift.
 *  `changed` says whether any fence was read again, `redrawn` which ones, and
 *  `mapping` moves decorations from `before` to `doc`. `steps`, the edit's
 *  own mapping, places a fence the edit moved. */
export function updateMermaidEntries(
  previous: readonly MermaidWidgetEntry[],
  before: ProseMirrorNode,
  doc: ProseMirrorNode,
  nextId: () => string,
  steps?: Mappable,
  matches: (language: string) => boolean = isMermaidLanguage,
): {
  entries: readonly MermaidWidgetEntry[];
  changed: boolean;
  redrawn: MermaidRedraw | null;
  mapping: Mapping;
} {
  const { range, mapping } = documentChange(before, doc);
  if (!range) return { entries: previous, changed: false, redrawn: null, mapping };
  const head: MermaidWidgetEntry[] = [];
  const touched: MermaidWidgetEntry[] = [];
  const tail: MermaidWidgetEntry[] = [];
  for (const entry of previous) {
    if (entry.end < range.from) head.push(entry);
    else if (entry.pos >= range.toBefore) tail.push(entry);
    else touched.push(entry);
  }
  const blocks = mermaidBlocksBetween(doc, Math.max(0, range.from - 1), range.to, matches).filter(
    (block) => block.end >= range.from,
  );
  const shift = range.to - range.toBefore;
  const changed = touched.length > 0 || blocks.length > 0;
  if (!changed) {
    if (shift === 0 || tail.length === 0) {
      return { entries: previous, changed: false, redrawn: null, mapping };
    }
    return {
      entries: [
        ...head,
        ...tail.map((entry) => ({ ...entry, pos: entry.pos + shift, end: entry.end + shift })),
      ],
      changed: false,
      redrawn: null,
      mapping,
    };
  }
  const edit = steps ? throughEdit(steps, mapping) : mapping;
  const read = reconcileMermaidEntries(
    touched,
    blocks,
    (pos) => {
      const mapped = edit.mapResult(pos, 1);
      return mapped.deleted ? null : mapped.pos;
    },
    nextId,
  );
  return {
    entries: [
      ...head,
      ...read,
      ...tail.map((entry) => ({ ...entry, pos: entry.pos + shift, end: entry.end + shift })),
    ],
    changed: true,
    redrawn: {
      ids: new Set([...touched, ...read].map(({ id }) => id)),
      from: Math.min(range.from, ...touched.map(({ pos }) => pos), ...read.map(({ pos }) => pos)),
      to: Math.max(
        range.to,
        ...touched.map(({ end }) => mapping.map(end)),
        ...read.map(({ end }) => end),
      ),
    },
    mapping,
  };
}

// ---------------------------------------------------------------------------
// Debounced render orchestration — separated from the ProseMirror/DOM
// wiring below so it's unit-testable with an injected fake render function
// and fake timers (mermaid itself can't run in jsdom).

export type MermaidRenderResult =
  | { status: "pending" }
  | { status: "rendered"; svg: string }
  | { status: "error"; message: string }
  | { status: "skipped" };

export type MermaidRenderFn = (id: string, source: string) => Promise<{ svg: string }>;

/** Keyed by an opaque string (the plugin uses the block's doc position as a
 *  string) so concurrent blocks debounce independently. */
export class MermaidRenderScheduler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastSource = new Map<string, string>();
  private readonly generation = new Map<string, number>();

  constructor(
    private readonly render: MermaidRenderFn,
    private readonly onResult: (key: string, result: MermaidRenderResult) => void,
    private readonly debounceMs: number = RENDER_DEBOUNCE_MS,
    private readonly maxChars: number = MAX_MERMAID_CHARS,
  ) {}

  /** Schedule a debounced render for `key` if `source` changed since the
   *  last call — or unconditionally when `force` (a theme change
   *  invalidates every previously-rendered SVG's colors even though no
   *  fence text changed). */
  schedule(key: string, source: string, options: { force?: boolean } = {}): void {
    if (!options.force && this.lastSource.get(key) === source) return;
    this.lastSource.set(key, source);

    const pending = this.timers.get(key);
    if (pending !== undefined) clearTimeout(pending);
    this.timers.delete(key);

    if (source.length > this.maxChars) {
      // Supersede any render already in flight for this key: a valid render
      // scheduled just before the edit crossed the guard could otherwise
      // resolve afterward (its generation still matched) and repaint its SVG
      // over this skipped state. Bumping the generation invalidates it.
      this.generation.set(key, (this.generation.get(key) ?? 0) + 1);
      this.onResult(key, { status: "skipped" });
      return;
    }

    this.onResult(key, { status: "pending" });
    const gen = (this.generation.get(key) ?? 0) + 1;
    this.generation.set(key, gen);
    const timer = setTimeout(() => {
      void this.run(key, source, gen);
    }, this.debounceMs);
    this.timers.set(key, timer);
  }

  private async run(key: string, source: string, gen: number): Promise<void> {
    try {
      const { svg } = await this.render(`dohc-mermaid-${key}`, source);
      if (this.generation.get(key) !== gen) return; // superseded by a newer edit
      this.onResult(key, { status: "rendered", svg });
    } catch (error) {
      if (this.generation.get(key) !== gen) return; // superseded — drop the stale error
      this.onResult(key, {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Drop all state for a key whose block no longer exists (deleted, or
   *  reminted under a different key). Cancels any in-flight debounce. */
  dispose(key: string): void {
    const pending = this.timers.get(key);
    if (pending !== undefined) clearTimeout(pending);
    this.timers.delete(key);
    this.lastSource.delete(key);
    this.generation.delete(key);
  }

  /** Drop scheduler state for every key not in `activeKeys`, that is, for
   *  fences deleted since the last sync, so timers/lastSource/generation
   *  don't leak across an editing session. */
  prune(activeKeys: ReadonlySet<string>): void {
    const keys = new Set<string>([
      ...this.timers.keys(),
      ...this.lastSource.keys(),
      ...this.generation.keys(),
    ]);
    for (const key of keys) {
      if (!activeKeys.has(key)) this.dispose(key);
    }
  }

  disposeAll(): void {
    for (const key of [...this.timers.keys(), ...this.lastSource.keys()]) this.dispose(key);
  }
}

// ---------------------------------------------------------------------------
// The lazy mermaid module — heavy, so it's only imported on first use, and
// cached module-wide (one `mermaid` instance per renderer process).

type MermaidModule = {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, text: string) => Promise<{ svg: string }>;
};

let mermaidModulePromise: Promise<MermaidModule> | null = null;
let initializedThemeKey: string | null = null;

/** Reads the same attribute theme.ts writes to <html data-theme>. */
function currentThemeName(): "light" | "dark" {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

/** Map dohc's warm-paper/graphite CSS tokens onto mermaid's `base` theme
 *  variables so diagrams read as part of the document instead of a
 *  default-mermaid insert. Falls back to the light palette if a
 *  custom property isn't resolvable (e.g. in a detached test DOM). */
function readThemeVariables(): Record<string, string> {
  const styles = getComputedStyle(document.documentElement);
  const token = (key: keyof ThemeTokens) =>
    styles.getPropertyValue(CSS_TOKEN_NAMES[key]).trim() || palette.light[key];
  return {
    background: token("bg"),
    primaryColor: token("panel2"),
    primaryTextColor: token("ink"),
    primaryBorderColor: token("line"),
    secondaryColor: token("panel"),
    tertiaryColor: token("panel"),
    lineColor: token("muted"),
    textColor: token("ink"),
  };
}

/** Lazy-load the mermaid package once per renderer process, then keep it
 *  (re-)initialized for the current theme — `initialize()` just replaces
 *  mermaidAPI's in-memory config, read fresh by the next `render()` call,
 *  so flipping themes is cheap. */
async function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import("mermaid").then(
      (mod) => (mod as { default?: MermaidModule }).default ?? (mod as unknown as MermaidModule),
    );
  }
  const mermaid = await mermaidModulePromise;
  const themeKey = currentThemeName();
  if (initializedThemeKey !== themeKey) {
    mermaid.initialize({
      startOnLoad: false,
      // SECURITY: the fence body is untrusted document text. 'strict'
      // sanitizes labels (embedded HTML tags become literal text) and
      // disables click/script bindings on the rendered diagram — the SVG
      // mermaid.render() returns is safe to insert as-is. This module never
      // feeds raw fence text through innerHTML itself; only mermaid's own
      // sanitized SVG output is inserted (see applyMermaidResult below).
      securityLevel: "strict",
      theme: "base",
      themeVariables: readThemeVariables(),
    });
    initializedThemeKey = themeKey;
  }
  return mermaid;
}

/** The production `MermaidRenderFn`. Most tests inject a fake or mock the
 *  import; the focused math integration test supplies jsdom's missing SVG
 *  layout APIs and exercises the real package. */
export async function renderMermaidDiagram(id: string, source: string): Promise<{ svg: string }> {
  const mermaid = await loadMermaid();
  return mermaid.render(id, source);
}

// ---------------------------------------------------------------------------
// ProseMirror wiring — decorations + the async render/DOM sync loop.

/** Click-on-diagram (or programmatic) entry point back into the source —
 *  mirrors the wikilink pill's "click to edit" affordance. */
export function focusMermaidSource(view: EditorView, blockPos: number): void {
  const target = Math.min(blockPos + 1, view.state.doc.content.size);
  const $pos = view.state.doc.resolve(target);
  view.dispatch(view.state.tr.setSelection(TextSelection.near($pos)).scrollIntoView());
  view.focus();
}

/** Each view's last result per fence id. ProseMirror draws a preview again
 *  when its fence moves into another block, as when it is wrapped in a quote;
 *  the fence's text has not changed, so nothing renders it again. */
const paintedResults = new WeakMap<EditorView, Map<string, MermaidRenderResult>>();

/** Each view's watch on its previews, for which of them are near what shows,
 *  and the watch each preview is under, to end it with the preview. */
const previewWatches = new WeakMap<EditorView, IntersectionObserver>();
const watchOfPreview = new WeakMap<Node, IntersectionObserver>();

function watchPreview(view: EditorView, preview: Element): void {
  const watch = previewWatches.get(view);
  if (!watch) return;
  watch.observe(preview);
  watchOfPreview.set(preview, watch);
}

function buildMermaidPreviewWidget(id: string): (view: EditorView) => HTMLElement {
  return (view) => {
    const container = document.createElement("div");
    container.className = "dohc-mermaid-preview";
    container.setAttribute("contenteditable", "false");
    // Stable per-block id, not the doc position: the widget DOM outlives
    // position shifts, so a position baked in here would go stale.
    container.dataset.mermaidId = id;

    const canvas = document.createElement("div");
    canvas.className = "dohc-mermaid-preview-canvas";
    canvas.setAttribute("aria-hidden", "true");

    const status = document.createElement("div");
    status.className = "dohc-mermaid-preview-status";
    status.hidden = true;

    container.addEventListener("mousedown", stopEditorMouseEvent);
    container.addEventListener("click", (event) => {
      stopEditorMouseEvent(event);
      // Resolve the fence's current position from plugin state at click time —
      // this widget DOM survives edits above it, so a captured pos is stale.
      const entry = mermaidPreviewKey.getState(view.state)?.entries.find((e) => e.id === id);
      if (entry) focusMermaidSource(view, entry.pos);
    });

    container.append(canvas, status);
    const painted = paintedResults.get(view)?.get(id);
    if (painted) applyMermaidResult(container, painted);
    watchPreview(view, container);
    return container;
  };
}

function buildMermaidDecorationSet(
  doc: ProseMirrorNode,
  entries: readonly MermaidWidgetEntry[],
  cursorPos: number,
): DecorationSet {
  return DecorationSet.create(
    doc,
    entries.flatMap((entry) => mermaidDecorations(entry, cursorPos)),
  );
}

function mermaidDecorations(entry: MermaidWidgetEntry, cursorPos: number): Decoration[] {
  const collapsed = isMermaidBlockCollapsed(entry, cursorPos);
  return [
    Decoration.node(
      entry.pos,
      entry.end,
      { class: collapsed ? "dohc-mermaid-block dohc-mermaid-collapsed" : "dohc-mermaid-block" },
      { mermaidId: entry.id },
    ),
    Decoration.widget(entry.end, buildMermaidPreviewWidget(entry.id), {
      // Keep the preview immediately after its source fence at the same
      // document boundary.
      side: 0,
      // Keyed by the stable widget id (not the doc position): ProseMirror's
      // widget equality is key-based, so an edit above the fence maps the
      // decoration to its new position while PM preserves the painted DOM
      // instead of destroying it and building an empty canvas.
      key: `mermaid-preview-${entry.id}`,
      mermaidId: entry.id,
      ignoreSelection: true,
      stopEvent: () => true,
      destroy: (preview) => watchOfPreview.get(preview)?.unobserve(preview as Element),
    }),
  ];
}

function applyMermaidResult(container: HTMLElement, result: MermaidRenderResult): void {
  const canvas = container.querySelector<HTMLElement>(".dohc-mermaid-preview-canvas");
  const status = container.querySelector<HTMLElement>(".dohc-mermaid-preview-status");
  if (!canvas || !status) return;

  if (result.status === "pending") {
    // Keep whatever is already painted (last good render, or nothing yet)
    // — no flicker while the debounce/render round-trip is in flight.
    return;
  }
  container.classList.remove("dohc-mermaid-preview--error", "dohc-mermaid-preview--skipped");
  if (result.status === "rendered") {
    // `svg` is mermaid's OWN sanitized output (securityLevel: 'strict'),
    // never the raw fence text — see loadMermaid()'s security comment.
    canvas.innerHTML = result.svg;
    status.hidden = true;
    status.textContent = "";
    return;
  }
  // error / skipped: drop any previously-rendered diagram so a stale SVG from
  // the last good render never lingers beside the new source's error or
  // oversize notice (the fence text no longer matches what's painted).
  canvas.innerHTML = "";
  if (result.status === "error") {
    container.classList.add("dohc-mermaid-preview--error");
    status.hidden = false;
    status.textContent = `Diagram error: ${result.message}`;
    return;
  }
  container.classList.add("dohc-mermaid-preview--skipped");
  status.hidden = false;
  status.textContent = "This diagram is too large to preview, over 10,000 characters.";
}

type MermaidPluginState = {
  /** Monotonic counter for minting fresh widget ids across the plugin's life. */
  seq: number;
  syncVersion: number;
  entries: readonly MermaidWidgetEntry[];
  expanded: readonly string[];
  set: DecorationSet;
};

const NO_EXPANDED: readonly string[] = [];

export function expandedIds(
  entries: readonly MermaidWidgetEntry[],
  cursorPos: number,
): readonly string[] {
  let found: string[] | null = null;
  for (const entry of entries) {
    if (cursorPos < entry.pos) break;
    if (cursorPos <= entry.end) {
      if (!found) found = [entry.id];
      else found.push(entry.id);
    }
  }
  return found ?? NO_EXPANDED;
}

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

const mermaidPreviewKey = new PluginKey<MermaidPluginState>("dohc-mermaid-preview");

export function makeMermaidPreviewPlugin(render: MermaidRenderFn = renderMermaidDiagram) {
  return new Plugin<MermaidPluginState>({
    key: mermaidPreviewKey,
    state: {
      init(_, instance) {
        let seq = 0;
        const entries = mermaidBlocksBetween(instance.doc, 0, instance.doc.content.size).map(
          (block) => ({ ...block, id: `m${seq++}` }),
        );
        const cursorPos = instance.selection.from;
        return {
          seq,
          syncVersion: 0,
          entries,
          expanded: expandedIds(entries, cursorPos),
          set: buildMermaidDecorationSet(instance.doc, entries, cursorPos),
        };
      },
      apply(tr, old, _oldState, newState) {
        if (!tr.docChanged && !tr.selectionSet) return old;
        let seq = old.seq;
        const update = tr.docChanged
          ? updateMermaidEntries(
              old.entries,
              tr.before,
              newState.doc,
              () => `m${seq++}`,
              tr.mapping,
            )
          : null;
        const entries = update?.entries ?? old.entries;
        const syncVersion = update?.changed ? old.syncVersion + 1 : old.syncVersion;
        const cursorPos = newState.selection.from;
        const expanded = expandedIds(entries, cursorPos);
        const redrawn = update?.redrawn ?? null;
        if (!redrawn && sameIds(old.expanded, expanded)) {
          if (!update) return old;
          return {
            seq,
            syncVersion,
            entries,
            expanded,
            set: old.set.map(update.mapping, newState.doc),
          };
        }
        const toggled = new Set<string>();
        for (const id of expanded) if (!old.expanded.includes(id)) toggled.add(id);
        for (const id of old.expanded) if (!expanded.includes(id)) toggled.add(id);
        const set = update ? old.set.map(update.mapping, newState.doc) : old.set;
        const ofFence = (ids: ReadonlySet<string>) => (spec: { mermaidId?: string }) =>
          spec.mermaidId !== undefined && ids.has(spec.mermaidId);
        const stale = redrawn ? set.find(redrawn.from, redrawn.to, ofFence(redrawn.ids)) : [];
        const added: Decoration[] = [];
        for (const entry of entries) {
          if (redrawn?.ids.has(entry.id)) {
            added.push(...mermaidDecorations(entry, cursorPos));
          } else if (toggled.has(entry.id)) {
            stale.push(...set.find(entry.pos, entry.end, ofFence(new Set([entry.id]))));
            added.push(...mermaidDecorations(entry, cursorPos));
          }
        }
        return {
          seq,
          syncVersion,
          entries,
          expanded,
          set: set.remove(stale).add(newState.doc, added),
        };
      },
    },
    props: {
      decorations(state) {
        return mermaidPreviewKey.getState(state)?.set;
      },
    },
    view(editorView) {
      const painted = new Map<string, MermaidRenderResult>();
      paintedResults.set(editorView, painted);
      const scheduler = new MermaidRenderScheduler(render, (key, result) => {
        if (result.status !== "pending") painted.set(key, result);
        const container = editorView.dom.querySelector<HTMLElement>(
          `.dohc-mermaid-preview[data-mermaid-id="${key}"]`,
        );
        if (container) applyMermaidResult(container, result);
      });

      // A diagram is drawn once its preview is within a window's height of
      // what shows. Drawing every diagram of a long note as it opened kept the
      // app busy for seconds, and the keys typed then waited behind it.
      // Where nothing can watch, as in a test's DOM, every diagram is near.
      const near = new Set<string>();
      const watch =
        typeof IntersectionObserver === "undefined"
          ? null
          : new IntersectionObserver(
              (changes) => {
                for (const change of changes) {
                  const id = (change.target as HTMLElement).dataset.mermaidId;
                  if (id === undefined) continue;
                  if (change.isIntersecting) near.add(id);
                  else near.delete(id);
                }
                syncBlocks(editorView);
              },
              // The margin of the window, and of the pane that scrolls the note.
              { rootMargin: "100% 0px", scrollMargin: "100% 0px" } as IntersectionObserverInit,
            );

      let syncedVersion = -1;

      function syncBlocks(view: EditorView, options: { force?: boolean } = {}): void {
        const pluginState = mermaidPreviewKey.getState(view.state);
        if (pluginState) syncedVersion = pluginState.syncVersion;
        const entries = pluginState?.entries ?? [];
        const activeIds = new Set<string>();
        for (const entry of entries) {
          activeIds.add(entry.id);
          if (!watch || near.has(entry.id)) scheduler.schedule(entry.id, entry.text, options);
          // A diagram away from what shows keeps its old colors until it is
          // near again: forgetting its source draws it again then.
          else if (options.force) scheduler.dispose(entry.id);
        }
        // Prune scheduler state for fences deleted since the last sync so
        // timers/lastSource/generation don't accumulate across the session.
        scheduler.prune(activeIds);
        for (const id of painted.keys()) if (!activeIds.has(id)) painted.delete(id);
        for (const id of near) if (!activeIds.has(id)) near.delete(id);
      }

      if (watch) {
        previewWatches.set(editorView, watch);
        // The previews drawn with the view, before this watch was made.
        for (const preview of editorView.dom.querySelectorAll(".dohc-mermaid-preview")) {
          watchPreview(editorView, preview);
        }
      }

      let lastThemeKey = currentThemeName();
      // Theme flips happen via a plain attribute write on <html> (theme.ts),
      // not a ProseMirror transaction — a MutationObserver is the only way
      // to notice one and re-render every visible diagram's colors.
      const observer = new MutationObserver(() => {
        const themeKey = currentThemeName();
        if (themeKey === lastThemeKey) return;
        lastThemeKey = themeKey;
        syncBlocks(editorView, { force: true });
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });

      syncBlocks(editorView);

      return {
        update(view) {
          const nextVersion = mermaidPreviewKey.getState(view.state)?.syncVersion;
          if (nextVersion !== syncedVersion) syncBlocks(view);
        },
        destroy() {
          observer.disconnect();
          watch?.disconnect();
          previewWatches.delete(editorView);
          scheduler.disposeAll();
          paintedResults.delete(editorView);
        },
      };
    },
  });
}
