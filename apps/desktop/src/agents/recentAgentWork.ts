// What agents did in each chat thread in the last minute, kept in memory, so a
// Room can show work that began and ended between two of the window's reads.
const KEEP_MS = 60_000;

export interface AgentRunEnd {
  id: string;
  // It ended well: it replied, or it had nothing to report and said so.
  finished: boolean;
  endedAtMs: number;
}
export interface AgentPost {
  id: string;
  atMs: number;
}
export interface RecentThreadWork {
  threadId: string;
  lastRun?: AgentRunEnd;
  lastPost?: AgentPost;
}

export function createRecentAgentWork(nowMs: () => number = Date.now) {
  const workspaces = new Map<string, Map<string, RecentThreadWork>>();
  // A run's slot can outlive its saved end, while its last changes are still being recorded.
  const lastEnded = new Map<string, string>();

  function threadsOf(workspaceId: string): Map<string, RecentThreadWork> {
    const threads = workspaces.get(workspaceId) ?? new Map<string, RecentThreadWork>();
    const oldest = nowMs() - KEEP_MS;
    for (const [threadId, { lastRun, lastPost }] of threads)
      if (Math.max(lastRun?.endedAtMs ?? 0, lastPost?.atMs ?? 0) < oldest) threads.delete(threadId);
    workspaces.set(workspaceId, threads);
    return threads;
  }
  function add(workspaceId: string, work: RecentThreadWork) {
    const threads = threadsOf(workspaceId);
    threads.set(work.threadId, { ...threads.get(work.threadId), ...work });
  }

  return {
    runEnded(workspaceId: string, threadId: string, lastRun: AgentRunEnd) {
      lastEnded.set(workspaceId, lastRun.id);
      add(workspaceId, { threadId, lastRun });
    },
    posted(workspaceId: string, threadId: string, id: string) {
      add(workspaceId, { threadId, lastPost: { id, atMs: nowMs() } });
    },
    hasEnded: (workspaceId: string, runId: string) => lastEnded.get(workspaceId) === runId,
    list: (workspaceId: string): RecentThreadWork[] => [...threadsOf(workspaceId).values()],
  };
}
