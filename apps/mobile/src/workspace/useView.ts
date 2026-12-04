import { accountWords } from "@dohc/interface-words/account";
import { noticesWords } from "@dohc/interface-words/notices";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useAccount, useSignIn } from "../account/AccountProvider";
import { useShownWorkspaces } from "../chats/Workspaces";
import { useNotices } from "../notices/NoticesState";
import { useHideToast, useShowToast } from "../notices/Toast";
import { serverName } from "../server/origin";
import type { FeedState, ReadProblem, View, ViewState } from "../server/workspaceData";
import { failureStep, type Reported } from "./failureReports";
import { useCover, useFeedState } from "./serverUnreachable";

const NOTHING: ViewState<never> = { value: null, loading: false, problem: null, failures: 0 };

/**
 * A view of the open workspace, read while the screen shows it. `view` must keep its identity between renders: a
 * constant from `views`, or one made in a memo.
 */
export function useView<T>(view: View<T> | null): { readonly state: ViewState<T>; retry(): void } {
  const { data } = useAccount();
  const subscribe = useCallback(
    (listener: () => void) => (data && view ? data.subscribe(view, listener) : () => {}),
    [data, view],
  );
  const state = useSyncExternalStore(
    subscribe,
    useCallback((): ViewState<T> => (data && view ? data.state(view) : NOTHING), [data, view]),
  );
  const retry = useCallback(() => {
    if (view) data?.retry(view);
  }, [data, view]);
  return { state, retry };
}

/** Whether the open workspace's change feed is failing, and Try again for it, which starts it again at once. */
export function useFeed(): { readonly state: FeedState; retry(): void } {
  const { data } = useAccount();
  const state = useFeedState();
  const retry = useCallback(() => data?.retryFeed(), [data]);
  return { state, retry };
}

/**
 * What a chat or page, outside the tabs, shows above the content it keeps: its own refresh that failed, or else a
 * feed that keeps failing, each with its Try again. Null while neither has.
 */
export function useKeptContentProblem(
  problem: ReadProblem | null,
  retry: () => void,
): { readonly text: string; retry(): void } | null {
  const feed = useFeed();
  const problemText = useProblemText();
  const { current } = useShownWorkspaces();
  if (problem) return { text: problemText(problem), retry };
  if (feed.state.problem && current) {
    return {
      text: `${workspaceWords.changesFailed(current.name)} ${problemText(feed.state.problem)}`,
      retry: feed.retry,
    };
  }
  return null;
}

/** Why a read failed, in words: what the server did, then what to do. */
export function useProblemText(): (problem: ReadProblem) => string {
  const server = serverName(useSignIn().origin);
  return useCallback((problem: ReadProblem) => accountWords.problem(problem, server), [server]);
}

/** Shows one failure as a toast and a row in Notices under `id`, both with Try again when given; `clear` takes both back. */
export function useFailureReport() {
  const showToast = useShowToast();
  const hideToast = useHideToast();
  const { add, dismiss } = useNotices();
  const report = useCallback(
    (id: string, title: string, body: string | undefined, retry?: () => void) => {
      showToast({
        id,
        tone: "failure",
        title,
        body,
        ...(retry ? { action: { label: noticesWords.tryAgain, onPress: retry } } : {}),
      });
      add({
        id,
        senderKind: null,
        senderLabel: "",
        title,
        body,
        minutesAgo: 0,
        atMs: Date.now(),
        read: false,
        retry: retry !== undefined,
        onRetry: retry,
        dismissible: true,
        failed: true,
      });
    },
    [showToast, add],
  );
  const clear = useCallback(
    (id: string) => {
      hideToast(id);
      dismiss(id);
    },
    [hideToast, dismiss],
  );
  return { report, clear };
}

/**
 * Reports each failure, of a view's read or of the feed, on a tab as a toast and as a row in Notices, both with Try
 * again. A repeat replaces the row; a later success takes back both. The count is the open store's, so a new store's
 * first failure is reported, and the last store's report goes with it (failureReports.ts). Both go when the screen
 * does, with the workspace they're about: Try again would have nothing left to start. A `background` read's offline
 * failure gives way to the offline band.
 */
export function useFailureNotice(
  id: string,
  title: string,
  state: {
    readonly problem: ReadProblem | null;
    readonly failures: number;
    readonly body?: string;
    readonly loading?: boolean;
  },
  retry?: (() => void) | null,
  background: boolean | "store" = false,
) {
  const { report, clear } = useFailureReport();
  const problemText = useProblemText();
  const { data } = useAccount();
  const instance = data?.instance ?? 0;
  const cover = useCover();
  const covering = useMemo(
    () => (background && cover ? { ...cover, suspect: background === "store" } : null),
    [background, cover],
  );
  const reported = useRef<Reported>({ instance, failures: 0 });
  const latest = useRef({ title, retry });
  latest.current = { title, retry };
  useEffect(() => {
    const step = failureStep(reported.current, instance, state, covering);
    reported.current = step.reported;
    if (step.probe) data?.suspect();
    if (step.takeBack) clear(id);
    if (!step.show || state.problem === null) return;
    const retries = latest.current.retry !== null && latest.current.retry !== undefined;
    report(
      id,
      latest.current.title,
      state.body ?? problemText(state.problem),
      retries ? () => latest.current.retry?.() : undefined,
    );
  }, [id, instance, state, covering, data, problemText, report, clear]);
  useEffect(() => () => clear(id), [id, clear]);
}
