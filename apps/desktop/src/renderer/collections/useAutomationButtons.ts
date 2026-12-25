import { useEffect, useRef, useSyncExternalStore } from "react";
import type { AutomationButtonState } from "@dohc/automation-executor/automation-buttons";
import { PRESS_WAITING } from "@dohc/automation-executor/press-waiting";
import type { AutomationRunSettledEvent } from "../../ipc/bridgeContract";
import { isUnanswered, isWorkspaceUpdatingError } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { holdAccountWork } from "../listAccount";

// Button fields for one Collection in one window: what each button shows,
// which presses are running, and the press itself. Main decides who may
// press and what runs; this only asks and shows the answer.
//
// The window keeps one store per workspace and Collection for as long as it
// runs, so a run started in the table still reports when it ends after the
// person opens another tab, and a Try again still works. Each
// button subscribes to its own field and record, so a press re-renders only
// that button, and a table's cells keep their elements and focus.

// `identity` names what failed, such as one database cell, when the words
// alone may not tell two failures apart. Its Notice then replaces only a
// Notice of the same identity; without one, the words decide.
export type ReportButtonError = (
  fallback: string,
  error: unknown,
  retry: (() => void) | null,
  identity?: string,
) => void;
/** Whose buttons a store shows: a document Collection's, or one table's of a dataset Collection. */
export type ButtonsOf = { collectionPath: string } | { datasetId: string; table: string };
export interface ButtonReporter {
  onError: ReportButtonError;
  onNotice: (message: string) => void;
}

/** What a button shows for one record. The same object until it changes. */
export interface ButtonView {
  /** Null until main has said what the button does. */
  state: AutomationButtonState | null;
  /**
   * True while this window waits on main's listing, for a button with no
   * state or an unchecked one. A button with any other state keeps it.
   */
  checking: boolean;
  running: boolean;
  /** Why the run waits, or what the last press found, for the button's description. */
  note: string | null;
}

export interface PressedRecord {
  id: string;
  /** The record's name as the table shows it, such as "Invoice 12". */
  label: string;
}

/** A press from this window that has not settled. */
interface Run {
  field: string;
  label: string;
  /** Null while main has not answered the press. */
  claimId: string | null;
  waiting: string | null;
  landed?: () => boolean;
}

type Outcome = Pick<AutomationRunSettledEvent, "outcome" | "error">;

// Events that arrive before their press answer; only the newest are kept.
const EARLY_EVENTS = 20;
// Idle stores the window keeps for Collections it showed before.
const IDLE_STORES = 20;
// What the Fields dialog follows: every button's state at once.
const STATES_KEY = "";

const runKey = (field: string, recordId: string) => JSON.stringify([field, recordId]);

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > EARLY_EVENTS) map.delete(map.keys().next().value!);
}

export type AutomationButtons = ReturnType<typeof createAutomationButtons>;

// The toasts of the surface that showed a workspace's buttons last. They
// report for a run that ends after its tab closed. The shell's toasts belong
// to the workspace, so one reporter serves every Collection in it.
const reporters = new Map<string, ButtonReporter>();
type ButtonResult = "settled" | "relayed";
const buttonResults = new Map<string, Set<(kind: ButtonResult) => void>>();
export function onAutomationButtonResult(
  workspaceId: string,
  listener: (kind: ButtonResult) => void,
): () => void {
  const listeners = buttonResults.get(workspaceId) ?? new Set();
  listeners.add(listener);
  buttonResults.set(workspaceId, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) buttonResults.delete(workspaceId);
  };
}
function buttonResult(workspaceId: string, kind: ButtonResult): void {
  for (const listener of buttonResults.get(workspaceId) ?? []) listener(kind);
}
// Rises when a workspace's buttons are torn down, so a reply or a Try again
// from before does nothing.
const generations = new Map<string, number>();
const generationOf = (workspaceId: string) => generations.get(workspaceId) ?? 0;
const silent: ButtonReporter = { onError: () => undefined, onNotice: () => undefined };

