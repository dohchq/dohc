import { Extension, type Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { EditorMenuCommand } from "../../ipc/channels";
import { matchesShortcut } from "../../shortcuts/shortcutRegistry";

export const findReplaceKey = new PluginKey<FindReplaceState>("dohc-find-replace");

type FindMatch = { from: number; to: number };

export type FindReplaceState = {
  open: boolean;
  replaceOpen: boolean;
  openNonce: number;
  focusTarget: "find" | "replace";
  query: string;
  replacement: string;
  caseSensitive: boolean;
  matches: FindMatch[];
  /** Index into `matches`, or -1 when there are none. */
  activeIndex: number;
};

export const CLOSED_FIND_REPLACE_STATE: FindReplaceState = {
  open: false,
  replaceOpen: false,
  openNonce: 0,
  focusTarget: "find",
  query: "",
  replacement: "",
  caseSensitive: false,
  matches: [],
  activeIndex: -1,
};

export type FindReplaceAction =
  | { type: "open"; replace: boolean; query?: string }
  | { type: "close" }
  | { type: "setQuery"; query: string }
  | { type: "setReplacement"; replacement: string }
  | { type: "toggleCase" }
  | { type: "toggleReplace" }
  | { type: "next" }
  | { type: "prev" }
  | { type: "sync" };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Pure: search the doc's text (all of it — prose and code blocks alike)
 *  for `query`, returning absolute-position match ranges in document
 *  order. Adjacent text nodes whose positions are contiguous are merged
 *  into one search run first, so a match can span node/mark boundaries
 *  within a textblock (`**bo**ld` searching "old") without spanning an
 *  actual block boundary or a non-text leaf. */
export function computeMatches(
  doc: ProseMirrorNode,
  query: string,
  caseSensitive: boolean,
): FindMatch[] {
  if (!query) return [];
  const matches: FindMatch[] = [];
  const re = new RegExp(escapeRegExp(query), caseSensitive ? "g" : "gi");

  let runText = "";
  let runStart = -1;
  let expectedPos = -1;

  const flush = () => {
    if (!runText) return;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(runText)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      matches.push({ from: runStart + m.index, to: runStart + m.index + m[0].length });
    }
    runText = "";
    runStart = -1;
  };

  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    if (pos !== expectedPos) {
      flush();
      runStart = pos;
    }
    runText += node.text;
    expectedPos = pos + node.text.length;
  });
  flush();

  return matches;
}

/** Pure: wrapping "next match" index. -1 (nothing active yet) starts at 0;
 *  0 matches always yields -1. */
export function nextMatchIndex(count: number, activeIndex: number): number {
  if (count === 0) return -1;
  if (activeIndex < 0) return 0;
  return (activeIndex + 1) % count;
}

/** Pure: wrapping "previous match" index — from -1/nothing-active wraps to
 *  the last match, matching how Shift+Enter behaves before any match is
 *  selected. */
export function prevMatchIndex(count: number, activeIndex: number): number {
  if (count === 0) return -1;
  if (activeIndex < 0) return count - 1;
  return (activeIndex - 1 + count) % count;
}

function recomputeMatches(state: FindReplaceState, doc: ProseMirrorNode): FindReplaceState {
  const matches = computeMatches(doc, state.query, state.caseSensitive);
  return { ...state, matches, activeIndex: matches.length ? 0 : -1 };
}

/** Pure: the find/replace state machine. `doc` is only read for the cases
 *  that need to recompute matches (a query/case/open change, or a `sync`
 *  after the doc itself changed) — cheap to call unconditionally. */
