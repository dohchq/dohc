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
  unsaved?: () => boolean;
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
  // Work that is not in its file, whatever became of its recovery copy. Closing
  // can leave it, but a version change can't.
  unsaved?: () => boolean,
): () => void {
  const editor: PendingEditorDraft = {
    pending,
    flush,
    capture,
    target,
    saved,
    unsaved,
    retired: false,
  };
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

/** Says itself, in words for the person, why it can't let the version change. */
export class VersionChangeRefused extends Error {}

/**
 * Saves the workspace's open edits before its version changes, or says what
 * could not be saved. A recovery copy does not count: the edit belongs to the
 * version being left. Failed text stays in its editor, still unsaved.
 */
export async function saveDraftsBeforeVersionChange(workspaceId: string): Promise<string | null> {
  const waiting = () =>
    [...editors].filter(
      (editor) =>
        (editor.pending() || editor.unsaved?.() === true) &&
        (!editor.target || editor.target().workspaceId === workspaceId),
    );
  const refusal = (editor: PendingEditorDraft | undefined, error?: unknown) => {
    if (error instanceof VersionChangeRefused) return error.message;
    if (!editor?.target) return "Open edits could not be saved before changing versions.";
    const path = editor.target().path;
    const name = path.slice(path.lastIndexOf("/") + 1);
    return `“${name}” could not be saved. Save or close it, then try again.`;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<"stalled">((resolve) => {
    timer = setTimeout(() => resolve("stalled"), EDITOR_WRITE_STALL_MS);
  });
  try {
    // Someone can type while a save runs. An editor that can't write stays waiting however often it is asked.
    for (let pass = 0; pass < 3 && waiting().length > 0; pass += 1) {
      const asked = waiting();
      const saving = Promise.all(
        asked.map((editor) =>
          editor.flush().then(
            () => null,
            (error: unknown) => refusal(editor, error),
          ),
        ),
      ).then((failures) => failures.find((failure) => failure !== null) ?? null);
      const failure = await Promise.race([saving, stalled]);
      if (failure !== null) return failure === "stalled" ? refusal(waiting()[0]) : failure;
    }
    const left = waiting();
    return left.length > 0 ? refusal(left[0]) : null;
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
