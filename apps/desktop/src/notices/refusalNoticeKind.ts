export function isRefusalNoticeKind(kind: string): boolean {
  return kind === "sync-refusal" || kind === "markdown-write-held";
}

// The engine's reason when reopening a workspace could not write a note's kept edits to its file.
export const MARKDOWN_SAVE_PENDING = "markdown-save-pending";

// A note's change that waits on purpose: a held lossy save, or edits dohc kept but has not saved.
// Its notice offers Open note and no Try again.
export function opensNote(notice: { kind: string; detail?: string | undefined }): boolean {
  return (
    notice.kind === "markdown-write-held" ||
    (notice.kind === "sync-refusal" && notice.detail?.split("\n")[0] === MARKDOWN_SAVE_PENDING)
  );
}