export function findReplaceReducer(
  state: FindReplaceState,
  action: FindReplaceAction,
  doc: ProseMirrorNode,
): FindReplaceState {
  switch (action.type) {
    case "open": {
      const query = action.query !== undefined ? action.query : state.query;
      const focusTarget: "find" | "replace" =
        action.replace && query.length > 0 ? "replace" : "find";
      return recomputeMatches(
        {
          ...state,
          open: true,
          replaceOpen: state.replaceOpen || action.replace,
          openNonce: state.openNonce + 1,
          focusTarget,
          query,
        },
        doc,
      );
    }
    case "close":
      return { ...CLOSED_FIND_REPLACE_STATE };
    case "setQuery":
      return recomputeMatches({ ...state, query: action.query }, doc);
    case "toggleCase":
      return recomputeMatches({ ...state, caseSensitive: !state.caseSensitive }, doc);
    case "setReplacement":
      return { ...state, replacement: action.replacement };
    case "toggleReplace":
      return { ...state, replaceOpen: !state.replaceOpen };
    case "next":
      return { ...state, activeIndex: nextMatchIndex(state.matches.length, state.activeIndex) };
    case "prev":
      return { ...state, activeIndex: prevMatchIndex(state.matches.length, state.activeIndex) };
    case "sync": {
      // The doc changed underneath an open search (typing, a paste, a
      // replace-active) — recompute, and keep the search progressing
      // forward: first try to hold the same match by its (now possibly
      // shifted) start position; if it's gone (e.g. it was just replaced),
      // advance to the nearest remaining match at or after where we were,
      // wrapping to the first only when nothing follows. This makes
      // repeated single "Replace" clicks walk down the document instead of
      // snapping back to the top.
      if (!state.query) return state;
      const matches = computeMatches(doc, state.query, state.caseSensitive);
      const prevFrom = state.matches[state.activeIndex]?.from;
      let activeIndex: number;
      if (matches.length === 0) {
        activeIndex = -1;
      } else if (prevFrom === undefined) {
        activeIndex = 0;
      } else {
        const exact = matches.findIndex((m) => m.from === prevFrom);
        const forward = exact >= 0 ? exact : matches.findIndex((m) => m.from >= prevFrom);
        activeIndex = forward >= 0 ? forward : 0;
      }
      return { ...state, matches, activeIndex };
    }
    default:
      return state;
  }
}

/** ⌘G and ⇧⌘G on macOS, F3 and Shift+F3 elsewhere. */
export function findStepForKey(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  platform = window.dohcDesktop?.platform,
): "next" | "prev" | null {
  if (matchesShortcut(event, "find-again-next", platform)) return "next";
  if (matchesShortcut(event, "find-again-previous", platform)) return "prev";
  return null;
}

/** Build a replace-active transaction. Returns null when there's no active
 *  match. Plain `Transaction#insertText` replacement — it inherits marks
 *  from the replaced range the way ProseMirror normally does for a typed
 *  replacement, and leaves everything outside [from,to) untouched. */
export function buildReplaceActiveTransaction(
  state: EditorState,
  find: Pick<FindReplaceState, "matches" | "activeIndex" | "replacement">,
): Transaction | null {
  const match = find.matches[find.activeIndex];
  if (!match) return null;
  return state.tr.insertText(find.replacement, match.from, match.to);
}

/** Build a replace-all transaction. Applies back-to-front (highest
 *  position first) so each match's [from,to) — computed once against the
 *  original doc — is still valid in the transaction's doc-so-far when its
 *  turn comes, since only positions strictly after it have been edited. */
export function buildReplaceAllTransaction(
  state: EditorState,
  find: Pick<FindReplaceState, "matches" | "replacement">,
): { tr: Transaction; count: number } {
  const tr = state.tr;
  const ordered = [...find.matches].sort((a, b) => b.from - a.from);
  for (const match of ordered) {
    tr.insertText(find.replacement, match.from, match.to);
  }
  return { tr, count: find.matches.length };
}

function matchDecoration(match: FindMatch, active: boolean): Decoration {
  return Decoration.inline(match.from, match.to, {
    class: active ? "dohc-find-match dohc-find-match--active" : "dohc-find-match",
  });
}

type FindHighlights = {
  doc: ProseMirrorNode;
  matches: FindMatch[];
  activeIndex: number;
  set: DecorationSet;
};

/** The match highlights for `state`. A long note can hold thousands of
 *  matches, so this reuses `last` while the doc and matches stay the same:
 *  a selection or field change keeps it, and Next or Previous restyles
 *  only the two matches whose active state changed. */
