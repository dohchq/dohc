import { useCallback, useState, type ReactNode } from "react";
import { openVersionOf } from "../documentVersionKey";
import type { EditedFile } from "../pendingYDocDeliveries";

export type SlipDesk = {
  origin: EditedFile & { versionId: string | undefined };
  paused: boolean;
  close: () => void;
};

// Keep the draft in this one note view. The live editor can disappear while
// the engine reopens the same path. Its replacement must never inherit the
// right to write the old draft. The editor supplies the surface lazily so
// this hook doesn't pull Tiptap into the Markdown reader.
type Surface = (props: SlipDesk) => ReactNode;
export type OpenSlips = (surface: Surface) => () => void;

export function useSlipHost(workspaceId: string, path: string, versionId?: string | null) {
  const [draft, setDraft] = useState<{
    origin: SlipDesk["origin"];
    id: symbol;
    surface: Surface;
    paused: boolean;
  } | null>(null);
  const open = useCallback<OpenSlips>(
    (surface) => {
      const id = Symbol();
      const origin = { workspaceId, path, versionId: versionId ?? openVersionOf(workspaceId) };
      setDraft({ origin, id, surface, paused: false });
      // Retain just the id in the editor after a draft closes, never its text.
      return () => setDraft((live) => (live?.id === id ? { ...live, paused: true } : live));
    },
    [workspaceId, path, versionId],
  );
  const here =
    draft !== null && draft.origin.workspaceId === workspaceId && draft.origin.path === path;
  if (draft && !here) setDraft(null);
  return {
    open,
    desk: here
      ? draft.surface({ origin: draft.origin, paused: draft.paused, close: () => setDraft(null) })
      : null,
  };
}