/** The store behind one Collection's buttons in this window. */
export function createAutomationButtons(scope: { workspaceId: string; of: ButtonsOf }) {
  const { workspaceId, of } = scope;
  let states: ReadonlyMap<string, AutomationButtonState> | null = null;
  const generation = generationOf(workspaceId);
  let closed = false,
    left = false;
  // A press is recorded in the pressing event, before any render, so a
  // second press on the same button and record does nothing.
  const runs = new Map<string, Run>();
  const notes = new Map<string, string>();
  const earlySettles = new Map<string, Outcome>();
  const earlyWaits = new Map<string, string>();
  // One listener set and one cached view per field and record.
  const listeners = new Map<string, Set<() => void>>();
  const views = new Map<string, ButtonView>();
  let requests = 0;
  // True from the newest read until main answers it, and before the first.
  let checking = true;
  // Main said what the buttons do changed while nothing showed them.
  let stale = false;

  const notify = (key: string) => {
    for (const listener of [...(listeners.get(key) ?? [])]) listener();
  };
  const changed = (key: string) => {
    views.delete(key);
    notify(key);
  };
  const everyChanged = () => {
    views.clear();
    for (const key of [...listeners.keys()]) notify(key);
  };
  // Only a button with no state, or an unchecked one, shows that a read is in flight.
  const setChecking = (value: boolean) => {
    if (checking === value) return;
    checking = value;
    for (const key of [...views.keys()]) {
      const state = states?.get((JSON.parse(key) as [string, string])[0]);
      if (state === undefined || state.kind === "unchecked") changed(key);
    }
  };
  const report = (): ButtonReporter => (closed ? silent : (reporters.get(workspaceId) ?? silent));
  // Every Try again goes through the window's live store for this
  // Collection, since this one may be dropped while the notice waits, and
  // does nothing once the workspace closed or another account's lists opened.
  const live = (): AutomationButtons | null =>
    !left && generationOf(workspaceId) === generation
      ? automationButtonsFor(workspaceId, of)
      : null;

  function finish(key: string): void {
    runs.delete(key);
    changed(key);
  }

  function settle(key: string, run: Run, outcome: Outcome): void {
    finish(key);
    buttonResult(workspaceId, "settled");
    const { onNotice } = report();
    if (outcome.outcome === "done" && !run.landed?.()) onNotice(`Ran ${run.field} on ${run.label}`);
    else if (outcome.outcome === "skipped")
      onNotice(`No changes from ${run.field} on ${run.label}`);
    // A press sent again after its run record was trimmed: it ended, and dohc cannot say how.
    else if (outcome.outcome === "ended") onNotice(`Finished ${run.field} on ${run.label}`);
    // A failed run is main's to report, as every automation's is: its notice reaches
    // this person with Try again, and main takes it back once the run succeeds.
  }

  /**
   * Reads what each button shows. `check` asks a shared view's host again,
   * past main's last answer. An older answer never replaces a newer one.
   */
  async function read(check: boolean): Promise<void> {
    if (closed) return;
    const request = ++requests;
    setChecking(true);
    try {
      const { buttons } = await bridge().listAutomationButtons(
        "collectionPath" in of
          ? {
              workspaceId,
              collectionPath: of.collectionPath,
              ...(check ? { check: true as const } : {}),
            }
          : { workspaceId, datasetId: of.datasetId },
      );
      if (closed || request !== requests) return;
      notes.clear();
      // A dataset lists every table's buttons; this store shows one table's.
      const shown = "table" in of ? buttons.filter((button) => button.table === of.table) : buttons;
      states = new Map(shown.map(({ field, state }) => [field, state]));
      checking = false;
      everyChanged();
    } catch (error) {
      if (closed || request !== requests) return;
      // The engine is still reading a new workspace's files. A document
      // Collection's surfaces read again on the whole-workspace activity
      // main sends when it finishes, so its buttons stay checking until then.
      if ("collectionPath" in of && isWorkspaceUpdatingError(error)) return;
      setChecking(false);
      report().onError(
        "dohc could not read this Collection's buttons.",
        error,
        () => void live()?.refresh(),
      );
    }
  }
  const refresh = () => read(false);

  const find = (claimId: string) => [...runs].find(([, run]) => run.claimId === claimId);
  const stopSettled = bridge().onAutomationRunSettled((event) => {
    if (closed || event.workspaceId !== workspaceId) return;
    const found = find(event.claimId);
    if (found) settle(found[0], found[1], event);
    else remember(earlySettles, event.claimId, event);
  });
  const stopWaiting = bridge().onAutomationRunWaiting((event) => {
    if (closed || event.workspaceId !== workspaceId) return;
    const found = find(event.claimId);
    if (!found) {
      remember(earlyWaits, event.claimId, PRESS_WAITING[event.reason]);
      return;
    }
    found[1].waiting = PRESS_WAITING[event.reason];
    changed(found[0]);
  });
  // A shared view's host answered, or the automations main read changed. A
  // shown store reads again now, and an idle one when it next shows.
  const stopChanged = bridge().onCollectionAutomationsChanged((event) => {
    if (closed || event.workspaceId !== workspaceId) return;
    if (listeners.size > 0) void refresh();
    else stale = true;
  });

  return {
    workspaceId,
    /** Whether an account's list shows these buttons, not a Collection kept as files. */
    ofAccount: "table" in of,

    /** Follows one field on one record, or every button's state with no key. */
    subscribe(key: string, listener: () => void): () => void {
      const set = listeners.get(key) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(key, set);
      if (stale) {
        stale = false;
        void refresh();
      }
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(key);
      };
    },

    states: () => states,

    /** Whether nothing shows or runs these buttons, so the window may drop the store. */
    idle: () => listeners.size === 0 && runs.size === 0,

    refresh,

    /** Check again: asks a shared view's host now, not main's last answer. */
    checkAgain: () => read(true),

    /**
     * Presses a button on one record. The press id stays with this press, so
     * Try again after a lost answer sends the same press, not a second one.
     * `refused` hears that the press was turned down, as a Try again of it may be.
     */
    async press(
      field: string,
      record: PressedRecord,
      pressId: string = crypto.randomUUID(),
      confirmed: readonly string[] = [],
      landed?: () => boolean,
      refused?: () => void,
    ): Promise<void> {
      const key = runKey(field, record.id);
      if (closed || runs.has(key)) return;
      const run: Run = { field, label: record.label, claimId: null, waiting: null, landed };
      runs.set(key, run);
      notes.delete(key);
      changed(key);
      try {
        const result = await bridge().pressAutomationButton({
          workspaceId,
          ...of,
          field,
          recordId: record.id,
          pressId,
          confirmed: [...confirmed],
        });
        if (closed) return;
        if (result.busy) {
          notes.set(key, result.reason);
          finish(key);
          refused?.();
          return;
        }
        if ("relayed" in result) {
          // The owner's computer runs it. Its changes arrive as synced
          // edits, and a failure as that host's one notice, so this window
          // reports nothing and the button is free again.
          finish(key);
          buttonResult(workspaceId, "relayed");
          return;
        }
        run.claimId = result.claimId;
        const settled = result.settled ?? earlySettles.get(result.claimId);
        earlySettles.delete(result.claimId);
        run.waiting = earlyWaits.get(result.claimId) ?? null;
        earlyWaits.delete(result.claimId);
        if (settled) settle(key, run, settled);
        else changed(key);
      } catch (error) {
        if (closed) return;
        finish(key);
        report().onError(
          `dohc could not start ${field}.`,
          error,
          () => void live()?.press(field, record, pressId, confirmed, landed, refused),
        );
        if (!isUnanswered(error)) refused?.();
      }
    },

    /** What one button shows, the same object until it changes. */
    view(field: string, recordId: string): ButtonView {
      const key = runKey(field, recordId);
      let view = views.get(key);
      if (!view) {
        const run = runs.get(key);
        const state = states?.get(field) ?? null;
        view = {
          state,
          running: run !== undefined,
          note: run?.waiting ?? notes.get(key) ?? null,
          checking: checking && (state === null || state.kind === "unchecked"),
        };
        views.set(key, view);
      }
      return view;
    },

    key: runKey,

    /** Its account's lists closed: its runs and each Try again go with them. */
    leave(): void {
      left = true;
      this.close();
    },

    close(): void {
      closed = true;
      stopSettled();
      stopWaiting();
      stopChanged();
      runs.clear();
      notes.clear();
      earlySettles.clear();
      earlyWaits.clear();
      everyChanged();
      listeners.clear();
    },
  };
}

