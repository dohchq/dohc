import { useServerUnreachable } from "../workspace/serverUnreachable";
import { SyncBand } from "./SyncBand";

/** The band Chats, Home, Notices and a direct chat show while the open workspace's server doesn't answer. */
export function OfflineBand({ onRetry }: { onRetry?(): void } = {}) {
  const unreachable = useServerUnreachable();
  return unreachable ? (
    <SyncBand
      problem="serverUnreachable"
      onRetry={() => {
        unreachable.retry();
        onRetry?.();
      }}
    />
  ) : null;
}
