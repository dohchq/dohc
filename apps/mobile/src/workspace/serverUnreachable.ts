import { useCallback, useMemo, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { useAccountStores, useDirectState, useSignIn } from "../account/AccountProvider";
import { phoneWrites } from "../server/phoneWrites";
import type { FeedState } from "../server/workspaceData";
import type { Cover } from "./failureReports";

const NO_FEED: FeedState = { problem: null, failures: 0, reach: "answering", drops: 0 };

export function useFeedState(): FeedState {
  const { data } = useAccountStores();
  const subscribe = useCallback(
    (listener: () => void) => (data ? data.subscribeFeed(listener) : () => {}),
    [data],
  );
  return useSyncExternalStore(subscribe, () => (data ? data.feed() : NO_FEED));
}

/** On iOS, what covers a background read's offline failure: the open store's reach (failureReports.ts). */
export function useCover(store = false): Cover | null {
  const data = useAccountStores().data;
  const feed = useFeedState();
  const { reach, drops } = feed;
  return useMemo(
    () =>
      Platform.OS === "ios" && data
        ? { reach, drop: `${data.instance}.${drops}`, ...(store ? { suspect: data.suspect } : {}) }
        : null,
    [data, feed, store],
  );
}

/** Reads again what failed: the open workspace's views and feed, Notices, direct messages, Apps and Collections, and its outbox. */
export function useReconnect(): () => void {
  const { data, notices, direct, apps, collections, outbox } = useAccountStores();
  const signIn = useSignIn();
  return useCallback(() => {
    data?.retryFailed();
    void notices?.refresh();
    if (direct?.state().problem) direct.retry();
    else void direct?.refresh();
    if (apps?.state().problem) void apps.refresh();
    if (collections?.state().problem) void collections.refresh();
    const scope = { origin: signIn.origin, accountId: signIn.userId };
    if (phoneWrites && data) outbox.wake({ ...scope, workspaceId: data.workspaceId });
  }, [data, notices, direct, apps, collections, outbox, signIn]);
}

/** While the server doesn't answer (open workspace or zero-workspace direct messages), on iOS: Try again. Else null. */
export function useServerUnreachable(): { retry(): void } | null {
  const { data } = useAccountStores();
  const { state: directState } = useDirectState();
  const coverOffline = useCover()?.reach === "offline";
  const directOffline =
    Platform.OS === "ios" && !data && !directState.live && directState.problem === "offline";
  const retry = useReconnect();
  return coverOffline || directOffline ? { retry } : null;
}
