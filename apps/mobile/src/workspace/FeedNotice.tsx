import { workspaceWords } from "@dohc/interface-words/workspace";
import { useEffect, useRef } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { useWorkspaces } from "../chats/Workspaces";
import { useCover, useReconnect } from "./serverUnreachable";
import { useFailureNotice, useFeed } from "./useView";

// A change feed that keeps failing, on the tabs: one toast and one Notices row for the open workspace, with Try again.
// What's on screen stays, so it can't go out of date without a sign. When the open store answers after the offline
// band, what the band covered reads again, once.
export function FeedNotice() {
  const { current } = useWorkspaces();
  const { data } = useAccountStores();
  const reach = useCover()?.reach;
  const reconnect = useReconnect();
  const last = useRef({ data, reach });
  useEffect(() => {
    const was = last.current;
    last.current = { data, reach };
    if (was.data === data && was.reach === "offline" && reach === "answering" && data?.isOpen())
      reconnect();
  }, [data, reach, reconnect]);
  return current ? (
    <WorkspaceFeedNotice key={current.id} workspaceId={current.id} workspace={current.name} />
  ) : null;
}

function WorkspaceFeedNotice({
  workspaceId,
  workspace,
}: {
  workspaceId: string;
  workspace: string;
}) {
  const { state, retry } = useFeed();
  useFailureNotice(
    `feed:${workspaceId}`,
    workspaceWords.changesFailed(workspace),
    state,
    retry,
    true,
  );
  return null;
}
