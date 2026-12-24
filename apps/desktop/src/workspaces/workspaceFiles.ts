import {
  classifyPath,
  collisionVariantPlan,
  nameUnitFor,
  sameFsEntry,
  entryCharBudget,
  hasEngineIgnoredSegment,
  isReservedPath,
  trashEntryPlan,
  WINDOWS_MAX_PATH_CHARS,
  validateUserMaterializePath,
  validateUserReadPath,
  validateUserWritePath,
  type FsEntryIdentity,
} from "@dohc/workspace-core";
// The engine path floor is a CROSS-PROCESS security contract, not engine
// state: it has a deliberate Rust twin at crates/dohc-engine-files/src/policy.rs
// so a relay and a desktop cannot disagree about which paths hold secrets.
// It is imported directly rather than routed through the daemon because it is
// a pure string decision on fail-closed paths, called up to ~2,000 times per
// interaction here -- an RPC would add a failure mode where today there is none.
import {
  classifyEngineFilePath,
  classifyEngineFilePathForRead,
} from "@dohc/security-contract/engine-path-floor";
import {
  COLLECTION_SCHEMA_FILENAME,
  normalizeCollectionIcon,
} from "@dohc/workspace-contracts/collection";
import { parseCollectionSchema } from "@dohc/workspace-contracts/collection-values";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import {
  directoryMayContainListedFiles,
  matchesFileListingScope,
  workspaceDestinationError,
  type WorkspaceFileListingScope,
} from "@dohc/workspace-contracts/workspace-paths";
import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { atomicCreateFile } from "../atomicReplaceFile";
import { isOsMetadataSegment } from "@dohc/workspace-contracts/path-floor";
import {
  DROP_IMPORT_LIMITS,
  DROP_IMPORT_REFUSALS,
  IMPORT_COLLISION_RENAMES,
  IMPORT_SKIPS_LISTED,
} from "../ipc/channels";
import { isInside, isInsideOrUnknown } from "../security/pathContainment";
import { MAX_CANVAS_FILE_BYTES } from "./workspaceEngineCaptureLimits";
import { absentAsNull, diskSpelling } from "./diskSpelling";
import { storedEntryPath } from "./storedEntryPath";
import type { LocalStateWorkspace } from "./workspaceLocalState";
import { assertResolvedWorkspacePath } from "./workspaceRealPath";
import { refuseOnlyInICloud } from "./workspaceICloudOnly";
import { workspaceTrashForWrite } from "./workspaceTrash";
import { newFileTextLimitReason, utf8ByteLength } from "./workspaceTextLimits";
import type { ZipEntry } from "./zipWriter";

// Deepest already-existing ancestor of a (possibly not-yet-created) path —
// the part realpath can resolve, so we can check containment before mkdir.
export async function existingAncestor(path: string): Promise<string> {
  let current = path;
  for (;;) {
    try {
      return await realpath(current);
    } catch {
      const parent = dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}
import type { SkippedImportSource, WorkspaceFileEntry } from "../ipc/bridgeContract";

// Main-only listing metadata. Zod strips `contentIdentity` at the IPC boundary,
// while main-process indexes can use it to avoid rereading unchanged Markdown.
export interface WorkspaceFileListingEntry extends WorkspaceFileEntry {
  contentIdentity?: string;
}

// `shared-with-me` is intentionally visible: accepted shares materialize there
// for read/preview by local sites. Publishing or re-sharing those files remains
// gated by the explicit publish/share flow, not by local file preview.
// Head bytes read to find a markdown page's `icon` frontmatter. The icon is a
// short scalar near the top (id, title, icon priority order), so a small
// bounded read covers it without ever loading a whole document.
const MARKDOWN_ICON_HEAD_BYTES = 1024;
const COLLECTION_ICON_MAX_BYTES = 256 * 1024;
const TABLE_VIEWS_ICON_PATH =
  /^collection-views\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/i;

type IconSourceKind = "markdown" | "collection-yaml" | "table-views";

function iconSourceKind(path: string): IconSourceKind | null {
  if (/\.(md|markdown)$/i.test(path)) return "markdown";
  if (path.endsWith(`/${COLLECTION_SCHEMA_FILENAME}`)) return "collection-yaml";
  if (TABLE_VIEWS_ICON_PATH.test(path)) return "table-views";
  return null;
}

export function listedIconMaxBytes(path: string, markdownMaxBytes: number): number | null {
  const kind = iconSourceKind(path);
  if (kind === null) return null;
  return kind === "markdown" ? markdownMaxBytes : COLLECTION_ICON_MAX_BYTES;
}

export function extractListedFileIcon(path: string, text: string): string | undefined {
  const kind = iconSourceKind(path);
  if (!kind) return undefined;
  if (kind === "markdown") return extractFrontmatterIcon(text.slice(0, MARKDOWN_ICON_HEAD_BYTES));
  if (kind === "collection-yaml") {
    return normalizeCollectionIcon(parseCollectionSchema(text).schema.icon);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      (parsed as Record<string, unknown>).formatVersion !== 1
    ) {
      return undefined;
    }
    const icon = (parsed as Record<string, unknown>).icon;
    return typeof icon === "string" ? normalizeCollectionIcon(icon) : undefined;
  } catch {
    return undefined;
  }
}

// Minimal, dependency-free scan for `icon:` inside a leading `--- ... ---`
// frontmatter block. Intentionally not a full YAML parse: the buffer may be
// truncated mid-document, and we only want one short scalar. Exported for
// unit testing. Returns undefined when there is no leading frontmatter, the
// block closes before an icon, or the value is empty/comment-only.
export function extractFrontmatterIcon(head: string): string | undefined {
  const lines = head.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return undefined;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "---") return undefined;
    const match = /^icon:[ \t]*(.*)$/.exec(line);
    if (!match) continue;
    let value = (match[1] ?? "").trim();
    if (!value || value.startsWith("#")) return undefined;
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(" #");
      if (comment !== -1) value = value.slice(0, comment).trim();
    }
    return value.slice(0, 64) || undefined;
  }
  return undefined;
}

async function readBoundedText(
  absolutePath: string,
  size: number,
  maxBytes: number,
): Promise<string | undefined> {
  if (size > maxBytes) return undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(absolutePath, "r");
    const buffer = Buffer.alloc(Math.min(size, maxBytes) + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) return undefined;
    return buffer.subarray(0, total).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readIconForKind(
  absolutePath: string,
  size: number,
  kind: IconSourceKind,
): Promise<string | undefined> {
  if (kind === "markdown") return readMarkdownIcon(absolutePath);
  const text = await readBoundedText(absolutePath, size, COLLECTION_ICON_MAX_BYTES);
  if (text === undefined) return undefined;
  return extractListedFileIcon(
    kind === "collection-yaml"
      ? `a/${COLLECTION_SCHEMA_FILENAME}`
      : "collection-views/00000000-0000-4000-8000-000000000000/00000000-0000-4000-8000-000000000000.json",
    text,
  );
}

async function readMarkdownIcon(absolutePath: string): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(absolutePath, "r");
    const buffer = Buffer.alloc(MARKDOWN_ICON_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MARKDOWN_ICON_HEAD_BYTES, 0);
    return extractFrontmatterIcon(buffer.subarray(0, bytesRead).toString("utf8"));
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// Icon cache: readMarkdownIcon does an open+read+close per markdown file.
// Without a cache, a full re-listing (e.g. after every save, via the
// fs-watch -> refreshFiles path) re-pays that IO for the entire tree even
// when nothing changed. Keyed by absolute path + (mtimeMs, size) — a plain
// `stat` (one syscall) is enough to prove a file is unchanged and skip the
// far more expensive open/read/close. Bounded so a huge/rarely-restarted
// workspace can't grow this without limit; a simple insertion-order Map
// doubles as an LRU (delete+re-set moves an entry to the "most recent" end).
// Each walk caches only its first MAX_ICON_CACHE_ENTRIES icon sources, so it
// never evicts earlier entries; past 4,000 sources, the rest were read from
// disk on every walk. The bound sits well above a measured 5,205-file mature
// home so those files are cached too.
const MAX_ICON_CACHE_ENTRIES = 16_384;
type IconCacheEntry = { mtimeMs: number; size: number; icon: string | undefined };
const iconCache = new Map<string, IconCacheEntry>();

function rememberIcon(absolutePath: string, entry: IconCacheEntry): void {
  iconCache.delete(absolutePath);
  iconCache.set(absolutePath, entry);
  if (iconCache.size > MAX_ICON_CACHE_ENTRIES) {
    const oldest = iconCache.keys().next().value;
    if (oldest !== undefined) iconCache.delete(oldest);
  }
}

// Cache-checked wrapper around readMarkdownIcon. Never throws — a stat
// failure (e.g. a TOCTOU delete mid-walk) is treated as "no icon", matching
// readMarkdownIcon's own failure-tolerant contract.
async function getMarkdownListingMetadata(
  absolutePath: string,
  source: IconSourceKind | null,
  cacheNewIcon = true,
): Promise<IconCacheEntry | undefined> {
  let mtimeMs: number;
  let size: number;
  try {
    const st = await stat(absolutePath);
    // Round to whole milliseconds: some filesystems (observed via WSL bind
    // mounts) return a `mtimeMs` that jitters by a fraction of a millisecond
    // between two stats of a file whose timestamp was never touched, which
    // would otherwise cause a spurious cache miss on every single listing.
    mtimeMs = Math.round(st.mtimeMs);
    size = st.size;
  } catch {
    return undefined;
  }
  const cached = iconCache.get(absolutePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    rememberIcon(absolutePath, cached); // refresh LRU recency
    return cached;
  }
  const entry = {
    mtimeMs,
    size,
    icon: source ? await readIconForKind(absolutePath, size, source) : undefined,
  };
  if (source && (cacheNewIcon || cached)) rememberIcon(absolutePath, entry);
  return entry;
}

/** Refresh the same non-symlink paths admitted by the file listing. */
export async function getWorkspaceListingMetadata(
  rootPath: string,
  path: string,
): Promise<IconCacheEntry | undefined> {
  const validated = validateUserReadPath(path, { platform: process.platform });
  if (!validated.ok || hasEngineIgnoredSegment(path, process.platform)) return undefined;
  try {
    let absolute = rootPath;
    const segments = path.split("/");
    for (let index = 0; index < segments.length; index += 1) {
      absolute = join(absolute, segments[index]!);
      const entry = await lstat(absolute);
      if (
        entry.isSymbolicLink() ||
        (index < segments.length - 1 ? !entry.isDirectory() : !entry.isFile())
      )
        return undefined;
    }
    return await getMarkdownListingMetadata(absolute, iconSourceKind(path));
  } catch {
    return undefined;
  }
}

// The queues are process-wide: overlapping forced listings still stay at a
// small, predictable IO width instead of multiplying the limit per request.
// Directories and icons use separate lanes so a flat markdown-heavy directory
// cannot put every descendant readdir behind thousands of icon reads.
const LISTING_DIRECTORY_CONCURRENCY = 8;
const LISTING_MARKDOWN_ICON_CONCURRENCY = 8;
const LISTING_LOOKUP_CONCURRENCY = 8;

export function createBoundedTaskQueue(concurrency: number) {
  let active = 0;
  const waiting = new Set<() => void>();

  function startWaitingTasks(): void {
    while (active < concurrency) {
      const start = waiting.values().next().value;
      if (!start) return;
      waiting.delete(start);
      active += 1;
      start();
    }
  }

  return function run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      waiting.add(() => {
        void Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            startWaitingTasks();
          });
      });
      startWaitingTasks();
    });
  };
}

