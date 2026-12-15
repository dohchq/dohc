import {
  useLayoutEffect,
  useRef,
  type ContextType,
  type PointerEvent,
  type ReactNode,
} from "react";
import { CanvasQuestions } from "./workReferences";
import { clampEditorGroupPairLeftSize } from "./workbenchState";
import { useCommitOnRelease } from "./useCommitOnRelease";

const KEYBOARD_RESIZE_STEP = 0.05;
const GROUP_FOCUS_RING =
  "focus-visible:outline-none keyboard:focus-visible:after:pointer-events-none keyboard:focus-visible:after:absolute keyboard:focus-visible:after:inset-0 keyboard:focus-visible:after:z-20 keyboard:focus-visible:after:outline-1 keyboard:focus-visible:after:-outline-offset-1 keyboard:focus-visible:after:outline-accent forced-colors:keyboard:focus-visible:after:outline-[Highlight]";

interface EditorGroupLayoutItem {
  id: string;
  kind?: string;
  size: number;
  content: ReactNode;
}

interface EditorGroupResizePreview {
  leftGroupId: string;
  rightGroupId: string;
  leftSize: number;
  rightSize: number;
}

export function EditorGroupLayout(props: {
  questions?: ContextType<typeof CanvasQuestions>;
  groups: EditorGroupLayoutItem[];
  activeGroupId: string;
  expandedGroupId?: string | null;
  onFocusGroup: (groupId: string) => void;
  onResizeGroups: (leftGroupId: string, rightGroupId: string, leftSize: number) => void;
}) {
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const resize = useRef<{
    pointerId: number;
    startX: number;
    width: number;
    leftGroupId: string;
    rightGroupId: string;
    leftSize: number;
    pairSize: number;
    totalSize: number;
  } | null>(null);
  const resizeCommit = useCommitOnRelease<EditorGroupResizePreview>((value) =>
    props.onResizeGroups(value.leftGroupId, value.rightGroupId, value.leftSize),
  );
  const groups = props.groups.map((group) => {
    const preview = resizeCommit.previewValue;
    if (group.id === preview?.leftGroupId) return { ...group, size: preview.leftSize };
    if (group.id === preview?.rightGroupId) {
      return { ...group, size: preview.rightSize };
    }
    return group;
  });

  const resizeFromPointer = (event: PointerEvent<HTMLDivElement>) => {
    const state = resize.current;
    if (!state || !resizeCommit.isActive(event.pointerId)) return;
    const delta = ((event.clientX - state.startX) / state.width) * state.totalSize;
    const leftSize = clampEditorGroupPairLeftSize(state.pairSize, state.leftSize + delta);
    resizeCommit.update(
      event.pointerId,
      {
        leftGroupId: state.leftGroupId,
        rightGroupId: state.rightGroupId,
        leftSize,
        rightSize: state.pairSize - leftSize,
      },
      event.buttons,
    );
  };

  const canvas = groups.length > 1 && !props.expandedGroupId;
  const pairedRows = canvas && groups.length === 4;
  const activeIndex = groups.findIndex((group) => group.id === props.activeGroupId);
  useLayoutEffect(() => {
    if (!canvas) return;
    const layout = layoutRef.current;
    const scroller = layout?.parentElement;
    if (
      !layout ||
      !scroller ||
      (scroller.scrollWidth <= scroller.clientWidth && layout.scrollHeight <= layout.clientHeight)
    )
      return;
    layout
      .querySelector<HTMLElement>('[data-editor-group-id][data-active="true"]')
      ?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [canvas, activeIndex, groups.length]);
  const layout = (
    <div
      ref={layoutRef}
      data-testid="editor-group-layout"
      // A split marks which group takes opened files along that group's tab
      // strip (EditorTabs). One group needs no mark.
      data-split={canvas || undefined}
      data-triptych={
        canvas && groups.length === 3 && groups.at(-1)?.kind === "chat" ? "true" : undefined
      }
      className={`flex min-h-0 min-w-0 flex-1 ${canvas ? "canvas-surface" : ""} ${pairedRows ? "flex-wrap gap-y-6 overflow-y-auto" : ""}`}
    >
      {groups.map((group, index) => {
        const next = groups[index + 1];
        const pair = pairedRows ? group.size + groups[index ^ 1].size : 1;
        return (
          <div key={group.id} className="contents">
            <section
              data-testid={`editor-group-${group.id}`}
              data-editor-group-id={group.id}
              data-widget={canvas ? group.kind : undefined}
              data-focus-surface="editor"
              tabIndex={-1}
              data-active={group.id === props.activeGroupId || undefined}
              role="region"
              aria-label={`Editor group ${index + 1}`}
              // Says which group takes opened files to a screen reader, as
              // the strip's accent line does on screen.
              aria-current={
                groups.length > 1 && group.id === props.activeGroupId ? "true" : undefined
              }
              style={{
                flexGrow: canvas ? group.size / pair : 1,
                flexBasis: pairedRows
                  ? `clamp(300px, calc((100% - 40px) * ${group.size / pair}), 100% - 340px)`
                  : 0,
                height: pairedRows ? "calc(50% - 12px)" : undefined,
                minWidth: canvas ? 300 : undefined,
                display:
                  props.expandedGroupId && props.expandedGroupId !== group.id ? "none" : undefined,
              }}
              onPointerDownCapture={() => props.onFocusGroup(group.id)}
              onFocusCapture={() => props.onFocusGroup(group.id)}
              onContextMenuCapture={() => props.onFocusGroup(group.id)}
              className={`relative flex min-h-0 min-w-0 flex-col bg-bg ${canvas ? "overflow-hidden rounded-xl shadow-sm ring-1 ring-line data-[active=true]:ring-accent/50" : ""} ${GROUP_FOCUS_RING}`}
            >
              {group.content}
            </section>
            {next && canvas && (!pairedRows || index % 2 === 0) ? (
              <div
                data-testid={`editor-group-resize-${group.id}-${next.id}`}
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label="Resize editor groups"
                aria-valuemin={5}
                aria-valuemax={95}
                aria-valuenow={Math.round((group.size / (group.size + next.size)) * 100)}
                onKeyDown={(event) => {
                  const direction =
                    event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
                  if (direction === 0) return;
                  event.preventDefault();
                  const combined = group.size + next.size;
                  const delta = combined * KEYBOARD_RESIZE_STEP * direction;
                  props.onResizeGroups(group.id, next.id, group.size + delta);
                }}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  const width = layoutRef.current?.getBoundingClientRect().width ?? 0;
                  if (width <= 0) return;
                  event.preventDefault();
                  event.currentTarget.setPointerCapture(event.pointerId);
                  const pairSize = group.size + next.size;
                  resizeCommit.begin(event.pointerId, {
                    leftGroupId: group.id,
                    rightGroupId: next.id,
                    leftSize: group.size,
                    rightSize: next.size,
                  });
                  resize.current = {
                    pointerId: event.pointerId,
                    startX: event.clientX,
                    width,
                    leftGroupId: group.id,
                    rightGroupId: next.id,
                    leftSize: group.size,
                    pairSize,
                    totalSize: pairedRows
                      ? pairSize
                      : groups.reduce((sum, candidate) => sum + candidate.size, 0),
                  };
                }}
                onPointerMove={resizeFromPointer}
                onPointerUp={(event) => resizeCommit.commit(event.pointerId)}
                onPointerCancel={(event) => resizeCommit.commit(event.pointerId)}
                onLostPointerCapture={(event) => resizeCommit.commit(event.pointerId)}
                onDoubleClick={() =>
                  props.onResizeGroups(group.id, next.id, (group.size + next.size) / 2)
                }
                className="group/resize relative z-10 flex w-10 shrink-0 cursor-col-resize items-center justify-center outline-none keyboard:focus-visible:bg-accent/20"
              >
                <span
                  aria-hidden
                  className="h-9 w-[3px] rounded-full bg-muted/30 group-hover/resize:bg-ink/60"
                />
              </div>
            ) : null}
          </div>
        );
      })}
      {props.questions && (
        <div className="canvas-tie" aria-hidden>
          <svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
            <path d="M0 100 C48 100 57 0 100 0" vectorEffect="non-scaling-stroke" />
          </svg>
        </div>
      )}
    </div>
  );
  return <CanvasQuestions value={props.questions ?? null}>{layout}</CanvasQuestions>;
}
