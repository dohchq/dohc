import { keydownHandler } from "@tiptap/pm/keymap";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Command,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state";
import { fixTablesKey } from "@tiptap/pm/tables";
import { ReplaceStep, StepMap } from "@tiptap/pm/transform";
import * as Y from "yjs";
import {
  blockHolding,
  blockStartingAt,
  boundaryAt,
  boundaryElement,
  createBodyReader,
  indexAt,
  positionAt,
  positionOf,
  startBefore,
  tokenBefore,
  tokenFrom,
  whatFollowsStartOf,
  type BodyReader,
  type BodyReading,
  type Followed,
} from "./bodySequenceReading.js";
import {
  keepBodySequenceFormatting,
  BLOCK_ELEMENT,
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
} from "./bodySequenceStore.js";
import { BODY_SEQUENCE_CHANGE_MAX_VALUES, bodySequenceChangeLimit } from "./bodySequenceIntake.js";
import {
  diffEnds,
  giveBoundaries,
  howToWrite,
  keepsPairs,
  sizeLimitPast,
  writeTransaction,
} from "./bodySequenceWriting.js";
import { WORKER_LIVE_VALIDATION_POLICY } from "./liveValidationPolicy.js";

export type BodySequenceOptions = {
  /** The note's `sequence`, declared before any update was applied to its document. */
  sequence: Y.Text;
  /** The note's `containers`, declared before any update was applied to its document. */
  containers: Y.Map<unknown>;
  /**
   * The guard a host puts around a person's change, for a host that has one. It runs `change`
   * before it returns, inside a Yjs transaction of its own with no origin if it likes, and
   * returns whether it ran it. When it did not, the editor shows the note as it stands.
   *
   * One dispatch of the editor asks for one change. It asks for two, one after the other, when
   * it edits a line that has no boundary of its own, or needs such a line to have one: the first
   * gives the line its boundary and undo does not record it, the second is the dispatch.
   *
   * The host opens no Yjs transaction around the dispatch itself. A dispatch that changes the
   * document is refused, so the editor stays as it is and nothing is written:
   *
   * - while a Yjs transaction is open on the note's document, or Yjs has not told of every
   *   finished one yet. That is the case inside every Yjs callback, and for good once a listener
   *   of the host has thrown from `update`: Yjs then tells of nothing more on that document, and
   *   the host mounts the note again. Undo and redo are refused then too;
   * - while that document holds a change the editor does not show yet;
   * - while the editor shows the note. What another plugin adds to such a transaction is not
   *   applied, so showing a peer's change, a mounted note, a correction, an undo or a redo writes
   *   nothing.
   *
   * A plugin that dispatches from its own view update before the adapter has written the edit
   * that caused it has its edit written with that edit: one update and one undo step.
   */
  edit?: (change: () => void) => boolean;
  /**
   * Told why, each time a dispatch that changed the editor's document was not written. The editor
   * shows the note again first, and unless the note was overtaken or part of the dispatch was
   * written, with the selection as it was before the dispatch. Told `unwritable` too for an undo
   * or redo it refuses.
   */
  unwritten?: (why: BodySequenceUnwritten) => void;
  /**
   * A history that outlives this editor, made with `createBodySequenceHistory` for this note's
   * document. Without one the plugin makes its own and destroys it with the view. Editors given
   * one history share its undo steps, as two panes on one note do.
   */
  history?: Y.UndoManager;
};

/**
 * Why a dispatch was not written.
 *
 * - `unwritable`: the adapter cannot write it. Nothing was written, unless the note refused part
 *   of a dispatch whose trial passed: what was written up to there stays, in the one Yjs
 *   transaction the whole dispatch would have been, and the editor shows the note as it now reads.
 * - `guarded`: the host's `edit` guard did not run the change, and nothing was written.
 * - `guardedAfterBoundary`: the guard ran the change that gives a line its boundary and then did
 *   not run the dispatch. The boundary stays, as every boundary that was sent does, and the note
 *   reads as it did.
 * - `overtaken`: the note changed before the dispatch could be written. A boundary given before
 *   that stays too.
 */
