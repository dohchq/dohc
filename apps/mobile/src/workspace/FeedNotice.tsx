import { workspaceWords } from "@dohc/interface-words/workspace";
import * as Network from "expo-network";
import { useEffect, useRef } from "react";
import { AppState } from "react-native";
import { useAccount } from "../account/AccountProvider";
import { useWorkspaces } from "../chats/Workspaces";
import { useLatest } from "../useLatest";
import { onNetworkReturn } from "./networkReturn";
import { useCover, useReconnect } from "./serverUnreachable";
import { useFailureNotice, useFeed } from "./useView";

// A failing change feed gets one toast and one Notices row for the open workspace, with Try again.
// What's on screen stays, so it can't go out of date without a sign. When the open store answers after the offline
// band, what the band covered reads again, once. When the phone's network returns, everything that waited for it goes now.
export function FeedNotice() {
  const { current } = useWorkspaces();
  const { data, workspaces, reloadWorkspaces, captureQueue } = useAccount();
  const reach = useCover()?.reach;
  const reconnect = useReconnect();
  const last = useRef({ data, reach });
  useEffect(() => {
    const was = last.current;
    last.current = { data, reach };
    if (was.data === data && was.reach === "offline" && reach === "answering" && data?.isOpen())
      reconnect();
  }, [data, reach, reconnect]);
  const networkReturned = useLatest(() => {
    // A return to the front starts everything again by itself.
    if (AppState.currentState === "background") return;
    if (workspaces.status !== "loading" && workspaces.problem) reloadWorkspaces();
    reconnect();
    captureQueue.wake();
  });
  useEffect(() => onNetworkReturn(Network, () => networkReturned.current()), [networkReturned]);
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
