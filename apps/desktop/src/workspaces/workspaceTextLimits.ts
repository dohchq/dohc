import {
  LIVE_MARKDOWN_MAX_BYTES,
  LIVE_MARKDOWN_SEED_MAX_BYTES,
  exceedsUtf8Bytes,
  utf8ByteLength,
} from "@dohc/live-session-contract/limits";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";

export { exceedsUtf8Bytes, utf8ByteLength };

export const WORKSPACE_TEXT_EDITOR_MAX_BYTES = LIVE_MARKDOWN_MAX_BYTES;

// A new file that no live session edits, such as a CSV export or a CSV
// import's retry report. Above the largest of these dohc writes: an export
// stops at 32 MiB.
export const WORKSPACE_NEW_FILE_TEXT_MAX_BYTES = 64 * 1024 * 1024;

// The largest note the WYSIWYG editor opens. MarkdownView shows a larger note
// as the read preview, and a live session seeds at most this much.
export const WYSIWYG_MARKDOWN_THRESHOLD_BYTES = LIVE_MARKDOWN_SEED_MAX_BYTES;

export function workspaceTextLimitReason(observedBytes: number): string {
  return (
    "Workspace text exceeds WORKSPACE_TEXT_EDITOR_MAX_BYTES: " +
    `limit ${WORKSPACE_TEXT_EDITOR_MAX_BYTES} bytes, observed ${observedBytes} bytes`
  );
}

/** Why a new file at `path` cannot start with this much text, or null when it can. */
export function newFileTextLimitReason(path: string, observedBytes: number): string | null {
  if (liveDocumentKindForPath(path) !== null)
    return observedBytes > WORKSPACE_TEXT_EDITOR_MAX_BYTES
      ? workspaceTextLimitReason(observedBytes)
      : null;
  return observedBytes > WORKSPACE_NEW_FILE_TEXT_MAX_BYTES
    ? "Workspace text exceeds WORKSPACE_NEW_FILE_TEXT_MAX_BYTES: " +
        `limit ${WORKSPACE_NEW_FILE_TEXT_MAX_BYTES} bytes, observed ${observedBytes} bytes`
    : null;
}
