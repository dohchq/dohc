import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { CommentAnchor, CommentPlaces } from "../workbench/fileComments";
import { quoteFinder } from "./commentAnchors";

export const commentHighlightKey = new PluginKey<DecorationSet>("dohc-comment-highlights");

const FIND_AGAIN_MS = 400;
const ATTRIBUTE = "data-comment-thread";

function paint(doc: ProseMirrorNode, anchors: readonly CommentAnchor[]): DecorationSet {
  const decorations: Decoration[] = [];
  if (anchors.length === 0) return DecorationSet.empty;
  const find = quoteFinder(doc);
  for (const anchor of anchors) {
    const range = find(anchor.quote);
    if (!range) continue;
    decorations.push(
      Decoration.inline(
        range.from,
        range.to,
        {
          class: "rounded-[2px] bg-accent/15 underline decoration-accent/60 underline-offset-2",
          [ATTRIBUTE]: anchor.threadId,
        },
        { threadId: anchor.threadId },
      ),
    );
  }
  return DecorationSet.create(doc, decorations);
}

export function setCommentAnchors(state: EditorState, anchors: readonly CommentAnchor[]) {
  return state.tr.setMeta(commentHighlightKey, anchors).setMeta("addToHistory", false);
}

// Each anchor's place in reading order, or null for a passage the Page lacks.
// An order, not a position, so typing elsewhere in the Page changes nothing.
function placesOf(painted: DecorationSet, anchors: readonly CommentAnchor[]): CommentPlaces {
  const starts = new Map<string, number>();
  for (const decoration of painted.find()) {
    const { threadId } = decoration.spec as { threadId: string };
    starts.set(threadId, Math.min(starts.get(threadId) ?? decoration.from, decoration.from));
  }
  const order = [...starts.entries()].sort((a, b) => a[1] - b[1]).map(([threadId]) => threadId);
  return new Map(
    anchors.map((anchor) => {
      const at = order.indexOf(anchor.threadId);
      return [anchor.threadId, at === -1 ? null : at];
    }),
  );
}

export function makeCommentHighlightPlugin(options: {
  anchors: () => readonly CommentAnchor[];
  onOpen: (threadIds: string[]) => void;
  // Where the highlights sit after each change to them; undefined once the
  // editor closes.
  onPlaced?: (places: CommentPlaces | undefined) => void;
}) {
  return new Plugin<DecorationSet>({
    key: commentHighlightKey,
    state: {
      init: (_, state) => paint(state.doc, options.anchors()),
      apply(tr, painted) {
        const anchors = tr.getMeta(commentHighlightKey) as readonly CommentAnchor[] | undefined;
        if (anchors) return paint(tr.doc, anchors);
        return tr.docChanged ? painted.map(tr.mapping, tr.doc) : painted;
      },
    },
    props: {
      decorations: (state) => commentHighlightKey.getState(state),
      handleClick(view, _pos, event) {
        const span = (event.target as HTMLElement | null)?.closest(`[${ATTRIBUTE}]`);
        if (!span) return false;
        const from = view.posAtDOM(span, 0);
        const to = view.posAtDOM(span, span.childNodes.length);
        const threadIds = (commentHighlightKey.getState(view.state)?.find(from, to) ?? [])
          .filter((decoration) => decoration.from <= from && to <= decoration.to)
          .map((decoration) => (decoration.spec as { threadId: string }).threadId);
        if (threadIds.length > 0) options.onOpen(threadIds);
        return false;
      },
    },
    view(view) {
      let timer = 0;
      let reported: DecorationSet | undefined;
      const report = () => {
        const painted = commentHighlightKey.getState(view.state);
        if (!painted || painted === reported) return;
        reported = painted;
        options.onPlaced?.(placesOf(painted, options.anchors()));
      };
      report();
      return {
        update(view, previous) {
          report();
          if (view.state.doc === previous.doc || options.anchors().length === 0) return;
          window.clearTimeout(timer);
          timer = window.setTimeout(() => {
            if (!view.isDestroyed) view.dispatch(setCommentAnchors(view.state, options.anchors()));
          }, FIND_AGAIN_MS);
        },
        destroy() {
          window.clearTimeout(timer);
          options.onPlaced?.(undefined);
        },
      };
    },
  });
}
