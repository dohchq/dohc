import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import {
  FLOATING_MENU_MAX_HEIGHT,
  floatingMenuBounds,
  onScrollOutside,
  resolveFloatingMenuPosition,
  type FloatingMenuPosition,
} from "../editor/floatingMenuPosition";
import { isComposingKey } from "./keys";

const PeekCardInteraction = createContext<{
  setInteractive: (interactive: boolean) => void;
  restoreTriggerFocus: () => void;
} | null>(null);

export function usePeekCardInteractive(interactive: boolean): void {
  const host = useContext(PeekCardInteraction);
  useLayoutEffect(() => {
    if (!host || !interactive) return;
    host.setInteractive(true);
    return () => {
      host.setInteractive(false);
      host.restoreTriggerFocus();
    };
  }, [host, interactive]);
}

export interface PeekCardProps {
  children: ReactNode | ((trigger: { descriptionId: string | undefined }) => ReactNode);
  content: () => ReactNode;
  hoverDelayMs?: number;
  openOnClick?: boolean;
  className?: string;
  cardTestId?: string;
}

export function PeekCard({
  children,
  content,
  hoverDelayMs = 0,
  openOnClick = false,
  className,
  cardTestId,
}: PeekCardProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [clicked, setClicked] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const [place, setPlace] = useState<FloatingMenuPosition | null>(null);
  const descriptionId = useId();
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const cardRef = useRef<HTMLSpanElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const contentRef = useRef<HTMLSpanElement>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressedRef = useRef(false);
  const restoringFocusRef = useRef(false);
  const open = hovered || focused || clicked;
  const openRef = useRef(open);
  openRef.current = open;
  const cardHadFocusRef = useRef(false);

  const focusTriggerIfInside = useCallback(() => {
    const active = document.activeElement;
    const inside = cardRef.current !== null && active !== null && cardRef.current.contains(active);
    const dropped = cardHadFocusRef.current && (active === null || active === document.body);
    cardHadFocusRef.current = false;
    if (!inside && !dropped) return;
    const target = Array.from(
      wrapperRef.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
      ) ?? [],
    ).find((element) => !cardRef.current?.contains(element));
    if (!target) return;
    restoringFocusRef.current = true;
    target.focus({ preventScroll: true });
    restoringFocusRef.current = false;
  }, []);

  const restoreTriggerFocus = useCallback(() => {
    if (openRef.current) focusTriggerIfInside();
  }, [focusTriggerIfInside]);

  const interaction = useMemo(
    () => ({ setInteractive, restoreTriggerFocus }),
    [restoreTriggerFocus],
  );

  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const close = (restoreFocus = false) => {
    clearHoverTimer();
    openRef.current = false;
    setHovered(false);
    setFocused(false);
    setClicked(false);
    setInteractive(false);
    if (restoreFocus) focusTriggerIfInside();
    else cardHadFocusRef.current = false;
  };

  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => clearHoverTimer, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || isComposingKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current(true);
    };
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (wrapperRef.current && event.composedPath().includes(wrapperRef.current)) return;
      closeRef.current();
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    const card = cardRef.current;
    if (!open || !wrapper || !card) return;
    try {
      card.showPopover?.();
    } catch {
      /* Popover already open or unsupported in jsdom. */
    }
    const position = () => {
      const inner = innerRef.current;
      const naturalHeight =
        inner && inner.scrollHeight > 0
          ? Math.min(FLOATING_MENU_MAX_HEIGHT, inner.scrollHeight + 8)
          : FLOATING_MENU_MAX_HEIGHT;
      setPlace(
        resolveFloatingMenuPosition({
          cursorRect: wrapper.getBoundingClientRect(),
          bounds: floatingMenuBounds(wrapper),
          menuWidth: card.offsetWidth,
          menuMaxHeight: naturalHeight,
          margin: 4,
          gap: 0,
          prefer: "above",
        }),
      );
    };
    position();
    const stopScroll = onScrollOutside(card, position);
    window.addEventListener("resize", position);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    observer?.observe(card);
    if (contentRef.current) observer?.observe(contentRef.current);
    return () => {
      stopScroll();
      window.removeEventListener("resize", position);
      observer?.disconnect();
      try {
        card.hidePopover?.();
      } catch {
        /* Already hidden or disconnected. */
      }
      setPlace(null);
    };
  }, [open]);

  const placedAbove = (place?.placement ?? "above") === "above";

  return (
    <span
      ref={wrapperRef}
      data-chat-escape-local={open ? "true" : undefined}
      className={className ? `relative inline-flex ${className}` : "relative inline-flex"}
      onMouseEnter={() => {
        clearHoverTimer();
        if (hoverDelayMs <= 0) setHovered(true);
        else {
          hoverTimerRef.current = setTimeout(() => {
            hoverTimerRef.current = null;
            setHovered(true);
          }, hoverDelayMs);
        }
      }}
      onMouseLeave={(event: MouseEvent<HTMLSpanElement>) => {
        clearHoverTimer();
        setHovered(false);
        if (!event.currentTarget.contains(document.activeElement)) {
          setClicked(false);
          setFocused(false);
        }
      }}
      onPointerDownCapture={(event: PointerEvent<HTMLSpanElement>) => {
        if (cardRef.current?.contains(event.target as Node)) return;
        pressedRef.current = true;
        const reset = () => {
          pressedRef.current = false;
          window.removeEventListener("pointerup", reset, true);
          window.removeEventListener("pointercancel", reset, true);
        };
        window.addEventListener("pointerup", reset, true);
        window.addEventListener("pointercancel", reset, true);
        if (!openOnClick) close();
      }}
      onFocusCapture={(event: FocusEvent<HTMLSpanElement>) => {
        if (cardRef.current?.contains(event.target as Node)) {
          cardHadFocusRef.current = true;
        }
        if (restoringFocusRef.current) return;
        if (pressedRef.current) {
          pressedRef.current = false;
          return;
        }
        setFocused(true);
      }}
      onBlurCapture={(event: FocusEvent<HTMLSpanElement>) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) {
          if (!cardRef.current?.contains(next)) cardHadFocusRef.current = false;
          return;
        }
        cardHadFocusRef.current = false;
        setFocused(false);
        setClicked(false);
      }}
      onClick={(event: MouseEvent<HTMLSpanElement>) => {
        if (cardRef.current?.contains(event.target as Node)) return;
        if (openOnClick) {
          event.stopPropagation();
          setClicked(true);
        } else close();
      }}
    >
      {typeof children === "function"
        ? children({ descriptionId: open && !interactive ? descriptionId : undefined })
        : children}
      {open ? (
        <span
          ref={cardRef}
          id={descriptionId}
          data-testid={cardTestId}
          popover="manual"
          role={interactive ? "region" : "tooltip"}
          aria-label={interactive ? "Preview" : undefined}
          onClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          style={{
            margin: 0,
            inset: "auto",
            left: place?.x,
            top: place?.bottom === undefined ? place?.y : "auto",
            bottom: place?.bottom ?? "auto",
            maxHeight: place?.maxHeight,
          }}
          className={`fixed z-50 overflow-visible border-0 bg-transparent px-0 font-normal text-ink ${
            placedAbove ? "pb-1 pt-0" : "pb-0 pt-1"
          }`}
        >
          <span
            ref={innerRef}
            style={place ? { maxHeight: Math.max(0, place.maxHeight - 4) } : undefined}
            className="dohc-popover dohc-pop-in flex w-max max-w-72 flex-col overflow-y-auto rounded-xl border border-line bg-panel p-3 text-left text-[12px] font-normal text-ink"
          >
            <span ref={contentRef} className="flex flex-col gap-1">
              <PeekCardInteraction.Provider value={interaction}>
                {content()}
              </PeekCardInteraction.Provider>
            </span>
          </span>
        </span>
      ) : null}
    </span>
  );
}
