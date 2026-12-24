import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, rename, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { AUTOMATIONS_FILE_NAME } from "@dohc/automation-executor/collection-automations";
import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import type { MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { mergeMarkdown } from "@dohc/workspace-engine-client/merge";
import { isCanvasLayoutPath } from "../canvasFolder";
import type { CopySource } from "./copyWorkspaceFiles";
import { indexFolder } from "./unlistedWorkspaceEngine";
import type { CaptureVersionedTextStore } from "./workspaceEngineCaptureLiveStore";

// The files of a private copy. The copy has its own folder and its own engine
// store, which never syncs. In that store, Main is the copy's work, and a
// Version named "Real workspace" is the workspace as the copy last took it in:
//
//   catch up   take each file the workspace changed into the copy's Main, then
//              into that Version. A file both changed combines line by line. One
//              that can't stays as it was in both until someone chooses.
//   review     compare the copy's Main with that Version.
//   merge      write exactly the reviewed files into the workspace, each only
//              over the file the person reviewed.
//
// So the workspace never holds a draft, and nothing interrupted needs repair:
// catching up again finds the files that arrived and goes on with the rest.
//
// This leaves the engine's own merges between Versions alone. They take a file
// that goes back to what it was as an undone merge, and merge it again, so a
// copy could never delete a file it took in.

export const BASE_VERSION_NAME = "Real workspace";
const MAIN = "main";
const SEED_LANES = 8;
const quiet = { origin: "api" } as const;

/**
 * Whether a file travels between a workspace and its copies. Canvas layouts,
 * automations and access rules act on the workspace itself, so they stay
 * where they are. Both sides use this rule, so none of them looks deleted.
 */
export const travels = (path: string): boolean =>
  !isCanvasLayoutPath(path) &&
  !isFolderMarkerPath(path) &&
  basename(path).toLowerCase() !== AUTOMATIONS_FILE_NAME;

export interface FileContent {
  kind: "text" | "binary";
  sha256: string;
}
interface Head extends FileContent {
  objectId: string;
}
type Heads = ReadonlyMap<string, Head>;

/** One file a merge writes: what the workspace has now, and what it gets. */
export type CopyStep =
  | { change: "added"; path: string; after: FileContent }
  | { change: "edited"; path: string; before: FileContent; after: FileContent }
  | { change: "deleted"; path: string; before: FileContent }
  | { change: "moved"; from: string; path: string; before: FileContent; after: FileContent };

const before = (step: CopyStep) => (step.change === "added" ? undefined : step.before);
const after = (step: CopyStep) => (step.change === "deleted" ? undefined : step.after);
const same = (a: FileContent | undefined, b: FileContent | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.kind === b.kind && a.sha256 === b.sha256);
const content = ({ kind, sha256 }: FileContent): FileContent => ({ kind, sha256 });

interface ListedFile {
  path: string;
  objectId: string;
  contentKind: "text" | "binary";
  sha256: string | null;
  binarySha256?: string | null;
}

async function headsOf(
  engine: {
    listTextFileMetadata(at: {
      workspaceId: string;
      versionId: string;
    }): Promise<readonly ListedFile[]>;
  },
  workspaceId: string,
  versionId: string,
): Promise<Heads> {
  const heads = new Map<string, Head>();
  for (const file of await engine.listTextFileMetadata({ workspaceId, versionId })) {
    if (!travels(file.path)) continue;
    const { contentKind: kind, objectId } = file;
    const sha256 = (kind === "binary" ? file.binarySha256 : null) ?? file.sha256;
    if (sha256 === null) throw new Error(`dohc has not finished reading ${file.path}.`);
    heads.set(file.path, { kind, sha256, objectId });
  }
  return heads;
}

/**
 * What turns `before` into `after`. Files keep their identity between a
 * store's Versions, so a file at a new path with its old one gone was moved.
 */
function stepsBetween(before: Heads, after: Heads): CopyStep[] {
  const goneByObject = new Map(
    [...before].flatMap(([path, head]) =>
      after.has(path) ? [] : [[head.objectId, path] as const],
    ),
  );
  const steps: CopyStep[] = [];
  const movedFrom = new Set<string>();
  for (const [path, head] of after) {
    const was = before.get(path);
    if (was) {
      if (!same(was, head))
        steps.push({ change: "edited", path, before: content(was), after: content(head) });
      continue;
    }
    const from = goneByObject.get(head.objectId);
    if (from === undefined) steps.push({ change: "added", path, after: content(head) });
    else {
      movedFrom.add(from);
      steps.push({
        change: "moved",
        from,
        path,
        before: content(before.get(from)!),
        after: content(head),
      });
    }
  }
  for (const [path, head] of before)
    if (!after.has(path) && !movedFrom.has(path))
      steps.push({ change: "deleted", path, before: content(head) });
  return inWriteOrder(steps);
}

// Deletes and moves free the names that later steps take, on a disk that
// ignores capitals too. Edits come before moves, so a link the copy already
// updated has nothing left for the engine to rewrite when its target moves.
const ORDER = { deleted: 0, edited: 1, moved: 2, added: 3 } as const;
const inWriteOrder = (steps: CopyStep[]) =>
  steps.sort(
    (a, b) => ORDER[a.change] - ORDER[b.change] || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );

export const sameSteps = (a: readonly CopyStep[], b: readonly CopyStep[]): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

type ContentReader = (file: FileContent) => Promise<string | Uint8Array>;
const contentReader =
  (engine: VersionedLiveAdapter, workspaceId: string): ContentReader =>
  async ({ kind, sha256 }) => {
    const read =
      kind === "binary"
        ? await engine.readBinaryBlob({ workspaceId, sha256 })
        : await engine.readTextBlob({ workspaceId, sha256 });
    if (read === null) throw new Error("History no longer holds a file's content.");
    return read;
  };

/** A folder's engine, open for one piece of work. */
export interface OpenFolder {
  engine: VersionedLiveAdapter;
  workspaceId: string;
}
export interface OpenCopy extends OpenFolder {
  rootPath: string;
  baseVersionId: string;
}

// The base Version is never the active one, so these writes stay in the store.
async function writeBase(
  { engine, workspaceId, baseVersionId: versionId }: OpenCopy,
  steps: readonly CopyStep[],
  read: ContentReader,
): Promise<void> {
  const at = { workspaceId, versionId, metadata: quiet };
  for (const step of steps) {
    if (step.change === "deleted") {
      await engine.deleteTextFile({ ...at, path: step.path });
      continue;
    }
    if (step.change === "moved") {
      await engine.renameTextFile({ ...at, fromPath: step.from, toPath: step.path });
      if (same(step.before, step.after)) continue;
    }
    const value = await read(step.after);
    if (typeof value === "string")
      await engine.writeTextFile({ ...at, path: step.path, text: value });
    else await engine.writeBinaryFile({ ...at, path: step.path, bytes: value });
  }
}

// Puts content, or nothing, at a path in the copy, over the file it has now.
async function place(
  { engine, workspaceId, rootPath }: OpenCopy,
  path: string,
  now: FileContent | undefined,
  value: string | Uint8Array | undefined,
): Promise<void> {
  const metadata = { ...quiet, summary: "Took in the workspace's changes" };
  const guard = now ? { expectedSha256: now.sha256 } : { createOnly: true };
  const at = { workspaceId, versionId: MAIN, path, metadata, ...guard };
  if (value === undefined) {
    await engine.deleteTextFile(at);
    return;
  }
  if (!now) await removeEmptyFolder(join(rootPath, path));
  const written =
    typeof value === "string"
      ? await engine.writeTextFile({ ...at, text: value, publish: true })
      : await engine.writeBinaryFile({ ...at, bytes: value });
  if ((written.materializeOutcome ?? "applied") !== "applied")
    throw new Error("Another program changed the file meanwhile. Run the command again.");
}

/** Records the new folder's files and keeps where the copy started. */
export async function startBase({ engine, workspaceId }: OpenFolder): Promise<string> {
  await indexFolder(engine);
  const version = await engine.createNamedVersion({
    workspaceId,
    name: BASE_VERSION_NAME,
    fromVersionId: MAIN,
  });
  return version.id;
}

// What the workspace did since the copy last took it in.
async function behind(copy: OpenCopy, workspace: OpenFolder) {
  await Promise.all([indexFolder(workspace.engine), indexFolder(copy.engine)]);
  const theirs = await headsOf(workspace.engine, workspace.workspaceId, MAIN);
  const base = await headsOf(copy.engine, copy.workspaceId, copy.baseVersionId);
  const mine = await headsOf(copy.engine, copy.workspaceId, MAIN);
  return {
    mine,
    steps: stepsBetween(base, inBaseIdentities(theirs, base, mine)),
    read: contentReader(workspace.engine, workspace.workspaceId),
  };
}

/** A file both changed, and what the workspace's held then. Null: it was deleted. */
export interface CopyConflict {
  path: string;
  sha256: string | null;
}

/** Brings what the workspace changed since the last time into the copy. */
export async function catchUp(
  copy: OpenCopy,
  workspace: OpenFolder,
): Promise<{ updated: number; conflicts: CopyConflict[] }> {
  const { mine, steps, read } = await behind(copy, workspace);
  const conflicts: CopyConflict[] = [];
  for (const step of steps) {
    const now = mine.get(step.path);
    const theirs = after(step);
    // The copy first, so stopping between the two leaves nothing to repair.
    if (!same(now, theirs)) {
      const taken = await combine(copy, step, now, read);
      if (taken === "clash") {
        conflicts.push({ path: step.path, sha256: theirs?.sha256 ?? null });
        continue;
      }
      await place(copy, step.path, now, taken.value);
    }
    await writeBase(copy, [step], read);
  }
  return { updated: steps.length - conflicts.length, conflicts };
}

// The copy's file once it has the workspace's change too.
async function combine(
  copy: OpenCopy,
  step: CopyStep,
  now: FileContent | undefined,
  read: ContentReader,
): Promise<"clash" | { value: string | Uint8Array | undefined }> {
  const [was, theirs] = [before(step), after(step)];
  if (same(now, was)) {
    if (!now && !(await isFree(copy.rootPath, step.path))) return "clash";
    return { value: theirs && (await read(theirs)) };
  }
  if (!was || !now || !theirs) return "clash";
  const own = contentReader(copy.engine, copy.workspaceId);
  const [old, mine, incoming] = await Promise.all([own(was), own(now), read(theirs)]);
  if (typeof old !== "string" || typeof mine !== "string" || typeof incoming !== "string")
    return "clash";
  const merged = mergeMarkdown(old, mine, incoming);
  return merged.status === "merged" ? { value: merged.text } : "clash";
}

// Whether a file can go at a path, once the merge has taken away the files in
// `freed`. Capture leaves some files alone, and some disks ignore capitals, so
// this looks at the folder. A folder that holds no files is no obstacle.
async function isFree(
  rootPath: string,
  path: string,
  freed: ReadonlySet<string> = new Set(),
): Promise<boolean> {
  if (freed.has(pathCollisionKey(path))) return true;
  const absolute = join(rootPath, path);
  const found = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return error.code;
    throw error;
  });
  if (found === "ENOENT") return true;
  // A file where the path needs a folder.
  if (found === "ENOTDIR") return isFree(rootPath, dirname(path), freed);
  if (!found.isDirectory()) return false;
  for (const name of await readdir(absolute))
    if (!(await isFree(rootPath, `${path}/${name}`, freed))) return false;
  return true;
}

