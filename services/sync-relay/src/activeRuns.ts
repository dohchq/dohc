import { createHash } from "node:crypto";
import {
  AGENT_RUN_LEASE_MS,
  type AgentRunReport,
  type PhoneAgentRuns,
} from "@dohc/workspace-contracts/chat-wakes";
import { observeNoticeChanges } from "./relayWriteChanges";
import type { SyncRelayStorage } from "./storage";

// The agents an account's computers say are running now. It lives in memory
// only: a relay restart forgets it, and each computer's next report, about
// 10 s later, brings it back. Only the account's own phone reads it.
//
// A computer runs one agent at a time in a workspace, so each computer has one
// place there, and a later run takes the place of an earlier one. A place is
// kept only for an agent that computer declares in a workspace its account
// owns, and the relay bounds those declarations, so it bounds this too.
//
// A run ends when its agent-run Notice is in the account's list. That row, not
// this memory, is what keeps a late report from starting the run again. A run
// whose reports stop lapses with its lease, which says nothing of how it went.

interface ActiveRun extends AgentRunReport {
  accountId: string;
  workspaceId: string;
  expiresAtMs: number;
  lapse: ReturnType<typeof setTimeout>;
}

type RunStorage = Pick<SyncRelayStorage, "agentRunEnded" | "declaredRunnerName">;

export function createActiveRuns(options: {
  storage: RunStorage;
  nowMs(): number;
  /** What a read answers may have changed: a report, an end, a lapse, or a computer's agents. */
  changed(accountId: string): void;
}) {
  const { storage, nowMs, changed } = options;
  // By account, then by workspace and computer.
  const accounts = new Map<string, Map<string, ActiveRun>>();
  const placeOf = (run: { workspaceId: string; installId: string }) =>
    JSON.stringify([run.workspaceId, run.installId]);

  function remove(run: ActiveRun): void {
    clearTimeout(run.lapse);
    const places = accounts.get(run.accountId);
    if (places?.get(placeOf(run)) !== run) return;
    places.delete(placeOf(run));
    if (places.size === 0) accounts.delete(run.accountId);
  }

  const stopObserving = observeNoticeChanges(storage, (accountId) => {
    const ended = [...(accounts.get(accountId)?.values() ?? [])].filter((run) =>
      storage.agentRunEnded(run),
    );
    for (const run of ended) remove(run);
    if (ended.length > 0) changed(accountId);
  });

  return {
    /**
     * Holds the run for one more lease. The caller has checked that the account owns the workspace. A run that ended,
     * one an agent its computer doesn't declare, and one older than that computer's current run there change nothing.
     */
    report(accountId: string, workspaceId: string, report: AgentRunReport): void {
      const now = nowMs();
      if (
        storage.declaredRunnerName({ accountId, workspaceId, ...report }) === null ||
        storage.agentRunEnded({ accountId, workspaceId, runId: report.runId })
      )
        return;
      const places = accounts.get(accountId) ?? new Map<string, ActiveRun>();
      const place = placeOf({ workspaceId, installId: report.installId });
      const held = places.get(place);
      const current = held !== undefined && held.expiresAtMs > now;
      if (current && held.runId !== report.runId && held.startedAtMs > report.startedAtMs) return;
      if (held) clearTimeout(held.lapse);
      const run: ActiveRun = {
        ...report,
        accountId,
        workspaceId,
        expiresAtMs: now + AGENT_RUN_LEASE_MS,
        lapse: setTimeout(() => {
          remove(run);
          changed(accountId);
        }, AGENT_RUN_LEASE_MS),
      };
      run.lapse.unref();
      places.set(place, run);
      accounts.set(accountId, places);
      // A renewal too: the run's thread may have reached the log since the last one. A read answers only if its digest moved.
      changed(accountId);
    },

    /** The computer declared its agents again: a run of one it no longer has is dropped until it reports it again. */
    declared(accountId: string, workspaceId: string, installId: string): void {
      const run = accounts.get(accountId)?.get(placeOf({ workspaceId, installId }));
      if (run && storage.declaredRunnerName(run) === null) remove(run);
      changed(accountId);
    },

    /** The account's runs in the workspace whose thread `shows`, with a digest of that set, apart from its leases. */
    read(
      accountId: string,
      workspaceId: string,
      shows: (threadId: string) => boolean,
    ): PhoneAgentRuns {
      const now = nowMs();
      const active = [...(accounts.get(accountId)?.values() ?? [])]
        .filter(
          (run) => run.workspaceId === workspaceId && run.expiresAtMs > now && shows(run.threadId),
        )
        .flatMap((run) => {
          const agentName = storage.declaredRunnerName(run);
          if (agentName === null) return [];
          const { runId, threadId, messageId, agentId } = run;
          return [
            {
              runId,
              threadId,
              messageId,
              agentId,
              agentName,
              leaseMs: Math.min(run.expiresAtMs - now, AGENT_RUN_LEASE_MS),
            },
          ];
        })
        .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
      const named = active.map(({ leaseMs: _leaseMs, ...run }) => run);
      const digest = createHash("sha256").update(JSON.stringify(named)).digest("hex").slice(0, 32);
      return { digest, active };
    },

    deleteAccount(accountId: string): void {
      for (const run of accounts.get(accountId)?.values() ?? []) clearTimeout(run.lapse);
      accounts.delete(accountId);
    },

    close(): void {
      stopObserving();
      for (const places of accounts.values())
        for (const run of places.values()) clearTimeout(run.lapse);
      accounts.clear();
    },
  };
}

export type ActiveRuns = ReturnType<typeof createActiveRuns>;