export type BodySequenceUnwritten = "unwritable" | "guarded" | "guardedAfterBoundary" | "overtaken";

const NONE: readonly Transaction[] = [];
const ADD_TO_HISTORY = "addToHistory";
export const RESTORE_MOVE_SELECTION = "dohcRestoreMoveSelection";

/** The plugin's key. Its state is the editor changes not yet written to the sequence. */
export const bodySequenceKey = new PluginKey<readonly Transaction[]>("dohcBodySequence");

/**
 * True for a transaction that shows what the sequence reads as. A host must apply it, must not
 * refuse it, and must not run it inside the guard it puts around a person's own change.
 */
export function isBodySequenceChange(transaction: Transaction): boolean {
  return transaction.getMeta(bodySequenceKey) === true;
}

const originOfHistory = new WeakMap<Y.UndoManager, symbol>();

/**
 * A history of one person's own changes to a note's sequence and container records. It follows
 * a Yjs transaction only when an editor given this history marked it as the person's change, so
 * it works the same when the host runs an editor change inside its own Yjs transaction with no
 * origin. Each history has an origin of its own for those changes, so two histories on one
 * document never undo each other's.
 *
 * An undo puts an earlier value back over someone else's later one. It never deletes a container
 * record, and never an attribute of a boundary that still stands. An inline item's attribute is
 * not kept that way: it may have had no value before a person first set it, and undo removes it.
 *
 * A boundary the adapter gives a line that had none of its own is written in a change of its own
 * that the history does not follow, so no undo removes it and text someone else typed in that
 * line since stays in it. The boundary an Enter makes is part of the Enter.
 */
export function createBodySequenceHistory(
  doc: Y.Doc,
  options: { captureTimeout?: number } = {},
): Y.UndoManager {
  const origin = Symbol("one person's changes to a note's body");
  const containers = doc.getMap(BODY_CONTAINERS_FIELD);
  const history: Y.UndoManager = new Y.UndoManager([doc.getText(BODY_SEQUENCE_FIELD), containers], {
    trackedOrigins: new Set([origin, null]),
    captureTransaction: (transaction) =>
      transaction.origin === history || transaction.meta.get(bodySequenceKey) === origin,
    ignoreRemoteMapChanges: true,
    deleteFilter: (item) =>
      item.parent !== containers &&
      !(
        item.parent instanceof Y.XmlElement &&
        item.parent.nodeName === BLOCK_ELEMENT &&
        item.parentSub !== null
      ),
    ...(options.captureTimeout === undefined ? {} : { captureTimeout: options.captureTimeout }),
  });
  originOfHistory.set(history, origin);
  return history;
}

type Bound = {
  sequence: Y.Text;
  history: Y.UndoManager;
  reader: BodyReader;
  unwritten?: (why: BodySequenceUnwritten) => void;
};

function boundOf(state: EditorState): Bound | null {
  const read = bodySequenceKey.get(state)?.spec.bound as (() => Bound | null) | undefined;
  return read?.() ?? null;
}

function isBusy(doc: Y.Doc): boolean {
  return doc._transaction !== null || doc._transactionCleanups.length > 0;
}

type Step = Y.UndoManager["undoStack"][number];

const ITEM_BYTES = 64;

type Visit = (item: Y.Item, from: number, to: number) => void;

function eachItem(doc: Y.Doc, items: Step["insertions"], visit: Visit): void {
  for (const [client, ranges] of items.clients) {
    const structs = doc.store.clients.get(client) ?? [];
    const known = Y.getState(doc.store, client);
    for (const { clock, len } of ranges) {
      if (clock >= known) continue;
      for (let at = Y.findIndexSS(structs, clock); at < structs.length; at++) {
        const struct = structs[at]!;
        const { clock: first } = struct.id;
        if (first >= clock + len) break;
        const to = Math.min(first + struct.length, clock + len);
        if (struct instanceof Y.Item) visit(struct, Math.max(first, clock), to);
      }
    }
  }
}