const runDirectoryRead = createBoundedTaskQueue(LISTING_DIRECTORY_CONCURRENCY);
const runMarkdownIconRead = createBoundedTaskQueue(LISTING_MARKDOWN_ICON_CONCURRENCY);
// A lookup names its files, so its reads don't wait behind those a walk has queued.
const runLookupRead = createBoundedTaskQueue(LISTING_LOOKUP_CONCURRENCY);

type ListingOptions = WorkspaceFileListingScope & {
  platform?: NodeJS.Platform;
  paths?: readonly string[];
  includeContentIdentity?: boolean;
};

export async function listFilePaths(rootPath: string, scope: WorkspaceFileListingScope = {}) {
  const { files } = await readListing(rootPath, scope, "paths");
  return files.map((file) => file.path);
}

/** The names directly in one folder. Opens no file, so a folder of thousands answers quickly. */
export function listFolder(rootPath: string, path: string) {
  return readListing(rootPath, { path, recursive: false }, "paths");
}

export function listFiles(rootPath: string, options: ListingOptions = {}) {
  return readListing(rootPath, options, "entries");
}

async function readListing(
  rootPath: string,
  options: ListingOptions,
  mode: "paths" | "entries",
): Promise<{ files: WorkspaceFileEntry[]; folders: string[] }> {
  const platform = options.platform ?? process.platform;
  const targets = options.paths === undefined ? null : new Set(options.paths);
  const readDirectory = targets ? runLookupRead : runDirectoryRead;
  const readIcon = targets ? runLookupRead : runMarkdownIconRead;
  const targetDirectories =
    targets === null
      ? null
      : new Set(
          [...targets].flatMap((path) => {
            const segments = path.split("/");
            return segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/"));
          }),
        );
  const entries: WorkspaceFileListingEntry[] = [];
  let iconSources = 0;
  // Directories ride along so empty folders stay visible in the explorer
  // tree (the walk already visits every dir — this is purely additive).
  const folders: string[] = [];

  async function walk(dir: string, prefix: string): Promise<void> {
    let dirents: Dirent[];
    try {
      dirents = await readDirectory(() => readdir(dir, { withFileTypes: true }));
    } catch (error) {
      // A folder dohc may not read stays listed, empty: opening it says so,
      // and the rest of the workspace lists as usual.
      const code = (error as NodeJS.ErrnoException).code;
      if (prefix && (code === "EACCES" || code === "EPERM")) return;
      throw error;
    }
    const pending: Promise<void>[] = [];
    for (const dirent of dirents) {
      const rel = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      // Never follow symlinks: a dir/file symlink could point outside the
      // workspace and leak names or recurse into foreign trees.
      if (hasEngineIgnoredSegment(rel, platform) || dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) {
        if (!targets && matchesFileListingScope(rel, options)) folders.push(rel);
        if (
          targetDirectories
            ? targetDirectories.has(rel)
            : directoryMayContainListedFiles(rel, options)
        ) {
          pending.push(walk(join(dir, dirent.name), rel));
        }
      } else if (dirent.isFile()) {
        if (targets ? !targets.has(rel) : !matchesFileListingScope(rel, options)) continue;
        const kind = classifyPath(rel).kind;
        const entry: WorkspaceFileListingEntry = { path: rel, kind };
        entries.push(entry);
        if (mode === "paths" || kind !== "file") continue;
        const iconSource = iconSourceKind(rel);
        if (
          iconSource !== null ||
          (options.includeContentIdentity === true && /\.mdx$/i.test(rel))
        ) {
          if (iconSource) iconSources += 1;
          const cacheNewIcon = iconSources <= MAX_ICON_CACHE_ENTRIES;
          pending.push(
            readIcon(() =>
              getMarkdownListingMetadata(join(dir, dirent.name), iconSource, cacheNewIcon),
            ).then((metadata) => {
              if (!metadata) return;
              if (options.includeContentIdentity === true) {
                entry.contentIdentity = `disk:${metadata.mtimeMs}:${metadata.size}`;
              }
              if (metadata.icon) entry.icon = metadata.icon;
            }),
          );
        }
      }
    }
    await Promise.all(pending);
  }

  await walk(rootPath, "");
  entries.sort((a, b) => a.path.localeCompare(b.path));
  folders.sort((a, b) => a.localeCompare(b));
  return { files: entries, folders };
}

// An existing file at the path is left as it is. By default the create then
// succeeds; with `exclusive` it rejects with the EEXIST error.
export class CreatedFileWriteError extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    super(`Created ${path}, but dohc could not finish writing it.`, { cause });
    this.name = "CreatedFileWriteError";
  }
}

function assertWorkspaceDestination(path: string): void {
  const error = workspaceDestinationError(path, process.platform);
  if (error) throw new Error(error);
}

/**
 * Checks a new file's path and size as createFile does and makes its folders.
 * Answers the path as spelled and normalized, and the real target it names.
 */
export async function prepareNewFile(
  rootPath: string,
  relativePath: string,
  initialText: string | Uint8Array,
): Promise<{ normalized: string; target: string }> {
  const validated = validateUserMaterializePath(relativePath, { platform: process.platform });
  if (validated.ok || validated.reason === "unsupported-name")
    assertWorkspaceDestination(relativePath);
  if (!validated.ok) {
    throw new Error(`Invalid file path (${validated.reason}): ${relativePath}`);
  }
  const observedBytes = typeof initialText === "string" ? utf8ByteLength(initialText) : 0;
  const tooLarge = newFileTextLimitReason(validated.normalized, observedBytes);
  if (tooLarge) throw new Error(tooLarge);
  const target = await newFileTarget(rootPath, relativePath, validated.normalized);
  return { normalized: validated.normalized, target };
}

