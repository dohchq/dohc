import { ArrowUpRight, History, List, RefreshCw } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { RecordProperties } from "@dohc/collection-views/record";
import { WidgetList } from "./WidgetSettings";
import "./record.css";

export type CanvasRecordTarget = {
  id: string | number;
  openList(): void;
  onTitle?(title: string): void;
};

/** One record, with the same field editors and unsaved values as its source list. */
export function CanvasRecord({
  target,
  anchor,
  name,
  list,
  titleField,
  properties,
  status,
  refresh,
  history,
  undo,
  children,
}: {
  target: CanvasRecordTarget;
  anchor?: Ref<HTMLElement>;
  name?: string;
  list: string;
  titleField?: string;
  properties?: ComponentProps<typeof RecordProperties>;
  status?: string;
  refresh(): void;
  history?(): void;
  undo?: ComponentProps<typeof WidgetList>["undo"];
  children?: ReactNode;
}) {
  const title = name ?? "Record";
  const { onTitle } = target;
  useEffect(() => onTitle?.(title), [onTitle, title]);
  // The grip still names the record for navigation. Above the editable title,
  // show the list it belongs to instead of printing the same title twice.
  const body = useRef<HTMLDivElement>(null);
  const [grip, setGrip] = useState<Element | null>(null);
  useLayoutEffect(() => {
    setGrip(body.current?.closest(".cv-card")?.querySelector(".cv-grip") ?? null);
  }, []);
  const order = properties?.schema.fields.map((field) => field.name);
  return (
    <section ref={anchor} className="cv-record" data-testid="canvas-record" aria-label={title}>
      <WidgetList
        entries={[
          {
            id: "refresh",
            label: "Refresh",
            icon: <RefreshCw size={14} aria-hidden />,
            onSelect: refresh,
          },
        ]}
        undo={undo}
      />
      {grip &&
        createPortal(
          <span aria-hidden className="cv-record-list truncate">
            {list}
          </span>,
          grip,
        )}
      <div className="cv-record-body" ref={body}>
        {children}
        {properties && (
          <div className="cv-record-fields" data-has-title={titleField !== undefined || undefined}>
            {titleField === undefined && <h2>{title}</h2>}
            <RecordProperties
              {...properties}
              visibleFields={
                titleField && order
                  ? [titleField, ...order.filter((id) => id !== titleField)]
                  : order
              }
            />
          </div>
        )}
      </div>
      <footer>
        <button type="button" onClick={target.openList} aria-label="Open source list" title={list}>
          <List size={14} aria-hidden />
          <span className="truncate">{grip ? "Open list" : list}</span>
          <ArrowUpRight size={13} aria-hidden />
        </button>
        {status && <span role="status">{status}</span>}
        {history && (
          <button type="button" aria-label="List history" title="List history" onClick={history}>
            <History size={15} aria-hidden />
            History
          </button>
        )}
      </footer>
    </section>
  );
}
