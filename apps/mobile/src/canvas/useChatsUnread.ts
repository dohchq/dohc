import { useCallback, useSyncExternalStore } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { useWorkspaces } from "../chats/Workspaces";
import { views } from "../server/workspaceData";
import { sampleBuild } from "../sampleBuild";

const noUnsubscribe = () => undefined;
// The badge's number alone: a change to the chats that keeps it renders nothing here.
const useServerChatsUnread = () => {
  const { data } = useAccountStores();
  const subscribe = useCallback(
    (listener: () => void) => (data ? data.subscribe(views.chats, listener) : noUnsubscribe),
    [data],
  );
  const count = useCallback(
    () => (data?.state(views.chats).value ?? []).reduce((sum, group) => sum + group.unreadCount, 0),
    [data],
  );
  return useSyncExternalStore(subscribe, count);
};
function useSampleUnread() {
  const { current } = useWorkspaces();
  return (current?.sections ?? [])
    .flatMap((s) => s.rows)
    .reduce((n, row) => n + (row.count ?? 0), 0);
}
export const useChatsUnread = sampleBuild ? useSampleUnread : useServerChatsUnread;