export async function createFile(
  rootPath: string,
  relativePath: string,
  initialText: string | Uint8Array,
  options: { exclusive?: boolean } = {},
): Promise<string> {
  const { normalized, target } = await prepareNewFile(rootPath, relativePath, initialText);
  const handle = await open(target, "wx").catch((error: unknown) => {
    if (options.exclusive || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return null;
  });
  if (handle) {
    try {
      try {
        await handle.writeFile(initialText);
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw new CreatedFileWriteError(normalized, error);
    }
  }
  return normalized;
}

/**
 * Creates a new workspace file of any size and syncs it to disk before
 * returning. It never replaces a file: an existing path refuses with EEXIST.
 * The bytes reach the final name only complete, through a link from an
 * ignored temporary sibling, so a crash never leaves a cut-off file there.
 * A drive without hard links refuses: nothing is written to the final name.
 */
export async function createDurableFile(
  rootPath: string,
  relativePath: string,
  text: string,
  operations: Pick<NonNullable<Parameters<typeof atomicCreateFile>[3]>, "open" | "link"> = {},
): Promise<string> {
  const validated = validateUserMaterializePath(relativePath, { platform: process.platform });
  if (!validated.ok) {
    throw new Error(`Invalid file path (${validated.reason}): ${relativePath}`);
  }
  const created: { directory?: string } = {};
  const target = await newFileTarget(rootPath, relativePath, validated.normalized, created);
  const temporary = join(dirname(target), `.dohc-write-${process.pid}-${randomUUID()}.tmp`);
  const publish = operations.link ?? link;
  const linkWhole = (source: string, destination: string) =>
    publish(source, destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw error;
      throw new Error(
        "This drive can't save a recovery copy safely, so dohc saved nothing. Your kept edits stay on this computer.",
        { cause: error },
      );
    });
  if (
    !(await atomicCreateFile(target, text, 0o666, { ...operations, link: linkWhole, temporary }))
  ) {
    throw Object.assign(new Error(`EEXIST: file already exists, ${relativePath}`), {
      code: "EEXIST",
    });
  }
  // The file's own folder is synced; each folder this create made needs its entry synced in its parent.
  if (created.directory && process.platform !== "win32") {
    const top = dirname(created.directory);
    for (
      let folder = dirname(target);
      folder !== top && dirname(folder) !== folder;
      folder = dirname(folder)
    ) {
      const handle = await open(dirname(folder), "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
  }
  return validated.normalized;
}

async function newFileTarget(
  rootPath: string,
  relativePath: string,
  normalized: string,
  created?: { directory?: string },
): Promise<string> {
  const absolute = join(rootPath, normalized);
  // Lexical validation can't see symlinks, and it read the path as SPELLED.
  // Both questions get asked of the real path before mkdir, so a symlinked
  // ancestor can neither have directories created through it nor name a
  // reserved area under an ordinary name.
  const { resolvedAbsolute: target } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: absolute,
    spelled: relativePath,
    label: "File path",
    access: "write",
  });
  const realRoot = await realpath(rootPath);
  if (!isInside(realRoot, await existingAncestor(dirname(target)))) {
    throw new Error(`Invalid file path (escapes workspace): ${relativePath}`);
  }
  const directory = await mkdir(dirname(target), { recursive: true });
  if (created && directory) created.directory = directory;
  // Re-check after mkdir (the resolved parent now exists) as belt-and-braces;
  // wx + O_EXCL additionally prevents a final-segment symlink from escaping.
  if (!isInside(realRoot, await realpath(dirname(target)))) {
    throw new Error(`Invalid file path (escapes workspace): ${relativePath}`);
  }
  return target;
}

// Import outcome: what landed (workspace-relative paths, destination prefix
// included) plus which sources could not land and why — callers surface
// both, so an import is never silently smaller than what the user handed us.
//
// `stop` means a copy failed and the import stopped there. `interrupted`
// adds that some files landed first: importing the same sources again would
// copy those a second time under collision names, so callers name what
// landed.
export interface ImportCopyOutcome {
  imported: string[];
  skipped: number;
  skippedSources?: SkippedImportSource[];
  interrupted?: true;
  stop?: ImportStop;
  // Dropped folders that landed, when any did.
  folders?: string[];
}

export type ImportSkipReason = SkippedImportSource["reason"];

// The sources an import leaves out. Each one counts, and the first
// IMPORT_SKIPS_LISTED keep their path and reason.
export class ImportSkips {
  private count = 0;
  private readonly listed: SkippedImportSource[] = [];

  add(path: string, reason: ImportSkipReason, bytes?: number): void {
    this.count += 1;
    if (this.listed.length < IMPORT_SKIPS_LISTED)
      this.listed.push({ path, reason, ...(bytes !== undefined ? { bytes } : {}) });
  }

  outcome(): Pick<ImportCopyOutcome, "skipped" | "skippedSources"> {
    return this.count === 0
      ? { skipped: 0 }
      : { skipped: this.count, skippedSources: [...this.listed] };
  }
}

// Which file stopped an import, and why. A filesystem failure carries its
// error code and raw text, for callers to put in the person's words and in a
// report. A refusal dohc makes itself carries its kind as `refusal`, and
// callers word it, so every file name in the text is shortened the same way.
export interface ImportStop {
  file: string;
  code?: string;
  detail?: string;
  refusal?: "dangling-link" | "changed";
}

// The longest error text an import result carries; the IPC contract holds
// the same bound.
export const IMPORT_STOP_TEXT_MAX_CHARS = 500;

// Resolve + validate an import destination folder ("" / undefined = workspace
// root). The folder must be a user-writable workspace-relative path (traversal
// and reserved names refused by validateUserWritePath), must already exist as
// a real directory — imports target folders the user can see, never mkdir —
// and must be symlink-free: the final component by lstat, any ancestor by the
// realpath containment check (a symlinked folder must not teleport an import
// outside the workspace).
export async function resolveImportDestination(
  rootPath: string,
  targetDir: string | undefined,
): Promise<{ absDir: string; relDir: string }> {
  const realRoot = await realpath(rootPath);
  if (targetDir === undefined || targetDir === "") {
    return { absDir: realRoot, relDir: "" };
  }
  const validated = validateUserMaterializePath(targetDir, { platform: process.platform });
  if (!validated.ok) {
    throw new Error(`Invalid import destination (${validated.reason}): ${targetDir}`);
  }
  // Every component must be a real directory — lstat refuses a symlink at
  // any depth, not just the final one. An ancestor symlink that resolves
  // inside the workspace would otherwise smuggle the import into a tree the
  // lexical check never saw (e.g. link -> shared-with-me puts "link/alex"
  // imports into the reserved projection). Workspace-internal destinations
  // have no legitimate ancestor symlinks (unlike macOS system paths on the
  // drag-in SOURCE side), so strict refusal costs nothing.
  let absDir = realRoot;
  for (const segment of validated.normalized.split("/")) {
    absDir = join(absDir, segment);
    const linkStat = await lstat(absDir).catch(() => null);
    if (!linkStat || linkStat.isSymbolicLink() || !linkStat.isDirectory()) {
      throw new Error(`Import destination is not a workspace folder: ${validated.normalized}`);
    }
  }
  const realDir = await realpath(absDir);
  if (!isInside(realRoot, realDir)) {
    throw new Error(`Import destination escapes the workspace: ${validated.normalized}`);
  }
  // The real spelling, so each create can check its folder is still this one.
  return { absDir: realDir, relDir: validated.normalized };
}

// "report.md" + attempt 2 -> "report (2).md", longest first. The naming rule
// is shared with the trash, because it is the same rule: fit the component in
// the platform's unit, and keep a shorter candidate for the composed-path
// limit where one applies. Without that second rung a colliding multibyte name
// in a deep folder composes past MAX_PATH and copyFile answers ENOENT, which
// aborts the whole import.
function collisionVariants(name: string, attempt: number, maxEntryChars: number): string[] {
  return collisionVariantPlan(name, attempt, {
    unit: nameUnitFor(process.platform),
    maxEntryChars,
  });
}

/**
 * The same naming rule, for a caller that has to ask whether a name is taken
 * rather than have `copyFile` refuse it.
 *
 * A share view's import writes its engine store, so it cannot discover a
 * collision through COPYFILE_EXCL. It asks `taken` instead, and gets the
 * ladder the disk copy walks: the name itself, then `name (2).ext`, and
 * shorter spellings only where a composed-path limit applies. Returns null
 * when the collision budget runs out — the same answer that counts a source
 * as skipped in `copyWithoutOverwrite`.
 *
 * `taken` is asynchronous because the honest answer comes from the
 * filesystem: where the filesystem folds case, `Note.md` and `note.md` are one
 * file, and only the filesystem knows that.
 */
export async function importNameFor(
  name: string,
  absDir: string,
  taken: (candidate: string) => Promise<boolean>,
): Promise<string | null> {
  const maxEntryChars = entryCharBudget(absDir, process.platform);
  for (let attempt = 1; attempt <= IMPORT_COLLISION_RENAMES + 1; attempt += 1) {
    const candidates = attempt === 1 ? [name] : collisionVariants(name, attempt, maxEntryChars);
    for (const candidate of candidates) {
      if (!(await taken(candidate))) return candidate;
    }
  }
  return null;
}

/**
 * Could this copy failure be about the name being too long? Exported for unit
 * testing, as `extractFrontmatterIcon` above is: neither an ENOENT from a
 * vanished source nor a real MAX_PATH refusal is arrangeable on demand in that
 * suite, and getting the two confused is the whole point.
 *
 * `maxEntryChars` must be the same budget that shaped the candidate list. An
 * earlier revision compared the composed path against `WINDOWS_MAX_PATH_CHARS`
 * directly, with no platform check anywhere in the copy loop -- so on macOS and
 * Linux, where a 259-character path is ordinary, a genuinely missing source
 * read as a length refusal, walked the shorter rungs, and was counted as
 * skipped instead of aborting the batch. Two copies of one fact, disagreeing.
 *
 * "Could" is as far as arithmetic gets for ENOENT, so the copy loop asks the
 * filesystem first and only reaches here when both ends are there. See
 * `classifyCopyEnoent`.
 */
export function couldBeLengthRefusal(
  code: string | undefined,
  candidate: string,
  maxEntryChars: number,
): boolean {
  // Says so outright, on every platform.
  if (code === "ENAMETOOLONG") return true;
  // Windows reports an over-long path as ENOENT. So does a missing source,
  // everywhere -- so ENOENT can only be about length where a composed-path
  // limit actually applies and this name exceeds it. Off Windows the budget is
  // Infinity and this is never true.
  return code === "ENOENT" && candidate.length > maxEntryChars;
}

type CopyEnoent = "danglingLink" | "unexplained";

/**
 * What one probe established about one end. Exported for unit testing, as
 * `classifyLadderProbe` below is: an EACCES or EIO on the probe is not
 * arrangeable in that suite, and it is the case that carries the defect.
 *
 * "unknown" is not "absent". Only ENOENT and ENOTDIR say a path is not there.
 * EACCES, EIO and the rest say dohc could not look -- and "the file it points
 * to is missing", written on that evidence, names a file that is fine.
 */
export function classifyEndProbe(
  probe: { looked: true } | { looked: false; code: string | undefined },
): "there" | "absent" | "unknown" {
  if (probe.looked) return "there";
  return probe.code === "ENOENT" || probe.code === "ENOTDIR" ? "absent" : "unknown";
}

async function probeEnd(path: string) {
  return classifyEndProbe(
    await stat(path).then(
      () => ({ looked: true as const }),
      (error: unknown) => ({
        looked: false as const,
        code: (error as NodeJS.ErrnoException).code,
      }),
    ),
  );
}

async function classifyCopyEnoent(source: string, absDir: string): Promise<CopyEnoent | null> {
  const [sourceProbe, dirProbe] = await Promise.all([probeEnd(source), probeEnd(absDir)]);
  if (dirProbe !== "there") return "unexplained";
  if (sourceProbe === "there") return null;
  if (sourceProbe === "unknown") return "unexplained";
  // Say which nothing the source resolved to. A dangling link is still at the
  // path the user picked, so "no such file" alone sends them to look at
  // something they can plainly see.
  const link = await lstat(source).then(
    (entry) => entry.isSymbolicLink(),
    () => false,
  );
  if (!link) return "unexplained";
  // The link this lstat saw need not be the one the probe missed -- something
  // can put a working link back at that path in between. So ask again, and
  // claim a missing target only while there still is one.
  const target = await probeEnd(source);
  if (target === "there") return null;
  return target === "absent" ? "danglingLink" : "unexplained";
}

// The user picked a link to nothing. A bare ENOENT would name a path that is
// still right there, so the import stops as a refusal of its own, and the
// renderer says which part is missing and what to do.
class DanglingLinkError extends Error {
  constructor(source: string, options: { cause: unknown }) {
    super(`The symbolic link ${basename(source)} points to a missing file.`, options);
  }
}

// Why a trash ladder stopped before its next rung. Three outcomes, not two:
// "dohc could not check" is a different fact from "something changed it", and
// reporting the second when only the first was established is the same defect
// this file's delete path was fixed for -- a confident claim on no evidence.
type LadderStop = "gone" | "replaced" | "unchecked";

/**
 * The decision, separated from the I/O. Exported for unit testing, as
 * extractFrontmatterIcon above is: an EACCES on the second look is not
 * arrangeable in this suite, and it is the case that carries the defect.
 *
 * `null` means "same entry, carry on".
 */
export function classifyLadderProbe(
  started: FsEntryIdentity | null,
  probe: { looked: true; now: FsEntryIdentity } | { looked: false; code: string | undefined },
): LadderStop | null {
  // No starting identity means there is nothing to compare against, so the
  // question cannot be answered rather than answered "changed".
  if (!started) return "unchecked";
  // Only ENOENT means absence. EACCES, EIO and the rest establish nothing
  // about the path -- they establish that dohc could not look.
  if (!probe.looked) return probe.code === "ENOENT" ? "gone" : "unchecked";
  const identity = sameFsEntry(started, probe.now);
  if (identity === "same") return null;
  return identity === "replaced" ? "replaced" : "unchecked";
}

async function ladderStop(
  target: string,
  started: FsEntryIdentity | null,
): Promise<LadderStop | null> {
  const probe = await lstat(target, { bigint: true }).then(
    (now) => ({ looked: true as const, now }),
    (error: unknown) => ({
      looked: false as const,
      code: (error as NodeJS.ErrnoException).code,
    }),
  );
  return classifyLadderProbe(started, probe);
}

function ladderStopReason(name: string, stop: LadderStop): string {
  switch (stop) {
    case "gone":
      return `dohc did not move ${name} to the trash. ${name} is no longer at that path: something else moved or deleted it.`;
    case "replaced":
      return `dohc did not move ${name} to the trash. A different entry is at that path now: something replaced it while dohc worked.`;
    case "unchecked":
      return `dohc did not move ${name} to the trash. dohc could not check that path, so it stopped rather than move something it could not identify.`;
  }
}

async function copyWithoutOverwrite(
  source: string,
  absDir: string,
  name: string,
  place: (target: string) => Promise<unknown>,
): Promise<string | { skip: "too-long" | "taken" }> {
  // One budget, used both to shape the candidates and to classify a failure.
  // Two copies of this fact can disagree, and did.
  const maxEntryChars = entryCharBudget(absDir, process.platform);
  for (let attempt = 1; attempt <= IMPORT_COLLISION_RENAMES + 1; attempt += 1) {
    // Longest first, exactly as the trash ladder does: a shorter name is used
    // only once the platform has actually refused the longer one for length.
    const candidates = attempt === 1 ? [name] : collisionVariants(name, attempt, maxEntryChars);
    for (const [rung, candidate] of candidates.entries()) {
      const target = join(absDir, candidate);
      await assertRealParent(target);
      try {
        await place(target);
        return candidate;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // EEXIST is the collision itself: take the next attempt NUMBER, not a
        // shorter spelling of this one.
        if (code === "EEXIST") break;
        // ENOENT is the one code that also means something vanished, so ask
        // before any arithmetic reads it as length. A missing source or
        // destination folder is a real failure and must surface, not be
        // shortened into a skip.
        if (code === "ENOENT") {
          const enoent = await classifyCopyEnoent(source, absDir);
          if (enoent === "danglingLink") {
            throw new DanglingLinkError(source, { cause: error });
          }
          if (enoent) throw error;
        }
        if (!couldBeLengthRefusal(code, candidate, maxEntryChars)) throw error;
        // No shorter rung left: a name this filesystem cannot hold skips the
        // source instead of aborting the batch.
        if (rung === candidates.length - 1) return { skip: "too-long" };
      }
    }
  }
  return { skip: "taken" };
}

// Imports copy external files by basename into a destination folder inside
// the workspace (default: the root). Existing files are never overwritten;
// a name collision retries as "name (2).ext" so imports are additive and
// lossless — a source only counts as skipped when its basename cannot be
// saved or the collision budget runs out. A dropped file or folder lands the
// same way, and is copied only while it is still what the drag-in screen saw.
// Trusts a path string: copyFile follows symlinks and this does no lstat.
// Strings come only from the main-process file-dialog import (paths the user
// picked in a native dialog). The UNtrusted entrypoint (renderer-supplied OS
// drag-in) is importDroppedPaths, whose screen hands over DroppedSources —
// never wire renderer input straight into here as strings.
// `skips` holds what the drag-in screen already left out.
// Why an import leaves a file out for its size, or null.
export type SizeSkip = (path: string, bytes: number) => ImportSkipReason | null;

// A file this can't read is left for the copy to report. A picked file's link
// is followed, as its copy is.
async function skipForSize(path: string, sizeSkip: SizeSkip | undefined, follow = false) {
  if (!sizeSkip) return null;
  try {
    const info = await (follow ? stat(path) : lstat(path));
    const reason = info.isFile() ? sizeSkip(path, info.size) : null;
    return reason && { reason, bytes: info.size };
  } catch {
    return null;
  }
}

/** Whether an import would bring in a file `wanted` names by its path and size. */
export async function importHolds(
  sources: readonly ImportSource[],
  wanted: (path: string, bytes: number) => boolean,
): Promise<boolean> {
  const matches = async (path: string, follow: boolean) => {
    const info = await (follow ? stat(path) : lstat(path)).catch(() => null);
    return !!info?.isFile() && wanted(path, info.size);
  };
  for (const source of sources) {
    if (typeof source === "string") {
      if (await matches(source, true)) return true;
    } else if (source.entries === null) {
      if (await matches(source.source, false)) return true;
    } else {
      for (const entry of source.entries)
        if (!entry.folder && (await matches(join(source.source, entry.path), false))) return true;
    }
  }
  return false;
}

// `sizeSkip` leaves a file out before it is copied, such as one a canvas
// could not place.
export async function copyIntoWorkspace(
  rootPath: string,
  sources: readonly ImportSource[],
  targetDir?: string,
  skips = new ImportSkips(),
  sizeSkip?: SizeSkip,
): Promise<ImportCopyOutcome> {
  const { absDir, relDir } = await resolveImportDestination(rootPath, targetDir);
  const imported: string[] = [];
  const folders: string[] = [];
  const landedPath = (path: string) => (relDir === "" ? path : `${relDir}/${path}`);
  const landedFolders = () => (folders.length > 0 ? { folders } : {});
  for (const source of sources) {
    const sourcePath = typeof source === "string" ? source : source.source;
    const name = basename(sourcePath);
    const unusable = nameSkip(landedPath(name));
    if (unusable !== null) {
      skips.add(name, unusable);
      continue;
    }
    if (typeof source === "string" || source.entries === null) {
      const skip = await skipForSize(sourcePath, sizeSkip, typeof source === "string");
      if (skip) {
        skips.add(name, skip.reason, skip.bytes);
        continue;
      }
    }
    // The file a failure names: the dropped item, or the entry inside it.
    let current = name;
    let landed: Awaited<ReturnType<typeof copyWithoutOverwrite>>;
    try {
      if (typeof source === "string") {
        landed = await copyWithoutOverwrite(sourcePath, absDir, name, (target) =>
          copyPickedFile(sourcePath, target),
        );
      } else if (source.entries === null) {
        landed = await copyWithoutOverwrite(sourcePath, absDir, name, (target) =>
          copyDroppedFile(sourcePath, source.identity, target, undefined),
        );
      } else {
        await verifyDroppedFolder(sourcePath, source.identity);
        landed = await copyWithoutOverwrite(sourcePath, absDir, name, (target) => mkdir(target));
        if (typeof landed === "string") {
          folders.push(landedPath(landed));
          // The folder is new, so nothing inside it can collide.
          for (const entry of source.entries) {
            current = `${landed}/${entry.path}`;
            const from = join(sourcePath, entry.path);
            if (entry.folder) {
              await verifyDroppedFolder(from, entry.identity);
              await assertRealParent(join(absDir, current));
              await mkdir(join(absDir, current));
            } else {
              const skip = await skipForSize(from, sizeSkip);
              if (skip) {
                skips.add(`${name}/${entry.path}`, skip.reason, skip.bytes);
                continue;
              }
              await copyDroppedFile(
                from,
                entry.identity,
                join(absDir, current),
                droppedEntryParent(source, entry),
              );
              imported.push(landedPath(current));
            }
          }
        }
      }
    } catch (error) {
      // The import stops at the first failed copy. Files already copied
      // stay, and the result names them.
      const code = (error as NodeJS.ErrnoException).code;
      const text = (error instanceof Error ? error.message : String(error))
        .trim()
        .slice(0, IMPORT_STOP_TEXT_MAX_CHARS);
      const stop: ImportStop = {
        file: current,
        ...(error instanceof DanglingLinkError
          ? { refusal: "dangling-link" as const }
          : error instanceof ImportPathChangedError
            ? { refusal: "changed" as const }
            : typeof code === "string" && code
              ? { code }
              : {}),
        ...(text ? { detail: text } : {}),
      };
      return {
        imported,
        ...skips.outcome(),
        // Folders that landed are progress too: the same drop again would
        // land beside them.
        ...(imported.length > 0 || folders.length > 0 ? { interrupted: true as const } : {}),
        stop,
        ...landedFolders(),
      };
    }
    if (typeof landed !== "string") {
      skips.add(name, landed.skip);
      continue;
    }
    if (typeof source === "string" || source.entries === null) imported.push(landedPath(landed));
  }
  return { imported, ...skips.outcome(), ...landedFolders() };
}

// Why a destination path cannot land as named, or null when it can. A name
// the validator rewrites, such as cfg%2fevil or cfg\evil into cfg/evil, would
// land somewhere other than the folder dohc checked, through any link
// already there. Callers check each name below a folder that already
// passed, so a refusal is about the last name.
export function nameSkip(path: string): ImportSkipReason | null {
  const validated = validateUserMaterializePath(path, { platform: process.platform });
  if (validated.ok) return validated.normalized === path ? null : "name";
  if (validated.reason === "unsupported-name") return "windows-name";
  if (validated.reason !== "reserved") return "name";
  if (isReservedPath(path)) return "dohc-name";
  // A name reserved only once rewritten, such as cfg%2f.git, is a spelling.
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (!hasEngineIgnoredSegment(name, process.platform)) return "name";
  return isOsMetadataSegment(name) ? "system-file" : "left-out";
}

// An entry of a dropped folder: its path below the folder, and the identities
// lstat gave it and the folder it sits in when the screen saw it.
export interface DroppedEntry {
  path: string;
  folder: boolean;
  identity: FsEntryIdentity;
  parent: FsEntryIdentity;
}

// A dropped file or folder after the screen: its real path, the identity
// lstat gave it, and for a folder the entries below it, each folder before
// its contents. A file has no entries.
export interface DroppedSource {
  source: string;
  identity: FsEntryIdentity;
  entries: DroppedEntry[] | null;
}

// What an import copies: a path the file dialog picked, or a screened drop.
export type ImportSource = string | DroppedSource;

// A file or folder the import checked is no longer what it checked: a
// dropped one replaced by a link, or a destination folder replaced the same
// way. Nothing is copied from it or into it.
export class ImportPathChangedError extends Error {
  constructor(path: string, options?: { cause: unknown }) {
    super(`${basename(path)} changed after dohc checked it.`, options);
  }
}

// A screened folder: where it is and what the screen saw there.
export interface DroppedFolderCheck {
  path: string;
  identity: FsEntryIdentity;
}

export function droppedEntryParent(source: DroppedSource, entry: DroppedEntry): DroppedFolderCheck {
  const at = entry.path.lastIndexOf("/");
  return {
    path: at < 0 ? source.source : join(source.source, entry.path.slice(0, at)),
    identity: entry.parent,
  };
}

// A screened folder is still the folder the screen saw, at the real path the
// screen joined, so no link stands in for it or for a folder inside the drop
// above it. The dropped item's own real path is fixed when the screen first
// sees it, after the check on the links that lead to it. Node has no openat,
// so every check sits next to the step it guards: a folder swapped and put
// back between two adjacent calls is the window left.
export async function verifyDroppedFolder(path: string, identity: FsEntryIdentity): Promise<void> {
  const now = await lstat(path, { bigint: true });
  if (
    !now.isDirectory() ||
    sameFsEntry(identity, now) !== "same" ||
    !samePath(await realpath(path), path)
  ) {
    throw new ImportPathChangedError(path);
  }
}

// The same path as this filesystem spells it. HFS+ stores names decomposed,
// so on macOS a folder dohc made from a composed name such as Café reads back
// as Cafe plus a combining accent.
function samePath(real: string, expected: string): boolean {
  return process.platform === "darwin"
    ? real.normalize("NFD") === expected.normalize("NFD")
    : real === expected;
}

// The folder a create lands in is still the real folder dohc made or checked.
// The create resolves its path again, so a link put there would carry it out
// of the workspace.
async function assertRealParent(target: string): Promise<void> {
  const parent = dirname(target);
  if (!samePath(await realpath(parent), parent)) throw new ImportPathChangedError(parent);
}

// Opens a screened file only while it is still the file the screen saw.
// O_NOFOLLOW refuses a link put in its place, O_NONBLOCK keeps a FIFO from
// holding the open, and the identity of the open handle must match the scan.
// The folder it sits in is checked again after the open, before any read.
export async function openDroppedFile(
  path: string,
  identity: FsEntryIdentity,
  parent: DroppedFolderCheck | undefined,
): Promise<FileHandle> {
  let handle: FileHandle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP")
      throw new ImportPathChangedError(path, { cause: error });
    throw error;
  }
  try {
    const now = await handle.stat({ bigint: true });
    if (!now.isFile() || sameFsEntry(identity, now) !== "same")
      throw new ImportPathChangedError(path);
    if (parent) await verifyDroppedFolder(parent.path, parent.identity);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// Copies from the handle the identity check opened into a file this creates,
// so nothing reopens the source path. The copy keeps the file's permissions.
// A copy that fails removes the file it created, so no part of a file is left
// for the person to find, and the failure stays the one reported.
async function copyDroppedFile(
  path: string,
  identity: FsEntryIdentity,
  target: string,
  parent: DroppedFolderCheck | undefined,
): Promise<void> {
  const from = await openDroppedFile(path, identity, parent);
  try {
    await assertRealParent(target);
    await copyOpenedFile(from, target);
  } finally {
    await from.close();
  }
}

// Copies an open file, at the size it has now, into one this creates.
async function copyOpenedFile(from: FileHandle, target: string): Promise<void> {
  const { size } = await from.stat();
  const to = await open(target, "wx");
  const created = await to.stat({ bigint: true }).catch(() => null);
  try {
    // The folder scan can look before the copy ends. At its full size, a file
    // too large to sync never passes for a small one.
    const large = size > MAX_CANVAS_FILE_BYTES;
    if (large) await to.truncate(size);
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let copied = 0;
    while (copied < size) {
      const { bytesRead: read } = await from.read(
        buffer,
        0,
        Math.min(buffer.length, size - copied),
      );
      if (read === 0) break;
      // A write can take fewer bytes than it was given.
      for (let written = 0; written < read;) {
        written += (await to.write(buffer, written, read - written)).bytesWritten;
      }
      copied += read;
    }
    // The source can shrink while it is copied.
    if (large && copied < size) await to.truncate(copied);
    await to.chmod(Number((await from.stat()).mode) & 0o777);
    await to.close();
  } catch (error) {
    await to.close().catch(() => undefined);
    // Only the file this copy created, never one put at its path since.
    const now = await lstat(target, { bigint: true }).catch(() => null);
    if (created && now && sameFsEntry(created, now) === "same")
      await unlink(target).catch(() => undefined);
    throw error;
  }
}

// A picked file's link is followed, as copyFile follows it.
async function copyPickedFile(path: string, target: string): Promise<void> {
  if ((await stat(path)).size <= MAX_CANVAS_FILE_BYTES)
    return copyFile(path, target, constants.COPYFILE_EXCL);
  const from = await open(path);
  try {
    await copyOpenedFile(from, target);
  } finally {
    await from.close();
  }
}

// OS drag-in import: the screen below, then the picker-grade copy — the
// same basename-only, never-overwriting `copyIntoWorkspace` the import dialog
// uses. A share view runs the same screen and writes its engine store through
// ShareViewFiles instead.
export async function importDroppedPaths(
  rootPath: string,
  absolutePaths: string[],
  registeredRoots: string[],
  targetDir?: string,
  sizeSkip?: SizeSkip,
): Promise<ImportCopyOutcome> {
  const { relDir } = await resolveImportDestination(rootPath, targetDir);
  const screened = await screenDroppedPaths(absolutePaths, registeredRoots, relDir);
  return copyIntoWorkspace(rootPath, screened.usable, targetDir, screened.skips, sizeSkip);
}

// Whether a real path is inside any `.dohc` folder, registered or not. What
// such a folder holds, such as a protected file's kept change, is workspace
// data and never lands as an ordinary file. Only Windows separates folders
// with a backslash; elsewhere it is part of a name.
export function inDohcFolder(realPath: string): boolean {
  return realPath
    .split(process.platform === "win32" ? /[\\/]/ : "/")
    .some((part) => part.toLowerCase() === ".dohc");
}

// The import dialog's picks are the person's own choice, so they copy as the
// dialog names them, except a pick inside a `.dohc` folder. The check reads
// the real path, so a link above the pick cannot hide it. A pick that cannot
// be resolved stays, and the copy reports its own failure.
export async function screenPickedPaths(
  absolutePaths: readonly string[],
): Promise<{ usable: string[]; skips: ImportSkips }> {
  const usable: string[] = [];
  const skips = new ImportSkips();
  for (const source of absolutePaths) {
    const real = await realpath(source).catch(() => source);
    if (inDohcFolder(real)) {
      skips.add(basename(source) || source, "workspace-data");
      continue;
    }
    usable.push(source);
  }
  return { usable, skips };
}

// The drag-in screen, exported because a share view's import needs the same
// one before it writes its engine store — the destination differs, the trust
// question does not. `relDir` is the validated destination folder, so each
// name is checked where it will land. `skips` holds the sources it dropped
// and why: the user handed them over and deserves to see they did not land,
// same as a collision-budget skip inside the copy.
//
// Trust differs from copyIntoWorkspace's dialog path: the renderer supplies
// these absolute source paths (webUtils.getPathForFile in the preload), and
// no main-process file dialog minted them. A compromised renderer could forge
// the IPC array and name any readable file (e.g. ~/.ssh/id_rsa) to have it
// copied into a possibly cloud-synced workspace. A genuine drag may include
// any file the user owns, so location is not gated. These bounds apply:
//   - count is capped here (not just at the zod boundary), and larger caps
//     count every entry inside a dropped folder, landed or left out;
//   - only real regular files and folders import. A final-component symlink
//     is refused before it is followed (lstat the original source, never
//     realpath-then-isFile, which would promote a planted symlink-to-secret
//     under the link's own name); special files are skipped, and a folder's
//     walk never follows a link inside it;
//   - every entry keeps the identity lstat gave it, so a file or folder
//     another process swaps for a link after the screen is never copied;
//   - a source whose canonical path is inside any `.dohc` folder, or inside a
//     registered workspace's `.dohc` wherever a link puts it, is refused (the
//     check runs on realpath(source), so an ancestor symlink cannot carry a
//     metadata source past it);
//   - a link on the way to a dropped item must belong to root or to this
//     user. Another user's link, such as `/Users/Shared/evil/proj ->
//     /Users/victim`, could otherwise turn a drop of `evil/proj/Documents`
//     into this user's own Documents. Root owns the system links, such as
//     macOS /tmp -> /private/tmp, so drags through them import.
// Accepted residuals: a link this user or root owns still leads where it
// leads, and another user's link can be swapped in and out around the
// screen's adjacent checks. Windows has no owner to compare here. A visible
// import-confirm quarantine would close them and is deferred.
export async function screenDroppedPaths(
  absolutePaths: string[],
  registeredRoots: string[],
  relDir: string,
  options?: { onSecretSkipped?: (path: string) => void },
): Promise<{ usable: DroppedSource[]; skips: ImportSkips }> {
  // Defense in depth beyond the zod cap (bridgeContract): the handler refuses
  // an over-long batch itself, so a code path that ever reaches here without
  // the schema (a future internal caller, a test) still cannot flood the import.
  if (absolutePaths.length > DROP_IMPORT_LIMITS.items) throw new Error(DROP_IMPORT_REFUSALS.items);
  const realMetadataRoots: string[] = [];
  for (const root of registeredRoots) {
    try {
      const realRoot = await realpath(root);
      realMetadataRoots.push(await realpath(join(realRoot, ".dohc")));
    } catch {
      // A deleted workspace or missing metadata directory cannot contain a
      // metadata source.
    }
  }
  const usable: DroppedSource[] = [];
  const skips = new ImportSkips();
  // What the drop would land, and what its folders hold that it leaves out.
  // A drop over either cap is refused before anything is copied, never
  // imported in part.
  let landing = 0;
  let leftOut = 0;
  const count: DropCount = {
    land: () => {
      landing += 1;
      if (landing > DROP_IMPORT_LIMITS.entries) throw new Error(DROP_IMPORT_REFUSALS.entries);
    },
    leaveOut: () => {
      leftOut += 1;
      if (leftOut > DROP_IMPORT_LIMITS.skipped) throw new Error(DROP_IMPORT_REFUSALS.skipped);
    },
  };
  const prefix = relDir === "" ? "" : `${relDir}/`;
  for (const source of absolutePaths) {
    const name = basename(source) || source;
    const screened = isAbsolute(source)
      ? await screenDroppedSource(source, realMetadataRoots)
      : "unreadable";
    if (typeof screened === "string") {
      skips.add(name, screened);
      continue;
    }
    const destination = `${prefix}${basename(screened.source)}`;
    const unusable = nameSkip(destination);
    if (unusable !== null) {
      skips.add(name, unusable);
      continue;
    }
    count.land();
    if (screened.entries !== null) {
      await screenDroppedFolder(
        screened.source,
        screened.identity,
        destination,
        "",
        screened.entries,
        count,
        (path, reason) => skips.add(`${name}/${path}`, reason),
        options?.onSecretSkipped
          ? (path) => options.onSecretSkipped!(`${name}/${path}`)
          : undefined,
      );
    }
    usable.push(screened);
  }
  return { usable, skips };
}

interface DropCount {
  land(): void;
  leaveOut(): void;
}

// A dropped regular file or folder at its real path, or why it is skipped.
async function screenDroppedSource(
  source: string,
  realMetadataRoots: string[],
): Promise<DroppedSource | ImportSkipReason> {
  try {
    // lstat the original source (not realpath(source)): lstat does not follow
    // the final component, so a dropped symlink is observed AS a symlink and
    // refused — never realpath-then-isFile, which would promote a planted
    // symlink-to-secret. Only a real regular file or folder imports —
    // sockets, devices, FIFOs, and final-component symlinks all fall through.
    // Links above it must belong to root or this user, and the real path
    // must read the same on both sides of that check: a link swapped in and
    // out around those adjacent calls is the window left. realpath also
    // canonicalizes for the .dohc-containment gate, which therefore holds
    // even when an ancestor link was traversed.
    const linkStat = await lstat(source, { bigint: true });
    const folder = linkStat.isDirectory();
    if (linkStat.isSymbolicLink()) return "link";
    if (!linkStat.isFile() && !folder) return "not-a-file";
    const real = await realpath(source);
    if (!(await linksAreOwnedHere(source))) throw new ForeignDropLinkError(source);
    if ((await realpath(source)) !== real) throw new ImportPathChangedError(source);
    if (inDohcFolder(real)) return "workspace-data";
    // A registered workspace's `.dohc` may be a link to a folder with another
    // name, which only its own real path shows.
    for (const root of realMetadataRoots) {
      if (await isInsideOrUnknown(root, real)) return "workspace-data";
    }
    return {
      source: real,
      identity: { dev: linkStat.dev, ino: linkStat.ino },
      entries: folder ? [] : null,
    };
  } catch (error) {
    if (error instanceof ForeignDropLinkError || error instanceof ImportPathChangedError)
      throw error;
    return "unreadable";
  }
}

class ForeignDropLinkError extends Error {
  constructor(source: string) {
    super(
      `dohc did not import ${basename(source)}, because a link another user owns leads to it. Drop it from a folder you own.`,
    );
  }
}

// Whether every link on the path as spelled belongs to root or to this user.
// Each prefix keeps the spelling, so `..` resolves through links as the
// system resolves it. Windows has no owner to compare here.
async function linksAreOwnedHere(path: string): Promise<boolean> {
  const uid = process.getuid?.();
  if (uid === undefined) return true;
  const { root } = parse(path);
  let at = root;
  for (const part of path.slice(root.length).split(sep).filter(Boolean)) {
    at = at === root ? `${root}${part}` : `${at}${sep}${part}`;
    const info = await lstat(at);
    if (info.isSymbolicLink() && info.uid !== 0 && info.uid !== uid) return false;
  }
  return true;
}

// The folder's contents, as the workspace listing walks them: links are never
// followed, and names the path floor excludes, such as .DS_Store and .git,
// stay behind. Every entry left behind counts toward the drop's cap, but only
// a link, a special file, an unreadable entry or a name that cannot land goes
// to `skip`, by its path below the folder. Each name is checked below
// `destination`, where it lands, so a nested shared-with-me is an ordinary
// folder.
async function screenDroppedFolder(
  dir: string,
  identity: FsEntryIdentity,
  destination: string,
  prefix: string,
  entries: DroppedEntry[],
  count: DropCount,
  skip: (path: string, reason: ImportSkipReason) => void,
  onSecretSkipped?: (path: string) => void,
): Promise<void> {
  await verifyDroppedFolder(dir, identity);
  for await (const dirent of await opendir(dir)) {
    if (hasEngineIgnoredSegment(dirent.name, process.platform)) {
      count.leaveOut();
      continue;
    }
    const path = prefix ? `${prefix}/${dirent.name}` : dirent.name;
    if (onSecretSkipped && classifyEngineFilePath(dirent.name).kind === "secret") {
      count.leaveOut();
      onSecretSkipped(path);
      continue;
    }
    const info = await lstat(join(dir, dirent.name), { bigint: true }).catch(() => null);
    // The entry was seen through the folder the screen checked, not a link
    // swapped in for it.
    await verifyDroppedFolder(dir, identity);
    if (!info) {
      count.leaveOut();
      skip(path, "unreadable");
      continue;
    }
    const folder = info.isDirectory();
    const unusable = info.isSymbolicLink()
      ? "link"
      : !info.isFile() && !folder
        ? "not-a-file"
        : nameSkip(`${destination}/${path}`);
    if (unusable !== null) {
      count.leaveOut();
      skip(path, unusable);
      continue;
    }
    count.land();
    const entry = { path, folder, identity: { dev: info.dev, ino: info.ino }, parent: identity };
    entries.push(entry);
    if (folder) {
      await screenDroppedFolder(
        join(dir, dirent.name),
        entry.identity,
        destination,
        path,
        entries,
        count,
        skip,
        onSecretSkipped,
      );
    }
  }
}

// Creates a folder with the createFile containment sandwich. Exclusive creates
// require an existing parent and reject any existing destination.
// For default recursive creates:
// lexical validation first, then realpath containment of the deepest existing
// ancestor before mkdir, re-checked after.
export async function createFolder(
  rootPath: string,
  relativePath: string,
  options: { exclusive?: boolean } = {},
): Promise<string> {
  const validated = validateUserMaterializePath(relativePath, { platform: process.platform });
  if (validated.ok || validated.reason === "unsupported-name")
    assertWorkspaceDestination(relativePath);
  if (!validated.ok) {
    throw new Error(`Invalid folder path (${validated.reason}): ${relativePath}`);
  }
  const absolute = join(rootPath, validated.normalized);
  const { resolvedAbsolute: target } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: absolute,
    spelled: relativePath,
    label: "Folder path",
    access: "write",
  });
  const realRoot = await realpath(rootPath);
  if (!isInside(realRoot, await existingAncestor(target))) {
    throw new Error(`Invalid folder path (escapes workspace): ${relativePath}`);
  }
  await mkdir(target, { recursive: !options.exclusive });
  if (!isInside(realRoot, await realpath(target))) {
    throw new Error(`Invalid folder path (escapes workspace): ${relativePath}`);
  }
  return validated.normalized;
}