// Makes way for a file. rmdir refuses a folder that holds anything.
async function removeEmptyFolder(absolute: string): Promise<void> {
  const found = await lstat(absolute).catch(() => null);
  if (!found?.isDirectory()) return;
  for (const name of await readdir(absolute)) await removeEmptyFolder(join(absolute, name));
  await rmdir(absolute);
}

// The workspace's store names its files with other ids. A file at the same path
// is the same file. A new path the copy moved a file to is that file, which is
// how a merged move comes back.
function inBaseIdentities(theirs: Heads, base: Heads, mine: Heads): Heads {
  return new Map(
    [...theirs].map(([path, head]) => [
      path,
      { ...head, objectId: (base.get(path) ?? mine.get(path))?.objectId ?? `new:${path}` },
    ]),
  );
}

/** What the copy changed since it last caught up. */
export async function changesIn(copy: OpenCopy): Promise<CopyStep[]> {
  await indexFolder(copy.engine);
  return stepsBetween(
    await headsOf(copy.engine, copy.workspaceId, copy.baseVersionId),
    await headsOf(copy.engine, copy.workspaceId, MAIN),
  );
}

/** Records that these steps are in the workspace now, so they stop being changes. */
export const recordMerged = (copy: OpenCopy, steps: readonly CopyStep[]): Promise<void> =>
  writeBase(copy, steps, contentReader(copy.engine, copy.workspaceId));