// This window's stores, by workspace and Collection, oldest first.
const stores = new Map<string, AutomationButtons>();
holdAccountWork({
  park() {
    for (const [id, store] of [...stores]) {
      if (!store.ofAccount) continue;
      store.leave();
      stores.delete(id);
    }
  },
});

/** The window's store for one Collection's buttons, made on first use. */
export function automationButtonsFor(workspaceId: string, of: ButtonsOf): AutomationButtons {
  const id = JSON.stringify(
    "collectionPath" in of
      ? [workspaceId, of.collectionPath]
      : [workspaceId, of.datasetId, of.table],
  );
  let store = stores.get(id);
  if (store) {
    stores.delete(id);
  } else {
    store = createAutomationButtons({ workspaceId, of });
    const idle = [...stores].filter(([, candidate]) => candidate.idle());
    for (const [dropped, old] of idle.slice(0, Math.max(0, idle.length - IDLE_STORES + 1))) {
      old.close();
      stores.delete(dropped);
    }
  }
  stores.set(id, store);
  return store;
}

/** For tests: forget every store. */
export function resetAutomationButtonsForTests(): void {
  for (const store of stores.values()) store.close();
  stores.clear();
  reporters.clear();
  generations.clear();
}

/**
 * The workspace closed, or the window moved to another: its buttons' stores
 * go, with their runs and toasts, and a reply or a Try again from before
 * does nothing.
 */
