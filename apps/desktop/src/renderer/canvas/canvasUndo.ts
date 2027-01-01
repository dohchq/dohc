import {
  isBrowserCard,
  isKnownCard,
  isWorkCard,
  type Bounds,
  type Card,
  type Layout,
} from "../../canvasLayout";
import { movedBack, removeCard, restoreCard, sameBounds, settings } from "../../canvasPlacement";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import { removedCalendar } from "../collections/calendarDateChoice";
import type { BoardList } from "./boardList";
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
  // The list a new board made, which goes and comes back with it.
  list?: BoardList;
  // Takes its notice off screen, once that notice's Undo is used up.
  dismiss?: () => void;
  // When it was made, counted in steps and presses of Undo and Redo.
  made?: number;
}

export type SavedThreads = Record<"done" | "failed", ThreadChange[]>;

// What the open home does for its history. A reload replaces it, and the steps stay.
export interface UndoDesk {
  edit(canvas: string, change: (layout: Layout) => Layout): boolean;
  // Whether a widget has an app running or a web page open, which taking it away would close.
  isOpen(canvas: string, id: string): boolean;
  // Settles once the canvas shows what was saved, with the threads that changed and the saves that failed.
  saveThreads(canvas: string, changes: readonly ThreadChange[], to: Side): Promise<SavedThreads>;
  // Brings what a step changed into view.
  show(canvas: string, step: Step, to: Side): void;
  // Archives the list that came with a step Undo took away, or restores one whose widget is back.
  settleLists(canvas: string, step: Step, to: Side): void;
  // Says no to an Undo or Redo that could change nothing of this step.
  refuse(canvas: string, step: Step): void;
}

const LIMIT = 100;
const other = (side: Side): Side => (side === "before" ? "after" : "before");
const shows = (card: Card) =>
  JSON.stringify([card.reference, isWorkCard(card) ? card.view : undefined]);
// Whether a widget still has the settings a step left: a list's search, filters and sort, or a web page's start. A
// board or calendar fills in its own field.
function asLeft(was: Card, now: Card) {
  if (isBrowserCard(was) && isBrowserCard(now))
    return was.browser.url === now.browser.url && was.browser.title === now.browser.title;
  return (
    !isWorkCard(was) ||
    !isWorkCard(now) ||
    settings({ kind: "table", field: now.view?.field, ...was.view }) === settings(now.view)
  );
}
const unmoved = (a: Bounds | null, b: Bounds | null) => !!a && !!b && sameBounds(a, b);