// Rollback removes a folder only while it is empty. rmdir checks emptiness
// atomically, so another writer's descendants can never enter the trash.
export async function removeEmptyWorkspaceFolder(
  rootPath: string,
  relativePath: string,
): Promise<boolean> {
  const validated = validateUserMaterializePath(relativePath, { platform: process.platform });
  if (!validated.ok) throw new Error(`Invalid folder path (${validated.reason}): ${relativePath}`);
  const { resolvedAbsolute: target } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: join(rootPath, validated.normalized),
    spelled: relativePath,
    label: "Folder path",
    access: "entry",
  });
  try {
    await rmdir(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ENOTEMPTY" || code === "EEXIST")
      return false;
    throw error;
  }
}

// One move engine for rename + drag-move (F2 and DnD both land here).
// Rules, in order:
//   1. Source passes Check A (reserved/traversal) — it already exists, so a
//      host-unsafe-but-real name must still be movable; destination passes the
//      full materialize check (we write the new name on this disk).
//   2. Folder into itself/descendant refused (mirrors planDrop's UI no-op).
//   3. Source: realpath-contain the PARENT, then refuse a symlink source —
//      the tree never lists symlinks, so no legitimate caller moves one.
//   4. Destination parent: existingAncestor containment before mkdir -p,
//      re-checked after (the createFile sandwich, verbatim).
//   5. Overwrite refused: an existing destination throws — except when
//      both paths name the same stored entry, the case-only rename on a
//      case-insensitive filesystem.
//      No merge semantics this phase: dir-onto-dir with the same name fails.
//   6. One fs.rename (atomic on the same device). POSIX rename silently
//      clobbers, so step 5 is the only overwrite guard; the check→rename
//      TOCTOU window is accepted — main is the single writer on this path
//      and the watcher records whatever actually happened.
export interface WorkspaceMovePaths {
  fromPath: string;
  toPath: string;
}

