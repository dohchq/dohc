import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  stat,
  utimes,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { AUTOMATIONS_FILE_NAME } from "@dohc/automation-executor/collection-automations";
import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import {
  MAX_VERSIONED_BINARY_FILE_BYTES,
  type MomentWriteAuthor,
  VersionedTextStoreError,
} from "@dohc/workspace-contracts/engine";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { validateUserMaterializePath } from "@dohc/workspace-contracts/workspace-paths";
import { sameFsEntry } from "@dohc/workspace-core";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { mergeMarkdown } from "@dohc/workspace-engine-client/merge";
import { isCanvasLayoutPath } from "../canvasFolder";
import { readCopySource, type CopySource } from "./copyWorkspaceFiles";
import { indexFolder } from "./unlistedWorkspaceEngine";
import type { CaptureVersionedTextStore } from "./workspaceEngineCaptureLiveStore";
import { historyPathAdmission, readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";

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
// Some files on disk stay out of all this: secrets, files over History's limit,
// anything it doesn't track. A side that has one still has it, so its absence
// from History never reads as a delete, and nothing is written over it.
//
// This leaves the engine's own merges between Versions alone. They take a file
// that goes back to what it was as an undone merge, and merge it again, so a
// copy could never delete a file it took in.

export const BASE_VERSION_NAME = "Real workspace";
const MAIN = "main";
const LANES = 8;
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
  /** `to` is where it went, when a move had to become a delete and an add. */
  | { change: "deleted"; path: string; before: FileContent; to?: string }
  | { change: "moved"; from: string; path: string; before: FileContent; after: FileContent };

const before = (step: CopyStep) => (step.change === "added" ? undefined : step.before);
const after = (step: CopyStep) => (step.change === "deleted" ? undefined : step.after);
const same = (a: FileContent | undefined, b: FileContent | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.kind === b.kind && a.sha256 === b.sha256);
const content = ({ kind, sha256 }: FileContent): FileContent => ({ kind, sha256 });
const EMPTY = createHash("sha256").digest("hex");
type Move = Extract<CopyStep, { change: "moved" }>;
const isEditedMove = (step: CopyStep): step is Move =>
  step.change === "moved" && !same(step.before, step.after);

/**
 * For each step, the first of the steps it can only merge together with. One
 * that frees a name goes with the one that takes it, or that needs a folder
 * there: merging only one of them would always fail. One that removes a file's
 * content goes with the one that puts it somewhere else, so it's never lost.
 */
export function stepsTogether(steps: readonly CopyStep[]): number[] {
  const first = steps.map((_, index) => index);
  const root = (index: number): number =>
    first[index] === index ? index : (first[index] = root(first[index]!));
  const join = (a: number, b: number) => {
    const [low, high] = [root(a), root(b)].sort((x, y) => x - y);
    first[high!] = low!;
  };
  const named = new Map<string, number>();
  const names = steps.map((step) =>
    [
      step.path,
      ...(step.change === "moved" ? [step.from] : []),
      ...(step.change === "deleted" && step.to !== undefined ? [step.to] : []),
    ].map(pathCollisionKey),
  );
  names.forEach((keys, index) => {
    for (const key of keys) {
      const other = named.get(key);
      if (other === undefined) named.set(key, index);
      else join(other, index);
    }
  });
  names.forEach((keys, index) => {
    for (const key of keys)
      for (let at = key.lastIndexOf("/"); at > 0; at = key.lastIndexOf("/", at - 1)) {
        const above = named.get(key.slice(0, at));
        if (above !== undefined) join(above, index);
      }
  });
  // dohc sees some moves as a file that went and one that came. An edit only
  // happens to share content, as two notes from one template do.
  const came = Map.groupBy(steps.keys(), (index) => {
    const step = steps[index]!;
    return step.change === "added" || isEditedMove(step) ? step.after.sha256 : undefined;
  });
  steps.forEach((step, index) => {
    if (step.change !== "deleted" && !isEditedMove(step)) return;
    // An empty file has nothing to lose.
    if (step.before.sha256 === EMPTY) return;
    const others = came.get(step.before.sha256) ?? [];
    // The rest are together from here on, so the next one needs only the first.
    for (const other of [...others.splice(1), ...others]) join(other, index);
  });
  return steps.map((_, index) => root(index));
}

interface ListedFile {
  path: string;
  objectId: string;
  contentKind: "text" | "binary";
  sha256: string | null;
  binarySha256?: string | null;
  byteLength?: number | null;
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
    // A workspace can keep larger files for itself. No write between stores carries one.
    if (!travels(file.path) || (file.byteLength ?? 0) > MAX_VERSIONED_BINARY_FILE_BYTES) continue;
    const { contentKind: kind, objectId } = file;
    const sha256 = (kind === "binary" ? file.binarySha256 : null) ?? file.sha256;
    if (sha256 === null) throw new Error(`dohc has not finished reading ${file.path}.`);
    heads.set(file.path, { kind, sha256, objectId });
  }
  return heads;
}

