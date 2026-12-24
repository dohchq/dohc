import type { AgentRunReport } from "@dohc/workspace-contracts/chat-wakes";
import { RelayUnauthorizedError } from "@dohc/workspace-contracts/relay";
import { ChatWakeBusyError, ChatWakeMissingError, type AgentRunClient } from "./chatWakeClient";
import type { ChatWakeSession } from "./chatWakeLifetime";

// Tells the server which agent this computer is running now, so the owner's
// phone can say so. Dispatch calls this when a run starts and on each presence
// heartbeat, and each call is sent once and never queued: a lost one is
// replaced by the next, and a run nobody reports lapses on the server.
//
// It follows a run's Notice: only a workspace that syncs through the signed-in
// account's server, and isn't paused, reports anything. That is read again for
// every report, so pausing sync or signing out stops them at once.

export interface AgentRunReportsDeps {
  session(): ChatWakeSession | null;
  /** The session's own synced workspaces on this computer: not shares, not paused. */
  workspaces(session: ChatWakeSession): readonly string[];
  client(session: ChatWakeSession): AgentRunClient;
  log(error: unknown): void;
}

export type AgentRunInput = Omit<AgentRunReport, "installId"> & { workspaceId: string };

export function createAgentRunReports(deps: AgentRunReportsDeps) {
  // Each workspace's report in flight. The next one takes its place.
  const sending = new Map<string, AbortController>();
  // The run each workspace's server had no route or no place for, as an older server has none.
  const unknown = new Map<string, { account: string; runId: string }>();

  return {
    report({ workspaceId, ...run }: AgentRunInput): void {
      sending.get(workspaceId)?.abort();
      sending.delete(workspaceId);
      const session = deps.session();
      if (!session?.isCurrent() || !deps.workspaces(session).includes(workspaceId)) return;
      const missing = unknown.get(workspaceId);
      if (missing?.account === session.account.scope && missing.runId === run.runId) return;
      unknown.delete(workspaceId);
      const abort = new AbortController();
      sending.set(workspaceId, abort);
      void deps
        .client(session)
        .reportRun(workspaceId, { installId: session.account.installId, ...run }, abort.signal)
        .catch((error: unknown) => {
          if (abort.signal.aborted) return;
          if (error instanceof ChatWakeMissingError)
            unknown.set(workspaceId, { account: session.account.scope, runId: run.runId });
          else if (error instanceof RelayUnauthorizedError) session.unauthorized();
          else if (!(error instanceof ChatWakeBusyError)) deps.log(error);
        })
        .finally(() => {
          if (sending.get(workspaceId) === abort) sending.delete(workspaceId);
        });
    },
  };
}