function holdsOutside(items: Step["insertions"], client: number, from: number, to: number) {
  let inside = 0;
  for (const { clock, len } of items.clients.get(client) ?? [])
    inside += Math.max(0, Math.min(to, clock + len) - Math.max(from, clock));
  return inside < to - from;
}

const measured = (_key: string, value: unknown) =>
  typeof value === "bigint" ? String(value) : value;

function contentBytes({ content, parentSub }: Y.Item): number {
  const value =
    content instanceof Y.ContentString
      ? content.str
      : JSON.stringify(
          content instanceof Y.ContentFormat ? [content.key, content.value] : content.getContent(),
          measured,
        );
  return ITEM_BYTES + 3 * (value.length + (parentSub?.length ?? 0));
}

function isSmall({ sequence, history }: Bound, doc: Y.Doc, steps: readonly Step[]): boolean {
  let bytes = 0;
  for (let at = steps.length - 1; at >= 0; at--) {
    const { insertions, deletions } = steps[at]!;
    let changes = false;
    eachItem(doc, insertions, (item) => {
      bytes += ITEM_BYTES;
      const inScope = history.scope.some(
        (type) => type instanceof Y.AbstractType && Y.isParentOf(type, item),
      );
      changes ||= !item.deleted && item.redone === null && inScope && history.deleteFilter(item);
    });
    eachItem(doc, deletions, (item, from, to) => {
      bytes += contentBytes(item);
      changes ||=
        item.deleted &&
        item.redone === null &&
        item.parent === sequence &&
        holdsOutside(insertions, item.id.client, from, to);
    });
    if (bytes > BODY_SEQUENCE_CHANGE_MAX_VALUES) return false;
    if (changes) return true;
  }
  return true;
}

function copyWithItsRedos(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc({ gc: false });
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  copy.clientID = doc.clientID;
  copy.transact((transaction) => {
    for (const [client, structs] of doc.store.clients)
      for (const struct of structs) {
        if (!(struct instanceof Y.Item) || struct.redone === null) continue;
        const { clock } = struct.id;
        Y.getItemCleanEnd(transaction, copy.store, Y.createID(client, clock + struct.length - 1));
        Y.getItemCleanStart(transaction, struct.id).redone = struct.redone;
      }
  });
  return copy;
}

function passesTheRoom(bound: Bound, doc: Y.Doc, step: "undo" | "redo"): boolean {
  const { history } = bound;
  if (isSmall(bound, doc, step === "undo" ? history.undoStack : history.redoStack)) return true;
  const copy = copyWithItsRedos(doc);
  const trial = createBodySequenceHistory(copy);
  trial.undoStack = [...history.undoStack];
  trial.redoStack = [...history.redoStack];
  const changes: Uint8Array[] = [];
  copy.on("update", (change: Uint8Array) => changes.push(change));
  trial[step]();
  copy.destroy();
  return changes.every(
    (change) =>
      bodySequenceChangeLimit(change, WORKER_LIVE_VALIDATION_POLICY) === undefined &&
      sizeLimitPast(change) === undefined,
  );
}

function stepOfHistory(step: "undo" | "redo"): Command {
  return (state, dispatch) => {
    const bound = boundOf(state);
    const doc = bound?.sequence.doc;
    if (!bound || !doc || isBusy(doc)) return false;
    const steps = step === "undo" ? bound.history.undoStack : bound.history.redoStack;
    if (steps.length === 0) return false;
    if (!dispatch) return true;
    if (passesTheRoom(bound, doc, step)) bound.history[step]();
    else bound.unwritten?.("unwritable");
    return true;
  };
}