export function createCanvasUndo(session: WorkspaceSession) {
  // The steps each way, newest last. `saving` is what the next one waits for. `added` and `pressed` are when the
  // last step was made and the last Undo or Redo pressed.
  type History = Record<Side, Step[]> & {
    saving: Promise<unknown> | null;
    added: number;
    pressed: number;
  };
  const canvases = new Map<string, History>();
  let clock = 0;
  const of = (canvas: string) => {
    const known = canvases.get(canvas);
    if (known) return known;
    const made: History = { before: [], after: [], saving: null, added: 0, pressed: 0 };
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
  // `done` is what that changed, for the step the other way.
  function revert(before: Layout, cards: CardChange[], to: Side, isOpen: (id: string) => boolean) {
    const done: CardChange[] = [];
    let layout = before;
    for (const change of cards) {
      const was = change[other(to)]?.();
      const want = change[to]?.();
      const now = layout.cards.find((card) => card.id === change.id);
      let left = change[other(to)];
      let next = layout;
      const same = !!was && !!now && asLeft(was, now);
      const put = (card: Card) => ({
        ...layout,
        cards: layout.cards.map((c) => (c === now ? card : c)),
      });
      if (!was) {
        if (want && !now) next = restoreCard(layout, want, before.cards);
      } else if (!now || now.reference !== was.reference) continue;
      else if (!want) {
        if (isOpen(now.id) || !same || !sameBounds(now.bounds, was.bounds)) continue;
        left = keep(layout.id, now);
        next = removeCard(layout, now.id);
      } else if (shows(was) !== shows(want)) {
        if (isOpen(now.id) || !same) continue;
        // Its place stays, since it may have moved since.
        next = put({ ...want, bounds: now.bounds, z: now.z });
      } else {
        const bounds = movedBack(now.bounds, was.bounds, want.bounds);
        if (bounds) next = put({ ...now, bounds, z: now.z === was.z ? want.z : now.z });
      }
      if (next === layout) continue;
      layout = next;
      done.push({ ...change, [other(to)]: left, [to]: want ? () => want : null });
    }
    return { layout, done };
  }

  // Whether a nudge carries on from the last one.
  function carriesOn(last: Step, next: Step) {
    if (!last.nudge || !next.nudge) return false;
    if (last.cards.length !== next.cards.length || last.threads.length !== next.threads.length)
      return false;
    return (
      last.cards.every(({ id, after }) => {
        const was = after!();
        const now = next.cards.find((n) => n.id === id)?.before!();
        // A search saved between them stays out of both.
        return now && sameBounds(was.bounds, now.bounds) && shows(was) === shows(now);
      }) &&
      last.threads.every(({ linkId, after }) => {
        const now = next.threads.find((n) => n.linkId === linkId);
        return !!now && unmoved(after, now.before);
      })
    );
  }

  const history = {
    desk: null as UndoDesk | null,
    // The lists Undo has archived. A widget that comes back on any canvas may show one.
    lists: new Set<BoardList>(),
    changes,
    record(canvas: string, step: Step, saving?: Promise<SavedThreads>) {
      const c = of(canvas);
      const { pressed } = c;
      c.added = step.made = ++clock;
      c.after.length = 0;
      c.before.push(step);
      if (c.before.length > LIMIT) c.before.shift()!.dismiss?.();
      if (!saving) return join(c, step, pressed);
      const saved = Promise.resolve(c.saving).then(async () => {
        const { failed } = await saving;
        // A thread that could not be saved has nothing to undo. The next step may have started from that place.
        step.threads = step.threads.filter(
          (thread) => !failed.includes(thread) && !unmoved(thread.before, thread.after),
        );
        for (const { linkId, before, after } of failed)
          for (const later of c.before.slice(c.before.indexOf(step) + 1)) {
            const next = later.threads.find((n) => n.linkId === linkId);
            if (!next) continue;
            if (unmoved(after, next.before)) next.before = before;
            break;
          }
        join(c, step, pressed);
      });
      hold(c, saved);
    },
    /**
     * Undoes or redoes the newest step that still changes something, or only the one given. A step made while this
     * waits for a save is left alone. Answers whether there was anything to try.
     */
    run(canvas: string, to: Side, only?: Step): boolean {
      const c = of(canvas);
      if (!c[to].length && !c.saving) return false;
      const pressed = (c.pressed = ++clock);
      const go = async () => {
        const from = c[to];
        let tried: Step | undefined;
        for (;;) {
          const step = only ?? from.findLast((s) => s.made! < pressed);
          const at = step ? from.indexOf(step) : -1;
          if (!step || at < 0) {
            if (tried) history.desk?.refuse(canvas, tried);
            return;
          }
          tried ??= step;
          from.splice(at, 1);
          step.dismiss?.();
          const result = apply(canvas, step, to);
          const { done, failed } = result instanceof Promise ? await result : result;
          if (done) put(c, other(to), done, pressed);
          // What could not be saved stays, to try again.
          if (failed) put(c, to, failed, pressed);
          if (done || failed) return;
        }
      };
      hold(c, c.saving ? c.saving.then(go) : go());
      return true;
    },
    // The steps belong to the version they were made in. One still waiting for a save finds nothing left to do.
    clear() {
      for (const { before, after } of canvases.values())
        for (const step of [...before.splice(0), ...after.splice(0)]) step.dismiss?.();
      canvases.clear();
      history.lists.clear();
    },
  };

  // Makes a nudge part of the one before it, unless Undo or Redo was pressed in between.
  function join(c: History, step: Step, pressed: number) {
    const at = c.before.indexOf(step);
    if (at < 0) return;
    const last = c.before[at - 1];
    if (!step.cards.length && !step.threads.length) c.before.splice(at, 1);
    if (!last || last.made! < pressed || !carriesOn(last, step)) return;
    for (const card of last.cards) card.after = step.cards.find((n) => n.id === card.id)!.after;
    for (const thread of last.threads)
      thread.after = step.threads.find((n) => n.linkId === thread.linkId)!.after;
    // Back where they started, there is nothing left to undo.
    const still =
      last.cards.every((n) => sameBounds(n.before!().bounds, n.after!().bounds)) &&
      last.threads.every((n) => unmoved(n.before, n.after));
    c.before.splice(still ? at - 1 : at, still ? 2 : 1);
  }

  // Undo keeps the order steps were made in. A step made since the press has ended Redo.
  function put(c: History, side: Side, step: Step, pressed: number) {
    if (side === "after") {
      if (c.added < pressed) c.after.push(step);
    } else c.before.splice(c.before.findLastIndex((s) => s.made! < step.made!) + 1, 0, step);
  }

  // The next step waits for thread saves still on their way.
  function hold(c: History, next: Promise<unknown>) {
    const saving: Promise<unknown> = Promise.allSettled([c.saving, next]).then(() => {
      if (c.saving === saving) c.saving = null;
    });
    c.saving = saving;
  }

  type Applied = { done?: Step; failed?: Step };
  function apply(canvas: string, step: Step, to: Side): Applied | Promise<Applied> {
    const { desk } = history;
    if (!desk) return { failed: step };
    let cards: CardChange[] | undefined;
    const changed =
      !!step.cards.length &&
      desk.edit(canvas, (now) => {
        const { layout, done } = revert(now, step.cards, to, (id) => desk.isOpen(canvas, id));
        cards = done;
        return layout;
      });
    // The canvas takes no changes just now.
    if (step.cards.length && !cards) {
      desk.refuse(canvas, step);
      return { failed: step };
    }
    const kept = { ...step, cards: changed ? cards! : [], dismiss: undefined };
    const finish = ({ done, failed }: SavedThreads): Applied => {
      if (!changed && !done.length) return failed.length ? { failed: step } : {};
      const applied = { ...kept, threads: done };
      desk.show(canvas, applied, to);
      if (changed) desk.settleLists(canvas, applied, to);
      return {
        done: applied,
        ...(failed.length && { failed: { ...kept, cards: [], threads: failed } }),
      };
    };
    if (!step.threads.length) return finish({ done: [], failed: [] });
    return desk.saveThreads(canvas, step.threads, to).then(finish);
  }

  return history;
}
export type CanvasUndo = ReturnType<typeof createCanvasUndo>;
