import { z } from "zod";

const Answer = z.object({ threadIds: z.array(z.string().min(1)) });

// Reads the threads on a shared file that nobody but its owner reads, as the server decides. None
// while the server can't say: a missing label is better than a wrong one.
export function ownerOnlyThreadsReader(
  ask: (workspaceId: string, path: string) => Promise<unknown>,
) {
  return async (workspaceId: string, objectId: string): Promise<ReadonlySet<string>> => {
    const path = `/sync/${encodeURIComponent(workspaceId)}/owner-only-threads?${new URLSearchParams({ objectId })}`;
    const answer = await ask(workspaceId, path)
      .then(Answer.parse)
      .catch(() => null);
    return new Set(answer?.threadIds);
  };
}
