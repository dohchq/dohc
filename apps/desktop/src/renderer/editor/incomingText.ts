import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import * as Y from "yjs";
import { BODY_SEQUENCE_FIELD } from "@dohc/ydoc-projection/body-sequence-yjs";
import type { CollabPositions } from "./collabPositions";

const incomingTextKey = new PluginKey<DecorationSet>("dohc-incoming-text");
// Each anchor resolution walks back through the sequence. Keep bulk rewrites
// from doing that work for every run of text just to show a temporary cue.
const MAX_RUNS = 32;

// A single editor replacement can cover several edits and all the unchanged
// text between them. Follow the new letters themselves, even in repeated text.
function insertedRuns(sequence: Y.Text, change: Y.Transaction) {
  const runs: { end: Y.RelativePosition; text: string }[] = [];
  for (const [client, end] of change.afterState) {
    let clock = change.beforeState.get(client) ?? 0;
    while (clock < end) {
      const item = Y.getItem(change.doc.store, Y.createID(client, clock));
      const offset = clock - item.id.clock;
      clock = item.id.clock + item.length;
      if (item.deleted || item.parent !== sequence || !(item.content instanceof Y.ContentString))
        continue;
      if (runs.length === MAX_RUNS) return [];
      const last = Y.createID(client, clock - 1);
      runs.push({
        end: new Y.RelativePosition(null, BODY_SEQUENCE_FIELD, last, -1),
        text: item.content.str.slice(offset),
      });
    }
  }
  return runs;
}

export function makeIncomingTextPlugin(positions: CollabPositions) {
  const doc = positions.doc();
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  let incoming: Y.Transaction | null = null;
  return new Plugin<DecorationSet>({
    key: incomingTextKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, current, _before, state) {
        if (tr.getMeta(incomingTextKey)) return DecorationSet.empty;
        if (!tr.docChanged) return current;
        if (!incoming || !positions.isShownChange(tr)) return DecorationSet.empty;
        const marks: Decoration[] = [];
        for (const { end, text } of insertedRuns(sequence, incoming)) {
          const to = positions.position(state, end);
          if (to === null || to > state.doc.content.size) continue;
          const from = to - text.length;
          if (from < 0 || state.doc.textBetween(from, to) !== text) continue;
          marks.push(Decoration.inline(from, to, { class: "dohc-incoming-text" }));
        }
        return DecorationSet.create(state.doc, marks);
      },
    },
    props: { decorations: (state) => incomingTextKey.getState(state) },
    view(view) {
      // The binding projects the sequence in afterTransaction. Only an observed
      // nonlocal edit qualifies, so initial projection and local undo stay quiet.
      const observe = (event: Y.YTextEvent) => {
        incoming = event.transaction.local || view.composing ? null : event.transaction;
      };
      const settled = () => {
        incoming = null;
      };
      sequence.observe(observe);
      doc.on("afterAllTransactions", settled);
      let timer = 0;
      return {
        update(view, previous) {
          const current = incomingTextKey.getState(view.state);
          if (current === incomingTextKey.getState(previous)) return;
          window.clearTimeout(timer);
          if (current === DecorationSet.empty) return;
          function clear() {
            if (view.isDestroyed) return;
            if (view.composing) {
              timer = window.setTimeout(clear, 200);
              return;
            }
            view.dispatch(
              view.state.tr.setMeta(incomingTextKey, true).setMeta("addToHistory", false),
            );
          }
          timer = window.setTimeout(clear, 900);
        },
        destroy() {
          window.clearTimeout(timer);
          sequence.unobserve(observe);
          doc.off("afterAllTransactions", settled);
        },
      };
    },
  });
}
