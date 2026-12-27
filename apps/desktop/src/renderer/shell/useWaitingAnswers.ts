import { useCallback, useEffect, useMemo, useState } from "react";
import { GitMerge, ShieldQuestion, type LucideIcon } from "lucide-react";
import type { ActionRequest } from "../../ipc/actionRequestOperations";
import { bridge } from "../bridge";
import { plain } from "../plainText";
import type { StatusNotice } from "../workbench/NoticeCenter";
import { useWorkspaceQuery, type WorkspaceQuery } from "../workspace/useWorkspaceQuery";
import type { WorkspaceSession } from "../workspace/workspaceSession";

/** Something an agent or a command asked for, that waits for a person's answer in a window. */
export interface WaitingAnswer {
  id: string;
  title: string;
  body: string;
}
type ActionAnswer = WaitingAnswer & { request: ActionRequest };
type Listen = (listener: (event: { workspaceId: string }) => void) => () => void;
interface Input<Item extends WaitingAnswer> {
  session: WorkspaceSession;
  workspaceId: string;
  /** The workspace is open and can take changes. */
  ready: boolean;
  open: (item: Item) => void;
}

const onMergesChanged: Listen = (listener) => bridge().onPrivateCopyReviewsChanged(listener);
const onActionsChanged: Listen = (listener) => bridge().onActionRequestsChanged(listener);

/** The merges of private copies. */
export function useWaitingMerges(input: Input<WaitingAnswer>) {
  const { session, workspaceId } = input;
  const waiting = useWorkspaceQuery<readonly WaitingAnswer[]>(session, {
    key: `private-copy:${workspaceId}`,
    manual: true,
    load: async () =>
      (await bridge().listPrivateCopyReviews({ workspaceId })).reviews.map(
        ({ reviewId, name, files }) => ({
          id: reviewId,
          title: `“${plain(name)}” is ready to merge`,
          body:
            files === 1 ? "1 file waits for your answer." : `${files} files wait for your answer.`,
        }),
      ),
  });
  return useWaitingAnswers("private-copy", GitMerge, waiting, onMergesChanged, input);
}

/** The actions that need a yes each time they run. */
export function useWaitingActions(input: Input<ActionAnswer>) {
  const { session, workspaceId } = input;
  const waiting = useWorkspaceQuery<readonly ActionAnswer[]>(session, {
    key: `action-request:${workspaceId}`,
    manual: true,
    load: async () =>
      (await bridge().listActionRequests({ workspaceId })).requests.map((request) => ({
        id: request.requestId,
        title: `“${plain(request.action)}” needs your yes`,
        body: `${plain(request.askedBy ?? "The command line")} asked to run it in ${plain(request.collection)}.`,
        request,
      })),
  });
  return useWaitingAnswers("action-request", ShieldQuestion, waiting, onActionsChanged, input);
}

const NONE: readonly StatusNotice[] = [];
// The ones whose toast someone closed or opened. Switching workspaces starts
// the hook again, and must not bring those toasts back.
let everSeen: ReadonlySet<string> = new Set();

/**
 * What waits for an answer, as rows in Notices. Each also shows a toast until
 * someone closes it or opens it.
 */
function useWaitingAnswers<Item extends WaitingAnswer>(
  kind: string,
  Icon: LucideIcon,
  { value: items, retry }: WorkspaceQuery<readonly Item[]>,
  onChanged: Listen,
  { workspaceId, ready, open }: Input<Item>,
) {
  useEffect(() => {
    if (!ready) return;
    void retry();
    return onChanged((event) => {
      if (event.workspaceId === workspaceId) void retry();
    });
  }, [ready, workspaceId, retry, onChanged]);

  const [seen, setSeen] = useState(everSeen);
  const see = useCallback((id: string) => {
    if (!everSeen.has(id)) everSeen = new Set(everSeen).add(id);
    setSeen(everSeen);
  }, []);
  const notices = useMemo(
    () =>
      ready && items
        ? items.map((item): StatusNotice => ({
            id: `${kind}-${item.id}`,
            revision: item.id,
            tone: "neutral",
            title: item.title,
            body: item.body,
            actions: [
              {
                label: "Review",
                onClick: () => {
                  see(item.id);
                  open(item);
                },
              },
            ],
            onRead: () => see(item.id),
            Icon,
            ...(!seen.has(item.id) && {
              toast: {
                testId: `${kind}-toast`,
                actionTestId: `${kind}-toast-review`,
                closeLabel: "Close",
              },
            }),
          }))
        : NONE,
    [ready, items, seen, see, open, kind, Icon],
  );
  return {
    notices,
    // Until the list is read, nothing says that one of them is over.
    isWaiting: (id: string) => items == null || items.some((item) => item.id === id),
  };
}
