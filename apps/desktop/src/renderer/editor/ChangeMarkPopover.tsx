import { FileDiff, X } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { relativeTime } from "@dohc/interface-words/notices";
import { IconButton, SecondaryButton } from "../ui/controls";
import { useDismiss } from "../ui/useDismiss";
import { MomentAuthor, OriginMark } from "../workbench/EngineHistory";
import { UnifiedDiffLines } from "../workbench/unifiedDiff";
import {
  buildUnifiedDiffLines,
  computeTextDiff,
  type UnifiedDiffLine,
} from "@dohc/workspace-contracts/text-diff";
import type { BlockChangeMark } from "./changeMarksModel";
import {
  onScrollOutside,
  resolveFloatingMenuPosition,
  type FloatingMenuPosition,
} from "./floatingMenuPosition";

const PREVIEW_MAX_LINES = 8;
const POPOVER_WIDTH = 360;
const POPOVER_MAX_HEIGHT = 280;

export interface ChangeMarkPopoverState {
  mark: BlockChangeMark;
  trigger: HTMLElement;
  mode: "hover" | "click";
}

function buildBlockPreview(mark: BlockChangeMark): {
  lines: UnifiedDiffLine[];
  moreCount: number;
  formattingOnly: boolean;
} {
  if (mark.kind === "added") {
    const rawLines = mark.afterText.split("\n");
    const visible = rawLines.slice(0, PREVIEW_MAX_LINES);
    return {
      lines: visible.map((text, index) => ({
        kind: "added",
        text,
        oldLineNumber: null,
        newLineNumber: index + 1,
      })),
      moreCount: Math.max(0, rawLines.length - visible.length),
      formattingOnly: false,
    };
  }
  if (mark.beforeText === mark.afterText) {
    return { lines: [], moreCount: 0, formattingOnly: true };
  }
  const diff = computeTextDiff(mark.beforeText, mark.afterText, PREVIEW_MAX_LINES * 2);
  const built = buildUnifiedDiffLines(diff).filter((line) => line.kind !== "note");
  const visible = built.slice(0, PREVIEW_MAX_LINES);
  return {
    lines: visible,
    moreCount: Math.max(0, built.length - visible.length + diff.hiddenLines),
    formattingOnly: false,
  };
}

export function ChangeMarkPopover(props: {
  state: ChangeMarkPopoverState | null;
  onClose: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onOpenMomentDiff?: (momentId: string, path: string) => void;
  onDismissMarks?: () => void;
}) {
  const { state, onClose, onOpenMomentDiff, onDismissMarks } = props;
  const cardRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  triggerRef.current = state?.trigger ?? null;
  const [position, setPosition] = useState<FloatingMenuPosition | null>(null);

  useDismiss({
    open: state !== null,
    container: cardRef,
    trigger: triggerRef,
    onClose,
  });

  useLayoutEffect(() => {
    if (!state) {
      setPosition(null);
      return;
    }
    const update = () => {
      if (!state.trigger.isConnected) {
        onClose();
        return;
      }
      const rect = state.trigger.getBoundingClientRect();
      setPosition(
        resolveFloatingMenuPosition({
          cursorRect: { left: rect.right + 6, top: rect.top, bottom: rect.bottom },
          menuWidth: POPOVER_WIDTH,
          menuMaxHeight: POPOVER_MAX_HEIGHT,
          prefer: "below",
        }),
      );
    };
    update();
    const card = cardRef.current;
    return card ? onScrollOutside(card, onClose) : undefined;
  }, [state, onClose]);

  const preview = useMemo(() => (state ? buildBlockPreview(state.mark) : null), [state]);

  if (!state || !preview) return null;
  const { mark } = state;
  const kindLabel = mark.kind === "added" ? "Added" : "Edited";

  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-label={`${kindLabel} by ${mark.authorName}`}
      data-testid="editor-change-mark-popover"
      className="dohc-popover dohc-pop-in fixed z-30 flex flex-col overflow-hidden rounded-lg border border-line bg-panel text-ink"
      style={
        position
          ? {
              left: position.x,
              ...(position.bottom !== undefined
                ? { bottom: position.bottom }
                : { top: position.y }),
              width: position.maxWidth,
              maxHeight: position.maxHeight,
            }
          : { visibility: "hidden" }
      }
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
    >
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <MomentAuthor moment={mark.moment} fallback={<OriginMark moment={mark.moment} />} />
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5 text-[12px]">
          <span className="truncate font-medium text-ink">{mark.authorName}</span>
          <span className="shrink-0 text-subtle">·</span>
          <span className="shrink-0 tabular-nums text-muted">
            {relativeTime(mark.moment.recordedAtMs)}
          </span>
        </div>
        <span
          className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${
            mark.kind === "added" ? "bg-success/12 text-success" : "bg-panel-2 text-muted"
          }`}
        >
          {kindLabel}
        </span>
        <IconButton
          aria-label="Close change details"
          title="Close"
          className="size-6"
          onClick={onClose}
        >
          <X size={13} aria-hidden />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto bg-bg py-1.5 text-[12px]">
        {preview.formattingOnly ? (
          <p className="m-0 px-3 py-1 text-[12px] text-muted">
            Formatting or link updated in this block.
          </p>
        ) : (
          <UnifiedDiffLines lines={preview.lines} />
        )}
        {preview.moreCount > 0 ? (
          <p className="m-0 px-3 pt-1 text-[11px] text-subtle">
            +{preview.moreCount} more {preview.moreCount === 1 ? "line" : "lines"}
          </p>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-line bg-panel px-3 py-2">
        {onDismissMarks ? (
          <button
            type="button"
            data-testid="editor-change-mark-dismiss"
            onClick={() => {
              onDismissMarks();
              onClose();
            }}
            className="cursor-pointer rounded px-1.5 py-1 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            Dismiss marks
          </button>
        ) : (
          <span />
        )}
        {onOpenMomentDiff ? (
          <SecondaryButton
            size="compact"
            data-testid="editor-change-mark-open-diff"
            className="inline-flex items-center gap-1.5"
            onClick={() => {
              onClose();
              onOpenMomentDiff(mark.moment.id, mark.moment.path);
            }}
          >
            <FileDiff size={13} aria-hidden />
            View full diff
          </SecondaryButton>
        ) : null}
      </div>
    </div>
  );
}
