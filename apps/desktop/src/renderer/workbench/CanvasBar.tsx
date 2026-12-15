import { ArrowLeft, ArrowRight, GripVertical, LayoutGrid, Minimize2, Undo2 } from "lucide-react";
import type { ReactNode } from "react";
import { fileName } from "./EditorTabs";
import type { EditorGroup } from "./workbenchState";

const control =
  "inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium hover:bg-hover disabled:opacity-30";

export function CanvasBar(props: {
  groups: readonly EditorGroup[];
  labels: ReadonlyMap<string, string>;
  active: string;
  expanded: boolean;
  onReturn: () => void;
  onFocus: (id: string) => void;
  onMove: (id: string, index: number) => void;
  onRestore?: () => void;
  children?: ReactNode;
}) {
  const current = props.groups.findIndex((g) => g.id === props.active);
  return (
    <div role="group" aria-label="Canvas" className="flex h-11 shrink-0 items-center gap-2 px-3">
      {props.expanded ? (
        <button
          type="button"
          className={control}
          onMouseDown={(event) => event.preventDefault()}
          onClick={props.onReturn}
        >
          <Minimize2 size={14} aria-hidden /> Back to canvas
        </button>
      ) : (
        <>
          <span className="flex items-center gap-1.5 text-xs font-semibold text-ink">
            <LayoutGrid size={15} aria-hidden /> Canvas
          </span>
          <div className="flex min-w-0 gap-1 overflow-x-auto px-1">
            {props.groups.map((group, index) => {
              const title = group.activeTab
                ? fileName(group.activeTab, props.labels.get(group.activeTab))
                : "Home";
              return (
                <button
                  key={group.id}
                  type="button"
                  aria-label={`Focus ${title}`}
                  title={`Focus ${title} · Drag to move`}
                  aria-pressed={group.id === props.active}
                  className={`${control} max-w-40 cursor-grab text-muted aria-pressed:bg-bg aria-pressed:text-ink aria-pressed:shadow-sm`}
                  onClick={() => props.onFocus(group.id)}
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("application/x-dohc-widget", group.id);
                  }}
                  onDragOver={(event) => {
                    if (event.dataTransfer.types.includes("application/x-dohc-widget"))
                      event.preventDefault();
                  }}
                  onDrop={(event) => {
                    const id = event.dataTransfer.getData("application/x-dohc-widget");
                    if (!id) return;
                    event.preventDefault();
                    event.stopPropagation();
                    props.onMove(id, index);
                  }}
                >
                  <GripVertical className="shrink-0" size={13} aria-hidden />
                  <span className="truncate">{title}</span>
                </button>
              );
            })}
          </div>
          {props.groups.length > 1 && (
            <div className="flex items-center">
              {([-1, 1] as const).map((step) => {
                const title = step === -1 ? "Move widget left" : "Move widget right";
                const Icon = step === -1 ? ArrowLeft : ArrowRight;
                return (
                  <button
                    key={step}
                    type="button"
                    title={title}
                    aria-label={title}
                    disabled={!props.groups[current + step]}
                    className={control}
                    onClick={() => props.onMove(props.active, current + step)}
                  >
                    <Icon size={14} aria-hidden />
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
      <div className="flex-1" />
      {props.onRestore && !props.expanded && (
        <button type="button" className={control} onClick={props.onRestore}>
          <Undo2 size={14} aria-hidden /> Restore widget
        </button>
      )}
      {props.children}
    </div>
  );
}
