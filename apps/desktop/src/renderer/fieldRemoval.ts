import { useLayoutEffect } from "react";
import type { WorkspaceSession } from "./workspace/workspaceSession";

// The host sees saved files and records. A placement can also have input
// that hasn't reached either, including while its canvas is hidden.
const blockers = new Set<() => boolean>();
const canvases = new WeakMap<WorkspaceSession, { ready(): boolean; saving(): Promise<unknown> }>();

export function useFieldRemovalBlocker(pending: () => boolean) {
  useLayoutEffect(() => {
    blockers.add(pending);
    return () => {
      blockers.delete(pending);
    };
  });
}

export function useCanvasFieldRemoval(
  session: WorkspaceSession,
  ready: () => boolean,
  saving: () => Promise<unknown>,
) {
  useLayoutEffect(() => {
    canvases.set(session, { ready, saving });
    return () => {
      canvases.delete(session);
    };
  });
}

// A switch to Calendar starts saving its layout before the button appears.
export function pendingCanvasSave(session: WorkspaceSession) {
  return canvases.get(session)?.saving();
}

export function canRemoveField(session: WorkspaceSession) {
  return (
    canvases.get(session)?.ready() === true &&
    ![...blockers].some((pending) => pending()) &&
    !document.querySelector(
      "[data-cell-editor], [data-new-record], [data-unsaved], [data-record-name-editor]",
    )
  );
}
