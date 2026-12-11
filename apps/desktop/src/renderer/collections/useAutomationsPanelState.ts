import { useCallback, useEffect, useRef, useState } from "react";
import type { AutomationFocus } from "./AutomationsPanel";
import type { Automation } from "./automationSentence";

/**
 * Whether a Collection page's ⚡ panel is open, and what it was asked to open on: a notice's
 * automation or a new automation to build. Both Collection kinds' pages keep it here.
 */
export function useAutomationsPanelState(options: {
  /** Reads the Collection's automations again. Opening the panel reads them, as runs change marks without touching the file. */
  reload: () => void;
  /** The open panel may hold a draft, so a close asks it first. False for a note that holds nothing. */
  asksToClose: boolean;
  /** The page's side panel is out of sight, as while About shows. The toggle shows the panel again rather than closing it. */
  suppressRightPanel?: boolean;
  /** A person opened the panel, or showed it again: the host gives the right of the page back. */
  onOpenRightPanel?: () => void;
  /** Runs `show` once the page can give the panel its place, as after an open record's body saved. Absent, at once. */
  beforeShow?: (show: () => void) => void;
}) {
  const latest = useRef(options);
  latest.current = options;
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState<AutomationFocus | null>(null);
  const [start, setStart] = useState<{ automation: Automation; seq: number } | null>(null);
  const starts = useRef(0);
  // Rises each time the panel is asked to close, so a draft with changes asks first.
  const [closeAsk, setCloseAsk] = useState(0);
  // What runs once the panel has closed at the page's asking.
  const afterClose = useRef<(() => void) | null>(null);
  // An ask takes effect only once the panel shows, so one the page never shows leaves nothing behind.
  const show = useCallback((ask?: () => void) => {
    const then = () => {
      ask?.();
      setOpen(true);
      latest.current.onOpenRightPanel?.();
    };
    const { beforeShow } = latest.current;
    if (beforeShow) beforeShow(then);
    else then();
  }, []);
  useEffect(() => {
    if (open) latest.current.reload();
  }, [open]);
  // Closing forgets a notice's ask, so the next open shows the list.
  const onClose = useCallback(() => {
    setOpen(false);
    setFocus(null);
    setStart(null);
    const then = afterClose.current;
    afterClose.current = null;
    then?.();
  }, []);
  const startWith = useCallback((automation: Automation) => {
    const seq = ++starts.current;
    show(() => setStart({ automation, seq }));
  }, []);
  const focusOn = useCallback((ask: AutomationFocus) => show(() => setFocus(ask)), []);
  const started = useCallback(() => setStart(null), []);
  const stayed = useCallback(() => {
    afterClose.current = null;
  }, []);
  const askToClose = () => (options.asksToClose ? setCloseAsk((ask) => ask + 1) : onClose());
  return {
    /**
     * What the page's ⚡ button and menu row show and do. `close` asks the open panel to close,
     * then runs `then`. A person who keeps a draft there keeps the panel, and `then` never runs.
     */
    toggle: {
      open,
      onToggle: () =>
        !open ? show() : options.suppressRightPanel ? options.onOpenRightPanel?.() : askToClose(),
      close: (then: () => void) => {
        if (!open) return then();
        afterClose.current = then;
        askToClose();
      },
    },
    /** Opens the panel's builder on a new automation, such as one a button starts. */
    start: startWith,
    /** Opens the panel on one automation, as a notice asks. */
    focus: focusOn,
    /** What `<AutomationsPanel>` takes from this state. */
    panel: { focus, start, onStarted: started, closeAsk, onClose, onStayed: stayed },
  };
}
