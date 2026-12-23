import {
  isKnownCard,
  isWorkCard,
  type Bounds,
  type Card,
  type KnownCard,
  type Layout,
} from "../../canvasLayout";
import { movedBack, removeCard, restoreCard, sameBounds } from "../../canvasPlacement";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import { removedCalendar } from "../collections/calendarDateChoice";
import type { CanvasPosition } from "./CanvasStage";

// Undo goes to `before`, Redo to `after`.
export type Side = "before" | "after";

// A widget before and after one step. Null where it wasn't on the canvas.
type CardChange = { id: string } & Record<Side, (() => Card) | null>;
// A T3 Code thread lives on this device, outside the layout. An unlinked one can come back `until` then.
export type ThreadChange = { linkId: string; until?: number } & Record<Side, Bounds | null>;

export interface Step {
  cards: CardChange[];
  threads: ThreadChange[];
  // Presses of an arrow key on the same widgets are one step.
  nudge?: boolean;
  // For Tidy, the view it was used from.
  view?: CanvasPosition | null;
}

// What the open home does for its history. A reload replaces it, and the steps stay.
export interface UndoDesk {
  edit(canvas: string, change: (layout: Layout) => Layout): boolean;
  // Whether a widget has an app running or a web page open, which taking it away would close.
  isOpen(canvas: string, id: string): boolean;
  // Settles once the canvas shows what was saved. False when nothing changed.
  saveThreads(canvas: string, changes: readonly ThreadChange[], to: Side): Promise<boolean>;
  // Brings what a step changed into view.
  show(canvas: string, step: Step, to: Side): void;
  // Takes back the step's notice, whose Undo is used up.
  used(step: Step): void;
}

const LIMIT = 100;
const other = (side: Side): Side => (side === "before" ? "after" : "before");
const shows = (card: Card) =>
  JSON.stringify([card.reference, isWorkCard(card) ? card.view : undefined]);

export function createCanvasUndo(session: WorkspaceSession) {
  const canvases = new Map<
    string,
    // The steps each way, newest last, and the thread saves to wait for.
    Record<Side, Step[]> & { saving: Promise<unknown> | null }
  >();
  const of = (canvas: string) => {
    const known = canvases.get(canvas);
    if (known) return known;
    const made = { before: [], after: [], saving: null };
    canvases.set(canvas, made);
    return made;
  };
  const keep = (canvas: string, card: Card) =>
    isKnownCard(card) ? removedCalendar(session, canvas, card) : () => card;

  // Every widget one edit added, took away, moved, resized or pointed elsewhere.
  function changes(before: Layout, after: Layout): CardChange[] {
    const next = new Map(after.cards.map((card) => [card.id, card]));
    const had = new Set(before.cards.map((card) => card.id));
    return [
      ...before.cards.flatMap((was): CardChange[] => {
        const now = next.get(was.id);
        if (!now) return [{ id: was.id, before: keep(before.id, was), after: null }];
        return sameBounds(was.bounds, now.bounds) && shows(was) === shows(now)
          ? []
          : [{ id: was.id, before: () => was, after: () => now }];
      }),
      ...after.cards.flatMap((now): CardChange[] =>
        had.has(now.id) ? [] : [{ id: now.id, before: null, after: () => now }],
      ),
    ];
  }

  // Takes each widget back only where it is still as the step left it, so nobody else's change is undone.
  function revert(layout: Layout, cards: CardChange[], to: Side, isOpen: (id: string) => boolean) {
    return cards.reduce((layout, change) => {
      const was = change[other(to)]?.();
      const want = change[to]?.();
      const now = layout.cards.find((card) => card.id === change.id);
      if (!was) return want && !now ? restoreCard(layout, want as KnownCard) : layout;
      if (!now || now.reference !== was.reference) return layout;
      if (!want) {
        if (isOpen(now.id)) return layout;
        change[other(to)] = keep(layout.id, now);
        return removeCard(layout, now.id);
      }
      let next: Card;
      if (shows(was) !== shows(want)) {
        if (isOpen(now.id)) return layout;
        // Its place stays, since it may have moved since.
        next = { ...want, bounds: now.bounds, z: now.z };
      } else {
        const bounds = movedBack(now.bounds, was.bounds, want.bounds);
        if (!bounds) return layout;
        next = { ...now, bounds, z: now.z === was.z ? want.z : now.z };
      }
      return { ...layout, cards: layout.cards.map((card) => (card === now ? next : card)) };
    }, layout);
  }

  // Whether a nudge carries on from the last one.
  function carriesOn(last: Step | undefined, next: Step) {
    if (!last?.nudge || !next.nudge) return false;
    const places = (step: Step, side: Side) =>
      new Map([
        ...step.cards.map((c) => [c.id, c[side]?.().bounds] as const),
        ...step.threads.map((t) => [t.linkId, t[side]] as const),
      ]);
    const left = places(last, "after");
    const from = places(next, "before");
    return (
      left.size === from.size &&
      [...from].every(([id, bounds]) => {
        const at = left.get(id);
        return !!at && !!bounds && sameBounds(at, bounds);
      })
    );
  }

  const history = {
    desk: null as UndoDesk | null,
    // Which step each notice on screen belongs to, by its words. Two with the same words replace each other.
    notices: new Map<string, Step>(),
    changes,
    record(canvas: string, step: Step, saving?: Promise<unknown>) {
      const c = of(canvas);
      if (saving) hold(c, saving);
      const last = c.before.at(-1);
      if (!c.after.length && last && carriesOn(last, step)) {
        for (const card of last.cards) card.after = step.cards.find((n) => n.id === card.id)!.after;
        for (const thread of last.threads)
          thread.after = step.threads.find((n) => n.linkId === thread.linkId)!.after;
        return;
      }
      c.after.length = 0;
      c.before.push(step);
      if (c.before.length > LIMIT) c.before.shift();
    },
    /**
     * Undoes or redoes the newest step that still changes something, or only the one given. Answers
     * whether there was one to try.
     */
    run(canvas: string, to: Side, only?: Step): boolean {
      const c = of(canvas);
      const from = c[to];
      if (!from.length) return false;
      const go = async () => {
        for (let step; (step = only ?? from.at(-1)) && from.includes(step);) {
          from.splice(from.lastIndexOf(step), 1);
          const kept = c[other(to)];
          kept.push(step);
          history.desk?.used(step);
          const done = apply(canvas, step, to);
          if (typeof done === "boolean" ? done : await done) return;
          const at = kept.lastIndexOf(step);
          if (at >= 0) kept.splice(at, 1);
        }
      };
      hold(c, c.saving ? c.saving.then(go) : go());
      return true;
    },
  };

  // The next step waits for thread saves still on their way.
  function hold(c: { saving: Promise<unknown> | null }, next: Promise<unknown>) {
    const saving: Promise<unknown> = Promise.allSettled([c.saving, next]).then(() => {
      if (c.saving === saving) c.saving = null;
    });
    c.saving = saving;
  }

  function apply(canvas: string, step: Step, to: Side): boolean | Promise<boolean> {
    const { desk } = history;
    if (!desk) return true;
    const changed =
      !!step.cards.length &&
      desk.edit(canvas, (layout) =>
        revert(layout, step.cards, to, (id) => desk.isOpen(canvas, id)),
      );
    if (changed) desk.show(canvas, step, to);
    if (!step.threads.length) return changed;
    return desk.saveThreads(canvas, step.threads, to).then((saved) => {
      if (saved && !changed) desk.show(canvas, step, to);
      return saved || changed;
    });
  }

  return history;
}
export type CanvasUndo = ReturnType<typeof createCanvasUndo>;
