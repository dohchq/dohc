import { LoaderCircle } from "lucide-react";

const LAYOUT = {
  list: "",
  panel: "min-h-0 flex-1 p-3",
  document:
    "mx-auto w-full max-w-[calc(720px+2*var(--dohc-editor-gutter))] px-[var(--dohc-editor-gutter)]",
} as const;

export function PendingState(props: {
  label?: string;
  layout?: keyof typeof LAYOUT;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      role={props.label ? "status" : undefined}
      aria-hidden={props.label ? undefined : true}
      data-pending-state=""
      data-testid={props.testId}
      className={`dohc-reveal-if-slow ${LAYOUT[props.layout ?? "list"]} ${props.className ?? ""}`}
    >
      <span className="inline-flex items-center gap-2 text-[12px] leading-4 text-muted">
        <LoaderCircle
          size={13}
          strokeWidth={1.8}
          aria-hidden
          className="shrink-0 text-subtle motion-safe:animate-spin"
        />
        {props.label ? <span>{props.label}</span> : null}
      </span>
    </div>
  );
}