/**
 * What a copy leaves out by name. Folders dohc ignores, such as node_modules, go
 * unmentioned, but for a Git repository: its commits are work.
 */
export const staysBehind = ({ canvases, automations, leftOut }: CopySource): string[] => [
  ...canvases,
  ...automations,
  ...leftOut.secrets,
  ...leftOut.untracked,
  ...leftOut.links,
  ...leftOut.folderRules,
  ...leftOut.other,
  ...leftOut.ignoredFolders.filter((path) => /(?:^|\/)\.git$/iu.test(path)),
];

/** A folder's files now: those that travel, and the others on its disk. */
interface Side {
  heads: Heads;
  /** The older versions History has of files that are too large to travel now. */
  grown: Heads;
  apart: readonly string[];
  isApart(path: string): boolean;
}

async function sideOf({ engine, workspaceId, rootPath }: OpenFolder): Promise<Side> {
  await indexFolder(engine, undefined, rootPath);
  const source = await readCopySource(rootPath, { leave: new Set() });
  // History keeps the version from before a file grew too large. What is on
  // the disk now can't travel, so neither does that older version.
  const tooLarge = new Set<string>();
  const files = source.files.map((file) => file.path);
  await inLanes(files, async (path) => {
    const now = await lstat(join(rootPath, path)).catch(() => null);
    if (now && now.size > MAX_VERSIONED_BINARY_FILE_BYTES) tooLarge.add(path.normalize("NFC"));
  });
  const heads = new Map<string, Head>();
  const grown = new Map<string, Head>();
  for (const [path, head] of await headsOf(engine, workspaceId, MAIN))
    (tooLarge.has(path.normalize("NFC")) ? grown : heads).set(path, head);
  // Some disks spell a name's accents another way than History does.
  const held = new Set([...heads.keys()].map((path) => path.normalize("NFC")));
  const apart = [...files, ...staysBehind(source)]
    .filter((path) => !held.has(path.normalize("NFC")))
    .sort();
  const keys = new Set(apart.map(pathCollisionKey));
  return { heads, grown, apart, isApart: (path) => keys.has(pathCollisionKey(path)) };
}

/** What is on a folder's disk now. It reads the same again until someone changes a file. */
export async function filesOnDisk(rootPath: string): Promise<string> {
  const source = await readCopySource(rootPath, { leave: new Set() });
  const paths = [...source.files.map((file) => file.path), ...staysBehind(source)];
  const seen = new Map<string, string>();
  await inLanes(paths, async (path) => {
    const now = await lstat(join(rootPath, path)).catch(() => null);
    if (now) seen.set(path, `${now.size} ${now.mtimeMs} ${now.ino}`);
  });
  return JSON.stringify([...seen].sort());
}

