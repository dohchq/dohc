import { Clock, LoaderCircle } from "lucide-react";
import { usePendingPhase } from "./useShownAfter";

const LAYOUT = {
  list: "",
  panel: "min-h-0 flex-1 p-3",
  document:
    "mx-auto w-full max-w-[calc(var(--dohc-editor-measure)+2*var(--dohc-editor-gutter))] px-[var(--dohc-editor-gutter)]",
} as const;

export type PendingStateProps = {
  label?: string;
  layout?: keyof typeof LAYOUT;
  className?: string;
  testId?: string;
} & ({ slow?: never; stalled?: never } | { slow?: string; stalled: string });

export function LoadingBar({ label, testId }: { label: string; testId?: string }) {
  return (
    <div
      data-testid={testId}
      role="progressbar"
      aria-label={label}
      className="dohc-reveal-if-slow pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden"
    >
      <div className="dohc-progress-slide h-full bg-accent" />
    </div>
  );
}

export function PendingState(props: PendingStateProps) {
  const phase = usePendingPhase(props.stalled !== undefined);
  return <PendingStateAt {...props} phase={phase === "quiet" ? "shown" : phase} />;
}

export function PendingStateAt(props: PendingStateProps & { phase: "shown" | "slow" | "stalled" }) {
  const stalled = props.phase === "stalled" ? props.stalled : undefined;
  const line = stalled ?? (props.phase === "slow" ? props.slow : undefined);
  const Glyph = stalled === undefined ? LoaderCircle : Clock;
  const speaks = Boolean(props.label || props.stalled);
  return (
    <div
      role={speaks ? "status" : undefined}
      aria-hidden={speaks ? undefined : true}
      data-pending-state=""
      data-testid={props.testId}
      className={`dohc-reveal-if-slow ${LAYOUT[props.layout ?? "list"]} ${props.className ?? ""}`}
    >
      <span
        className={`${props.stalled === undefined ? "inline-flex items-center gap-2" : "inline-grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1"} text-[12px] leading-4 text-muted`}
      >
        <Glyph
          size={13}
          strokeWidth={1.8}
          aria-hidden
          className={`shrink-0 text-subtle ${stalled === undefined ? "animate-spin" : ""}`}
        />
        {props.label ? <span>{props.label}</span> : null}
        {line ? <span className="col-start-2 row-start-2">{line}</span> : null}
      </span>
    </div>
  );
}