export interface PreparedWorkspaceMove {
  // Engine coordination and the filesystem commit use canonical physical
  // spellings. The IPC result keeps the normalized spelling the user asked
  // for, even when an alias led to a differently spelled source or parent.
  physicalFromPath: string;
  physicalToPath: string;
  visibleResultPath: string;
}

export function normalizeWorkspaceMovePaths(fromPath: string, toPath: string): WorkspaceMovePaths {
  const fromValidated = validateUserWritePath(fromPath);
  if (!fromValidated.ok) {
    throw new Error(`Invalid move source (${fromValidated.reason}): ${fromPath}`);
  }
  const toValidated = validateUserMaterializePath(toPath, { platform: process.platform });
  if (toValidated.ok || toValidated.reason === "unsupported-name")
    assertWorkspaceDestination(toPath);
  if (!toValidated.ok) {
    throw new Error(`Invalid move destination (${toValidated.reason}): ${toPath}`);
  }
  if (
    toValidated.normalized === fromValidated.normalized ||
    toValidated.normalized.startsWith(`${fromValidated.normalized}/`)
  ) {
    throw new Error(`Cannot move a path into itself: ${fromPath}`);
  }
  return {
    fromPath: fromValidated.normalized,
    toPath: toValidated.normalized,
  };
}

