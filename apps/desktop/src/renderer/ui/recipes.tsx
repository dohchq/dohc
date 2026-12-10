import type { ReactNode } from "react";

/** A panel's header band: an optional Back button or glyph, its name, then the
 * panel's own actions at the right edge. Its 36px band lines up with the tab
 * strip's. */
export function PanelHeader(props: {
  title: ReactNode;
  leading?: ReactNode;
  afterTitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3">
      {props.leading}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <h2 className="m-0 min-w-0 truncate text-sm font-semibold text-ink">{props.title}</h2>
        {props.afterTitle}
      </div>
      {props.actions ? (
        <div className="flex shrink-0 items-center gap-1">{props.actions}</div>
      ) : null}
    </header>
  );
}
