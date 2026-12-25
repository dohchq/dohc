import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type * as Y from "yjs";
import { bodySequenceBlocks, isBodySequenceChange } from "./bodySequenceEditor.js";

/** How long the page's stylesheet shows the cue. */
export const ARRIVAL_CUE_MS = 2_400;
/**
 * How many names the stylesheet has for the one cue, `arrived-0` and up. A name is free again at the first change after
 * its cue has played, so it takes this many arrivals within one cue's length to run out.
 */
export const ARRIVAL_CUES = 32;

/** What a mark remembers: when its change arrived, and the name it took. */
interface Mark {
  readonly at: number;
  readonly name: number;
}
const key = new PluginKey<DecorationSet>("dohcArrivalCue");
const markOf = (decoration: Decoration) => decoration.spec as Mark;

/** A name no block has now, so the cue starts afresh even on an element drawn for another block. Else the oldest one. */
function nameFor(marks: readonly Decoration[]): number {
  const last = new Map<number, number>();
  for (const { at, name } of marks.map(markOf)) last.set(name, Math.max(at, last.get(name) ?? 0));
  const names = Array.from({ length: ARRIVAL_CUES }, (_, name) => name);
  return names.reduce((best, name) =>
    (last.get(name) ?? 0) < (last.get(best) ?? 0) ? name : best,
  );
}

/** What a block says and how it is drawn: itself, and every list, item or quote it is in. */
function reads(doc: ProseMirrorNode, start: number): string {
  const at = doc.resolve(start);
  const inside = Array.from({ length: at.depth }, (_, depth) => at.node(depth + 1));
  return JSON.stringify([inside.map((node) => [node.type.name, node.attrs]), at.nodeAfter]);
}

/** The marks on the lines a change reaches, from the first place it touches to the last, and not on the ones beside them. */
function marksReached(marks: DecorationSet, { mapping }: Transaction): Decoration[] {
  let from = Number.POSITIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  mapping.maps.forEach((map, at) =>
    map.forEach((_oldFrom, _oldTo, newFrom, newTo) => {
      const later = mapping.slice(at + 1);
      from = Math.min(from, later.map(newFrom, -1));
      to = Math.max(to, later.map(newTo, 1));
    }),
  );
  return from > to ? [] : marks.find(from, to).filter((mark) => mark.from < to && from < mark.to);
}

/**
 * Marks the blocks rewritten by a change from elsewhere, one whose Yjs origin `arrived` accepts, so the page's
 * stylesheet can tint them for a moment. It says only that something arrived: a page isn't told who made a change.
 *
 * The class comes with the change itself, and CSS fades it. Nothing is dispatched later to take it off, since a redraw
 * between a tap and the editor hearing of it puts the caret back where it was. A mark that has played goes with the
 * next change to the page, and the person's own change takes the marks it reaches, so a block the editor draws again
 * never plays an old one. Each arrival takes a name no block has, so one that changes again plays again. The line being
 * composed keeps the class it has, as changing it could end the composition.
 */
export function arrivalCue(
  doc: Y.Doc,
  arrived: (origin: unknown) => boolean,
): Plugin<DecorationSet> {
  // What each block was before the change that is arriving, or null while none is.
  let arriving: ReturnType<typeof bodySequenceBlocks> | null = null;
  let view: EditorView | null = null;
  return new Plugin<DecorationSet>({
    key,
    state: {
      init: () => DecorationSet.empty,
      apply(transaction, was, stateBefore, state) {
        const shows = arriving !== null && isBodySequenceChange(transaction);
        if (!transaction.docChanged || (was === DecorationSet.empty && !shows)) return was;
        const now = Date.now();
        const composing = view?.composing ?? false;
        const old = was.find();
        const { head: headBefore } = stateBefore.selection;
        // One still playing, or on the line being composed, whose class must stay as it is.
        const stays = (decoration: Decoration) =>
          now - markOf(decoration).at < ARRIVAL_CUE_MS ||
          (composing && decoration.from < headBefore && headBefore < decoration.to);
        const marks = was
          .remove(old.filter((decoration) => !stays(decoration)))
          .map(transaction.mapping, transaction.doc);
        if (!shows) return composing ? marks : marks.remove(marksReached(marks, transaction));

        // The adapter shows a change as one step, over everything between the first and last place the page reads
        // differently. Outside it a block reads as the one that stood there, but can still be a new one beside it.
        const map = transaction.mapping.maps[0]!;
        const step = { from: 0, oldTo: 0, to: 0 };
        map.forEach((from, oldTo, _from, to) => Object.assign(step, { from, oldTo, to }));
        const before = new Map([...arriving!].map(([start, block]) => [block, start]));
        const markAt = new Map(old.map((decoration) => [decoration.from, decoration]));
        const arrival: Mark = { at: now, name: nameFor(old) };
        const { head } = transaction.selection;
        const blocks = [...bodySequenceBlocks(state)];
        const next: Decoration[] = [];
        blocks.forEach(([start, block], index) => {
          const stood = before.get(block);
          const had = stood === undefined ? undefined : markAt.get(stood);
          const held = had && stays(had) ? markOf(had) : undefined;
          const ahead = (blocks[index + 1]?.[0] ?? Number.POSITIVE_INFINITY) <= step.from;
          const outside =
            (ahead && stood === start) ||
            (start >= step.to && stood === start - step.to + step.oldTo);
          if (outside && !held) return;
          const end = start + transaction.doc.resolve(start).nodeAfter!.nodeSize;
          const same =
            outside ||
            (stood !== undefined &&
              reads(transaction.before, stood) === reads(transaction.doc, start));
          const mark = same || (composing && start < head && head < end) ? held : arrival;
          if (mark) next.push(Decoration.node(start, end, { class: `arrived-${mark.name}` }, mark));
        });
        return DecorationSet.create(transaction.doc, next);
      },
    },
    props: { decorations: (state) => key.getState(state) },
    view(mounted) {
      view = mounted;
      const started = (transaction: Y.Transaction) => {
        if (arrived(transaction.origin)) arriving ??= bodySequenceBlocks(mounted.state);
      };
      const settled = () => {
        arriving = null;
      };
      doc.on("beforeTransaction", started);
      doc.on("afterAllTransactions", settled);
      return {
        destroy() {
          view = null;
          doc.off("beforeTransaction", started);
          doc.off("afterAllTransactions", settled);
        },
      };
    },
  });
}
