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

/** One entry in an activity list or timeline, inside a `ul`: a mark, who did
 * what, and when. Entries read as one list, with no box around each. */
export function ActivityRow(props: {
  mark?: ReactNode;
  children: ReactNode;
  detail?: ReactNode;
  when: string;
  dateTime?: string;
  whenTitle?: string;
}) {
  return (
    <li className="flex items-start gap-2 py-2 text-[13px] leading-5">
      <span aria-hidden className="flex h-5 w-4 shrink-0 items-center justify-center text-subtle">
        {props.mark}
      </span>
      <div className="min-w-0 flex-1">
        <p className="m-0 text-ink wrap-anywhere">{props.children}</p>
        {props.detail ? (
          <p className="m-0 text-[12px] leading-4 text-muted wrap-anywhere">{props.detail}</p>
        ) : null}
      </div>
      <time
        dateTime={props.dateTime}
        title={props.whenTitle}
        className="shrink-0 text-[12px] text-subtle tabular-nums"
      >
        {props.when}
      </time>
    </li>
  );
}

const STATUS_TONE = {
  success: { dot: "bg-success", fill: "bg-success/8 text-success" },
  warning: { dot: "bg-warning", fill: "bg-warning/8 text-warning" },
  danger: { dot: "bg-danger", fill: "bg-danger/8 text-danger" },
  agent: { dot: "bg-agent", fill: "bg-agent/8 text-agent" },
} as const;

export type StatusTone = keyof typeof STATUS_TONE | "normal";

/** A state in a list or table. Normal is plain words. Any other tone takes a
 * dot beside muted words, or a tinted fill behind words in its color, never
 * both. A fill sits on paper only. Use one form for a whole list. */
export function StatusMark(props: {
  tone: StatusTone;
  form?: "dot" | "fill";
  children: ReactNode;
}) {
  if (props.tone === "normal")
    return <span className="text-[12px] text-muted">{props.children}</span>;
  const tone = STATUS_TONE[props.tone];
  if (props.form === "fill")
    return (
      <span className={`inline-flex rounded px-1 text-[12px] leading-5 ${tone.fill}`}>
        {props.children}
      </span>
    );
  return (
    <span className="inline-flex items-center gap-2 text-[12px] text-muted">
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${tone.dot}`} />
      {props.children}
    </span>
  );
}

const GROUPED = new Intl.NumberFormat(undefined, { maximumFractionDigits: 20 });

/** A number in a column: grouped, in tabular figures, at the right edge, so
 * digits line up down the column. An empty value shows nothing. */
export function NumberCell(props: { value: number | null; format?: Intl.NumberFormat }) {
  return (
    <span className="block min-w-0 truncate text-right tabular-nums">
      {props.value === null ? "" : (props.format ?? GROUPED).format(props.value)}
    </span>
  );
}