/**
 * What turns `before` into `after`, in no order. Files keep their identity
 * between a store's Versions, so a file at a new path with its old one gone was
 * moved.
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
  return steps;
}

// A move that needs another move's old name, or a folder in its place, can't
// run in any order. It becomes a delete and an add, which do.
function untangled(steps: readonly CopyStep[]): CopyStep[] {
  const above = (key: string) =>
    key.split("/").flatMap((_, index, names) => (index ? [names.slice(0, index).join("/")] : []));
  const left = new Map<string, number>();
  for (const step of steps)
    if (step.change === "moved") {
      const key = pathCollisionKey(step.from);
      left.set(key, (left.get(key) ?? 0) + 1);
    }
  const folders = new Set([...left.keys()].flatMap(above));
  return steps.flatMap((step): CopyStep[] => {
    if (step.change !== "moved") return [step];
    const { from, path, before, after } = step;
    const key = pathCollisionKey(path);
    // A file that only changes its capitals takes its own old name.
    const others = (left.get(key) ?? 0) - (pathCollisionKey(from) === key ? 1 : 0);
    if (others === 0 && !folders.has(key) && !above(key).some((folder) => left.has(folder)))
      return [step];
    return [
      { change: "deleted", path: from, before, to: path },
      { change: "added", path, after },
    ];
  });
}

// Deletes and moves free the names that later steps take, on a disk that
// ignores capitals too. Edits come before moves, so a link the copy already
// updated has nothing left for the engine to rewrite when its target moves.
const ORDER = { deleted: 0, edited: 1, moved: 2, added: 3 } as const;
const inWriteOrder = (steps: readonly CopyStep[]) =>
  untangled(steps).sort(
    (a, b) => ORDER[a.change] - ORDER[b.change] || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );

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
  rootPath: string;
}
export interface OpenCopy extends OpenFolder {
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
export async function startBase({
  engine,
  workspaceId,
}: Omit<OpenFolder, "rootPath">): Promise<string> {
  await indexFolder(engine);
  const version = await engine.createNamedVersion({
    workspaceId,
    name: BASE_VERSION_NAME,
    fromVersionId: MAIN,
  });
  return version.id;
}

const baseOf = (copy: OpenCopy) => headsOf(copy.engine, copy.workspaceId, copy.baseVersionId);

// The older versions of files that grew too large and have a new name. One at
// its own name is known by that, and must not stand in for another file.
const renamedGrown = (side: Side, base: Heads) =>
  [...side.grown].flatMap(([path, head]) => (same(base.get(path), head) ? [] : [head]));

// What the workspace did since the copy last took it in.
async function behind(copy: OpenCopy, workspace: OpenFolder) {
  const [theirs, mine] = await Promise.all([sideOf(workspace), sideOf(copy)]);
  const base = await baseOf(copy);
  const steps = inWriteOrder(stepsBetween(base, inBaseIdentities(theirs.heads, base, mine.heads)));
  // One that also has a new name there is known by its older version.
  const outgrown = (step: CopyStep) =>
    step.change === "deleted" &&
    (theirs.isApart(step.path) ||
      renamedGrown(theirs, base).some((head) => same(head, step.before)));
  return {
    mine: mine.heads,
    steps: steps.filter((step) => !outgrown(step)),
    // The workspace still has these, in a form a copy can't take.
    notUpdated: steps.filter(outgrown).map((step) => step.path),
    read: contentReader(workspace.engine, workspace.workspaceId),
  };
}

/**
 * A file both changed, and what each side's held then. Null: none that travels.
 */
export interface CopyConflict {
  path: string;
  workspace: string | null;
  copy: string | null;
}

