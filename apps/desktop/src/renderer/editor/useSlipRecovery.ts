import { serializeRichdocBody } from "@dohc/ydoc-projection";
import { MARKDOWN_CRLF_META_KEY } from "@dohc/ydoc-projection/frontmatter";
import { frontmatterAsWritten } from "@dohc/ydoc-projection/frontmatter-map";
import { escapeHighlightMarkdown } from "@dohc/ydoc-projection/markdown-extensions";
import { useLayoutEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import {
  captureOrphanedDraft,
  dismissOrphanedDraft,
  orphanedDraftPath,
  orphanedDraftStoreSettled,
  replaceOrphanedDraft,
} from "../orphanedDrafts";
import {
  notifyPendingEditorDraftSettled,
  registerPendingEditorDraft,
} from "../pendingEditorDrafts";
import { leafText } from "./clipboardText";
import type { Slip } from "./slipDraft";
import type { SlipDesk } from "./useSlipHost";

export function slipMarkdown(slips: Slip[]): string {
  try {
    return serializeRichdocBody(
      escapeHighlightMarkdown({ type: "doc", content: slips.map(({ node }) => node.toJSON()) }),
    );
  } catch {
    // Even a block the Markdown writer refuses must leave the typed text recoverable.
    return slips
      .map(({ node }) => node.textBetween(0, node.content.size, "\n", leafText))
      .join("\n\n");
  }
}

export function useSlipRecovery(origin: SlipDesk["origin"], doc: Y.Doc, draft: Slip[] | null) {
  const { workspaceId, path, versionId } = origin;
  // The live document may already be gone by the time the widget unmounts.
  const [source] = useState(() => ({
    header: frontmatterAsWritten(doc, true),
    crlf: doc.getMap("meta").get(MARKDOWN_CRLF_META_KEY) === true,
  }));
  const pending = useRef<Slip[] | null>(null);
  const captured = useRef<number | null>(null);

  function clear() {
    if (!pending.current && captured.current === null) return;
    pending.current = null;
    const id = captured.current;
    captured.current = null;
    if (id !== null) {
      const at = orphanedDraftPath(workspaceId, id);
      if (at !== undefined) void dismissOrphanedDraft(workspaceId, at, id);
    }
    notifyPendingEditorDraftSettled();
  }

  useLayoutEffect(() => {
    if (draft) pending.current = draft;
    else clear();
  }, [draft]);

  // Register once for the desk's lifetime. Unregistering flushes a dirty desk,
  // including on rename, removal or a home switch. Only Gather edits the note.
  useLayoutEffect(() => {
    function capture() {
      if (!pending.current) return;
      let text = source.header;
      if (text && !text.endsWith("\n")) text += "\n\n";
      text += slipMarkdown(pending.current);
      if (text && !text.endsWith("\n")) text += "\n";
      if (source.crlf) text = text.replace(/\r?\n/gu, "\r\n");

      // After a cancelled exit a new edit supersedes just this desk's copy.
      const id = captured.current;
      const at = id === null ? undefined : orphanedDraftPath(workspaceId, id);
      if (id !== null && at !== undefined) replaceOrphanedDraft(workspaceId, at, id, text);
      else captured.current = captureOrphanedDraft(workspaceId, path, text, undefined, versionId);
      pending.current = null;
      notifyPendingEditorDraftSettled();
    }

    return registerPendingEditorDraft(
      () => pending.current !== null,
      async () => {
        capture();
        if (captured.current !== null) await orphanedDraftStoreSettled(captured.current);
      },
      capture,
      () => origin,
      // Recovery can satisfy an exit but can't save this draft for sharing.
      () => false,
    );
  }, [origin, source]);

  return clear;
}
