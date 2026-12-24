import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import type { DraftFlush } from "./useAutosavedTextDraft";

export const EDITOR_WRITE_STALL_MS = 20_000;

type PendingEditorDraftTarget = {
  workspaceId: string;
  path: string;
};

type PendingEditorDraft = {
  pending(): boolean;
  flush: DraftFlush;
  capture(): void;
  target?: () => PendingEditorDraftTarget;
  saved?: () => boolean;
  retired: boolean;
};
const editors = new Set<PendingEditorDraft>();
const settleListeners = new Set<() => void>();

export function notifyPendingEditorDraftSettled(): void {
  for (const listener of settleListeners) listener();
}

async function flushEditor(editor: PendingEditorDraft): Promise<void> {
  try {
    await editor.flush({ captureOnFailure: true });
  } finally {
    if (editor.retired && !editor.pending()) {
      editors.delete(editor);
      notifyPendingEditorDraftSettled();
    }
  }
}

export function registerPendingEditorDraft(
  pending: () => boolean,
  flush: DraftFlush,
  capture: () => void,
  target?: () => PendingEditorDraftTarget,
  saved?: () => boolean,
): () => void {
  const editor: PendingEditorDraft = { pending, flush, capture, target, saved, retired: false };
  editors.add(editor);
  return () => {
    editor.retired = true;
    if (!editor.pending()) editors.delete(editor);
    else void flushEditor(editor).catch(() => {});
  };
}

export function pendingEditorDraftPaths(workspaceId: string): string[] {
  const paths = new Set<string>();
  for (const editor of editors) {
    if (!editor.pending() || !editor.target) continue;
    const target = editor.target();
    if (target.workspaceId === workspaceId) paths.add(target.path);
  }
  return [...paths];
}

/** Whether an editor in this window still holds unsaved text for a file, once it has saved if asked. */
export async function editorHoldsDraft(ask: {
  workspaceId: string;
  path: string;
  save: boolean;
}): Promise<boolean> {
  const key = pathCollisionKey(ask.path);
  const holding = () =>
    [...editors].filter((editor) => {
      const target = editor.pending() ? editor.target?.() : undefined;
      return target?.workspaceId === ask.workspaceId && pathCollisionKey(target.path) === key;
    });
  if (ask.save) await Promise.allSettled(holding().map((editor) => editor.flush()));
  return holding().length > 0;
}

export function onPendingEditorDraftSettled(listener: () => void): () => void {
  settleListeners.add(listener);
  return () => {
    settleListeners.delete(listener);
  };
}
export function hasPendingEditorDrafts(): boolean {
  return [...editors].some((editor) => editor.pending());
}

// A proposal can only carry a file saved to the share. Unlike closing a
// window, capturing a recovery draft does not finish this operation.
export async function saveShareDrafts(workspaceId: string): Promise<boolean> {
  const pending = () =>
    [...editors].filter(
      (editor) => editor.target?.().workspaceId === workspaceId && editor.pending(),
    );
  const drafts = pending();
  if (drafts.length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      // A retiring editor may leave the registry after capturing a recovery
      // copy. Check the original documents even if none are still pending.
      Promise.all(drafts.map((draft) => draft.flush())).then(
        () => drafts.every((draft) => draft.saved?.() !== false) && pending().length === 0,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), EDITOR_WRITE_STALL_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function settlePendingEditorDrafts(): Promise<boolean> {
  for (;;) {
    const pending = [...editors].filter((editor) => editor.pending());
    if (pending.length === 0) return true;
    // Flush failures capture recovery before rejecting. The exit guard then
    // checks durability and warns about any text storage could not preserve.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      Promise.allSettled(pending.map(flushEditor)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), EDITOR_WRITE_STALL_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (settled === null) {
      // Keep the original writers alive. Recovery replaces only their exit
      // obligation; an edit made after this capture must be drained again.
      for (const editor of pending) {
        if (!editor.pending()) continue;
        try {
          editor.capture();
        } catch {
          return false;
        }
        if (editor.pending()) return false;
        if (editor.retired) editors.delete(editor);
      }
      continue;
    }
    // A failed capture must keep the exit blocked, not spin on the same
    // failure. A later exit can retry the retained obligation.
    if (settled.some((result, index) => result.status === "rejected" && pending[index]!.pending()))
      return false;
  }
}
