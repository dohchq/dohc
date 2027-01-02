import { ArrowLeft, X } from "lucide-react";
import type { ReactNode } from "react";
import { useInDialog } from "./Overlay";
import { useMouseBackButton } from "./useMouseBackButton";
import { IconButton } from "./ui/controls";

// The card for opening something shared with you. In a dialog it closes; on a
// page of its own it goes back.
export function OpenCard(props: {
  title: string;
  testId: string;
  onBack: () => void;
  // What leaving does while the card works, such as an open that goes on without it.
  leaveHint?: string | undefined;
  children?: ReactNode;
}) {
  const inDialog = useInDialog();
  useMouseBackButton(props.onBack);
  const leave = (
    <IconButton
      aria-label={inDialog ? "Close" : "Back"}
      title={props.leaveHint ?? (inDialog ? "Close" : "Back")}
      onClick={props.onBack}
      className="shrink-0"
    >
      {inDialog ? <X size={13} aria-hidden /> : <ArrowLeft size={13} aria-hidden />}
    </IconButton>
  );
  return (
    <div
      data-testid={props.testId}
      className="dohc-elevated flex w-105 max-w-[calc(100vw-2rem)] flex-col gap-3 rounded-xl border border-line bg-panel p-5"
    >
      <div className="flex items-start gap-2">
        {inDialog ? null : leave}
        <h2 className="m-0 min-w-0 flex-1 text-base font-semibold text-ink wrap-anywhere">
          {props.title}
        </h2>
        {inDialog ? leave : null}
      </div>
      {props.children}
    </div>
  );
}

// How far the first copy has come, while it runs.
export const CopiedFiles = (props: { count: number; testId?: string }) => (
  <p
    role="status"
    data-testid={props.testId}
    className="m-0 text-center text-[12px] tabular-nums text-muted"
  >
    {`${props.count} ${props.count === 1 ? "file" : "files"} copied`}
  </p>
);
