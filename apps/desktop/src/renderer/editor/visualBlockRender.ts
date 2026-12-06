import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import {
  expandedIds,
  focusMermaidSource,
  isMermaidBlockCollapsed,
  mermaidBlocksBetween,
  sameIds,
  updateMermaidEntries,
  type MermaidWidgetEntry,
} from "./mermaidRender";

export type VisualBlockLanguage = "html-preview" | "svg";
export type MountedVisualBlock = {
  id: string;
  language: VisualBlockLanguage;
  text: string;
  host: HTMLElement;
};
export type VisualBlockStore = ReturnType<typeof createVisualBlockStore>;

type VisualPluginState = {
  seq: number;
  entries: readonly MermaidWidgetEntry[];
  expanded: readonly string[];
  set: DecorationSet;
};

const EMPTY: readonly MountedVisualBlock[] = [];
const visualBlockKey = new PluginKey<VisualPluginState>("dohc-visual-blocks");
const isVisual = (lang: string): lang is VisualBlockLanguage =>
  lang === "html-preview" || lang === "svg";

export function createVisualBlockStore() {
  let snapshot: readonly MountedVisualBlock[] = EMPTY;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((fn) => fn());
  return {
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    getSnapshot: () => snapshot,
    set(next: readonly MountedVisualBlock[], defer = false) {
      if (
        snapshot.length === next.length &&
        snapshot.every(
          (a, i) =>
            a.id === next[i]!.id &&
            a.language === next[i]!.language &&
            a.text === next[i]!.text &&
            a.host === next[i]!.host,
        )
      )
        return;
      snapshot = next;
      if (listeners.size === 0) return;
      if (defer) queueMicrotask(emit);
      else emit();
    },
  };
}

export function focusVisualBlockSource(view: EditorView | null | undefined, id: string): void {
  const entry = view && visualBlockKey.getState(view.state)?.entries.find((item) => item.id === id);
  if (view && entry) focusMermaidSource(view, entry.pos);
}

function buildDecorations(
  doc: ProseMirrorNode,
  entries: readonly MermaidWidgetEntry[],
  cursorPos: number,
): DecorationSet {
  return DecorationSet.create(
    doc,
    entries.flatMap((entry) => [
      Decoration.node(entry.pos, entry.end, {
        class: isMermaidBlockCollapsed(entry, cursorPos)
          ? "dohc-visual-source dohc-mermaid-collapsed"
          : "dohc-visual-source",
      }),
      Decoration.widget(
        entry.end,
        () => {
          const host = document.createElement("div");
          host.className = "dohc-visual-block-host";
          host.setAttribute("contenteditable", "false");
          host.dataset.visualId = entry.id;
          return host;
        },
        { side: 0, key: `visual-block-${entry.id}`, ignoreSelection: true, stopEvent: () => true },
      ),
    ]),
  );
}

function collectMounted(view: EditorView): readonly MountedVisualBlock[] {
  const entries = visualBlockKey.getState(view.state)?.entries ?? [];
  const mounted = entries.flatMap(({ id, language, text }) => {
    if (!language || !isVisual(language)) return [];
    const host = view.dom.querySelector<HTMLElement>(
      `.dohc-visual-block-host[data-visual-id="${id}"]`,
    );
    return host ? [{ id, language, text, host }] : [];
  });
  return mounted.length > 0 ? mounted : EMPTY;
}

export function makeVisualBlockPlugin(store?: VisualBlockStore) {
  return new Plugin<VisualPluginState>({
    key: visualBlockKey,
    state: {
      init(_, { doc, selection }) {
        let seq = 0;
        const entries = mermaidBlocksBetween(doc, 0, doc.content.size, isVisual).map((b) => ({
          ...b,
          id: `v${seq++}`,
        }));
        return {
          seq,
          entries,
          expanded: expandedIds(entries, selection.from),
          set: buildDecorations(doc, entries, selection.from),
        };
      },
      apply(tr, old, _, { doc, selection }) {
        if (!tr.docChanged && !tr.selectionSet) return old;
        let seq = old.seq;
        const update = tr.docChanged
          ? updateMermaidEntries(
              old.entries,
              tr.before,
              doc,
              () => `v${seq++}`,
              tr.mapping,
              isVisual,
            )
          : null;
        const entries = update?.entries ?? old.entries;
        const expanded = expandedIds(entries, selection.from);
        if (!update?.redrawn && sameIds(old.expanded, expanded)) {
          return update ? { seq, entries, expanded, set: old.set.map(update.mapping, doc) } : old;
        }
        return { seq, entries, expanded, set: buildDecorations(doc, entries, selection.from) };
      },
    },
    props: { decorations: (state) => visualBlockKey.getState(state)?.set },
    view(editorView) {
      store?.set(collectMounted(editorView), true);
      return {
        update: (view) => store?.set(collectMounted(view)),
        destroy: () => store?.set(EMPTY, true),
      };
    },
  });
}
