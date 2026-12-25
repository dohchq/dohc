import { z } from "zod";
import type { CloudSyncSnapshot } from "./relaySyncEngine";

const Answer = z.object({ threadIds: z.array(z.string().min(1)) });
// The server can't tell what a change still to send, such as a move, will show. After a launch, the
// first pass that ends tells whether an earlier session left one.
export const sentEverything = (sync: CloudSyncSnapshot | undefined) =>
  sync?.pendingChangeCount === 0 && sync.lastSyncedAtMs !== null;

type Threads = Promise<ReadonlySet<string> | null>;

// Reads the threads on a shared file that nobody but its owner reads, or null while the server can't
// say. It asks about a file once at a time, and all who ask meanwhile share the next answer.
export function ownerOnlyThreadsReader(
  ask: (workspaceId: string, path: string) => Promise<unknown>,
) {
  const asking = new Map<string, { now: Threads; next?: Threads }>();
  return function read(workspaceId: string, objectId: string): Threads {
    const path = `/sync/${encodeURIComponent(workspaceId)}/owner-only-threads?${new URLSearchParams({ objectId })}`;
    const at = asking.get(path);
    if (at) return (at.next ??= at.now.then(() => read(workspaceId, objectId)));
    const now = ask(workspaceId, path)
      .then((answer) => new Set(Answer.parse(answer).threadIds))
      .catch(() => null)
      .finally(() => asking.delete(path));
    asking.set(path, { now });
    return now;
  };
}
