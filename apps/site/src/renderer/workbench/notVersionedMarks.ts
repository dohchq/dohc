import { createContext, useContext, useSyncExternalStore } from "react";
import type { PathMarks } from "./pendingShareMarks";

// The files the active version does not track, while it is not Main. Each has
// one copy for every version, so a change to it changes Main too. Each row
// reads its own path, as the pending-share marks do.
export interface NotVersionedPaths extends PathMarks {
  under(paths: readonly string[]): string[];
}

export function createNotVersionedMarks(): NotVersionedPaths & {
  set(paths: readonly string[]): void;
} {
  let marked: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  return {
    subscribe(onChange) {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    has: (path) => marked.has(path),
    under: (paths) =>
      marked.size === 0
        ? []
        : [...marked].filter((file) =>
            paths.some((path) => file === path || file.startsWith(`${path}/`)),
          ),
    set(paths) {
      if (paths.length === marked.size && paths.every((path) => marked.has(path))) return;
      marked = new Set(paths);
      for (const listener of listeners) listener();
    },
  };
}

export const NOT_VERSIONED = "Not versioned";
export const NOT_VERSIONED_TITLE =
  "Main and every version have the same copy, so changing it here changes it in Main too.";
// An App or Collection folder that holds such files.
export const NOT_VERSIONED_INSIDE_TITLE =
  "Holds files that are not versioned. Main and every version have the same copy, so changing them here changes them in Main too.";

const NONE: NotVersionedPaths = {
  subscribe: () => () => undefined,
  has: () => false,
  under: () => [],
};
export const NotVersionedMarks = createContext<NotVersionedPaths>(NONE);

// `rollup` marks a folder when any file inside it is marked.
export function useNotVersionedMark(path: string, file: boolean, rollup = false): boolean {
  const marks = useContext(NotVersionedMarks);
  return useSyncExternalStore(
    marks.subscribe,
    () => (file ? marks.has(path) : rollup && marks.under([path]).length > 0),
    () => false,
  );
}

// The question before a rename, move or delete, in a version, reaches files
// that version does not track. `paths` are those files; `sources` are what the
// person chose to change.
export function notVersionedConfirmText(
  action: "delete" | "rename" | "move",
  sources: readonly string[],
  paths: readonly string[],
): {
  title: string;
  body: string;
  confirmLabel: string;
} {
  const name =
    sources.length === 1
      ? (sources[0]!.split("/").pop() ?? sources[0]!)
      : `${sources.length} items`;
  const title =
    action === "delete"
      ? `Delete ${name} from Main too?`
      : action === "rename"
        ? `Rename ${name} in Main too?`
        : `Move ${name} in Main too?`;
  const itself = paths.length === 1 && sources.length === 1 && paths[0] === sources[0];
  const why = itself
    ? "It is not versioned, so Main and every version have the same copy."
    : `${paths.length === 1 ? "1 file here is not" : `${paths.length} files here are not`} versioned, so Main and every version have the same copy.`;
  const body =
    action === "delete"
      ? `${why} Deleted files go to the system trash, or to .dohc/local/trash if the system trash refuses them.`
      : why;
  const confirmLabel =
    action === "delete" ? "Delete anyway" : action === "rename" ? "Rename anyway" : "Move anyway";
  return { title, body, confirmLabel };
}
