import { useMemo, useRef, useSyncExternalStore } from "react";
import type { ActiveAgentRunSummary, AgentRunStateEvent } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";

export type AgentRunState =
  | { active: false; run: null }
  | { active: true; run: ActiveAgentRunSummary | null };

const IDLE: AgentRunState = { active: false, run: null };

function sameRun(a: ActiveAgentRunSummary | null, b: ActiveAgentRunSummary | null): boolean {
  return (
    a?.agentId === b?.agentId && a?.agentRunId === b?.agentRunId && a?.threadId === b?.threadId
  );
}

// Whether this computer's agent is running in one workspace. Main pushes each
// change of the workspace's run slot. The store reads once when it is first
// shown and then only listens, so an idle workspace costs no reads and no
// timers. An answer for another workspace, or older than the one shown, is
// dropped.
export function createAgentRunStateStore(
  workspaceId: string,
  onReadError: (error: unknown, retry: () => void) => void,
) {
  let revision = -1;
  let current: AgentRunState = IDLE;
  const listeners = new Set<() => void>();
  let stopListening: (() => void) | null = null;

  function receive(event: AgentRunStateEvent): void {
    if (event.workspaceId !== workspaceId || event.revision <= revision) return;
    revision = event.revision;
    const nextRun = event.active ? (event.run ?? null) : null;
    if (event.active === current.active && sameRun(nextRun, current.run)) return;
    current = event.active ? { active: true, run: nextRun } : IDLE;
    for (const listener of [...listeners]) listener();
  }

  // A Try again after the store stopped showing does nothing.
  function read(): void {
    if (!stopListening) return;
    void bridge()
      .readAgentRunState({ workspaceId })
      .then(receive, (error: unknown) => {
        if (stopListening) onReadError(error, read);
      });
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      if (!stopListening) {
        stopListening = bridge().onAgentRunState(receive);
        read();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stopListening?.();
        stopListening = null;
      };
    },
    snapshot: () => current,
  };
}

const listenToNothing = () => () => undefined;
const idle = () => IDLE;

export function useAgentRunState(
  workspaceId: string,
  workspaceIsReady: boolean,
  onReadError: (error: unknown, retry: () => void) => void,
): AgentRunState {
  const report = useRef(onReadError);
  report.current = onReadError;
  const store = useMemo(
    () =>
      workspaceIsReady
        ? createAgentRunStateStore(workspaceId, (error, retry) => report.current(error, retry))
        : null,
    [workspaceId, workspaceIsReady],
  );
  return useSyncExternalStore(store?.subscribe ?? listenToNothing, store?.snapshot ?? idle);
}
