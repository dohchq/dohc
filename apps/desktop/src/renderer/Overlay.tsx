import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useFocusReturn } from "./ui/focusReturn";
import { focusedElementIn } from "./ui/focusedElement";
import { isTopOverlay, pressTopBackdrop, pushOverlay, removeOverlay } from "./overlayStack";
import { switchModalRegion, trapModalTabKey } from "./modalFocus";
import { matchesShortcut } from "../shortcuts/shortcutRegistry";
import { isComposingKey } from "./ui/keys";
import { menuClosingPresses } from "./ui/useDismiss";

// A field marks itself data-unsaved while it holds what it can't save yet:
// a value it refused, a save that failed, or typing that waits for its own
// button.
const HELD_FIELD = "[data-unsaved]";

// A transformed canvas card clips fixed descendants to its own bounds.
export const PortalOverlays = createContext(false);

type OpenStep = { leave: () => (() => void) | null; shows: () => boolean };
const EscapeSteps = createContext<OpenStep[] | null>(null);

// Rendered inside a level of a dialog, such as a page or a question, that
// Escape leaves before the dialog closes, wherever focus is. The newest level
// on screen goes first, and one that is hidden waits. While `leave` is null,
// as during the level's request, Escape closes the dialog.
export function EscapeStep(props: { leave: (() => void) | null }) {
  const steps = useContext(EscapeSteps);
  const marker = useRef<HTMLSpanElement>(null);
  const leave = useRef(props.leave);
  leave.current = props.leave;
  useLayoutEffect(() => {
    if (!steps) return;
    const step: OpenStep = {
      leave: () => leave.current,
      shows: () => !marker.current?.parentElement?.closest("[hidden], [inert]"),
    };
    steps.push(step);
    return () => void steps.splice(steps.indexOf(step), 1);
  }, [steps]);
  return <span ref={marker} hidden />;
}

/** Whether this renders inside an Overlay, and not on a page of its own. */
export const useInDialog = () => useContext(EscapeSteps) !== null;

// Marks every dialog's backdrop, for getElementsByClassName: the browser keeps
// that list and searches the page again only after the page changes.
export const MODAL_CLASS = "dohc-modal";

type PanelProps = Omit<HTMLAttributes<HTMLDivElement>, "children" | "onClick" | "tabIndex"> & {
  "data-testid"?: string;
};

// The panel takes focus as the dialog opens, so it carries the dialog's role
// and name. A confirmation's comes from confirmPanel.
export const dialogPanel = (label: string) =>
  ({ role: "dialog", "aria-modal": true, "aria-label": label }) as const;

// The backdrop and panel alone, without the keyboard and stack behavior.
// Overlay adds that; the states page renders this to show the scrim.
//
// Toasts sit above the dialog, so the dialog keeps its actions clear of them.
// NoticeCenter sets --dohc-toast-room to how far the toasts reach up from the
// window's bottom edge. A standard dialog leaves that room below itself: its
// top spacer gives up to 5rem of its 6rem so a short window still shows the
// actions above the toasts, and a dialog taller than the window scrolls, with
// a focused control scrolled clear of the toasts. The panel never shrinks.
// Every dialog keeps this top anchor, so its title sits where the last one's
// did. A warning dialog only sits above the other dialogs.
export function OverlayFrame(props: {
  appearance?: "standard" | "warning";
  panelRef: RefObject<HTMLDivElement | null>;
  panelProps?: PanelProps;
  onBackdropClick?: () => void;
  /** False while another dialog above this one dims the window. */
  scrim?: boolean;
  children: ReactNode;
}) {
  // A click closes only when its press began on the backdrop and closed no
  // menu. Text selected in a field and dragged out of the panel keeps the
  // dialog, and so does the press that closes a menu inside it.
  const pressedBackdrop = useRef(false);
  return (
    <div
      data-dohc-modal="true"
      className={`${MODAL_CLASS} fixed inset-0 ${props.appearance === "warning" ? "z-50" : "z-30"} flex flex-col items-center overflow-auto ${props.scrim === false ? "" : "bg-scrim transition-opacity duration-[120ms] ease-out starting:opacity-0"} px-4 pb-[calc(var(--dohc-toast-room,0px)+1rem)] scroll-pb-[var(--dohc-toast-room,0px)]`}
      {...(props.onBackdropClick
        ? {
            onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
              const target = event.target instanceof Node ? event.target : null;
              pressedBackdrop.current =
                target !== null &&
                event.currentTarget.contains(target) &&
                !props.panelRef.current?.contains(target) &&
                !menuClosingPresses.has(event.nativeEvent);
            },
            onClick: () => {
              if (pressedBackdrop.current) props.onBackdropClick?.();
              pressedBackdrop.current = false;
            },
          }
        : {})}
    >
      <div aria-hidden className="min-h-4 shrink grow-0 basis-24" />
      <div
        {...props.panelProps}
        ref={props.panelRef}
        tabIndex={-1}
        data-focus-surface="dialog"
        // The panel holds focus only until Tab reaches its controls, which
        // show their own ring, so the whole dialog never wears one. The
        // titlebar still drags the window under a dialog, so a panel that
        // reaches it, as in a short zoomed window, opts out of the drag.
        className={`${props.panelProps?.className ?? "dohc-pop-in"} titlebar-no-drag shrink-0 outline-none`}
        onClick={(event) => event.stopPropagation()}
      >
        {props.children}
      </div>
    </div>
  );
}