export function disposeAutomationButtons(workspaceId: string): void {
  generations.set(workspaceId, generationOf(workspaceId) + 1);
  reporters.delete(workspaceId);
  for (const [id, store] of [...stores]) {
    if (store.workspaceId !== workspaceId) continue;
    store.close();
    stores.delete(id);
  }
}

/** One Collection's button store, reporting through this surface's toasts while it shows. */
export function useAutomationButtons(input: {
  workspaceId: string;
  of: ButtonsOf | null;
  onError: ReportButtonError;
  onNotice: (message: string) => void;
}): AutomationButtons | null {
  const buttons = input.of === null ? null : automationButtonsFor(input.workspaceId, input.of);
  const reporter = useRef<ButtonReporter>({ onError: input.onError, onNotice: input.onNotice });
  reporter.current = { onError: input.onError, onNotice: input.onNotice };
  const { workspaceId } = input;
  useEffect(() => {
    // Calls through the ref, so a later render's callbacks report too.
    reporters.set(workspaceId, {
      onError: (...args) => reporter.current.onError(...args),
      onNotice: (message) => reporter.current.onNotice(message),
    });
  }, [workspaceId, buttons]);
  return buttons;
}

/** What one button shows, re-rendering only when it changes. */
export function useButtonView(
  buttons: AutomationButtons,
  field: string,
  recordId: string,
): ButtonView {
  const key = buttons.key(field, recordId);
  return useSyncExternalStore(
    (listener) => buttons.subscribe(key, listener),
    () => buttons.view(field, recordId),
  );
}

/** Every button's state, for the Fields dialog; null follows nothing. */
export function useButtonStates(
  buttons: AutomationButtons | null,
): ReadonlyMap<string, AutomationButtonState> | null {
  return useSyncExternalStore(
    (listener) => buttons?.subscribe(STATES_KEY, listener) ?? (() => undefined),
    () => buttons?.states() ?? null,
  );
}
