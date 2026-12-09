import { Asset } from "expo-asset";
import { Directory, File, Paths } from "expo-file-system";
import { editorAssets, pageVersion } from "./editorAssets.generated";

// The page's web view loads its HTML from a file, and the HTML loads the ~690 KB script and the body's Inter files
// from their own files, so nothing large crosses the bridge per open and WebKit can cache the compiled script. The
// files ship as native assets, not in the JavaScript bundle, and are copied into a folder named for a hash of every
// file, so a new build never reads an old copy.
const folder = new Directory(Paths.cache, `editor-${pageVersion}`);
const file = new File(folder, "page.html");
const files = editorAssets.map((entry) => ({ entry, file: new File(folder, entry.target) }));

let pending: Promise<string> | null = null;

/** Synchronous check for an already-prepared editor bundle on disk, so WebView can mount on frame 0. */
export function cachedEditorHtmlUri(): string | null {
  try {
    return folder.exists && files.every((item) => item.file.exists) ? file.uri : null;
  } catch {
    return null;
  }
}

async function copyAsset(module: number, target: string, destination: File): Promise<void> {
  const asset = Asset.fromModule(module);
  // The OS may have cleared expo-asset's own copy from the cache while the app ran.
  if (
    asset.downloaded &&
    asset.localUri?.startsWith("file://") &&
    !new File(asset.localUri).exists
  ) {
    asset.downloaded = false;
    asset.localUri = null;
  }
  await asset.downloadAsync();
  const sourceUri = asset.localUri ?? asset.uri;
  if (!sourceUri) throw new Error(`Missing editor asset ${target}.`);
  await new File(sourceUri).copy(destination);
}

/** The file URI of the editor page. The files are checked on every call and copied when missing: iOS can clear the
 * cache folder while the app runs, and Try again must then copy them again. Callers at the same moment share one
 * check. */
export function editorHtmlUri(): Promise<string> {
  pending ??= (async () => {
    try {
      if (!folder.exists) folder.create({ intermediates: true });
      // Every copy settles before a failure clears the folder, so no copy lands in it afterwards.
      const copies = await Promise.allSettled(
        files
          .filter((item) => !item.file.exists)
          .map((item) => copyAsset(item.entry.module, item.entry.target, item.file)),
      );
      const failed = copies.find(
        (copy): copy is PromiseRejectedResult => copy.status === "rejected",
      );
      if (failed) throw failed.reason;
      return file.uri;
    } catch (error) {
      // A copy that failed (a full disk, say) may have left half a file: the folder goes, so the next try copies
      // every file again.
      try {
        if (folder.exists) folder.delete();
      } catch {
        /* the next try finds what's left and copies it again */
      }
      throw error;
    }
  })().finally(() => {
    pending = null;
  });
  return pending;
}

/** The page body's Inter files in the editor folder. */
export const editorFontFiles = files
  .filter((item) => item.entry.target.endsWith(".woff2"))
  .map((item) => item.file);

/** The folder the web view may read from. */
export const editorFolderUri = folder.uri;

/** Whether a failed write ran out of space: the system's own message for Cocoa's out-of-space error (640) or POSIX's
 * ENOSPC, which is all the file system passes on. */
export function isOutOfSpace(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /isn[’']t enough space|not enough space|no space left on device/i.test(message);
}
