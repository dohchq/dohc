import { Asset } from "expo-asset";
import { Directory, File, Paths } from "expo-file-system";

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
  if (!sourceUri) throw new Error(`Missing WebView asset ${target}.`);
  await new File(sourceUri).copy(destination);
}

/** The version hashes the bundled files. Only a completed copy may mount synchronously. */
export function webViewAssets(
  name: string,
  version: string,
  html: string,
  assets: readonly { readonly module: number; readonly target: string }[],
) {
  const folder = new Directory(Paths.cache, name + "-" + version);
  const htmlFile = new File(folder, html);
  // Written only after every asset is in place; a folder without it is an interrupted copy.
  const readyFile = new File(folder, ".ready");
  const files = assets.map((entry) => ({ entry, file: new File(folder, entry.target) }));
  const parents = [
    ...new Set(
      assets.flatMap((entry) => {
        const slash = entry.target.lastIndexOf("/");
        return slash > 0 ? [entry.target.slice(0, slash)] : [];
      }),
    ),
  ].map((path) => new Directory(folder, path));
  let pending: Promise<string> | null = null;

  /** Synchronous check for an already-prepared bundle on disk, so WebView can mount on frame 0. */
  function cached(): string | null {
    try {
      return folder.exists && readyFile.exists && files.every((item) => item.file.exists)
        ? htmlFile.uri
        : null;
    } catch {
      return null;
    }
  }

  function prepare(): Promise<string> {
    pending ??= (async () => {
      try {
        // A folder without `.ready` was left behind by an interrupted copy; wipe it so truncated files can't stick.
        if (folder.exists && !readyFile.exists) folder.delete();
        const missing = files.filter((item) => !item.file.exists);
        if (missing.length === 0 && readyFile.exists) return htmlFile.uri;
        // An interrupted repair must also look incomplete, even if a partial file exists.
        if (readyFile.exists) readyFile.delete();
        if (!folder.exists) folder.create({ intermediates: true });
        for (const parent of parents) if (!parent.exists) parent.create({ intermediates: true });
        // Every copy settles before a failure clears the folder, so no copy lands in it afterwards.
        const copies = await Promise.allSettled(
          missing.map((item) => copyAsset(item.entry.module, item.entry.target, item.file)),
        );
        const failed = copies.find(
          (copy): copy is PromiseRejectedResult => copy.status === "rejected",
        );
        if (failed) throw failed.reason;
        await readyFile.write(version);
        return htmlFile.uri;
      } catch (error) {
        try {
          if (folder.exists) folder.delete();
        } catch {}
        throw error;
      }
    })().finally(() => {
      pending = null;
    });
    return pending;
  }

  return { cached, prepare, folder: folder.uri };
}
