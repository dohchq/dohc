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
  syncVersion: number;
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
  onHostCreated: (id: string, host: HTMLElement) => void,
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
          onHostCreated(entry.id, host);
          return host;
        },
        { side: 0, key: `visual-block-${entry.id}`, ignoreSelection: true, stopEvent: () => true },
      ),
    ]),
  );
}

export function makeVisualBlockPlugin(store?: VisualBlockStore) {
  const hosts = new Map<string, HTMLElement>();
  let hostsDirty = false;
  const onHostCreated = (id: string, host: HTMLElement) => {
    hosts.set(id, host);
    hostsDirty = true;
  };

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
          syncVersion: 0,
          entries,
          expanded: expandedIds(entries, selection.from),
          set: buildDecorations(doc, entries, selection.from, onHostCreated),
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
          return update
            ? {
                seq,
                syncVersion: old.syncVersion,
                entries,
                expanded,
                set: old.set.map(update.mapping, doc),
              }
            : old;
        }
        return {
          seq,
          syncVersion: old.syncVersion + 1,
          entries,
          expanded,
          set: buildDecorations(doc, entries, selection.from, onHostCreated),
        };
      },
    },
    props: { decorations: (state) => visualBlockKey.getState(state)?.set },
    view(editorView) {
      let syncedVersion = -1;
      let lastMounted: readonly MountedVisualBlock[] = EMPTY;

      const syncMounted = (view: EditorView, defer = false) => {
        const pluginState = visualBlockKey.getState(view.state);
        const nextVersion = pluginState?.syncVersion ?? 0;
        const entries = pluginState?.entries ?? [];
        if (
          nextVersion === syncedVersion &&
          !hostsDirty &&
          lastMounted.length === entries.length &&
          lastMounted.every((block) => view.dom.contains(block.host))
        ) {
          return;
        }
        syncedVersion = nextVersion;
        hostsDirty = false;
        const activeIds = new Set<string>();
        const mounted: MountedVisualBlock[] = [];
        for (const { id, language, text } of entries) {
          if (!language || !isVisual(language)) continue;
          activeIds.add(id);
          let host = hosts.get(id);
          if (!host || !view.dom.contains(host)) {
            host =
              view.dom.querySelector<HTMLElement>(
                `.dohc-visual-block-host[data-visual-id="${id}"]`,
              ) ?? undefined;
            if (host) hosts.set(id, host);
            else hosts.delete(id);
          }
          if (host) mounted.push({ id, language, text, host });
        }
        for (const id of hosts.keys()) {
          if (!activeIds.has(id)) hosts.delete(id);
        }
        lastMounted = mounted.length > 0 ? mounted : EMPTY;
        store?.set(lastMounted, defer);
      };

      syncMounted(editorView, true);
      return {
        update: (view) => syncMounted(view),
        destroy() {
          hosts.clear();
          hostsDirty = false;
          lastMounted = EMPTY;
          store?.set(EMPTY, true);
        },
      };
    },
  });
}
