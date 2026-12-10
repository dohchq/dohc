import { syncProblemSentence } from "@dohc/interface-words/notices";
import { phoneWrites } from "../server/phoneWrites";
import { useServerUnreachable } from "../workspace/serverUnreachable";
import { SyncBand } from "./SyncBand";

/** The band Chats, Home, Notices and a direct chat show while the open workspace's server doesn't answer. */
export function OfflineBand({ onRetry }: { onRetry?(): void } = {}) {
  const unreachable = useServerUnreachable();
  const body = phoneWrites ? {} : { body: syncProblemSentence.serverUnreachable };
  return unreachable ? (
    <SyncBand
      problem="serverUnreachable"
      {...body}
      onRetry={() => {
        unreachable.retry();
        onRetry?.();
      }}
    />
  ) : null;
}