/**
 * Settles a conflict with the copy's file as it is now, or with the
 * workspace's. It does nothing when the workspace changed the file again since
 * the conflict was found, or when something else has its name in the copy.
 */
export async function settleConflict(
  copy: OpenCopy,
  workspace: OpenFolder,
  { path, sha256 }: CopyConflict,
  keep: "copy" | "workspace",
): Promise<"settled" | "changed" | "name-taken"> {
  const { mine, steps, read } = await behind(copy, workspace);
  const step = steps.find((current) => current.path === path);
  if (!step || (after(step)?.sha256 ?? null) !== sha256) return "changed";
  const now = mine.get(path);
  const theirs = after(step);
  if (keep === "workspace" && !same(now, theirs)) {
    if (!now && !(await isFree(copy.rootPath, path))) return "name-taken";
    await place(copy, path, now, theirs && (await read(theirs)));
  }
  await writeBase(copy, [step], read);
  return "settled";
}

/** The workspace no longer matches what the person approved. Nothing was written. */
export class ApprovedFilesChangedError extends Error {
  override name = "ApprovedFilesChangedError";
  constructor(readonly paths: string[]) {
    super("The workspace changed after you approved the merge, so nothing was merged.");
  }
}

/** Some approved files are in the workspace. History can put each one back. */
export class MergeStoppedError extends Error {
  override name = "MergeStoppedError";
  constructor(
    readonly written: number,
    cause: unknown,
  ) {
    super("The merge stopped partway.", { cause });
  }
}

