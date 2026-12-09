import { Asset } from "expo-asset";
import { Directory, File, Paths } from "expo-file-system";
import { sketchAssets, sketchVersion } from "./sketchAssets.generated";

const folder = new Directory(Paths.cache, `sketch-${sketchVersion}`);
const htmlFile = new File(folder, "sketch.html");
// Written only after every asset is in place, so one check stands for all of them.
const readyFile = new File(folder, ".ready");
const files = sketchAssets.map((entry) => ({ entry, file: new File(folder, entry.target) }));
const parents = [
  ...new Set(
    sketchAssets.flatMap((entry) => {
      const slash = entry.target.lastIndexOf("/");
      return slash > 0 ? [entry.target.slice(0, slash)] : [];
    }),
  ),
].map((path) => new Directory(folder, path));
let pending: Promise<string> | null = null;

/** Synchronous check for an already-prepared sketch bundle on disk, so WebView can mount on frame 0. */
export function cachedSketchHtmlUri(): string | null {
  try {
    return folder.exists && readyFile.exists && htmlFile.exists ? htmlFile.uri : null;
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
  if (!sourceUri) throw new Error(`Missing sketch asset ${target}.`);
  await new File(sourceUri).copy(destination);
}

export function sketchHtmlUri(): Promise<string> {
  pending ??= (async () => {
    try {
      if (readyFile.exists && htmlFile.exists) return htmlFile.uri;
      if (!folder.exists) folder.create({ intermediates: true });
      for (const parent of parents) if (!parent.exists) parent.create({ intermediates: true });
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
      await readyFile.write(sketchVersion);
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

export const sketchFolderUri = folder.uri;