// Shared modal scaffold: a dimmed backdrop and a panel, with one close and
// keyboard behavior everywhere. Escape, ⌘W on macOS, a press on the backdrop,
// and the dialog's own controls close it, all through onClose. A dialog that
// must not close yet, such as one saving, passes no onClose. A field marked
// data-unsaved keeps the dialog open on a press outside and takes focus, so
// its problem shows.
export function Overlay(props: {
  onClose?: () => void;
  children: ReactNode;
  appearance?: "standard" | "warning";
  panelRef?: RefObject<HTMLDivElement | null>;
  panelProps?: PanelProps;
  scrim?: boolean;
}) {
  const defaultPanelRef = useRef<HTMLDivElement>(null);
  const panelRef = props.panelRef ?? defaultPanelRef;
  useFocusReturn(true, panelRef);
  // A ref, not a dependency, so Escape and Tab always call this render's
  // onClose even though the keydown listener itself is only ever attached
  // once.
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const idRef = useRef(Symbol("overlay"));
  const escapeSteps = useRef<OpenStep[]>([]).current;

  useEffect(() => {
    const id = idRef.current;
    pushOverlay(
      id,
      () => {
        const held = panelRef.current?.querySelector<HTMLElement>(HELD_FIELD);
        if (held) held.focus();
        else onCloseRef.current?.();
      },
      () => onCloseRef.current?.(),
    );
    return () => removeOverlay(id);
  }, []);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (panel && (props.appearance === "warning" || !panel.contains(focusedElementIn(panel))))
      panel.focus();
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (!isTopOverlay(idRef.current)) return;
      if (switchModalRegion(event, panelRef.current)) return;
      if (event.key === "Escape") {
        // An IME's Escape cancels its composition, not the dialog.
        if (isComposingKey(event)) return;
        // One Escape closes one surface: a menu, an open combobox list, a
        // control's tooltip or an edit in place inside the dialog, such as a
        // table cell's, takes this one, and the next reaches the dialog.
        if (
          event.target instanceof Element &&
          event.target.closest(
            "[role='menu'], [role='combobox'][aria-expanded='true'], [data-tooltip-open], [data-edit-in-place], [data-cell-editor]",
          )
        )
          return;
        event.stopPropagation();
        const leave = escapeSteps.findLast((step) => step.shows())?.leave();
        if (leave) {
          event.preventDefault();
          leave();
        } else onCloseRef.current?.();
        return;
      }
      // macOS closes a dialog with ⌘W, as it closes a window. A dialog with no
      // onClose still takes the chord, so the menu never closes what is behind it.
      if (
        window.dohcDesktop?.platform === "darwin" &&
        matchesShortcut(event, "close-tab", "darwin")
      ) {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current?.();
        return;
      }
      trapModalTabKey(event, panelRef.current);
    }

    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const portal = useContext(PortalOverlays);
  const frame = (
    <OverlayFrame
      appearance={props.appearance}
      panelRef={panelRef}
      panelProps={props.panelProps}
      scrim={props.scrim}
      onBackdropClick={pressTopBackdrop}
    >
      <EscapeSteps.Provider value={escapeSteps}>{props.children}</EscapeSteps.Provider>
    </OverlayFrame>
  );
  return portal && typeof document !== "undefined" ? createPortal(frame, document.body) : frame;
}