export interface ApprovedFiles {
  steps: readonly CopyStep[];
  read: ContentReader;
  summary: string;
  correlationId: string;
  author: MomentWriteAuthor;
}

/**
 * Writes approved files into a workspace. It runs on that workspace's capture
 * chain with its pages closed. Every file is checked before the first is
 * written, and the engine checks each again as it writes it.
 */
export async function writeApprovedFiles(
  engine: CaptureVersionedTextStore,
  {
    workspaceId,
    versionId,
    rootPath,
    assertPublished,
  }: {
    workspaceId: string;
    versionId: string;
    rootPath: string;
    assertPublished(path: string, result: { materializeOutcome?: string }): void;
  },
  { steps, read, summary, correlationId, author }: ApprovedFiles,
): Promise<void> {
  const heads = await headsOf(engine, workspaceId, versionId);
  // A name this merge frees first may still be on disk.
  const freed = new Set(
    steps.flatMap((step) =>
      step.change === "deleted"
        ? [pathCollisionKey(step.path)]
        : step.change === "moved"
          ? [pathCollisionKey(step.from)]
          : [],
    ),
  );
  const changed: string[] = [];
  for (const step of steps) {
    const path = step.change === "moved" ? step.from : step.path;
    const unchanged = step.change === "added" || same(heads.get(path), step.before);
    const free =
      step.change === "added" || step.change === "moved"
        ? !heads.has(step.path) && (await isFree(rootPath, step.path, freed))
        : true;
    if (!unchanged || !free) changed.push(unchanged ? step.path : path);
  }
  if (changed.length > 0) throw new ApprovedFilesChangedError(changed);

  const at = { workspaceId, versionId, author, metadata: { ...quiet, summary, correlationId } };
  // The engine records a move that the disk already made, and capture waits
  // meanwhile so it doesn't record a deleted file and a new one.
  const move = async (from: string, to: string) => {
    const { holdCapture, releaseCapture, moveFileUnderHold } = engine;
    if (!holdCapture || !releaseCapture || !moveFileUnderHold)
      throw new Error("This engine cannot move a file. Restart dohc to try again.");
    const { holdId } = await holdCapture.call(engine, {});
    try {
      const outcome = await moveFileUnderHold.call(engine, { holdId, fromPath: from, toPath: to });
      if (!outcome.moved) {
        // Some disks can't refuse to replace a file, so look first.
        if (outcome.reason !== "no-replace-unsupported" || !(await isFree(rootPath, to)))
          throw new Error(`dohc could not move ${from} to ${to}.`);
        await rename(join(rootPath, from), join(rootPath, to));
      }
      await engine.renameTextFile({ ...at, fromPath: from, toPath: to, captureHoldId: holdId });
    } finally {
      // A hold nobody releases ends by itself.
      await releaseCapture.call(engine, holdId).catch(() => false);
    }
  };
  let written = 0;
  try {
    for (const step of steps) {
      if (step.change === "deleted")
        await engine.deleteTextFile({
          ...at,
          path: step.path,
          expectedSha256: step.before.sha256,
        });
      else {
        if (step.change !== "edited") await removeEmptyFolder(join(rootPath, step.path));
        if (step.change === "moved") await move(step.from, step.path);
        if (step.change !== "moved" || !same(step.before, step.after)) {
          const guard =
            step.change === "added" ? { createOnly: true } : { expectedSha256: step.before.sha256 };
          const value = await read(step.after);
          assertPublished(
            step.path,
            typeof value === "string"
              ? await engine.writeTextFile({
                  ...at,
                  ...guard,
                  path: step.path,
                  text: value,
                  publish: true,
                })
              : await engine.writeBinaryFile({ ...at, ...guard, path: step.path, bytes: value }),
          );
        }
      }
      written += 1;
    }
  } catch (error) {
    throw new MergeStoppedError(written, error);
  }
}

/**
 * Fills a new folder from the workspace's. A file that can't be read now is
 * skipped: the first catch up writes every file History has.
 */
export async function seedCopy(rootPath: string, folder: string, source: CopySource) {
  const files = source.files.map((file) => file.path);
  for (const path of new Set([...files.map(dirname), ...source.emptyFolders]))
    await mkdir(join(folder, path), { recursive: true });
  const skipped: string[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: SEED_LANES }, async () => {
      while (next < files.length) {
        const path = files[next++]!;
        await copyFile(
          join(rootPath, path),
          join(folder, path),
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        ).catch(() => skipped.push(path));
      }
    }),
  );
  return skipped;
}
