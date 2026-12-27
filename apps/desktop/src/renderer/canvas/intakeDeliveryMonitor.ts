import { useEffect, useLayoutEffect } from "react";
import type { WorkspaceSummary } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

export function useSessionRefresh(retry?: () => Promise<void>) {
  useEffect(() => {
    if (!retry) return;
    return bridge().onCloudSessionChanged(({ phase }) => {
      if (phase === "ready") void retry();
    });
  }, [retry]);
}

// One receiver for the home. On unsynced homes it polls while form links exist; on synced homes
// it checks once and polls only if pre-sync local form links still remain to deliver or drain.
export function useIntakeDelivery({
  workspaceId,
  sync,
}: Pick<WorkspaceSummary, "workspaceId" | "sync">) {
  const enabled = sync !== "paused";
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: `form-delivery:${sync ?? "local"}`,
    manual: !enabled,
    load: () => bridge().publishIntake({ workspaceId, action: "receive" }),
  });
  const { value, error, pending, retry } = query;
  useEffect(() => {
    if (!enabled || pending) return;
    if (!error && !value?.items.length) return;
    const timer = setTimeout(
      retry,
      error || value?.items.some((item) => item.problem) ? 30_000 : 3_000,
    );
    return () => clearTimeout(timer);
  }, [enabled, value, error, pending, retry]);
  const refreshOnSession =
    enabled && (sync !== "on" || Boolean(error) || Boolean(value?.items.length));
  useSessionRefresh(refreshOnSession ? retry : undefined);
  return enabled ? query : null;
}

// Polls in a leaf so a 3-second tick re-renders only this, not the canvas desk.
export function IntakeDeliveryMonitor({
  workspace,
  retryRef,
  onProblem,
}: {
  workspace: Pick<WorkspaceSummary, "workspaceId" | "sync">;
  retryRef: { current: (() => Promise<void>) | null };
  onProblem: (problem: boolean) => void;
}) {
  const query = useIntakeDelivery(workspace);
  const problem = Boolean(query?.value?.items.some((item) => item.problem));
  const retry = query?.retry ?? null;
  useLayoutEffect(() => {
    retryRef.current = retry;
    return () => {
      retryRef.current = null;
    };
  }, [retryRef, retry]);
  useEffect(() => onProblem(problem), [onProblem, problem]);
  return null;
}