/** Brings what the workspace changed since the last time into the copy. */
export async function catchUp(
  copy: OpenCopy,
  workspace: OpenFolder,
): Promise<{ updated: number; conflicts: CopyConflict[]; notUpdated: string[] }> {
  const { mine, steps, notUpdated, read } = await behind(copy, workspace);
  const conflicts: CopyConflict[] = [];
  for (const step of steps) {
    const now = mine.get(step.path);
    const theirs = after(step);
    // The copy first, so stopping between the two leaves nothing to repair.
    if (!same(now, theirs)) {
      const taken = await combine(copy, step, now, read);
      if (taken === "clash") {
        conflicts.push({
          path: step.path,
          workspace: theirs?.sha256 ?? null,
          copy: now?.sha256 ?? null,
        });
        continue;
      }
      await place(copy, step.path, now, taken.value);
    }
    await writeBase(copy, [step], read);
  }
  return { updated: steps.length - conflicts.length, conflicts, notUpdated };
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

// Files by the name a disk that ignores capitals gives them.
type Named = ReadonlyMap<string, readonly string[]>;
const byName = (paths: Iterable<string>): Named => Map.groupBy(paths, pathCollisionKey);

// What has to go before a file can be at a path: some of `leaving`, or null for
// anything else. History leaves some files alone, and some disks ignore
// capitals, so this looks at the disk: a file or a link where the path needs a
// folder is in the way, and a folder that holds no files is not.
async function inTheWay(
  rootPath: string,
  path: string,
  leaving: Named = new Map(),
): Promise<readonly string[] | null> {
  const names = path.split("/");
  for (let depth = 1; depth <= names.length; depth++) {
    const at = names.slice(0, depth).join("/");
    const found = await lstat(join(rootPath, at)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!found) return [];
    if (found.isDirectory()) continue;
    if (!found.isFile()) return null;
    // Where capitals tell files apart, another file can have nearly the name.
    for (const file of leaving.get(pathCollisionKey(at)) ?? [])
      if (file === at || (await isSameFile(join(rootPath, file), join(rootPath, at))))
        return [file];
    return null;
  }
  const inside: string[] = [];
  for (const name of await readdir(join(rootPath, path))) {
    const files = await inTheWay(rootPath, `${path}/${name}`, leaving);
    if (!files) return null;
    inside.push(...files);
  }
  return inside;
}
const isFree = async (...at: Parameters<typeof inTheWay>) => (await inTheWay(...at)) !== null;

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

/** Everything the copy did since it last caught up, whether or not a merge can take it. */
export async function workIn(
  copy: OpenCopy,
): Promise<{ steps: CopyStep[]; mine: Side; stillHas(path: string): boolean }> {
  const mine = await sideOf(copy);
  const base = await baseOf(copy);
  const grown = new Set([...mine.grown.values()].map((head) => head.objectId));
  const known = new Set([...base.values()].map((head) => head.objectId));
  const renamed = [...mine.grown].flatMap(([path, head]) =>
    base.has(path) || known.has(head.objectId) ? [] : [head],
  );
  return {
    steps: stepsBetween(base, mine.heads),
    mine,
    // In a form a merge can't take, maybe under a new name. A file the copy took
    // in later has another id in its base, so its content tells it too, but only
    // at a new path: one at a path the base has is that file, whatever it held.
    stillHas: (path) => {
      const was = base.get(path);
      if (mine.isApart(path) || !was) return mine.isApart(path);
      return grown.has(was.objectId) || renamed.some((head) => same(head, was));
    },
  };
}

const leaves = (step: CopyStep) =>
  step.change === "deleted" ? [step.path] : step.change === "moved" ? [step.from] : [];

/** What a merge would write, and what it would leave in the copy. */
export async function changesIn(
  copy: OpenCopy,
  workspace: OpenFolder,
): Promise<{ steps: CopyStep[]; notMerged: string[] }> {
  const { steps: all, mine, stillHas } = await workIn(copy);
  const theirs = await sideOf(workspace);
  const { rootPath } = workspace;
  const tracked = historyPathAdmission(await readWorkspaceEnginePolicy(rootPath));
  const writable = (path: string) =>
    tracked(path) && validateUserMaterializePath(path, { platform: process.platform }).ok;
  // The next update sorts out what History holds, so only the rest is in the way.
  const held = byName(theirs.heads.keys());
  // The files that have to go first, or null for a change that can't be merged.
  const needs = async (step: CopyStep) => {
    if (step.change === "deleted" && stillHas(step.path)) return null;
    if (step.change !== "added" && theirs.isApart(step.change === "moved" ? step.from : step.path))
      return null;
    if (step.change === "deleted") return [];
    if (!writable(step.path)) return null;
    return step.change === "edited" ? [] : inTheWay(rootPath, step.path, held);
  };
  const able = new Map<CopyStep, readonly string[]>();
  for (const step of all) {
    const files = await needs(step);
    if (files) able.set(step, files);
  }
  // Another file the copy still has keeps its name, and so does one whose own
  // change stays behind, so what needs that name stays behind too.
  for (let count = -1; count !== able.size;) {
    count = able.size;
    const staying = new Set(all.flatMap((step) => (able.has(step) ? [] : leaves(step))));
    for (const [step, files] of able)
      if (files.some((file) => staying.has(file) || (file !== step.path && mine.heads.has(file))))
        able.delete(step);
  }
  const left = all.filter((step) => !able.has(step)).map(({ path }) => path);
  return {
    steps: inWriteOrder([...able.keys()]),
    notMerged: [...new Set([...mine.apart, ...left])].sort(),
  };
}

/** Records that these steps are in the workspace now, so they stop being changes. */
export const recordMerged = (copy: OpenCopy, steps: readonly CopyStep[]): Promise<void> =>
  writeBase(copy, steps, contentReader(copy.engine, copy.workspaceId));

/**
 * Settles a conflict with the copy's file as it is now, or with the
 * workspace's. It does nothing when the file it would give up changed since the
 * conflict was found, or when something else has its name in the copy.
 */
export async function settleConflict(
  copy: OpenCopy,
  workspace: OpenFolder,
  { path, ...found }: CopyConflict,
  keep: "copy" | "workspace",
): Promise<"settled" | "changed" | "name-taken"> {
  const { mine, steps, read } = await behind(copy, workspace);
  const step = steps.find((current) => current.path === path);
  if (!step || (after(step)?.sha256 ?? null) !== found.workspace) return "changed";
  const now = mine.get(path);
  const theirs = after(step);
  if (keep === "workspace" && !same(now, theirs)) {
    if ((now?.sha256 ?? null) !== found.copy) return "changed";
    if (!now && !(await isFree(copy.rootPath, path))) return "name-taken";
    await place(copy, path, now, theirs && (await read(theirs)));
  }
  await writeBase(copy, [step], read);
  return "settled";
}

/** The workspace no longer has the files dohc asked about. Nothing was written. */
export class ApprovedFilesChangedError extends Error {
  override name = "ApprovedFilesChangedError";
  constructor(readonly paths: string[]) {
    const more = paths.length > 1 ? ` and ${paths.length - 1} more` : "";
    super(`${paths[0]}${more} changed after dohc asked.`);
  }
}

/** Some approved files are in the workspace. History can put each one back. */
export class MergeStoppedError extends Error {
  override name = "MergeStoppedError";
  constructor(
    /** What the workspace has now. A file that moved but wasn't edited is here as a move. */
    readonly done: readonly CopyStep[],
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
  const freed = byName(steps.flatMap(leaves));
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
  const done: CopyStep[] = [];
  let writing = "";
  try {
    for (const step of steps) {
      writing = step.path;
      if (step.change === "deleted") {
        const { path, before } = step;
        await engine.deleteTextFile({ ...at, path, expectedSha256: before.sha256 });
        done.push(step);
        continue;
      }
      const { path } = step;
      const edits = step.change !== "moved" || !same(step.before, step.after);
      // First, so a file that can't be read changes nothing.
      const value = edits ? await read(step.after) : null;
      if (step.change !== "edited") await removeEmptyFolder(join(rootPath, path));
      if (step.change === "moved") {
        await moveFile(engine, rootPath, at, step, () =>
          done.push({ ...step, after: step.before }),
        );
      }
      if (value !== null) {
        const guard =
          step.change === "added" ? { createOnly: true } : { expectedSha256: step.before.sha256 };
        assertPublished(
          path,
          typeof value === "string"
            ? await engine.writeTextFile({ ...at, ...guard, path, text: value, publish: true })
            : await engine.writeBinaryFile({ ...at, ...guard, path, bytes: value }),
        );
      }
      if (step.change === "moved") done.pop();
      done.push(step);
    }
  } catch (error) {
    const changed =
      error instanceof VersionedTextStoreError &&
      ["write-precondition-failed", "target-path-exists"].includes(error.code);
    const cause = changed ? new ApprovedFilesChangedError([writing]) : error;
    throw done.length > 0 ? new MergeStoppedError(done, cause) : cause;
  }
}

// The engine records a move that the disk already made, and capture waits
// meanwhile so it doesn't record a deleted file and a new one.
async function moveFile(
  engine: CaptureVersionedTextStore,
  rootPath: string,
  at: Omit<Parameters<CaptureVersionedTextStore["renameTextFile"]>[0], "fromPath" | "toPath">,
  { from, path, before }: Move,
  onMoved: () => void,
): Promise<void> {
  const { holdCapture, releaseCapture, moveFileUnderHold } = engine;
  if (!holdCapture || !releaseCapture || !moveFileUnderHold)
    throw new Error("This engine cannot move a file. Restart dohc to try again.");
  const [source, target] = [join(rootPath, from), join(rootPath, path)];
  const { holdId } = await holdCapture.call(engine, {});
  let newFolder: string | undefined;
  try {
    newFolder = await mkdir(dirname(target), { recursive: true });
    // The engine moves whatever is there, so check that it's what they approved.
    const found = await lstat(source);
    const approved =
      found.isFile() &&
      found.size <= MAX_VERSIONED_BINARY_FILE_BYTES &&
      createHash("sha256")
        .update(await readFile(source))
        .digest("hex") === before.sha256;
    if (!approved) throw new ApprovedFilesChangedError([from]);
    const outcome = await moveFileUnderHold.call(engine, { holdId, fromPath: from, toPath: path });
    if (!outcome.moved) {
      // A Mac says a file's own name in other capitals is taken, and some disks
      // can't refuse to replace a file. So look, then rename.
      const free =
        (await isSameFile(source, target)) ||
        (outcome.reason === "no-replace-unsupported" && (await isFree(rootPath, path)));
      if (!free) throw new Error(`dohc could not move ${from} to ${path}.`);
      await rename(source, target);
    }
    newFolder = undefined;
    onMoved();
    await engine.renameTextFile({ ...at, fromPath: from, toPath: path, captureHoldId: holdId });
  } finally {
    if (newFolder) await removeEmptyFolder(newFolder).catch(() => undefined);
    // A hold nobody releases ends by itself.
    await releaseCapture.call(engine, holdId).catch(() => false);
  }
}

async function isSameFile(source: string, target: string): Promise<boolean> {
  if (pathCollisionKey(source) !== pathCollisionKey(target)) return false;
  const [a, b] = await Promise.all(
    [source, target].map((path) => lstat(path, { bigint: true }).catch(() => null)),
  );
  return !!a && !!b && sameFsEntry(a, b) === "same";
}

/**
 * Fills a new folder from the workspace's, and returns the files it skipped:
 * those over History's limit, and those it can't read now. The first catch up
 * writes every file History has.
 */
export async function seedCopy(rootPath: string, folder: string, source: CopySource) {
  const files = source.files.map((file) => file.path);
  for (const path of new Set([...files.map(dirname), ...source.emptyFolders]))
    await mkdir(join(folder, path), { recursive: true });
  const skipped: string[] = [];
  const copy = async (path: string) => {
    const [from, to] = [join(rootPath, path), join(folder, path)];
    const { size, atime, mtime } = await stat(from);
    if (size > MAX_VERSIONED_BINARY_FILE_BYTES) return false;
    await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    // The engine follows a moved file only if it knew the file, and it doesn't
    // trust what it knows of a file that changed a moment ago.
    await utimes(to, atime, mtime);
    return true;
  };
  await inLanes(files, async (path) => {
    if (!(await copy(path).catch(() => false))) skipped.push(path);
  });
  return skipped;
}

async function inLanes(paths: readonly string[], work: (path: string) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: LANES }, async () => {
      while (next < paths.length) await work(paths[next++]!);
    }),
  );
}
