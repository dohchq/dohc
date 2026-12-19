import { useCallback, useSyncExternalStore } from "react";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import type { CheckState } from "./AgentPage";

/**
 * The agent checks of one visit to a workspace. They outlive the Settings
 * panel, so a check that started there, such as the one after setting up an
 * agent from the Room, still shows as running, and still holds Send test,
 * when Settings opens again.
 */
export type AgentChecks = {
  checking: string | null;
  results: Readonly<Record<string, CheckState>>;
};

const NONE: AgentChecks = { checking: null, results: {} };
const bySession = new WeakMap<WorkspaceSession, AgentChecks>();
const listeners = new Set<() => void>();

export function updateAgentChecks(
  session: WorkspaceSession,
  change: (current: AgentChecks) => AgentChecks,
): void {
  bySession.set(session, change(bySession.get(session) ?? NONE));
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function useAgentChecks(session: WorkspaceSession): AgentChecks {
  const read = useCallback(() => bySession.get(session) ?? NONE, [session]);
  return useSyncExternalStore(subscribe, read);
}
