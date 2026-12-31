import { useCallback, useState, type ReactNode } from "react";

// Keep the draft in this one note view. The live editor can disappear while
// the engine reopens the same path. Its replacement must never inherit the
// right to write the old draft. The editor supplies the surface lazily so
// this hook doesn't pull Tiptap into the Markdown reader.
type Surface = (paused: boolean, close: () => void) => ReactNode;
export type OpenSlips = (surface: Surface) => () => void;

export function useSlipHost(workspaceId: string, path: string) {
  const [draft, setDraft] = useState<{
    workspaceId: string;
    path: string;
    id: symbol;
    surface: Surface;
    paused: boolean;
  } | null>(null);
  const open = useCallback<OpenSlips>(
    (surface) => {
      const id = Symbol();
      setDraft({ workspaceId, path, id, surface, paused: false });
      // Retain just the id in the editor after a draft closes, never its text.
      return () => setDraft((live) => (live?.id === id ? { ...live, paused: true } : live));
    },
    [workspaceId, path],
  );
  const here = draft !== null && draft.workspaceId === workspaceId && draft.path === path;
  if (draft && !here) setDraft(null);
  return {
    open,
    desk: here ? draft.surface(draft.paused, () => setDraft(null)) : null,
  };
}
