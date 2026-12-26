import { webViewAssets } from "../webViewAssets";
import { editorAssets, pageVersion } from "./editorAssets.generated";

export const {
  cached: cachedEditorHtmlUri,
  prepare: editorHtmlUri,
  folder: editorFolderUri,
} = webViewAssets("editor", pageVersion, "page.html", editorAssets);

/** Whether a failed write ran out of space: the system's own message for Cocoa's out-of-space error (640) or POSIX's
 * ENOSPC, which is all the file system passes on. */
export function isOutOfSpace(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /isn[’']t enough space|not enough space|no space left on device/i.test(message);
}
