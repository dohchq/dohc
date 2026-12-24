import { randomUUID } from "node:crypto";
import type { EditorDraftsAskedEvent } from "../ipc/canvasFileMoveOperations";

const ANSWER_MS = 5_000;

/** Asks each window on a workspace whether an editor there holds unsaved text for a file. */
export function createEditorDraftAsks(dependencies: {
  /** The open windows that show the workspace now. */
  windows(workspaceId: string): readonly number[];
  ask(event: EditorDraftsAskedEvent): void;
}) {
  const asks = new Map<string, { waiting: Set<number>; settle(saved: boolean): void }>();
  return {
    /** False when a window still holds text, or stays open and doesn't answer. */
    async saved(ask: { workspaceId: string; path: string; save: boolean }): Promise<boolean> {
      const windows = () => dependencies.windows(ask.workspaceId);
      const waiting = new Set(windows());
      if (!waiting.size) return true;
      const askId = randomUUID();
      const { promise, resolve } = Promise.withResolvers<boolean>();
      const timer = setTimeout(
        () => resolve(!windows().some((window) => waiting.has(window))),
        ANSWER_MS,
      );
      asks.set(askId, { waiting, settle: resolve });
      try {
        dependencies.ask({ ...ask, askId });
        return await promise;
      } finally {
        clearTimeout(timer);
        asks.delete(askId);
      }
    },
    answer(window: number, { askId, unsaved }: { askId: string; unsaved: boolean }): void {
      const ask = asks.get(askId);
      if (!ask?.waiting.delete(window)) return;
      if (unsaved) ask.settle(false);
      else if (!ask.waiting.size) ask.settle(true);
    },
  };
}
