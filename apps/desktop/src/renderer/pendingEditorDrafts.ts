import { retainedOrphanedDraftPaths } from "./orphanedDrafts";
import {
  hasPendingYDocDeliveries,
  sameFile,
  settleYDocDeliveries,
  type EditedFile,
} from "./pendingYDocDeliveries";
import type { DraftFlush } from "./useAutosavedTextDraft";

export const EDITOR_WRITE_STALL_MS = 20_000;

type PendingEditorDraft = {
  pending(): boolean;
  flush: DraftFlush;
  capture(): void;
  target?: () => EditedFile;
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
  target?: () => EditedFile,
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

const unsentWrites = new Set<Promise<void>>();

/**
 * Makes changing the version, opening another home and closing the window wait
 * until the returned release, as they do for an open edit. For a write someone
 * asked for that has to read first, so it still lands where it was asked for.
 */
export function holdUnsentWrite(): () => void {
  let held = true;
  const sent = Promise.withResolvers<void>();
  unsentWrites.add(sent.promise);
  const unregister = registerPendingEditorDraft(
    () => held,
    () => sent.promise,
    () => {},
  );
  return () => {
    if (!held) return;
    held = false;
    unsentWrites.delete(sent.promise);
    sent.resolve();
    unregister();
    notifyPendingEditorDraftSettled();
  };
}

/** Waits until nothing holds an unsent write, or `stallMs` pass. */
export async function settleUnsentWrites(stallMs: number): Promise<void> {
  if (!unsentWrites.size) return;
  let stall: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(unsentWrites),
    new Promise((resolve) => (stall = setTimeout(resolve, stallMs))),
  ]);
  clearTimeout(stall);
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

/**
 * Whether an editor in this window holds text for a file that isn't in it, once it has saved if
 * asked: a draft, a live page's edits on their way to main, or text set aside in Recovery.
 */
export async function editorHoldsDraft({
  save,
  ...file
}: EditedFile & { save: boolean }): Promise<boolean> {
  if (save) {
    const [sent, saved] = await Promise.all([
      settleYDocDeliveries(file),
      saveShareDrafts(file.workspaceId, file.path).catch(() => false),
    ]);
    if (!sent || !saved) return true;
  }
  return (
    hasPendingYDocDeliveries(file) ||
    pendingDrafts(file.workspaceId, file.path).length > 0 ||
    retainedOrphanedDraftPaths(file.workspaceId).some((path) => sameFile({ ...file, path }, file))
  );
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

export function forgetPendingEditorDraftsForTests(): void {
  editors.clear();
  unsentWrites.clear();
}

const pendingDrafts = (workspaceId: string, path?: string) =>
  [...editors].filter((editor) => {
    const target = editor.target?.();
    return (
      target?.workspaceId === workspaceId &&
      (path === undefined || sameFile(target, { workspaceId, path })) &&
      editor.pending()
    );
  });

// A proposal can only carry a file saved to the share, and a file main moves
// takes only what is in it. Unlike closing a window, capturing a recovery
// draft does not finish this operation. With `path`, only that file's drafts.
export async function saveShareDrafts(workspaceId: string, path?: string): Promise<boolean> {
  const pending = () => pendingDrafts(workspaceId, path);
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

/**
 * Saves the workspace's open edits before its version changes, or says what
 * could not be saved. Failed text stays in its editor, still unsaved. A canvas
 * layout, which has no target, can wait in its recovery copy instead: the copy
 * names its version, which offers it again.
 */
export async function saveDraftsBeforeVersionChange(workspaceId: string): Promise<string | null> {
  const waiting = () =>
    [...editors].filter(
      (editor) =>
        editor.pending() && (!editor.target || editor.target().workspaceId === workspaceId),
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<"stalled">((resolve) => {
    timer = setTimeout(() => resolve("stalled"), EDITOR_WRITE_STALL_MS);
  });
  let failed: PendingEditorDraft | undefined;
  // Someone can type while a save runs. An editor that can't write stays waiting however often it is asked.
  for (let pass = 0; pass < 3 && !failed && waiting().length > 0; pass += 1) {
    const saving = Promise.all(
      waiting().map((editor) => editor.flush().catch(() => (failed ??= editor))),
    );
    if ((await Promise.race([saving, stalled])) !== "stalled") continue;
    for (const editor of waiting()) if (!editor.target) editor.capture();
    break;
  }
  clearTimeout(timer);
  const left = failed ?? waiting()[0];
  if (!left) return null;
  if (!left.target) return "Open edits could not be saved before changing versions.";
  const { path } = left.target();
  return `“${path.slice(path.lastIndexOf("/") + 1)}” could not be saved. Save or close it, then try again.`;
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
