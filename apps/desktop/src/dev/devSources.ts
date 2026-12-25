import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { isSharedWithMePath } from "@dohc/workspace-core";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { isDatasetDescriptor } from "../workspaces/datasetAddress";

type SourceAdapter = Pick<
  VersionedLiveAdapter,
  "captureSourceMetadata" | "hydrateCapturedSources" | "listTextFileMetadata" | "workspace"
>;

/** What one build read. A build reads each file once. */
export interface DevSources {
  adapter: SourceAdapter;
  /** Whether a file was saved after this build looked at it, so the build may hold files from both sides of a save. */
  stale(): Promise<boolean>;
  /** Whether the next build would read something else: a file this one looked at, or a file added or removed. */
  changed(): Promise<boolean>;
  /** The folders whose files decide the next build. */
  folders(): Promise<string[]>;
  /** The same for the same files with the same content. */
  digest(paths: readonly string[]): Promise<string>;
}

const MAX_FILES = 5_000;
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const missing = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");
const MISSING = "missing",
  LINK = "link";

/** Reads an app's files straight from `root`, for a build without the workspace engine. Follows no links. */
export function createDevSources(input: {
  root: string;
  appRoot: string;
  maxFiles?: number;
}): DevSources {
  const { root, appRoot, maxFiles = MAX_FILES } = input;
  const at = (path: string) => join(root, ...path.split("/"));
  const manifestPath = `${appRoot}/app.publish.json`;
  // The first look at a file is the one that counts: a save after it is a change, even if a later read saw it.
  const seen = new Map<string, string>();
  const files = new Map<string, Promise<{ bytes: Uint8Array; sha256: string }>>();
  let listed: string | undefined;

  async function stampOf(path: string): Promise<{ stamp: string; size: number }> {
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      try {
        const stats = await lstat(at(parts.slice(0, depth).join("/")), { bigint: true });
        if (stats.isSymbolicLink()) return { stamp: LINK, size: 0 };
        if (depth === parts.length)
          return stats.isFile()
            ? { stamp: `${stats.ino}:${stats.size}:${stats.mtimeNs}`, size: Number(stats.size) }
            : { stamp: MISSING, size: 0 };
      } catch (error) {
        // Reading a file that is there but can't be looked at says why.
        return { stamp: missing(error) ? MISSING : "unreadable", size: 0 };
      }
    }
    return { stamp: MISSING, size: 0 };
  }

  async function look(path: string) {
    const found = await stampOf(path);
    if (!seen.has(path)) seen.set(path, found.stamp);
    if (found.stamp === LINK)
      throw new Error(`${path} is a link. dohc-dev reads only real files. Copy the file there.`);
    if (found.stamp === MISSING)
      throw new Error(
        path === manifestPath
          ? `There is no app.publish.json in ${appRoot}. Add one that names the app's first file and its Collections.`
          : `${path} does not exist in ${root}. Paths in app.publish.json and --migration start at that folder. Use --root to choose another.`,
      );
    return found;
  }

  async function read(path: string) {
    let file = files.get(path);
    if (!file) {
      file = look(path).then(async () => {
        const bytes = await readFile(at(path));
        return { bytes, sha256: sha256(bytes) };
      });
      files.set(path, file);
    }
    return file;
  }

  /** The names in the app folder. `problem` says why they are not all of them, which only a build needs. */
  async function walk() {
    const names: string[] = [],
      folders: string[] = [];
    let link: string | undefined, problem: Error | undefined;
    const visit = async (folder: string): Promise<void> => {
      folders.push(at(folder));
      const entries = await readdir(at(folder), { withFileTypes: true }).catch((error: unknown) => {
        if (!missing(error)) problem ??= error as Error;
        return [];
      });
      for (const entry of entries) {
        if (names.length > maxFiles) return;
        const path = `${folder}/${entry.name}`;
        if (entry.name.startsWith(".") || !isShareablePath(path) || isSharedWithMePath(path))
          continue;
        if (entry.isDirectory()) await visit(path);
        else if (entry.isFile()) names.push(path);
        else if (entry.isSymbolicLink()) link ??= path;
      }
    };
    // The app's own folder can be gone, or a link by now.
    if ((await folderAbove(manifestPath)) === at(appRoot)) await visit(appRoot);
    if (names.length > maxFiles)
      problem = new Error(
        `${appRoot} has more than ${maxFiles} files. dohc-dev reads an app folder of up to ${maxFiles} files. Move what the app does not use out of it.`,
      );
    else if (link !== undefined)
      problem ??= new Error(
        `${link} is a link. dohc-dev reads only real files. Copy the file there, or move the link out of ${appRoot}.`,
      );
    names.sort();
    return { names, folders, problem, key: JSON.stringify([names, link]) };
  }

  /** The last real folder on the way to `path`. What is missing after it, or a link there, changes in it. */
  async function folderAbove(path: string) {
    let folder = root;
    for (const part of path.split("/").slice(0, -1)) {
      const next = join(folder, part);
      if (!(await lstat(next).catch(() => null))?.isDirectory()) break;
      folder = next;
    }
    return folder;
  }

  const inApp = (path: string) => path.startsWith(`${appRoot}/`);
  const entry = async (path: string, readsIt: boolean) => ({
    path,
    objectId: path,
    contentKind: "text" as const,
    sha256: readsIt ? (await read(path)).sha256 : "",
    byteLength: null,
    binarySha256: null,
    updatedAtMs: 0,
    latestMomentId: "",
    metadataOrigin: "disk",
    hasYdocMarker: false,
  });
  return {
    adapter: {
      // Collection addresses are remembered by this name. A new one for each build reads them again.
      workspace: randomUUID(),
      async listTextFileMetadata({ under }) {
        // Only Collection addresses ask about the whole workspace, after the build read each one it names.
        if (under === undefined)
          return Promise.all(
            [...files.keys()].filter(isDatasetDescriptor).map((path) => entry(path, true)),
          );
        const { names, problem, key } = await walk();
        listed ??= key;
        if (problem) throw problem;
        // Preparation uses the names, and this one file's digest. Reading a copy of it elsewhere would make
        // the copy a Collection of the app.
        return Promise.all(names.map((path) => entry(path, path === `${appRoot}/dataset.json`)));
      },
      async captureSourceMetadata({ workspaceId, versionId, paths, bounds }) {
        const sorted = [...new Set(paths)].sort();
        if (sorted.length > bounds.maxInputFiles)
          throw new Error(
            `The app has ${sorted.length} files. dohc builds up to ${bounds.maxInputFiles} files.`,
          );
        let total = 0;
        for (const path of sorted) total += (await look(path)).size;
        if (total > bounds.maxInputBytes)
          throw new Error(
            `${sorted.length === 1 ? sorted[0] : `The app's ${sorted.length} files`} ${sorted.length === 1 ? "is" : "are"} ${total} bytes. The limit is ${bounds.maxInputBytes} bytes.`,
          );
        const captured = [];
        for (const path of sorted) {
          const file = await read(path);
          captured.push({
            path,
            objectId: path,
            contentKind: isUtf8(file.bytes) ? ("text" as const) : ("binary" as const),
            sha256: file.sha256,
            byteLength: file.bytes.byteLength,
            latestMomentId: "",
          });
        }
        return {
          workspaceId,
          versionId,
          sourceDigest: sha256(
            JSON.stringify(captured.map((file) => [file.path, file.sha256, file.byteLength])),
          ),
          totalBytes: captured.reduce((sum, file) => sum + file.byteLength, 0),
          files: captured,
        };
      },
      async hydrateCapturedSources(metadata) {
        return Promise.all(
          metadata.files.map(async (file) => ({
            ...file,
            bytes: Uint8Array.from((await read(file.path)).bytes),
          })),
        );
      },
    },
    async folders() {
      // The folder that holds the app says when the app's own folder is replaced.
      const above = [appRoot, ...[...seen.keys()].filter((path) => !inApp(path))].map(folderAbove);
      return [...new Set([root, ...(await Promise.all(above)), ...(await walk()).folders])];
    },
    async digest(paths) {
      const found = await Promise.all(paths.map(async (path) => [path, (await read(path)).sha256]));
      return sha256(JSON.stringify(found));
    },
    async stale() {
      for (const [path, stamp] of seen) if ((await stampOf(path)).stamp !== stamp) return true;
      return false;
    },
    async changed() {
      return (listed !== undefined && (await walk()).key !== listed) || (await this.stale());
    },
  };
}