/**
 * Undoes this person's last change. The change comes back from the sequence as its own
 * transaction, so a host whose commands carry a transaction must not dispatch that one too. Like
 * an edit, it is refused while a Yjs transaction is open on the note's document or Yjs has not
 * told of every finished one: Yjs would lose the redo. It is tried on a copy of the note first, and
 * refused whole, with `unwritten` told `unwritable`, when the change it would send is past one of
 * the room's limits on one change.
 */
export const undoBodySequence: Command = stepOfHistory("undo");

/** Redoes the change this person last undid. It dispatches and is refused as `undoBodySequence` is. */
export const redoBodySequence: Command = stepOfHistory("redo");

const HELD_BY_WHAT_FOLLOWS = 2;

/**
 * A place in the note that stays with its letters through everyone's changes: for a caret shown
 * to other people, or a mark that must survive a reload of the editor. `state` is the view's
 * current state. `assoc` is read by its sign, as Yjs reads it: negative keeps the place with
 * what stands before it. At the start of a block with no boundary of its own the place is kept
 * with what follows it, so it stays in that block, unless `assoc` is negative. Such an anchor
 * carries an association of 2, which no anchor made here for another place has.
 *
 * Null while `state`'s document is not what the sequence reads as: inside a dispatch, until the
 * adapter has written it, a place in that document is no place in the sequence yet. Ask again
 * once the dispatch is done.
 */
export function bodySequenceAnchor(
  state: EditorState,
  pos: number,
  assoc = 0,
): Y.RelativePosition | null {
  const bound = boundOf(state);
  const reading = bound?.reader.reading();
  if (!bound || !reading) return null;
  if (reading.doc !== state.doc && !reading.doc.eq(state.doc)) return null;
  const side = assoc < 0 ? -1 : 0;
  const follows = side < 0 ? -1 : whatFollowsStartOf(reading, pos);
  return follows < 0
    ? Y.createRelativePositionFromTypeIndex(bound.sequence, indexAt(reading, pos), side)
    : Y.createRelativePositionFromTypeIndex(bound.sequence, follows, HELD_BY_WHAT_FOLLOWS);
}

/**
 * What each block is, by where it starts: its boundary, which stays with it through edits to it and around it. A block
 * with none of its own is told by its turn among those. A copy, so it can be held against what the note reads as later.
 */
export function bodySequenceBlocks(state: EditorState): ReadonlyMap<number, unknown> {
  const reading = boundOf(state)?.reader.reading();
  let without = 0;
  return new Map(
    reading?.starts.map((start, block) => [start, boundaryElement(reading, block) ?? without++]),
  );
}

/** Where an anchor stands in the editor now, or null when it is not of this note. */
export function bodySequenceAnchorPosition(
  state: EditorState,
  anchor: Y.RelativePosition,
): number | null {
  const bound = boundOf(state);
  const doc = bound?.sequence.doc;
  const place = doc && Y.createAbsolutePositionFromRelativePosition(anchor, doc);
  if (!bound || !place || place.type !== bound.sequence) return null;
  const reading = bound.reader.reading();
  const held = place.assoc === HELD_BY_WHAT_FOLLOWS && anchor.item !== null;
  if (held && !Y.getItem(doc.store, anchor.item!).deleted) {
    const start = startBefore(reading, place.index);
    if (start >= 0) return start;
  }
  return positionAt(reading, place.index);
}

/**
 * A mark on the leaf block that starts at `pos`, which stays with that block through everyone's
 * changes: on its boundary, or for a block with no boundary of its own, on what holds its place.
 * Null where no leaf block starts, for a block that holds nothing and has no boundary, and while
 * `state`'s document is not what the sequence reads as.
 */
export function bodySequenceBlockAnchor(
  state: EditorState,
  pos: number,
): Y.RelativePosition | null {
  const bound = boundOf(state);
  const reading = bound?.reader.reading();
  if (!bound || !reading) return null;
  if (reading.doc !== state.doc && !reading.doc.eq(state.doc)) return null;
  const block = blockStartingAt(reading, pos);
  if (block < 0) return null;
  const boundary = boundaryAt(reading, block);
  const index = boundary >= 0 ? boundary : whatFollowsStartOf(reading, pos + 1);
  return index < 0 ? null : Y.createRelativePositionFromTypeIndex(bound.sequence, index, 0);
}

