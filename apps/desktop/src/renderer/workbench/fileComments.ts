import { useSyncExternalStore } from "react";

// What a file's comments column and its Page editor share, per workspace and
// path. The column publishes the comments it read; the editor highlights their
// passages, reports where it found each one, and asks the column to open a
// comment or start one on a selection.

export type CommentAnchor = { threadId: string; quote: string };

export function anchorsOf(threads: ReadonlyArray<{ id: string; quote?: string }>): CommentAnchor[] {
  return threads.flatMap((thread) =>
    thread.quote ? [{ threadId: thread.id, quote: thread.quote }] : [],
  );
}

export type FileComments = {
  anchors: CommentAnchor[];
  canComment: boolean;
};

// Where the editor found each anchored comment's passage: its place in the
// Page's reading order, or null when the Page no longer has it. Absent while no editor shows
// the Page, such as in source view.
export type CommentPlaces = ReadonlyMap<string, number | null>;

export type FileCommentRequest =
  | { kind: "comment"; quote: string }
  // `messageId` is the reply a Notice is about, in the first comment.
  | { kind: "open"; threadIds: string[]; messageId?: string };

type Entry = {
  comments?: FileComments;
  places?: CommentPlaces;
  request?: FileCommentRequest;
  reveal?: { quote: string; token: number };
};

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let revealTokens = 0;
const keyOf = (workspaceId: string, path: string) => `${workspaceId}\0${path}`;

function update(workspaceId: string, path: string, change: (entry: Entry) => Entry) {
  const key = keyOf(workspaceId, path);
  entries.set(key, change(entries.get(key) ?? {}));
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function publishFileComments(
  workspaceId: string,
  path: string,
  comments: FileComments,
): void {
  const shown = entries.get(keyOf(workspaceId, path))?.comments;
  const anchors = shown && sameAnchors(shown.anchors, comments.anchors) ? shown.anchors : null;
  if (anchors && shown?.canComment === comments.canComment) return;
  // The editor keeps the anchors it holds while only the rest changes.
  update(workspaceId, path, (entry) => ({
    ...entry,
    comments: anchors ? { ...comments, anchors } : comments,
  }));
}

// The column that read the comments closed: the editor stops highlighting them
// and offering Comment, since nothing would answer it.
export function clearFileComments(workspaceId: string, path: string): void {
  if (!entries.has(keyOf(workspaceId, path))) return;
  entries.delete(keyOf(workspaceId, path));
  for (const listener of listeners) listener();
}

function sameAnchors(shown: readonly CommentAnchor[], next: readonly CommentAnchor[]) {
  return (
    shown.length === next.length &&
    shown.every(
      (anchor, index) =>
        anchor.threadId === next[index]!.threadId && anchor.quote === next[index]!.quote,
    )
  );
}

export function useFileComments(workspaceId: string, path: string | null) {
  return useSyncExternalStore(subscribe, () =>
    path === null ? undefined : entries.get(keyOf(workspaceId, path))?.comments,
  );
}

export function publishCommentPlaces(
  workspaceId: string,
  path: string,
  places: CommentPlaces | undefined,
): void {
  const entry = entries.get(keyOf(workspaceId, path));
  if (!entry?.comments || samePlaces(entry.places, places)) return;
  update(workspaceId, path, (current) => ({ ...current, places }));
}

function samePlaces(shown: CommentPlaces | undefined, next: CommentPlaces | undefined) {
  if (shown === undefined || next === undefined) return shown === next;
  if (shown.size !== next.size) return false;
  for (const [threadId, at] of next) if (shown.get(threadId) !== at) return false;
  return true;
}

export function useCommentPlaces(workspaceId: string, path: string) {
  return useSyncExternalStore(subscribe, () => entries.get(keyOf(workspaceId, path))?.places);
}

export function requestFileComment(
  workspaceId: string,
  path: string,
  request: FileCommentRequest,
): void {
  update(workspaceId, path, (entry) => ({ ...entry, request }));
}

export function useFileCommentRequest(workspaceId: string, path: string | null) {
  return useSyncExternalStore(subscribe, () =>
    path === null ? undefined : entries.get(keyOf(workspaceId, path))?.request,
  );
}

export function takeFileCommentRequest(
  workspaceId: string,
  path: string,
  request: FileCommentRequest,
): void {
  if (entries.get(keyOf(workspaceId, path))?.request !== request) return;
  update(workspaceId, path, ({ request: _, ...entry }) => entry);
}

export function revealFileComment(workspaceId: string, path: string, quote: string): void {
  revealTokens += 1;
  const reveal = { quote, token: revealTokens };
  update(workspaceId, path, (entry) => ({ ...entry, reveal }));
}

export function useFileCommentReveal(workspaceId: string, path: string) {
  return useSyncExternalStore(subscribe, () => entries.get(keyOf(workspaceId, path))?.reveal);
}
