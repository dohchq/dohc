import { useRef, type ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { FieldDefinition } from "@dohc/workspace-contracts";
import { Tooltip, useTooltip } from "../tooltip";
import { FieldTypeIcon } from "../values";
import type { TableFieldMark } from "./TableView";
import { clampWidth, type useTableLayout } from "./useTableLayout";

export interface TableColumnMenu {
  label: string;
  field: FieldDefinition;
  index: number;
  count: number;
  sorted: "asc" | "desc" | null;
  sort?: (direction: "asc" | "desc" | null) => void;
  move: (position: number) => void;
  fit: () => void;
  resetWidth?: () => void;
  resetLayout?: () => void;
  temporary: boolean;
}

function ResizeHandle(props: {
  name: string;
  width: number;
  onPreview: (width: number | null) => void;
  onResize: (width: number) => void;
  onReset: () => void;
}) {
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    /** Rendered pixels per layout pixel, as under a zoomed canvas, so the column follows the pointer. */
    scale: number;
    preview?: number;
  } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${props.name}`}
      className="absolute -right-[3px] top-0 z-10 h-full w-1.5 cursor-col-resize bg-transparent transition-colors hover:bg-accent/40"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => {
        event.stopPropagation();
        props.onReset();
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const header = event.currentTarget.parentElement;
        const rendered = header?.getBoundingClientRect().width ?? 0;
        const layoutWidth = header?.offsetWidth ?? 0;
        drag.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startWidth: props.width,
          scale: rendered > 0 && layoutWidth > 0 ? rendered / layoutWidth : 1,
        };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!drag.current || drag.current.pointerId !== event.pointerId) return;
        const delta = (event.clientX - drag.current.startX) / drag.current.scale;
        drag.current.preview = clampWidth(drag.current.startWidth + delta);
        props.onPreview(drag.current.preview);
      }}
      onPointerUp={(event) => {
        if (drag.current?.pointerId !== event.pointerId) return;
        if (drag.current.preview !== undefined) props.onResize(drag.current.preview);
        drag.current = null;
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointerId !== event.pointerId) return;
        props.onPreview(null);
        drag.current = null;
      }}
    />
  );
}
export function FieldHeader(props: {
  highlighted: boolean;
  name: string;
  field: FieldDefinition;
  width: number;
  index: number;
  stickyLeft: number | null;
  sorted: TableColumnMenu["sorted"];
  mark: TableFieldMark | undefined;
  sort: TableColumnMenu["sort"];
  layout: ReturnType<typeof useTableLayout>;
  fit: () => void;
  menu?: (actions: TableColumnMenu) => ReactNode;
}) {
  const { field, index, layout, mark, sorted, stickyLeft, sort, menu } = props;
  const tooltip = useTooltip();
  const trigger = useRef<HTMLDivElement>(null);
  const end = field.type === "number";
  const label = (
    <>
      <FieldTypeIcon type={field.type} className="shrink-0 text-subtle" />
      <span className="truncate">{props.name}</span>
      {mark ? (
        <span
          {...(sort
            ? { "aria-hidden": true }
            : { role: "img", tabIndex: 0, "aria-label": mark.label, ...tooltip.focusProps })}
          data-testid="table-field-mark"
          className="inline-flex shrink-0 rounded"
        >
          {mark.icon}
        </span>
      ) : null}
      {sorted ? (
        <span
          aria-hidden="true"
          className={`inline-flex shrink-0 text-accent ${end ? "order-first" : ""}`}
        >
          {sorted === "asc" ? (
            <ArrowUp size={13} strokeWidth={2} />
          ) : (
            <ArrowDown size={13} strokeWidth={2} />
          )}
        </span>
      ) : null}
    </>
  );
  const content = {
    className: `flex min-w-0 h-full w-full items-center gap-2 px-2 text-left text-[12px] text-muted ${end ? "justify-end" : ""}`,
    ...(menu ? layout.reorder(field.name, index) : {}),
  };
  const resetWidth = () => layout.resize(field.name);
  return (
    <div
      role="columnheader"
      aria-label={props.name}
      data-highlighted={props.highlighted || undefined}
      aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
      className={`${stickyLeft !== null ? "sticky z-30 bg-bg" : "relative"} flex items-center shrink-0 border-b border-r border-line last:border-r-0`}
      style={{ width: props.width, left: stickyLeft ?? undefined }}
      {...(mark ? tooltip.hoverProps : {})}
      onContextMenu={
        menu
          ? (event) => {
              if ((event.target as Element).closest('[role="menu"]')) return;
              event.preventDefault();
              event.stopPropagation();
              trigger.current?.querySelector("button")?.click();
            }
          : undefined
      }
    >
      {sort ? (
        <button
          type="button"
          {...content}
          onClick={() => sort(sorted === "asc" ? "desc" : sorted === "desc" ? null : "asc")}
          {...(mark ? tooltip.focusProps : {})}
        >
          {label}
        </button>
      ) : (
        <span {...content}>{label}</span>
      )}
      {menu ? (
        <div ref={trigger} className="dohc-field-menu" data-start={end || undefined}>
          {menu({
            index,
            count: layout.fields.length,
            field,
            label: props.name,
            sorted,
            sort,
            move: (position) => layout.move(field.name, position),
            fit: props.fit,
            resetWidth: Object.hasOwn(layout.widths, field.name) ? resetWidth : undefined,
            resetLayout: layout.changed ? layout.reset : undefined,
            temporary: layout.temporary,
          })}
        </div>
      ) : null}
      {mark ? <Tooltip {...tooltip.tooltipProps}>{mark.label}</Tooltip> : null}
      <ResizeHandle
        name={props.name}
        width={props.width}
        onPreview={(width) => layout.setDrag(width === null ? null : { field: field.name, width })}
        onResize={(width) => layout.resize(field.name, width)}
        onReset={resetWidth}
      />
    </div>
  );
}
