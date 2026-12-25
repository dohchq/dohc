import { useCallback, useEffect, useMemo, useState } from "react";
import { GitMerge } from "lucide-react";
import { bridge } from "../bridge";
import { plain } from "../plainText";
import type { StatusNotice } from "../workbench/NoticeCenter";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import type { WorkspaceSession } from "../workspace/workspaceSession";

const NONE: readonly StatusNotice[] = [];
// The reviews whose toast someone closed or opened. Switching workspaces
// starts the hook again, and must not bring those toasts back.
let everSeen: ReadonlySet<string> = new Set();

/**
 * The merges of private copies that wait for an answer, as rows in Notices.
 * Each also shows a toast until someone closes it or opens the review.
 */
export function usePrivateCopyReviews(input: {
  session: WorkspaceSession;
  workspaceId: string;
  /** The workspace is open and can take changes. */
  ready: boolean;
  open: (reviewId: string) => void;
}) {
  const { session, workspaceId, ready, open } = input;
  const { value, retry } = useWorkspaceQuery(session, {
    key: `private-copy-reviews:${workspaceId}`,
    manual: true,
    load: () => bridge().listPrivateCopyReviews({ workspaceId }),
  });
  useEffect(() => {
    if (!ready) return;
    void retry();
    return bridge().onPrivateCopyReviewsChanged((event) => {
      if (event.workspaceId === workspaceId) void retry();
    });
  }, [ready, workspaceId, retry]);

  const [seen, setSeen] = useState(everSeen);
  const see = useCallback((reviewId: string) => {
    if (!everSeen.has(reviewId)) everSeen = new Set(everSeen).add(reviewId);
    setSeen(everSeen);
  }, []);
  const reviews = value?.reviews;
  const notices = useMemo(
    () =>
      ready && reviews
        ? reviews.map(({ reviewId, name, files }): StatusNotice => ({
            id: `private-copy-${reviewId}`,
            revision: reviewId,
            tone: "neutral",
            title: `“${plain(name)}” is ready to merge`,
            body:
              files === 1
                ? "1 file waits for your answer."
                : `${files} files wait for your answer.`,
            actions: [
              {
                label: "Review",
                onClick: () => {
                  see(reviewId);
                  open(reviewId);
                },
              },
            ],
            onRead: () => see(reviewId),
            Icon: GitMerge,
            ...(!seen.has(reviewId) && {
              toast: {
                testId: "private-copy-toast",
                actionTestId: "private-copy-toast-review",
                closeLabel: "Close",
              },
            }),
          }))
        : NONE,
    [ready, reviews, seen, see, open],
  );
  return {
    notices,
    // Until the list is read, nothing says that a review is over.
    isWaiting: (reviewId: string) =>
      reviews === undefined || reviews.some((review) => review.reviewId === reviewId),
  };
}
