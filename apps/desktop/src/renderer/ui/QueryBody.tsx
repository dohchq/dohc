import { useEffect, useState, type ReactNode } from "react";
import { RetryRow } from "./controls";
import { PendingStateAt, type PendingStateProps } from "./PendingState";
import { usePendingPhase } from "./useShownAfter";

/** A read's body: its pending line, a failure row with Try again, then `empty` or `children`. `empty` shows only when the newest read worked. A failure stands until a read of the same owner works; `query.retry` names the owner, so a new key in `useWorkspaceQuery` brings a new one. */
export function QueryBody<T>(props: {
  query: { value: T | undefined; pending: boolean; error: unknown; retry: () => unknown };
  isEmpty: (value: T) => boolean;
  empty: ReactNode;
  retryTestId: string;
  retryWords?: ReactNode;
  pending: PendingStateProps & { stalled: string };
  children: (value: T) => ReactNode;
}) {
  const { error, pending, retry, value } = props.query;
  const [failedOn, setFailedOn] = useState<{ retry: () => unknown } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (error !== null) setFailedOn((current) => (current?.retry === retry ? current : { retry }));
    else if (!pending) setFailedOn(null);
  }, [error, pending, retry]);
  const failed = error !== null || (failedOn?.retry === retry && pending);
  const bare = value === undefined || (failed && props.isEmpty(value));
  const showLine = pending && (bare || failed);
  const phase = usePendingPhase(showLine, attempt);
  return (
    <>
      {failed ? (
        <RetryRow
          testId={props.retryTestId}
          onRetry={() => {
            setAttempt((count) => count + 1);
            void retry();
          }}
        >
          {props.retryWords}
        </RetryRow>
      ) : null}
      {showLine && (bare || phase !== "quiet") ? (
        <PendingStateAt
          {...(bare ? props.pending : { ...props.pending, layout: "list", className: "px-2 py-1" })}
          phase={phase === "quiet" ? "shown" : phase}
        />
      ) : null}
      {bare ? null : props.isEmpty(value) ? props.empty : props.children(value)}
    </>
  );
}
