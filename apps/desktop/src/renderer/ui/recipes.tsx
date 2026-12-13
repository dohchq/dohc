import type { ReactNode } from "react";

export function PanelHeader(props: {
  title: ReactNode;
  leading?: ReactNode;
  afterTitle?: ReactNode;
  actions?: ReactNode;
}) {
  const band = (
    <header className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-2 border-b border-line px-3">
      {props.leading}
      <div className="flex min-w-0 flex-1 items-center gap-2 @max-[28rem]/channel:basis-28 @max-[28rem]/heading:contents">
        <h2 className="m-0 min-w-0 truncate text-sm font-semibold text-ink @max-[28rem]/heading:flex-[1_1_7rem] @max-[28rem]/heading:py-2">
          {props.title}
        </h2>
        {props.afterTitle && (
          <div className="contents @max-[28rem]/heading:order-last @max-[28rem]/heading:flex @max-[28rem]/heading:min-w-0 @max-[28rem]/heading:basis-full @max-[28rem]/heading:items-center @max-[28rem]/heading:gap-2 @max-[28rem]/heading:pb-2">
            {props.afterTitle}
          </div>
        )}
      </div>
      {props.actions ? (
        <div className="flex shrink-0 items-center gap-1">{props.actions}</div>
      ) : null}
    </header>
  );
  return props.afterTitle ? <div className="@container/heading shrink-0">{band}</div> : band;
}