interface InspectedWorkspaceMove extends PreparedWorkspaceMove {
  realRoot: string;
  from: string;
  to: string;
  realFrom: string;
}

export function moveIdentityUnavailable(fromPath: string, toPath: string): Error {
  return new Error(
    `dohc did not move ${fromPath} to ${toPath}. dohc could not tell which files or folders on disk they are. Check both paths in your file manager before trying again.`,
  );
}

export function deleteIdentityUnavailable(path: string): Error {
  return new Error(
    `dohc did not delete ${path}. dohc could not tell which file or folder on disk it is. Check it in your file manager before trying again.`,
  );
}

export async function assertMoveParentCase(
  realRoot: string,
  paths: WorkspaceMovePaths,
): Promise<void> {
  const fromParent = dirname(paths.fromPath),
    toParent = dirname(paths.toPath);
  if (fromParent === toParent || pathCollisionKey(fromParent) !== pathCollisionKey(toParent))
    return;
  const [sourceParent, destinationParent] = await Promise.all([
    lstat(join(realRoot, fromParent)).catch(absentAsNull),
    lstat(join(realRoot, toParent)).catch(absentAsNull),
  ]).catch(() => {
    throw moveIdentityUnavailable(paths.fromPath, paths.toPath);
  });
  if (sourceParent === null || destinationParent === null) return;
  const [from, to] = await Promise.all([
    storedEntryPath(realRoot, join(realRoot, fromParent)),
    storedEntryPath(realRoot, join(realRoot, toParent)),
  ]).catch(() => {
    throw moveIdentityUnavailable(paths.fromPath, paths.toPath);
  });
  const spelledParent = toParent.replaceAll("\\", "/");
  if (from === to && to.normalize("NFC") !== spelledParent.normalize("NFC")) {
    const folders = to.split("/"),
      renamed = spelledParent.split("/");
    const index = folders.findIndex(
      (folder, index) => folder.normalize("NFC") !== renamed[index]?.normalize("NFC"),
    );
    throw new Error(
      `dohc did not move ${paths.fromPath} to ${paths.toPath}. The folder is named ${folders[index]}, not ${renamed[index]}. Use that name, or rename the folder first.`,
    );
  }
}

