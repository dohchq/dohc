import { useLayoutEffect, useRef } from "react";
import { admitCollectionChanges, openCollectionChangeShell } from "../collectionChangeShells";
import type { useConnectionNotices } from "../shell/connectionNotices";

export type CanvasListChangeReports = Pick<
  ReturnType<typeof useConnectionNotices>,
  "reportError" | "clearIdentity" | "showSuccess"
>;

/**
 * A list card's record changes report to the canvas's notices once the card has closed,
 * and send only once `opened` says main has admitted this workspace's session.
 */
export function useCanvasListChanges(
  workspaceId: string,
  opened: boolean,
  reports: CanvasListChangeReports,
) {
  const current = useRef(reports);
  current.current = reports;
  useLayoutEffect(
    () =>
      openCollectionChangeShell(workspaceId, {
        onError: (fallback, error, retry, identity, quiet, onDismiss) =>
          current.current.reportError(
            fallback,
            error,
            retry,
            undefined,
            identity,
            quiet,
            onDismiss,
          ),
        onSettled: (identity) => current.current.clearIdentity(identity),
        onNotice: (message, undo, options) =>
          current.current.showSuccess(
            message,
            undo,
            undefined,
            undefined,
            undefined,
            options?.identity,
            options?.onDismiss,
          ),
      }),
    [workspaceId],
  );
  useLayoutEffect(
    () => (opened ? admitCollectionChanges(workspaceId) : undefined),
    [workspaceId, opened],
  );
}