/**
 * Where the block a `bodySequenceBlockAnchor` marks stands in the editor now, or null once its
 * item is gone.
 */
export function bodySequenceBlockPosition(
  state: EditorState,
  anchor: Y.RelativePosition,
): number | null {
  const bound = boundOf(state);
  const doc = bound?.sequence.doc;
  if (!bound || !doc || !anchor.item || Y.getItem(doc.store, anchor.item).deleted) return null;
  const place = Y.createAbsolutePositionFromRelativePosition(anchor, doc);
  if (!place || place.type !== bound.sequence) return null;
  const shown = positionOf(bound.reader.reading(), place.index);
  return shown < 0 ? null : shown;
}

type Held = { index: number; after: boolean };
type Place = (reading: BodyReading, found: readonly Followed[], doc: ProseMirrorNode) => Selection;

function holdSelection(
  reading: BodyReading,
  selection: Selection,
): { follow: number[]; place: Place } | null {
  const held: Held[] = [];
  const hold = (pos: number, first: boolean) => {
    const follows = whatFollowsStartOf(reading, pos);
    if (follows >= 0) return held.push({ index: follows, after: false });
    const at = first ? tokenFrom(reading, pos) : null;
    if (at && at.piece !== null && at.block === blockHolding(reading, pos))
      return held.push({ index: at.index, after: false });
    return held.push({ index: tokenBefore(reading, pos)?.index ?? -1, after: true });
  };
  const follow = () => [...new Set(held.map((each) => each.index))].sort((a, b) => a - b);
  const position = (each: Held, now: BodyReading, found: readonly Followed[]): number => {
    if (each.index < 0) return positionAt(now, 0);
    const went = found[follow().indexOf(each.index)]!;
    const shown = !went.alive
      ? -1
      : each.after
        ? positionOf(now, went.index)
        : startBefore(now, went.index);
    if (shown >= 0) return shown + (each.after ? 1 : 0);
    return positionAt(now, went.index + (went.alive && each.after ? 1 : 0));
  };

  if (selection instanceof TextSelection) {
    const backward = selection.anchor > selection.head;
    hold(selection.anchor, !selection.empty && !backward);
    hold(selection.head, !selection.empty && backward);
    return {
      follow: follow(),
      place: (now, found, doc) =>
        TextSelection.between(
          doc.resolve(position(held[0]!, now, found)),
          doc.resolve(position(held[1]!, now, found)),
        ),
    };
  }
  if (selection instanceof NodeSelection) {
    const at = tokenFrom(reading, selection.from);
    if (!at || positionOf(reading, at.index) !== selection.from) return null;
    held.push({ index: at.index, after: false });
    return {
      follow: follow(),
      place: (now, found, doc) => {
        const shown = found[0]!.alive ? positionOf(now, found[0]!.index) : -1;
        const node = shown < 0 ? null : doc.nodeAt(shown);
        return node && NodeSelection.isSelectable(node)
          ? NodeSelection.create(doc, shown)
          : Selection.near(doc.resolve(shown < 0 ? positionAt(now, found[0]!.index) : shown));
      },
    };
  }
  return null;
}