export function checkCaseRename(
  spelling: string | null,
  to: string,
  paths: WorkspaceMovePaths,
): void {
  if (spelling !== null && basename(spelling).normalize("NFC") !== basename(to).normalize("NFC")) {
    throw new Error(
      `dohc did not rename ${paths.fromPath} to ${paths.toPath}. This disk kept the name ${basename(spelling)}. Rename it to another name first, then to ${basename(paths.toPath)}.`,
    );
  }
}

async function compareStoredMovePaths(
  realRoot: string,
  source: string,
  destination: string,
  paths: WorkspaceMovePaths,
  relation: "same" | "inside",
): Promise<boolean> {
  const [storedSource, storedDestination] = await Promise.all([
    diskSpelling(realRoot, source),
    diskSpelling(realRoot, destination),
  ]).catch(() => {
    throw moveIdentityUnavailable(paths.fromPath, paths.toPath);
  });
  if (storedSource === null || (storedDestination === null && relation === "inside")) {
    throw moveIdentityUnavailable(paths.fromPath, paths.toPath);
  }
  if (storedDestination === null) return false;
  return relation === "same"
    ? storedSource === storedDestination
    : isInside(storedSource, storedDestination);
}

async function movePathsNest(
  realRoot: string,
  source: string,
  parent: string,
  paths: WorkspaceMovePaths,
): Promise<boolean> {
  if (isInside(source, parent)) return true;
  const sourceKey = pathCollisionKey(relative(realRoot, source).replaceAll("\\", "/"));
  const parentKey = pathCollisionKey(relative(realRoot, parent).replaceAll("\\", "/"));
  if (parentKey !== sourceKey && !parentKey.startsWith(`${sourceKey}/`)) return false;
  return compareStoredMovePaths(realRoot, source, parent, paths, "inside");
}

async function sameMoveEntry(
  realRoot: string,
  source: string,
  destination: string,
  paths: WorkspaceMovePaths,
): Promise<boolean> {
  if (source === destination) return true;
  return compareStoredMovePaths(realRoot, source, destination, paths, "same");
}

async function inspectWorkspaceMove(
  rootPath: string,
  fromPath: string,
  toPath: string,
): Promise<InspectedWorkspaceMove> {
  const normalized = normalizeWorkspaceMovePaths(fromPath, toPath);
  const realRoot = await realpath(rootPath);
  await assertMoveParentCase(realRoot, normalized);
  const absFrom = join(rootPath, normalized.fromPath);
  const absTo = join(rootPath, normalized.toPath);
  // A move leaks both ways through an alias: `meta/manifest.json -> leak.json`
  // (meta -> .dohc) lifts workspace state into the visible tree, and
  // `notes.md -> meta/notes.md` buries a user file in it.
  //
  // Both ends are entries, because rename touches neither leaf: it moves the
  // source entry, link and all, and it replaces whatever entry sits at the
  // destination. Entry mode resolves each parent chain in full -- so an alias
  // into a reserved area still refuses -- and holds the final name as spelled,
  // which a rename needs: resolving the destination would answer with the
  // existing file's casing on a case-insensitive filesystem and turn a
  // case-only rename into a no-op.
  const { resolvedAbsolute: from } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: absFrom,
    spelled: fromPath,
    label: "Move source",
    access: "entry",
  });
  const { relative: resolvedToPath, resolvedAbsolute: to } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: absTo,
    spelled: toPath,
    label: "Move destination",
    access: "entry",
  });
  const realFromParent = await realpath(dirname(from));
  if (!isInside(realRoot, realFromParent)) {
    throw new Error(`Invalid move source (escapes workspace): ${fromPath}`);
  }
  const sourceStat = await lstat(from);
  if (sourceStat.isSymbolicLink()) {
    throw new Error(`Refusing to move a symlink: ${fromPath}`);
  }
  // The source is not a symlink, so realpath resolves ancestor links only.
  const realFrom = await realpath(from);
  const physicalFromPath = await storedEntryPath(realRoot, realFrom).catch(() => {
    throw moveIdentityUnavailable(fromPath, toPath);
  });
  const realDestAncestor = await existingAncestor(dirname(to));
  if (!isInside(realRoot, realDestAncestor)) {
    throw new Error(`Invalid move destination (escapes workspace): ${toPath}`);
  }
  if (await movePathsNest(realRoot, realFrom, realDestAncestor, { fromPath, toPath })) {
    throw new Error(`Cannot move a path into itself: ${fromPath}`);
  }
  const destinationStat = await lstat(to).catch(() => null);
  const sameDestination =
    destinationStat !== null &&
    (await sameMoveEntry(realRoot, realFrom, await realpath(to), { fromPath, toPath }));
  if (destinationStat !== null && !sameDestination) {
    throw new Error(`Destination already exists: ${toPath}`);
  }
  return {
    // The source already exists, so give engine coordination its physical
    // spelling. On Windows, an IPC case alias still reaches the same entry,
    // but the engine keys stable objects by their canonical workspace path.
    physicalFromPath,
    physicalToPath: (sameDestination && !destinationStat?.isSymbolicLink()
      ? join(dirname(physicalFromPath), basename(normalized.toPath))
      : resolvedToPath
    ).replaceAll("\\", "/"),
    visibleResultPath: normalized.toPath,
    realRoot,
    from,
    to,
    realFrom,
  };
}

/** Prove and canonicalize both endpoints before engine rename preparation. */
export async function prepareWorkspaceMove(
  rootPath: string,
  fromPath: string,
  toPath: string,
): Promise<PreparedWorkspaceMove> {
  const inspected = await inspectWorkspaceMove(rootPath, fromPath, toPath);
  return {
    physicalFromPath: inspected.physicalFromPath,
    physicalToPath: inspected.physicalToPath,
    visibleResultPath: inspected.visibleResultPath,
  };
}

/** Prove and canonicalize a delete target before engine settlement. */
export async function prepareWorkspaceDelete(
  rootPath: string,
  relativePath: string,
): Promise<string> {
  const validated = validateUserWritePath(relativePath);
  if (!validated.ok) {
    throw new Error(`Invalid delete path (${validated.reason}): ${relativePath}`);
  }
  const { relative: resolvedPath, resolvedAbsolute } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: join(rootPath, validated.normalized),
    spelled: relativePath,
    label: "Delete path",
    access: "entry",
  });
  // A symlink delete removes the alias itself, so its spelled leaf remains the
  // engine boundary. Every other existing entry can be resolved to its
  // physical spelling. On a case-insensitive directory that collapses case
  // aliases; on a case-sensitive Windows directory distinct names stay
  // distinct.
  if ((await lstat(resolvedAbsolute)).isSymbolicLink()) {
    return resolvedPath.replaceAll("\\", "/");
  }
  const realRoot = await realpath(rootPath);
  return storedEntryPath(realRoot, resolvedAbsolute).catch(() => {
    throw deleteIdentityUnavailable(relativePath);
  });
}

export async function movePath(
  rootPath: string,
  fromPath: string,
  toPath: string,
): Promise<string> {
  // Repeat the inspection after engine preparation so its await cannot turn
  // the earlier proof into a commit-time TOCTOU gap.
  const { visibleResultPath, realRoot, from, to, realFrom } = await inspectWorkspaceMove(
    rootPath,
    fromPath,
    toPath,
  );
  await mkdir(dirname(to), { recursive: true });
  const realDestParent = await realpath(dirname(to));
  if (!isInside(realRoot, realDestParent)) {
    throw new Error(`Invalid move destination (escapes workspace): ${toPath}`);
  }
  if (await movePathsNest(realRoot, realFrom, realDestParent, { fromPath, toPath })) {
    throw new Error(`Cannot move a path into itself: ${fromPath}`);
  }
  const destExists = await lstat(to).then(
    () => true,
    () => false,
  );
  let renamesInPlace = false;
  if (destExists) {
    renamesInPlace = await sameMoveEntry(realRoot, realFrom, await realpath(to), {
      fromPath,
      toPath,
    });
    if (!renamesInPlace) {
      throw new Error(`Destination already exists: ${toPath}`);
    }
  }
  // One fs.rename (atomic on the same device). The dest-exists check above and
  // this rename have a TOCTOU window (a colluding LOCAL process could create
  // the destination in between, and POSIX rename clobbers); accepted because
  // main is the single writer on this path and Node exposes no renameat2
  // RENAME_NOREPLACE. The watcher records whatever actually landed.
  await rename(from, to);
  if (renamesInPlace && from !== to) {
    checkCaseRename(await diskSpelling(realRoot, to).catch(() => null), to, { fromPath, toPath });
  }
  return visibleResultPath;
}

// Deletes are always recoverable — never a hard delete:
//   1. shell.trashItem (injected): the OS trash on all three platforms
//      (Windows IFileOperation, macOS trashItemAtURL, Linux g_file_trash).
//   2. Fallback when the OS rejects (g_file_trash refuses cross-filesystem
//      paths without a.Trash topdir — e.g. /mnt/c under WSL): move the
//      target into <root>/.dohc/local/trash/<epoch>-<leaf>. Same-filesystem
//      by construction (the trash dir lives inside the workspace), so the
//      rename succeeds exactly where trashItem failed. .dohc is invisible
//      to tree/watcher/sync (hasIgnoredSegment), so the entry disappears
//      like OS trash — and the recovery story is opening
//      <workspace>/.dohc/local/trash in any file manager and moving it back.
//      When the engine's open has not prepared .dohc/local, the fallback
//      refuses and nothing moves.
export async function deletePath(
  workspace: LocalStateWorkspace,
  relativePath: string,
  trashItem: (absolutePath: string) => Promise<void>,
  onFallback?: (staged: string) => void,
): Promise<{ trashed: boolean }> {
  const rootPath = workspace.rootPath;
  const validated = validateUserWritePath(relativePath);
  if (!validated.ok) {
    throw new Error(`Invalid delete path (${validated.reason}): ${relativePath}`);
  }
  const realRoot = await realpath(rootPath);
  const absTarget = join(rootPath, validated.normalized);
  // Resolved as an ENTRY: trashing a link removes the link, so where it points
  // is not the question. Its parent chain still decides the reserved rule, so
  // `meta/settings.json` (meta -> .dohc) cannot delete workspace state.
  //
  // Its resolution is what gets inspected and trashed. In entry mode that is
  // the resolved parent plus the held-back name -- exactly the entry a delete
  // removes -- so the symlink branch below no longer has to rebuild it.
  const { resolvedAbsolute: resolvedTarget } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: absTarget,
    spelled: relativePath,
    label: "Delete path",
    access: "entry",
  });
  // lstat does not follow the final component: decide on the LINK, not what it
  // points at. Deleting a symlink must trash the LINK itself — realpath-ing it
  // would resolve to (and trash) its target, which could be a real file
  // anywhere on disk. A regular file/dir still goes through the realpath-then-
  // contain idiom; a symlinked ANCESTOR escape is caught either way (lstat
  // follows ancestor links, so realpath(absTarget) on a non-symlink leaf still
  // resolves an escaping ancestor and fails containment).
  const linkStat = await lstat(resolvedTarget);
  let target: string;
  if (linkStat.isSymbolicLink()) {
    const realParent = await realpath(dirname(resolvedTarget));
    if (!isInside(realRoot, realParent)) {
      throw new Error(`Delete path escapes workspace: ${relativePath}`);
    }
    target = join(realParent, basename(resolvedTarget));
  } else {
    target = await realpath(resolvedTarget);
    if (!isInside(realRoot, target)) {
      throw new Error(`Delete path escapes workspace: ${relativePath}`);
    }
    if (target === realRoot) {
      throw new Error("Refusing to delete the workspace root");
    }
  }
  try {
    await trashItem(target);
    return { trashed: true };
  } catch {
    const staged = await moveIntoWorkspaceTrash(workspace, target);
    onFallback?.(staged);
    return { trashed: false };
  }
}

