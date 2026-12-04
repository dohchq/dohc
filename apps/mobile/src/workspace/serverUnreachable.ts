import { useCallback, useMemo, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { useAccount, useSignIn } from "../account/AccountProvider";
import { phoneWrites } from "../server/phoneWrites";
import type { FeedState } from "../server/workspaceData";
import type { Cover } from "./failureReports";

const NO_FEED: FeedState = { problem: null, failures: 0, reach: "answering", drops: 0 };

export function useFeedState(): FeedState {
  const { data } = useAccount();
  const subscribe = useCallback(
    (listener: () => void) => (data ? data.subscribeFeed(listener) : () => {}),
    [data],
  );
  return useSyncExternalStore(subscribe, () => (data ? data.feed() : NO_FEED));
}

/** On iOS, what covers a background read's offline failure: the open store's reach (failureReports.ts). */
export function useCover(store = false): Cover | null {
  const data = useAccount().data;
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

/** Reads again what failed: the open workspace's views and feed, Notices, Apps and Collections, and its outbox. */
export function useReconnect(): () => void {
  const { data, notices, apps, collections, outbox } = useAccount();
  const signIn = useSignIn();
  return useCallback(() => {
    data?.retryFailed();
    void notices?.refresh();
    if (apps?.state().problem) void apps.refresh();
    if (collections?.state().problem) void collections.refresh();
    const scope = { origin: signIn.origin, accountId: signIn.userId };
    if (phoneWrites && data) outbox.wake({ ...scope, workspaceId: data.workspaceId });
  }, [data, notices, apps, collections, outbox, signIn]);
}

/** While the open workspace's server doesn't answer, on iOS: Try again for everything that failed. Else null. */
export function useServerUnreachable(): { retry(): void } | null {
  const offline = useCover()?.reach === "offline";
  const retry = useReconnect();
  return offline ? { retry } : null;
}
