import { useEffect, useState, type ReactNode } from "react";
import { RetryRow } from "./controls";
import { PendingStateAt, type PendingStateProps } from "./PendingState";
import { REVEAL_MS, usePendingPhase, useShownAfter } from "./useShownAfter";

/** `query.retry` names the read's owner, as `useWorkspaceQuery`'s does: a failure stands until a read of that owner works, and a new key brings a new owner. */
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
  const lineIn = useShownAfter(showLine && !bare, REVEAL_MS);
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
      {showLine && (bare || lineIn) ? (
        <PendingStateAt
          {...(bare
            ? props.pending
            : { ...props.pending, layout: "list", className: "px-2 py-1 [animation-delay:0ms]!" })}
          phase={phase === "quiet" ? "shown" : phase}
        />
      ) : null}
      {bare ? null : props.isEmpty(value) ? props.empty : props.children(value)}
    </>
  );
}