/**
 * Binds an editor to a note's body sequence, in place of y-prosemirror's sync and undo plugins.
 *
 * The editor always shows what `readBodySequence` reads, from the moment it mounts, with the caret
 * at the note's start. A person's change is written to the sequence step by step, each step by its
 * own step map, and what the sequence then reads as is shown again where it differs. One dispatch
 * of the editor, with what other plugins append to it, is one Yjs transaction and one update. The
 * history follows it unless every editor transaction in it is kept out (`addToHistory` false), so
 * undoing a typed letter also takes back what a plugin appended to that dispatch. When the dispatch
 * edits a line that has no boundary of its own, or needs such a line to have one, that boundary is
 * written first, in a transaction and an update of its own that the history does not follow. The
 * change the history follows gives no such line a boundary. To find the lines, a dispatch that
 * reaches past one block next to such a line is first written to a copy of the blocks around it,
 * and to a copy of the whole note when that one does not read as the editor's document. A dispatch
 * that cannot be written step by step is tried with the steps of a transaction that touch as one
 * range, as the delete and the split of Enter over a selection do. Nothing is written, and the
 * editor shows the note again with the selection as it was, when no copy comes to read as the
 * editor's document, and when a boundary the dispatch makes would still stand in front of what such
 * a line held with that line given none that lasts: a drop of dragged text that joins the line away
 * and splits it off again. `unwritten` is told of each dispatch that was not written.
 *
 * A change of the sequence from elsewhere, and an undo or redo, is shown as one transaction that
 * replaces what differs, keeps the nodes of the blocks it does not touch, and keeps the selection
 * around its letters. It shows every change the note's document holds by then, also the ones
 * Yjs has not told of yet. Such a transaction is never written back. A selection that cannot be
 * mapped through it, as `prosemirror-tables` cannot map a row of cells into a table whose rows
 * now differ in length, becomes a caret where its head went.
 *
 * A table repair that `prosemirror-tables` adds to a transaction, marked with `fixTablesKey`,
 * is refused, since no editor writes one. So is a transaction that would write between the two
 * units of a surrogate pair or put in half of one, and one dispatched while a Yjs transaction is
 * open, while Yjs has not told of every finished one, or before the editor shows a change the
 * note's document holds: its offsets may be of a document the sequence no longer reads as. So is
 * what a plugin adds to a transaction that shows the note.
 *
 * What the editor has not shown is counted from Yjs's `beforeTransaction`. When a listener of the
 * host throws from `afterTransaction` before the editor's own is called, the editor shows what it
 * missed once Yjs has told of everything.
 */
