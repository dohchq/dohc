import { useLayoutEffect } from "react";
import type { WorkspaceSession } from "./workspace/workspaceSession";

// The host sees saved files and records. A placement can also have input
// that hasn't reached either, including while its canvas is hidden.
const blockers = new Set<() => boolean>();
const canvases = new WeakMap<WorkspaceSession, () => boolean>();

export function useFieldRemovalBlocker(pending: () => boolean) {
  useLayoutEffect(() => {
    blockers.add(pending);
    return () => {
      blockers.delete(pending);
    };
  });
}

export function useCanvasFieldRemoval(session: WorkspaceSession, ready: () => boolean) {
  useLayoutEffect(() => {
    canvases.set(session, ready);
    return () => {
      canvases.delete(session);
    };
  });
}

export function canRemoveField(session: WorkspaceSession) {
  return (
    canvases.get(session)?.() === true &&
    ![...blockers].some((pending) => pending()) &&
    !document.querySelector(
      "[data-cell-editor], [data-new-record], [data-unsaved], [data-record-name-editor]",
    )
  );
}
