import { desktopPins } from "../../testPins";
import { useRef, type ReactNode } from "react";
import { useFocusReturn } from "../ui/focusReturn";
import { useCommitOnRelease } from "./useCommitOnRelease";
import {
  ABOUT_DEFAULT_WIDTH,
  ABOUT_MAX_WIDTH,
  ABOUT_MIN_WIDTH,
  clampAboutWidth,
} from "./workbenchState";

const ABOUT_KEYBOARD_RESIZE_STEP = 16;
const ABOUT_KEYBOARD_RESIZE_PAGE_STEP = ABOUT_KEYBOARD_RESIZE_STEP * 8;

// The right-hand About rail — dohc's secondary sidebar (VS Code grammar:
// toggleable, resizable, persistent width, gone entirely while hidden). Its
// content draws its own header, the open object's name, so the rail has none.
export function AboutRail(props: {
  width: number;
  onWidthChange: (width: number) => void;
  children: ReactNode;
  label?: string;
}) {
  const panelRef = useRef<HTMLElement>(null);
  useFocusReturn(true, panelRef);
  const dragRight = useRef<number | null>(null);
  const resize = useCommitOnRelease(props.onWidthChange);
  const width = resize.previewValue ?? props.width;
  const label = props.label ?? "About";

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      data-focus-surface="panel"
      data-testid={desktopPins.aboutRail}
      aria-label={label}
      className="relative mb-2 mr-2 flex shrink-0 flex-col rounded-xl border border-line bg-bg"
      style={{ width }}
    >
      <div
        data-testid="about-rail-resize"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={`Resize ${label}`}
        aria-valuemin={ABOUT_MIN_WIDTH}
        aria-valuemax={ABOUT_MAX_WIDTH}
        aria-valuenow={width}
        onKeyDown={(event) => {
          const nextWidth =
            event.key === "Home"
              ? ABOUT_MIN_WIDTH
              : event.key === "End"
                ? ABOUT_MAX_WIDTH
                : event.key === "PageUp"
                  ? clampAboutWidth(width + ABOUT_KEYBOARD_RESIZE_PAGE_STEP)
                  : event.key === "PageDown"
                    ? clampAboutWidth(width - ABOUT_KEYBOARD_RESIZE_PAGE_STEP)
                    : event.key === "ArrowLeft"
                      ? clampAboutWidth(width + ABOUT_KEYBOARD_RESIZE_STEP)
                      : event.key === "ArrowRight"
                        ? clampAboutWidth(width - ABOUT_KEYBOARD_RESIZE_STEP)
                        : null;
          if (nextWidth === null) return;
          event.preventDefault();
          props.onWidthChange(nextWidth);
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          dragRight.current = panelRef.current?.getBoundingClientRect().right ?? window.innerWidth;
          resize.begin(event.pointerId, width);
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (dragRight.current === null || !resize.isActive(event.pointerId)) return;
          resize.update(
            event.pointerId,
            clampAboutWidth(dragRight.current - event.clientX),
            event.buttons,
          );
        }}
        onPointerUp={(event) => resize.commit(event.pointerId)}
        onPointerCancel={(event) => resize.commit(event.pointerId)}
        onLostPointerCapture={(event) => resize.commit(event.pointerId)}
        onDoubleClick={() => props.onWidthChange(ABOUT_DEFAULT_WIDTH)}
        className="absolute -left-1 top-0 z-10 h-full w-2 cursor-col-resize bg-transparent transition-colors hover:bg-line/80 keyboard:focus-visible:bg-focus"
      />
      {props.children}
    </aside>
  );
}