// The workspace's own recovery location. Moves an absolute path already proven
// to be inside the workspace into <root>/.dohc/local/trash and answers where it
// landed. Nothing here deletes: the recovery story is opening
// <workspace>/.dohc/local/trash in any file manager and moving the entry back.
export async function moveIntoWorkspaceTrash(
  workspace: LocalStateWorkspace,
  target: string,
  // A caller that records the entry before it exists names its prefix.
  prefix = `${Date.now()}-${randomUUID()}-`,
): Promise<string> {
  // The trash is checked after it is made and immediately before the rename,
  // to keep the swap window minimal; a colluding local process racing a
  // symlink into .dohc between the check and the rename is the accepted
  // residual (Node has no renameat dirfd).
  const trashDir = await workspaceTrashForWrite(
    workspace,
    `move ${basename(target)} to the workspace trash`,
  );
  // Checked here, with the workspace held and right before the rename, so a
  // file has the least time to leave the disk after it was seen there. The
  // check's bounds limit how long it holds the workspace.
  await refuseOnlyInICloud(target);
  // Collision-resistant name: back-to-back deletes (multi-select) share a
  // Date.now() tick, and POSIX rename silently clobbers an existing
  // destination — two same-basename deletes would destroy the first file's
  // bytes. The per-call UUID makes every trash entry unique. The basename is
  // decorative, so truncate it to fit NAME_MAX (255 bytes on ext4/APFS/NTFS):
  // a long source name + the 50-odd-byte unique prefix must not ENAMETOOLONG.
  // Renaming down a ladder rather than predicting which limit applies: the
  // real name first, then the component-fitted one, then one that also fits
  // the legacy MAX_PATH limit -- each reached only because the platform
  // refused the one above it. A name that fits is never shortened, and the
  // trash keeps no record of the original, so a dropped character is gone.
  const plan = trashEntryPlan(basename(target), prefix, {
    unit: nameUnitFor(process.platform),
    maxEntryChars: entryCharBudget(trashDir, process.platform),
  });
  // Captured once, before the first rename. A rung that failed for length
  // leaves a window in which another process can REPLACE the source, and the
  // next rung would move the replacement into the trash and report the delete
  // done -- for a file the user never selected. Re-reading this per rung would
  // compare the source with itself and reopen the window.
  const started = await lstat(target, { bigint: true }).catch(() => null);
  let moveError: unknown = null;
  for (const [rung, candidate] of plan.candidates.entries()) {
    if (rung > 0) {
      const stop = await ladderStop(target, started);
      // "could not check" stops it too: absent evidence is not permission to
      // move a file this code can no longer prove is the right one.
      if (stop) throw new Error(ladderStopReason(basename(target), stop));
    }
    const trashed = join(trashDir, candidate);
    try {
      await rename(target, trashed);
      return trashed;
    } catch (error) {
      moveError = error;
      // Only a length failure earns a shorter name. Windows reports an
      // over-long path as ENOENT; anything else is not about length.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENAMETOOLONG" && code !== "ENOENT") throw error;
    }
  }
  if (plan.exhausted) {
    throw new Error(
      `dohc could not move ${basename(target)} to the workspace trash. The trash folder is ${trashDir.length} characters deep, and this platform allows ${WINDOWS_MAX_PATH_CHARS} characters for a whole path, which leaves no room for a trash entry name. Move the workspace to a shorter path.`,
    );
  }
  throw moveError;
}

// Export bounds: policy caps for what main will buffer into one in-memory
// archive (the container itself tops out at 65k entries / 4GB — zipWriter).
export const MAX_ZIP_ENTRIES = 2000;
export const MAX_ZIP_TOTAL_BYTES = 256 * 1024 * 1024;
export const ZIP_TOO_LARGE_REFUSAL =
  `Export too large (over ${MAX_ZIP_ENTRIES} files or ` +
  `${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)}MB). Export a smaller folder.`;

// Gathers the zip entries for a workspace export: the whole workspace, one
// folder, or one file. Ignored segments (.dohc, .git, node_modules) and
// symlinks never export. Secret-classified files (the .env family) never
// leave in an archive: the walk skips them, and an explicitly targeted secret
// refuses loudly (zips
// get shared onward; the effective-policy posture is that secrets stay out
// of everything that leaves the workspace). Bounded: more than
// MAX_ZIP_ENTRIES files or MAX_ZIP_TOTAL_BYTES refuses (loudly, before
// buffering everything) rather than producing a surprise multi-GB archive.
export async function collectZipEntries(
  rootPath: string,
  relativePath?: string,
  options?: {
    includeArchivePath?(path: string): boolean;
    platform?: NodeJS.Platform;
  },
): Promise<{ entries: ZipEntry[]; baseName: string }> {
  const platform = options?.platform ?? process.platform;
  const realRoot = await realpath(rootPath);
  let startAbsolute = realRoot;
  let prefix = "";
  let prefixRel = "";
  let baseName = basename(realRoot);
  if (relativePath !== undefined) {
    // Read-side validation: export is a read, so mounted shares
    // (shared-with-me/…) export like the ordinary files they appear to be.
    const validated = validateUserReadPath(relativePath, { platform: process.platform });
    if (!validated.ok) {
      throw new Error(`Invalid export path (${validated.reason}): ${relativePath}`);
    }
    // The secret floor decided on both spellings: `notes.md ->.env` spells an
    // ordinary file and exports the secret's bytes. The resolved location also
    // decides the reservation, so `link -> .dohc` cannot export workspace state.
    //
    // The archive is then read from the path this classified. Resolving a
    // second time would let the bytes come from somewhere the secret floor
    // never judged, which is the whole defect this guard exists for.
    const { relative: realRelative, resolvedAbsolute } = await assertResolvedWorkspacePath({
      rootPath,
      absolutePath: join(rootPath, validated.normalized),
      spelled: relativePath,
      label: "Export path",
      access: "read",
    });
    if (
      classifyEngineFilePathForRead(validated.normalized, process.platform).kind === "secret" ||
      classifyEngineFilePathForRead(realRelative, process.platform).kind === "secret"
    ) {
      throw new Error(
        `Secret files never leave the workspace in an export: ${validated.normalized}`,
      );
    }
    startAbsolute = resolvedAbsolute;
    // Entries keep the exported folder/file as their top-level name so the
    // extracted archive unpacks to "notes/…", not loose children.
    prefix = basename(validated.normalized);
    prefixRel = validated.normalized;
    baseName = prefix.replace(/\.[^.]+$/, "") || prefix;
  }

  const entries: ZipEntry[] = [];
  let totalBytes = 0;

  async function add(absolute: string, archivePath: string): Promise<void> {
    // Open no-follow, then fstat + bounded read from the same descriptor. The
    // walk skips symlink dirents, but a file that was regular at readdir() time
    // could be swapped for a symlink before we read it (TOCTOU) — O_NOFOLLOW
    // makes open fail (ELOOP) on a final-component symlink, closing that
    // window. Size comes from fstat on the open fd (not a prior stat that a
    // concurrent grow could outrun), and the read is bounded to that size, so a
    // file that grows after the cap check cannot blow the in-memory budget.
    //
    // O_NOFOLLOW is POSIX-only. On win32 it is undefined, so `?? 0` keeps the
    // flags well-formed instead of coercing the whole expression to 0, and the
    // no-follow half of the paragraph above does not hold there — the fstat and
    // the bounded read from one descriptor still do.
    const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const st = await handle.stat();
      if (!st.isFile()) {
        throw new Error(`Refusing to export a non-regular file: ${archivePath}`);
      }
      totalBytes += st.size;
      if (entries.length >= MAX_ZIP_ENTRIES || totalBytes > MAX_ZIP_TOTAL_BYTES) {
        throw new Error(ZIP_TOO_LARGE_REFUSAL);
      }
      const data = Buffer.alloc(st.size);
      let read = 0;
      while (read < data.length) {
        const { bytesRead } = await handle.read(data, read, data.length - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      entries.push({
        path: archivePath,
        data: read === data.length ? data : data.subarray(0, read),
        modifiedAt: st.mtime,
      });
    } finally {
      await handle.close();
    }
  }

  // relDir is the WORKSPACE-relative directory (for secret classification);
  // archiveDir is the path inside the archive (rooted at the export target).
  async function walk(dir: string, relDir: string, archiveDir: string): Promise<void> {
    const dirents = await readdir(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const archivePath = archiveDir ? `${archiveDir}/${dirent.name}` : dirent.name;
      if (hasEngineIgnoredSegment(relPath, platform)) continue;
      if (options?.includeArchivePath?.(archivePath) === false) continue;
      if (dirent.isDirectory()) {
        await walk(join(dir, dirent.name), relPath, archivePath);
      } else if (dirent.isFile()) {
        // Secret-classified files (.env family) stay out of archives —
        // including inside mounted shares (read-aware classification).
        if (classifyEngineFilePathForRead(relPath, process.platform).kind === "secret") continue;
        await add(join(dir, dirent.name), archivePath);
      }
    }
  }

  const startRel = relativePath === undefined ? "" : prefixRel;
  if ((await stat(startAbsolute)).isDirectory()) {
    await walk(startAbsolute, startRel, prefix);
  } else if (options?.includeArchivePath?.(prefix) !== false) {
    await add(startAbsolute, prefix);
  }
  return { entries, baseName };
}
