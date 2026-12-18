import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { CollectionRecord } from "@dohc/workspace-contracts";
import { isComposingKey } from "../ui/keys";
import { RECORD_PANEL_DEFAULT_WIDTH } from "../workbench/workbenchState";
import { isRecordBodyTextKey } from "./RecordPanel";

// What both kinds of Collection page do with the record panel: which record
// is open, where focus goes, and which side panel has the place at the right
// of the view. Each page gives the panel its record's fields and body.

export interface RecordPanelOptions {
  /**
   * The other panel that has the same place while it is open, the ⚡ panel or History. `close` asks it to close,
   * then runs `then`. A person who keeps a draft there keeps the panel, and `then` never runs.
   */
  otherPanel?: { open: boolean; close(then: () => void): void };
  /**
   * Runs `then` once what the open record holds unsaved is saved, as before the record leaves the panel. A
   * save that fails keeps the record, and `then` never runs. Absent, the record holds nothing of its own.
   */
  settle?(then: () => void): void;
  /** The panel closes, before focus leaves it. */
  onClose?(): void;
}

export function useRecordPanel(options: RecordPanelOptions) {
  const [pinnedOrder, setPinnedOrder] = useState<{
    source: CollectionRecord[];
    rows: CollectionRecord[];
  } | null>(null);
  // The record the panel shows, by its key.
  const [openKey, setOpenKey] = useState<string | null>(null);
  const openKeyRef = useRef(openKey);
  openKeyRef.current = openKey;
  const [width, setWidth] = useState(RECORD_PANEL_DEFAULT_WIDTH);
  const element = useRef<HTMLElement | null>(null);
  // What opened the panel, which takes focus back when it closes, and whether the panel takes focus at the next commit.
  const opener = useRef<HTMLElement | null>(null),
    focusPanel = useRef(false);
  const latest = useRef(options);
  latest.current = options;
  const alive = useRef(true);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const settle = (then: () => void) =>
    latest.current.settle ? latest.current.settle(then) : then();
  /**
   * Runs `then` once what the open record holds unsaved is saved, as before something else takes the record's
   * place. With no record open it runs at once. It never runs once the page has closed.
   */
  function afterSettled(then: () => void): void {
    const run = () => {
      if (alive.current) then();
    };
    if (openKeyRef.current !== null) settle(run);
    else run();
  }

  /**
   * Opens a record in the panel, in place of the record it shows. Focus moves
   * to the panel, and comes back to what opened it when the panel closes.
   * `shown` runs as the record takes the panel, with whether the panel
   * showed another record or none until then.
   */
  function open(key: string, shown?: (changed: boolean) => void): void {
    const focused = document.activeElement;
    const from = focused instanceof HTMLElement && focused !== document.body ? focused : null;
    const show = () => {
      if (!alive.current) return;
      opener.current = from;
      const changed = openKeyRef.current !== key;
      shown?.(changed);
      if (!changed) {
        element.current?.focus({ preventScroll: true });
        return;
      }
      focusPanel.current = true;
      setOpenKey(key);
    };
    // One side panel shows at a time. The other panel closes first, and keeps its place if the person keeps a draft there.
    const take = () => {
      if (latest.current.otherPanel?.open) latest.current.otherPanel.close(show);
      else show();
    };
    // The record this one replaces keeps the panel until what it holds is saved.
    if (openKeyRef.current !== null && openKeyRef.current !== key) settle(take);
    else take();
  }

  /**
   * Closes the panel. Focus the panel held goes back to what opened it, or
   * to the table. `fromPage`: Escape on the page closed it, so focus goes
   * back from wherever on the page it is.
   */
  function close(focus: "opener" | "table" | "none", fromPage = false): void {
    if (openKeyRef.current === null) return;
    settle(() => closeNow(focus, fromPage));
  }
  function closeNow(focus: "opener" | "table" | "none", fromPage = false): void {
    if (!alive.current || openKeyRef.current === null) return;
    latest.current.onClose?.();
    const active = document.activeElement,
      from = opener.current;
    opener.current = null;
    // Otherwise, focus the person has moved to the page stays where they put it.
    if (
      focus !== "none" &&
      (fromPage || active === null || active === document.body || element.current?.contains(active))
    ) {
      const target =
        focus === "opener" && from?.isConnected
          ? from
          : element.current?.parentElement?.querySelector<HTMLElement>('[role="grid"]');
      target?.focus({ preventScroll: true });
    }
    setOpenKey(null);
  }

  useLayoutEffect(() => {
    if (!focusPanel.current) return;
    focusPanel.current = false;
    // The name of a record made a moment ago opens for typing as the panel shows it, and has focus already.
    if (!element.current?.contains(document.activeElement))
      element.current?.focus({ preventScroll: true });
  }, [openKey]);
  // The other panel takes the side panel's place when it opens. The record has left the page by then, so nothing of it waits to be saved.
  const otherPanelOpen = options.otherPanel?.open ?? false;
  useLayoutEffect(() => {
    if (otherPanelOpen) closeNow("none");
  }, [otherPanelOpen]);

  /**
   * The page's own Escape. An editor, a picker, a menu and a popover each take
   * theirs, which never reaches here. The next one closes the open record from
   * anywhere on the page, before the table clears its selection.
   */
  function onPageKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      isComposingKey(event) ||
      element.current === null
    )
      return;
    // A dialog a control of the page opens is the page's child in React, not on the page.
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (isRecordBodyTextKey(event)) return;
    event.preventDefault();
    close("opener", true);
  }

  return {
    openKey,
    openKeyRef,
    setPinnedOrder,
    navigation(
      records: CollectionRecord[],
      show: (record: CollectionRecord) => void,
      disabled = false,
    ) {
      if (openKey === null) return {};
      const ordered = pinnedOrder?.source === records ? pinnedOrder.rows : records;
      const index = ordered.findIndex((record) => record.id === openKey);
      if (index < 0) return {};
      const previous = ordered[index - 1],
        next = ordered[index + 1];
      return {
        onPrevious: previous ? () => show(previous) : undefined,
        onNext: next ? () => show(next) : undefined,
        canPrevious: !!previous && !disabled,
        canNext: !!next && !disabled,
      };
    },
    /** The panel's own element, which takes focus when a record opens. */
    element,
    width,
    setWidth,
    open,
    close,
    afterSettled,
    otherPanelOpen,
    onPageKeyDown,
  };
}