function findHighlights(state: EditorState, last?: FindHighlights): FindHighlights | undefined {
  const find = findReplaceKey.getState(state);
  if (!find || !find.open || find.matches.length === 0) return undefined;
  const { matches, activeIndex } = find;
  if (!last || last.doc !== state.doc || last.matches !== matches) {
    const decorations = matches.map((match, index) =>
      matchDecoration(match, index === activeIndex),
    );
    return {
      doc: state.doc,
      matches,
      activeIndex,
      set: DecorationSet.create(state.doc, decorations),
    };
  }
  if (last.activeIndex === activeIndex) return last;
  const changed = [last.activeIndex, activeIndex].filter((index) => index >= 0);
  const set = last.set
    .remove(changed.map((index) => matchDecoration(matches[index], index === last.activeIndex)))
    .add(
      state.doc,
      changed.map((index) => matchDecoration(matches[index], index === activeIndex)),
    );
  return { doc: state.doc, matches, activeIndex, set };
}

/** The ProseMirror plugin: owns FindReplaceState and renders match
 *  decorations. All mutation goes through `tr.setMeta(findReplaceKey,
 *  action)` — see `FindReplaceAction`. */
export function makeFindReplacePlugin() {
  let highlights: FindHighlights | undefined;
  return new Plugin<FindReplaceState>({
    key: findReplaceKey,
    state: {
      init: () => CLOSED_FIND_REPLACE_STATE,
      apply(tr, old) {
        const action = tr.getMeta(findReplaceKey) as FindReplaceAction | undefined;
        if (action) return findReplaceReducer(old, action, tr.doc);
        if (tr.docChanged && old.open && old.query) {
          return findReplaceReducer(old, { type: "sync" }, tr.doc);
        }
        return old;
      },
    },
    props: {
      decorations(state) {
        highlights = findHighlights(state, highlights);
        return highlights?.set;
      },
      handleKeyDown(view, event) {
        const step = findStepForKey(event);
        return step !== null && findAgain(view, step);
      },
    },
  });
}

function findAgain(view: EditorView, step: "next" | "prev"): boolean {
  const find = findReplaceKey.getState(view.state);
  if (!find?.open || !find.query) return false;
  view.dispatch(view.state.tr.setMeta(findReplaceKey, { type: step } satisfies FindReplaceAction));
  return true;
}

function openFindReplace(editor: Editor, replace: boolean) {
  const { state } = editor;
  const { from, to } = state.selection;
  const selected = from === to ? "" : state.doc.textBetween(from, to, " ");
  const tr = state.tr.setMeta(findReplaceKey, {
    type: "open",
    replace,
    query: selected || undefined,
  } satisfies FindReplaceAction);
  editor.view.dispatch(tr);
}

/** What each find shortcut runs, by its shortcut id. Returns whether the
 *  editor took the command, as a keymap handler does. */
export function runFindCommand(editor: Editor, command: EditorMenuCommand): boolean {
  if (command === "find-again-next" || command === "find-again-previous") {
    return findAgain(editor.view, command === "find-again-next" ? "next" : "prev");
  }
  openFindReplace(editor, command === "editor-replace");
  return true;
}

/** The Tiptap extension: wires Find and Replace, and registers the
 *  decoration plugin. A ready-made singleton (like `MARKDOWN_EXTENSION`
 *  next to it in MarkdownEditor.tsx) — stateless, safe to share across
 *  editor instances. */
export const findReplaceExtension = Extension.create({
  name: "dohcFindReplace",
  addProseMirrorPlugins() {
    return [makeFindReplacePlugin()];
  },
  addKeyboardShortcuts() {
    // macOS keeps ⌘H for Hide. Its keymap matches ⌥⌘F by keyCode, because
    // the key reports the Option character ƒ.
    const replace = window.dohcDesktop?.platform === "darwin" ? "Mod-Alt-f" : "Mod-h";
    return {
      "Mod-f": ({ editor }) => runFindCommand(editor, "editor-find"),
      [replace]: ({ editor }) => runFindCommand(editor, "editor-replace"),
    };
  },
});