export function bodySequencePlugin(options: BodySequenceOptions): Plugin<readonly Transaction[]> {
  const { sequence, containers } = options;
  const edit =
    options.edit ??
    ((change: () => void) => {
      change();
      return true;
    });
  const selections = new WeakMap<Transaction, Selection>();
  let flushed = NONE;
  let bound: Bound | null = null;
  let showsWhatStands: ((base: ProseMirrorNode) => boolean) | null = null;
  return new Plugin<readonly Transaction[]>({
    key: bodySequenceKey,
    bound: () => bound,
    state: {
      init: () => NONE,
      apply(transaction, pending, state) {
        if (!transaction.docChanged || isBodySequenceChange(transaction)) return pending;
        if (pending !== flushed) return [...pending, transaction];
        selections.set(transaction, state.selection);
        return [transaction];
      },
    },
    filterTransaction(transaction, state) {
      if (!transaction.docChanged || isBodySequenceChange(transaction)) return true;
      const pending = bodySequenceKey.getState(state) ?? NONE;
      const unwritten = pending === flushed ? undefined : pending[0];
      if (showsWhatStands && !showsWhatStands(unwritten ? unwritten.before : state.doc))
        return false;
      if (transaction.getMeta(fixTablesKey)) return false;
      if (transaction.steps.every((step, at) => keepsPairs(step, transaction.docs[at]!)))
        return true;
      options.unwritten?.("unwritable");
      return false;
    },
    props: {
      handleKeyDown: keydownHandler({
        "Mod-z": undoBodySequence,
        "Mod-Shift-z": redoBodySequence,
        "Mod-y": redoBodySequence,
      }),
    },
    view(view) {
      const doc = sequence.doc;
      if (!doc) throw new Error("The body sequence must be part of a Yjs document.");
      const history = options.history ?? createBodySequenceHistory(doc);
      const origin = originOfHistory.get(history);
      if (!origin) throw new Error("The history must be one createBodySequenceHistory made.");
      if (!history.scope.includes(sequence)) throw new Error("The history must be of this note.");
      const releaseFormatting = keepBodySequenceFormatting(sequence);
      const reader = createBodyReader(view.state.schema, sequence, containers);
      const here: Bound = { sequence, reader, history, unwritten: options.unwritten };
      bound = here;
      const unread: Y.Transaction[] = [];
      let shown: ProseMirrorNode | null = null;
      let destroyed = false;
      let writing = false;
      let showing = false;
      const stands = (base: ProseMirrorNode) =>
        !isBusy(doc) && unread.length === 0 && reader.reading().doc === base;
      showsWhatStands = (base) => !showing && stands(base);

      const show = (select?: (transaction: Transaction, end: number) => void, was?: Selection) => {
        if (destroyed) return;
        const reading = reader.reading();
        const current = view.state.doc;
        const start =
          current === reading.doc ? null : current.content.findDiffStart(reading.doc.content);
        let transaction = view.state.tr;
        if (start === null) reader.adopt(current);
        else {
          const { a, b } = diffEnds(current, reading.doc, start);
          const step = new ReplaceStep(start, a, reading.doc.slice(start, b));
          let same = !transaction.maybeStep(step).failed && transaction.doc.eq(reading.doc);
          if (!same) {
            transaction = view.state.tr.replaceWith(0, current.content.size, reading.doc.content);
            same = transaction.doc.eq(reading.doc);
          }
          if (same) reader.adopt(transaction.doc);
          select?.(transaction, b);
        }
        const isAsItWas = was !== undefined && transaction.doc.eq(was.$anchor.doc);
        if (isAsItWas) transaction.setSelection(was.map(transaction.doc, StepMap.empty));
        try {
          void transaction.selection;
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          const head = transaction.mapping.map(view.state.selection.head);
          transaction.setSelection(Selection.near(transaction.doc.resolve(head)));
        }
        if (start !== null || isAsItWas) {
          if (view.state.storedMarks) transaction.setStoredMarks(view.state.storedMarks);
          showing = true;
          try {
            view.dispatch(
              transaction.setMeta(bodySequenceKey, true).setMeta(ADD_TO_HISTORY, false),
            );
          } finally {
            showing = false;
          }
        }
        shown = view.state.doc;
      };

      // A move changes two ranges. The end of the diff can belong to the stationary
      // sibling. Follow the moved text across undo, redo and intervening peer edits.
      const remember = ({ anchor, head }: Selection) => {
        const at = (pos: number) =>
          Y.createRelativePositionFromTypeIndex(sequence, indexAt(reader.reading(), pos), -1);
        return { anchor: at(anchor), head: at(head) };
      };
      type SavedSelection = ReturnType<typeof remember>;
      const moves = new WeakMap<Step, { before: SavedSelection; after: SavedSelection }>();
      const restoreMove = () => {
        const move = history.currStackItem && moves.get(history.currStackItem);
        if (!move) return;
        const opposite = (history.undoing ? history.redoStack : history.undoStack).at(-1);
        if (opposite) moves.set(opposite, move);
        const saved = history.undoing ? move.before : move.after;
        const anchor = bodySequenceAnchorPosition(view.state, saved.anchor);
        const head = bodySequenceAnchorPosition(view.state, saved.head);
        const current = reader.reading().doc;
        if (anchor !== null && head !== null)
          return TextSelection.between(current.resolve(anchor), current.resolve(head));
      };

      const showUnread = () => {
        const told = unread.splice(0);
        if (told.length === 0) return show();
        const undone = told.length === 1 && told[0]!.origin === history;
        const before = reader.reading();
        const held =
          undone || before.doc !== view.state.doc
            ? null
            : holdSelection(before, view.state.selection);
        const found = reader.read({ transactions: told, follow: held?.follow });
        show(
          (transaction, end) => {
            if (undone)
              transaction
                .setSelection(Selection.near(transaction.doc.resolve(end), -1))
                .scrollIntoView();
            else if (held)
              transaction.setSelection(held.place(reader.reading(), found, transaction.doc));
          },
          undone ? restoreMove() : undefined,
        );
      };

      const catchUp = () => {
        if (destroyed || writing || doc._transaction !== null) return;
        flushed = bodySequenceKey.getState(view.state) ?? NONE;
        showUnread();
      };

      const onStart = (started: Y.Transaction) => {
        unread.push(started);
      };
      const onTransaction = () => {
        if (!writing) showUnread();
        else if (unread.length > 0) reader.read({ transactions: unread.splice(0) });
      };
      const onSettled = () => {
        if (unread.length > 0) catchUp();
      };

      let ran = false;
      const change = (recorded: boolean, write: () => void) => {
        let wrote = false;
        ran = false;
        edit(() => {
          ran = true;
          doc.transact((carrier) => {
            const own = carrier.changed.size === 0 ? unread.lastIndexOf(carrier) : -1;
            if (own < 0) return;
            unread.splice(own, 1);
            if (unread.length > 0) return;
            if (recorded) carrier.meta.set(bodySequenceKey, origin);
            write();
            wrote = true;
          }, origin);
        });
        return wrote;
      };

      const write = () => {
        if (writing) return;
        const pending = bodySequenceKey.getState(view.state) ?? NONE;
        if (pending === flushed) {
          if (view.state.doc !== shown) show();
          return;
        }
        flushed = pending;
        const base = pending[0]!.before;
        if (!stands(base)) {
          catchUp();
          return options.unwritten?.("overtaken");
        }
        const target = { sequence, reader };
        let why: BodySequenceUnwritten | null = null;
        writing = true;
        try {
          const how = howToWrite(target, pending);
          if (how === null) return void (why = "unwritable");
          const { lines } = how;
          if (lines.length > 0) {
            if (!change(false, () => giveBoundaries(target, lines)))
              return void (why = ran ? "overtaken" : "guarded");
            if (isBusy(doc) || unread.length > 0 || !reader.reading().doc.eq(base))
              return void (why = "overtaken");
            reader.adopt(base);
          }
          const recorded = pending.some(
            (transaction) => transaction.getMeta(ADD_TO_HISTORY) !== false,
          );
          const moving = recorded && pending[0]!.getMeta(RESTORE_MOVE_SELECTION) === true;
          const before = moving ? remember(selections.get(pending[0]!)!) : null;
          const previous = history.undoStack.at(-1);
          let whole = true;
          const wrote = change(recorded, () => {
            whole = how.transactions.every((transaction) => writeTransaction(target, transaction));
            writing = false;
          });
          const guarded = lines.length > 0 ? "guardedAfterBoundary" : "guarded";
          if (!wrote) why = ran ? "overtaken" : guarded;
          else if (!whole) why = "unwritable";
          else if (recorded) {
            const step = history.undoStack.at(-1);
            if (step) {
              // Typing can extend the same undo step. Redo follows the last
              // edit in the group, while Undo still goes back to its start.
              const start = step === previous ? moves.get(step)?.before : before;
              if (start) moves.set(step, { before: start, after: remember(view.state.selection) });
            }
          }
        } finally {
          writing = false;
          show(undefined, why && why !== "overtaken" ? selections.get(pending[0]!) : undefined);
          if (why) options.unwritten?.(why);
        }
      };

      doc.on("beforeTransaction", onStart);
      doc.on("afterTransaction", onTransaction);
      doc.on("afterAllTransactions", onSettled);
      show((transaction) => transaction.setSelection(Selection.atStart(transaction.doc)));
      write();
      return {
        update: write,
        destroy() {
          destroyed = true;
          doc.off("beforeTransaction", onStart);
          doc.off("afterTransaction", onTransaction);
          doc.off("afterAllTransactions", onSettled);
          releaseFormatting();
          if (!options.history) history.destroy();
          if (bound === here) {
            bound = null;
            showsWhatStands = null;
          }
        },
      };
    },
  });
}
