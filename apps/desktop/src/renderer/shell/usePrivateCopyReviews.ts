import { useEffect, useRef, useSyncExternalStore } from "react";
import type { ListPrivateCopyReviewsResult } from "../../ipc/privateCopyReviewOperations";
import { bridge } from "../bridge";
import { isOverlayOpen, onOverlayClose, onOverlayOpen } from "../overlayStack";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import type { WorkspaceSession } from "../workspace/workspaceSession";

export type WaitingPrivateCopyReview = ListPrivateCopyReviewsResult["reviews"][number];

const NONE: readonly WaitingPrivateCopyReview[] = [];
const onOverlays = (changed: () => void) => {
  const stops = [onOverlayOpen(changed), onOverlayClose(changed)];
  return () => stops.forEach((stop) => stop());
};

/**
 * The merges of private copies that wait for an answer. Each review opens by
 * itself once, when no other dialog is open, and stays in Notices until then.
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

  const reviews = value?.reviews ?? NONE;
  const busy = useSyncExternalStore(onOverlays, isOverlayOpen);
  const opened = useRef(new Set<string>());
  const next = reviews.find(({ reviewId }) => !opened.current.has(reviewId))?.reviewId;
  useEffect(() => {
    if (!ready || busy || next === undefined) return;
    opened.current.add(next);
    open(next);
  }, [ready, busy, next, open]);

  return {
    reviews,
    // Until the list is read, nothing says that a review is over.
    isWaiting: (reviewId: string) =>
      value === undefined || reviews.some((review) => review.reviewId === reviewId),
  };
}
