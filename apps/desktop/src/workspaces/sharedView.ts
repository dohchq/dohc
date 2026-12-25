import { randomUUID } from "node:crypto";
import { errorMessage } from "./workspaceError";
import { atomicReplaceFile } from "../atomicReplaceFile";
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { readOwnedFile } from "@dohc/workspace-core/owned-file";
import { isInside } from "../security/pathContainment";
import { existingAncestor } from "./workspaceFiles";
import { absentAsNull, diskSpelling, lookAlikeSpelling } from "./diskSpelling";
import { assertResolvedWorkspacePath } from "./workspaceRealPath";
import {
  SharedFileArrivingError,
  ShareUnavailableError,
  RelayUnauthorizedError,
  type PullShareViewResult,
  type ShareReachSignatures,
  type ShareViewChangedPath,
  type ShareViewRefusal,
  type SyncRelayConnection,
} from "@dohc/workspace-contracts/relay";
import { grantLevels } from "./shareViewReach";
import { replacedShareEdits, unsentShareEdits, type KeptShareEdit } from "./shareViewKeptEdits";
import { shareViewWriteLevel, writeScopeOfLevels } from "./shareWriteGate";
import { shareStillStands, type ShareViewSelector } from "./shareViewInfo";
import {
  type WorkspaceOperationLease,
  withExclusiveWorkspaceOperation,
  withOrderedWorkspaceTargetPath,
  withOrderedWorkspaceTargetPathInLease,
} from "./workspaceAssets";
import { readDiskContent, type DiskTextState } from "./workspaceEngineCapture";
import type {
  CaptureTextFileMetadata,
  CaptureVersionedTextStore,
} from "./workspaceEngineCaptureLiveStore";
import {
  assertActiveShareViewFilesOwner,
  type ShareViewFilesOwnerCapability,
  withActiveShareViewFilesOwnerOperation,
} from "./shareViewFilesOwner";
import {
  recordedShareSelector,
  SharePinInvalidError,
  unjournalablePathMessages,
  type UnjournalablePath,
} from "./shareViewRecords";
import {
  deniedWords,
  localStateFolder,
  LocalStateFolderError,
  LocalStateUnavailableError,
  readOwnedLocalStateFolder,
  type LocalStateWorkspace,
} from "./workspaceLocalState";

// The receive side of a relay share: a shared view is a local
// engine store fed exclusively by the share's filtered op log — no watcher,
// no capture, no push. This module owns the pull + disk materialization the
// openSharedView/refreshSharedView IPC handlers drive.

export type SharedViewRefreshStatus = "updated" | "unchanged" | "ended";

/** A pull whose cursor is committed: the next cursor and what the pull changed. Scheduling state, never part of the refresh result. */
export interface ShareViewPullCommitted {
  cursor: number;
  changes: readonly { path: string; operation: "write" | "delete" }[];
}

export interface RefreshSharedViewOutcome {
  status: SharedViewRefreshStatus;
  changedPaths: number;
  excludedPaths: string[];
  unjournalablePaths: UnjournalablePath[];
  collisionRecordQuarantined?: boolean;
  // Ops the pull refused. The pull skips them and keeps going, so without
  // this the view silently stops carrying part of what the granter shares.
  refusedOps: number;
  // The first refusal's message, for the UI. It names the constraint the op
  // broke; the whole list goes to the log.
  refusedDetail: string | null;
  // Set when the relay now selects this view under other levels or another
  // visible set. The pull applied nothing and the caller reads the reach.
  reachChanged?: ShareReachSignatures;
  // Set when the visible set changed: the engine closed the copy, and only
  // this rebuild reads it until the new copy is swapped in.
  rebuildId?: string;
}

export type StandaloneShareViewRefreshOutcome =
  | ({
      ok: true;
      collisionRecordQuarantined: boolean;
    } & RefreshSharedViewOutcome)
  | ({
      ok: false;
      changedPaths: number;
      errorMessage: string;
      errorKind?: "unauthorized" | "collision-record" | "file-arriving";
      // For a collision-record refusal: what kept dohc from reading or
      // setting aside the record.
      errorCause?: string;
    } & SetAsideCollisionRecord);

// Set when this refresh's capture set the collision record aside, whether the
// refresh then completed or failed.
type SetAsideCollisionRecord = Pick<RefreshSharedViewOutcome, "collisionRecordQuarantined">;

export function setAsideCollisionRecord(
  captured: CaptureSharedViewRefreshOutcome,
): SetAsideCollisionRecord {
  return captured.collisionRecordQuarantined ? { collisionRecordQuarantined: true } : {};
}

export interface CaptureSharedViewLocalDivergenceOutcome {
  capturedPaths: number;
  repairedPaths: number;
  unjournalablePaths: UnjournalablePath[];
  failedPaths?: string[];
  remainingPreservedPaths?: string[];
}

export interface CaptureSharedViewRefreshOutcome extends CaptureSharedViewLocalDivergenceOutcome {
  collisionRecordQuarantined?: boolean;
}

// Capture failing mid-pass still leaves whatever it fixed before the throw —
// the pending marker for the one unreadable path survives (capture's
// pending branch fails closed rather than guessing), but the
// repairs or edits capture already applied to every entry visited before it
// are real and already durable. This carries those counts on the error so a
// caller can account for the work completed before capture failed instead of
// treating the whole pass as though it changed nothing.
class CapturePartialFailureError extends Error {
  constructor(
    readonly capturedPaths: number,
    readonly repairedPaths: number,
    readonly path: string,
    readonly reason: "unreadable" | "other",
    options: { cause: unknown },
  ) {
    super(options.cause instanceof Error ? options.cause.message : String(options.cause), options);
    this.name = "CapturePartialFailureError";
    if (options.cause instanceof CollisionRecordRefusal) {
      Object.assign(this, { code: options.cause.code });
    }
  }
}

// A failure while resolving or inspecting the target before a mutation runs.
// This keeps path access failures distinct from failures inside the store.
class SharedViewTargetAccessError extends Error {
  constructor(options: { cause: unknown }) {
    super(options.cause instanceof Error ? options.cause.message : String(options.cause), options);
    this.name = "SharedViewTargetAccessError";
  }
}

export function standaloneShareViewFailureOutcome(
  error: unknown,
  changedPaths: number,
): Extract<StandaloneShareViewRefreshOutcome, { ok: false }> {
  // A damaged pin never heals on retry. Main turns this into a specific
  // "record is damaged" message, so keep it as a rejection.
  if (error instanceof SharePinInvalidError) throw error;
  if (error instanceof CollisionRecordRefusal) return collisionRecordFailure(error, changedPaths);
  if (error instanceof CapturePartialFailureError) {
    if (error.cause instanceof CollisionRecordRefusal) {
      return collisionRecordFailure(error.cause, error.capturedPaths + error.repairedPaths);
    }
    return {
      ok: false,
      changedPaths: error.capturedPaths + error.repairedPaths,
      errorMessage:
        error.reason === "unreadable"
          ? (unjournalablePathMessages([{ path: error.path, reason: "unreadable" }])[0] ??
            error.message)
          : error.message,
    };
  }
  return {
    ok: false,
    changedPaths,
    errorMessage: errorMessage(error),
    ...(error instanceof RelayUnauthorizedError ? { errorKind: "unauthorized" as const } : {}),
    ...(error instanceof SharedFileArrivingError ? { errorKind: "file-arriving" as const } : {}),
  };
}

function collisionRecordFailure(
  refusal: CollisionRecordRefusal,
  changedPaths: number,
): Extract<StandaloneShareViewRefreshOutcome, { ok: false }> {
  return {
    ok: false,
    changedPaths,
    errorMessage: refusal.message,
    errorKind: "collision-record",
    ...(refusal.cause instanceof Error &&
    "code" in refusal.cause &&
    typeof refusal.cause.code === "string"
      ? { errorCause: errorMessage(refusal.cause) }
      : {}),
  };
}

// Whether a refresh stopped because dohc could not read the share's collision
// record, or could not set it aside. A mount's refresh row carries this kind.
export function isCollisionRecordRefusal(error: unknown): boolean {
  return (
    error instanceof CollisionRecordRefusal ||
    (error instanceof CapturePartialFailureError && error.cause instanceof CollisionRecordRefusal)
  );
}

// Containment before any disk write: the engine already restricts paths to
// validated workspace-relative ones, but a defense layer this close to
// fs writes is cheap and permanent.
function containedTarget(rootDir: string, relativePath: string): string {
  const target = resolve(rootDir, relativePath);
  const root = resolve(rootDir);
  if (!isInside(root, target)) {
    throw new Error(`Shared view path escapes the workspace: ${relativePath}`);
  }
  return target;
}

// Keep files in place when a shared path needs a folder. Remove links as links.
async function healTamperedProjectionPath(
  realRoot: string,
  relativePath: string,
): Promise<string | null> {
  if (classifyEngineFilePath(relativePath).kind !== "tracked") return null;
  const containedRoot = resolve(realRoot);
  let current = realRoot;
  const segments = relativePath.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    current = resolve(current, segments[index]!);
    if (!isInside(containedRoot, current)) return null;
    const stat = await lstat(current).catch(() => null);
    if (stat === null) return null;
    if (stat.isSymbolicLink()) {
      await rm(current, { force: true });
      return null;
    }
    const isAncestor = index < segments.length - 1;
    if (isAncestor && !stat.isDirectory()) {
      return relativePath;
    }
  }
  return null;
}

// Exported so a caller that must ask "what is at this path?" Before it acts
// resolves it exactly the way materialization itself will — an ancestor
// symlink can then never make a guard look at one entry while the write or
// removal that follows touches another. ShareViewFiles' in-app rename and
// delete primitives are those callers.
export async function resolvedShareViewTarget(
  rootDir: string,
  relativePath: string,
): Promise<string> {
  const { resolvedAbsolute } = await assertResolvedWorkspacePath({
    rootPath: rootDir,
    absolutePath: containedTarget(rootDir, relativePath),
    spelled: relativePath,
    label: "Shared view path",
    access: "entry",
  });
  return resolvedAbsolute;
}

// Every store mutation inside captureSharedViewLocalDivergence must run through
// this helper. There is no other correct way to mutate the store from here —
// a branch added later that calls store.deleteTextFile / writeDiskContentToStore
// / materializeSharedViewPaths directly, outside this helper, reintroduces the
// exact race this function exists to close. The scanned-deletion branch locks
// too.
async function withCaptureMutationLock<T>(
  rootDir: string,
  path: string,
  workspaceLease: WorkspaceOperationLease | undefined,
  operation: (resolvedTarget: string) => Promise<T>,
): Promise<T> {
  let resolvedTarget: string;
  try {
    resolvedTarget = await resolvedShareViewTarget(rootDir, path);
  } catch (error) {
    throw new SharedViewTargetAccessError({ cause: error });
  }
  const run = () => operation(resolvedTarget);
  return workspaceLease === undefined
    ? withOrderedWorkspaceTargetPath(rootDir, resolvedTarget, run)
    : withOrderedWorkspaceTargetPathInLease(rootDir, workspaceLease, resolvedTarget, run);
}

// Whether the disk might reach `path`'s file through another spelling, as the
// engine's `reaches_other_spelling` decides. A path with other than ASCII
// characters can differ in Unicode case or normalization, which this can't
// test, so it counts. An ASCII segment has two other spellings: its letters in
// the other case, and its `;`, `` ` `` and `K` as the only other characters
// Unicode normalizes to them. A disk that keeps every spelling apart needs no
// owner lookup.
async function reachesOtherSpelling(rootDir: string, path: string): Promise<boolean> {
  if (!/^[\x00-\x7f]*$/u.test(path)) return true;
  const segments = path.split("/");
  for (const [index, segment] of segments.entries()) {
    const swapped = [...segment]
      .map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
      .join("");
    const composed = lookAlikeSpelling(segment);
    for (const spelling of [swapped, composed]) {
      if (spelling === segment) continue;
      const probe = [...segments.slice(0, index), spelling, ...segments.slice(index + 1)];
      if (
        await lstat(join(rootDir, ...probe)).then(
          () => true,
          () => false,
        )
      )
        return true;
    }
  }
  return false;
}

// Live paths by how a disk that ignores case or Unicode normalization names
// them, so each key lists the spellings that can reach one file.
function spellingGroups(paths: Iterable<string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const key = pathCollisionKey(path);
    const group = groups.get(key);
    if (group) group.push(path);
    else groups.set(key, [path]);
  }
  return groups;
}

// The first other spelling in `spellings` that `owns` accepts, by path, whose
// regular file is the one at `target`, as `Notes.md` reaches `notes.md`'s
// file on a disk that ignores case. The disk decides, so a folder that keeps
// case apart holds two files. Unknown identities stop materialization and
// exclude paths from capture; collision checks keep them as local collisions.
async function spellingSharingFile(
  rootDir: string,
  path: string,
  target: string,
  spellings: ReadonlyMap<string, readonly string[]>,
  owns: (other: string) => boolean = () => true,
): Promise<string | null> {
  const others = (spellings.get(pathCollisionKey(path)) ?? [])
    .filter((other) => other !== path && owns(other))
    .sort();
  if (others.length === 0) return null;
  const file = await lstat(target, { bigint: true }).catch(absentAsNull);
  if (!file?.isFile()) return null;
  const realFile = await realpath(target).catch(absentAsNull);
  if (realFile === null) return null;
  let storedFile: Promise<string | null> | undefined;
  for (const other of others) {
    const otherTarget = containedTarget(rootDir, other);
    const otherFile = await lstat(otherTarget, { bigint: true }).catch(absentAsNull);
    if (!otherFile?.isFile()) continue;
    const realOther = await realpath(otherTarget).catch(absentAsNull);
    if (realOther === null) continue;
    if (realFile === realOther) return other;
    // Only Linux realpath keeps lookup case; elsewhere the realpath check above decides.
    if (
      process.platform === "linux" &&
      basename(target) === basename(otherTarget) &&
      file.dev === otherFile.dev &&
      file.ino === otherFile.ino &&
      file.ctimeNs === otherFile.ctimeNs
    ) {
      const [parent, otherParent] = await Promise.all([
        stat(dirname(target), { bigint: true }).catch(absentAsNull),
        stat(dirname(otherTarget), { bigint: true }).catch(absentAsNull),
      ]);
      if (
        parent !== null &&
        otherParent !== null &&
        parent.ino !== 0n &&
        parent.dev === otherParent.dev &&
        parent.ino === otherParent.ino
      )
        return other;
    }
    storedFile ??= diskSpelling(rootDir, target);
    const [stored, storedOther] = await Promise.all([
      storedFile,
      diskSpelling(rootDir, otherTarget),
    ]);
    if (stored !== null && stored === storedOther) return other;
  }
  return null;
}

// `protectedPaths` are the paths this refresh or capture keeps its hands off,
// such as preserved paths and ones whose capture failed. Answers the deletes
// it left undone because a protected path owns their file, whose debt stays,
// and the spellings it gave a deleted spelling's file to.
async function materializeSharedViewPaths(
  rootDir: string,
  workspaceId: string,
  changedPaths: readonly ShareViewChangedPath[],
  store: CaptureVersionedTextStore,
  protectedPaths: ReadonlySet<string> = new Set(),
): Promise<{ kept: string[]; owners: string[] }> {
  const kept: string[] = [];
  const owners: string[] = [];
  if (changedPaths.length === 0) return { kept, owners };
  const realRoot = await realpath(rootDir);
  // Real containment for the write, not just the lexical check above: a
  // symlink planted inside the materialized tree (a linked directory or a
  // link at the target path) must never redirect relay-controlled bytes
  // outside the root. The parent is realpath-verified after mkdir. A link or
  // folder at the target is removed, never followed; a regular file stays
  // until its replacement is renamed over it. Returns that file's identity.
  async function preparedTarget(target: string): Promise<BigIntStats | null> {
    // Containment before mkdir, not just after: a planted directory symlink
    // on the write path would otherwise have recursive mkdir create real
    // directories outside the projection before the post-check throws. The
    // deepest existing ancestor must already be inside the root.
    const realAncestor = await realpath(await existingAncestor(dirname(target)));
    if (!isInside(realRoot, realAncestor)) {
      throw new Error(`Shared view parent escapes the workspace: ${target}`);
    }
    await mkdir(dirname(target), { recursive: true });
    const realParent = await realpath(dirname(target));
    if (!isInside(realRoot, realParent)) {
      throw new Error(`Shared view parent escapes the workspace: ${target}`);
    }
    // Windows refuses to rename over a read-only file, so that one goes first.
    const existing = await lstat(target, { bigint: true }).catch(absentAsNull);
    if (existing?.isFile() && (existing.mode & 0o200n) !== 0n) return existing;
    await rm(target, { recursive: true, force: true });
    return null;
  }
  const main = await store.ensureMainVersion({ workspaceId });
  // The view's live paths, grouped by how a disk that ignores case or Unicode
  // normalization names them. Read once, at the first delete that needs them.
  let aliases: Map<string, string[]> | undefined;
  // The first other live path, by path, that reaches the regular file at
  // `target`: that path's head owns the file, as the engine decides for
  // workspace peers. A link or folder at the target has no owner; the
  // delete repairs it.
  async function aliasOwner(path: string, target: string): Promise<string | null> {
    if (!(await lstat(target).catch(absentAsNull))?.isFile()) return null;
    if (!(await reachesOtherSpelling(rootDir, path))) return null;
    aliases ??= spellingGroups(
      (await store.listTextFileMetadata({ workspaceId, versionId: main.id })).map(
        (file) => file.path,
      ),
    );
    return spellingSharingFile(rootDir, path, target, aliases);
  }
  // Nothing when `target` already holds `owner`'s head under `owner`'s
  // spelling; otherwise the write of that head that replaces the file.
  async function ownerWrite(owner: string, target: string): Promise<ShareViewChangedPath | null> {
    const head = await store.readTextFile({ workspaceId, versionId: main.id, path: owner });
    if (head === null) return null;
    if (diskMatchesSnapshot(await readDiskContent(target), head)) {
      const real = await realpath(target).catch(() => null);
      if (real !== null && basename(real) === basename(owner)) return null;
      const spelling = await diskSpelling(rootDir, target).catch(() => null);
      if (spelling !== null && basename(spelling) === basename(owner)) return null;
    }
    return {
      path: owner,
      operation: "write",
      contentKind: head.contentKind === "binary" ? "binary" : "text",
    };
  }
  // Every delete before every write. On a disk that ignores case or Unicode
  // normalization, writing `notes.md` opens the `Notes.md` that a delete then
  // removes. A refresh merges its pull's pages, so the changes can arrive in
  // either order.
  const ordered = [
    ...changedPaths.filter((change) => change.operation === "delete"),
    ...changedPaths.filter((change) => change.operation !== "delete"),
  ];
  for (const change of ordered) {
    const target = containedTarget(rootDir, change.path);
    // A mount keeps its own engine store at <mount>/.dohc. Containment cannot
    // see that: an alias planted inside the projection (`docs -> .dohc`)
    // resolves inside the mount and would let relay-controlled bytes rewrite
    // the store that decides what the projection holds. The rule runs against
    // the MOUNT root, which is what `.dohc` means here.
    //
    // "entry" for both operations, because neither follows the leaf: a delete
    // is `rm`, and a write renames a new file over the target. So
    // the leaf is never a path this code reads or writes through, and a
    // tampered one is the thing being repaired. Following it here would refuse
    // a projected file someone replaced with a dangling, escaping, or
    // reserved-target link, and the refresh would throw before it commits its
    // cursor -- wedging every later replay on the same path instead of
    // healing it. The PARENT chain still resolves in full, so an alias into a
    // reserved area is still refused.
    //
    // The prepare, the removal, and the write all run on the resolution this
    // judged. Reusing the spelling would let a directory alias planted after
    // the check take the relay's bytes somewhere the rule never saw.
    const { resolvedAbsolute: resolvedTarget } = await assertResolvedWorkspacePath({
      rootPath: rootDir,
      absolutePath: target,
      spelled: change.path,
      label: "Shared view path",
      access: "entry",
    });
    if (change.operation === "delete") {
      // Deletes get the same REAL-parent containment as writes: a planted
      // directory symlink must not route the unlink outside the root. The
      // final component is safe either way — rm without `recursive`
      // removes a link as a link, never through it.
      const realParent = await realpath(dirname(resolvedTarget)).catch(() => null);
      if (realParent === null) continue; // parent gone — nothing to delete
      if (!isInside(realRoot, realParent)) {
        throw new Error(`Shared view parent escapes the workspace: ${target}`);
      }
      // Another live spelling owns this file. The delete leaves it when it holds
      // that head, and otherwise writes that head there, under that spelling,
      // so capture never reads the deleted path's bytes as that file's.
      const owner = await aliasOwner(change.path, resolvedTarget);
      if (owner !== null) {
        // A protected owner, such as one whose local edits capture could not
        // save, keeps its file untouched. The delete keeps its debt, so a
        // capture after the owner is free settles the file.
        if (protectedPaths.has(owner)) {
          kept.push(change.path);
          continue;
        }
        const write = await ownerWrite(owner, resolvedTarget);
        if (write && !ordered.some((other) => other.path === owner && other.operation !== "delete"))
          ordered.push(write);
        owners.push(owner);
        continue;
      }
      // recursive: a locally tampered DIRECTORY at the target must not
      // wedge the refresh with EISDIR. Node's rm removes a symlink as a
      // link either way — it never recurses through one.
      await rm(resolvedTarget, { recursive: true, force: true });
      continue;
    }
    // Read the content before touching the projection, so a read that throws
    // leaves the current file in place for the next refresh to replay over.
    const content =
      change.contentKind === "binary"
        ? await store.readBinaryFile({
            workspaceId,
            versionId: main.id,
            path: change.path,
          })
        : ((
            await store.readTextFile({
              workspaceId,
              versionId: main.id,
              path: change.path,
            })
          )?.text ?? null);
    const before = await preparedTarget(resolvedTarget);
    if (content === null) {
      // Main no longer has this path, so neither does the projection.
      await rm(resolvedTarget, { recursive: true, force: true });
      continue;
    }
    // The file stays readable until the new bytes replace it (#5679). The
    // staged sibling is a `.dohc-write-` name, which capture ignores, so one a
    // crash leaves behind is never sent as someone's file.
    const staged = join(dirname(resolvedTarget), `.dohc-write-${process.pid}-${randomUUID()}.tmp`);
    try {
      // Strings are written as UTF-8, the `writeFile` default.
      await atomicReplaceFile(
        resolvedTarget,
        (temporary) => writeFile(temporary, content, { flag: "wx" }),
        { temporary: staged },
      );
    } catch (error) {
      // Stale bytes left in place could later be captured as the recipient's
      // edit and roll back newer writes. A missing file is replayed instead.
      // Only the untouched old file goes: a save or folder put there since stays.
      const now = await lstat(resolvedTarget, { bigint: true }).catch(() => null);
      const same = (["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const).every(
        (key) => before !== null && now !== null && now[key] === before[key],
      );
      if (same && now?.isFile()) await unlink(resolvedTarget).catch(() => undefined);
      throw error;
    }
  }
  return { kept, owners };
}

async function writeDiskContentToStore(input: {
  store: CaptureVersionedTextStore;
  workspaceId: string;
  versionId: string;
  path: string;
  content: DiskTextState & { kind: "text" | "binary" };
}): Promise<void> {
  if (input.content.kind === "text") {
    await input.store.writeTextFile({
      workspaceId: input.workspaceId,
      versionId: input.versionId,
      path: input.path,
      text: input.content.text,
      metadata: { origin: "local-file" },
    });
  } else {
    await input.store.writeBinaryFile({
      workspaceId: input.workspaceId,
      versionId: input.versionId,
      path: input.path,
      bytes: input.content.bytes,
      metadata: { origin: "local-file" },
    });
  }
}

// A shared view keeps three records of its refresh in its own
// `.dohc/local/share-refresh`, beside their temporary files and the
// `.invalid-<time>` copies of damaged ones. They describe what this computer
// did to its copy of the shared files, so they stay out of iCloud Drive. dohc
// neither reads nor moves the old copies at the top of `.dohc`, but an old
// collision record stops a refresh until the person moves it (see
// refuseOlderCollisionRecord).
//
// Only this computer's engine open makes `.dohc/local`, so every write waits
// for it, and a refused write stops the refresh or change before it touches
// the folder. A record dohc can't trust, because another user owns it or can
// change it, it has a second name, or its folder is not one only this user can
// change, never lets a refresh do more than it would with the record intact:
// - pull-in-flight.marker: anything at its name reads as a pull in flight. It
//   holds the store's head at each tracked path before the pull. Unusable, it
//   makes capture check every tracked path. Only a missing marker means finished.
// - pending-materialization.json: reads as damaged. Capture sets it aside,
//   checks every tracked path, and deletes no file on its word.
// - share-collision-record.json: stops the refresh with nothing changed.
//   dohc rebuilds an unreadable saved list of kept paths under the same lock.
const RECORDS_FOLDER = "share-refresh";
const PENDING_MATERIALIZATION_FILE = "pending-materialization.json";
const PULL_IN_FLIGHT_FILE = "pull-in-flight.marker";
// Refresh and Send changes both run the same capture path. Either action can
// resolve a collision and clear this record after the recipient moves its file.
const COLLISION_RECORD_FILE = "share-collision-record.json";
// Far above anything dohc writes: one path for each tracked file.
const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const REFRESH_LIFECYCLE_LOCK = "refresh-lifecycle";
const NOT_UPDATED = "dohc did not update these shared files.";

/**
 * One shared view's records: the engine open of its store, whose
 * `.dohc/local` holds them, and their folder as a person finds it from the
 * workspace they opened.
 */
interface ShareViewRecords extends LocalStateWorkspace {
  readonly shown: string;
}

function shareViewRecords(owner: ShareViewFilesOwnerCapability, rootDir: string): ShareViewRecords {
  const resource = assertActiveShareViewFilesOwner(owner, { rootPath: rootDir });
  const view = relative(resource.schedulingRootPath, rootDir).split(sep).join("/");
  return {
    workspaceId: resource.storeWorkspaceId,
    rootPath: rootDir,
    ...(resource.attachmentId === undefined ? {} : { attachmentId: resource.attachmentId }),
    shown: posix.join(view, ".dohc", "local", RECORDS_FOLDER),
  };
}

// Where a record lives, as a lock key and in logs. Readers and writers reach
// it only through the folder checks below.
function recordPath(rootDir: string, name: string): string {
  return join(rootDir, ".dohc", "local", RECORDS_FOLDER, name);
}

function shareViewRefreshLifecycleLockKey(rootDir: string): string {
  return join(rootDir, ".dohc", REFRESH_LIFECYCLE_LOCK);
}

// The refresh lifecycle lock is always the outermost lock for a view. Per-path
// locks, the pending-materialization lock, and the collision-record lock nest
// inside it as independent lock domains. Never acquire this lock while holding
// any nested lock.
export function withShareViewRefreshLifecycleLock<T>(
  rootDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  return withExclusiveWorkspaceOperation(shareViewRefreshLifecycleLockKey(rootDir), operation);
}

async function syncFolder(folder: string): Promise<void> {
  // On POSIX only a folder opens, so a pipe in its place can't hold this up.
  const dir = await open(folder, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try {
    await dir.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || code !== "EPERM") throw error;
  } finally {
    await dir.close();
  }
}

// In a power cut, a rename or delete can come undone until its folder is
// flushed. The old file, or the gap, would then look like the person's edit, so
// this runs before a record forgets the path. Each folder on the way may be new.
async function flushFoldersOf(rootPath: string, paths: Iterable<string>): Promise<void> {
  const folders = new Set<string>([rootPath]);
  for (const path of paths) {
    let folder = rootPath;
    for (const name of path.split("/").slice(0, -1)) {
      folder = join(folder, name);
      folders.add(folder);
    }
  }
  for (const folder of folders) {
    await syncFolder(folder).catch((error: NodeJS.ErrnoException) => {
      // A folder that is gone or that dohc may not open must not stop a refresh.
      if (!UNOPENED_FOLDER_CODES.has(error.code ?? "")) throw error;
    });
  }
}
const UNOPENED_FOLDER_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EBUSY"]);

// What a refresh says when the view's open has not prepared `.dohc/local`.
const NOT_OPENED_REFUSAL =
  "dohc did not update these shared files because the workspace has not finished opening. Try again when it opens.";

// The records folder for a writer, made 0700 when missing.
async function recordsFolderForWrite(records: ShareViewRecords): Promise<string> {
  try {
    return await localStateFolder(records, RECORDS_FOLDER, {
      path: records.shown,
      lead: NOT_UPDATED,
    });
  } catch (error) {
    if (!(error instanceof LocalStateUnavailableError)) throw error;
    throw new LocalStateUnavailableError(
      error.refusal,
      error.refusal === "denied"
        ? deniedWords("update these shared files")
        : error.refusal === "not-opened"
          ? NOT_OPENED_REFUSAL
          : `dohc did not update these shared files because it can't keep ${posix.dirname(records.shown)} out of iCloud Drive. Restart dohc to try again.`,
    );
  }
}

async function writeRecord(
  records: ShareViewRecords,
  name: string,
  content: string,
): Promise<void> {
  const folder = await recordsFolderForWrite(records);
  // 0600 whatever the umask: the reader refuses a record others can write.
  await atomicReplaceFile(join(folder, name), (temporary) =>
    writeFile(temporary, content, { flag: "wx", mode: 0o600 }),
  );
  await syncFolder(folder);
}

async function removeRecord(records: ShareViewRecords, name: string): Promise<void> {
  const folder = await recordsFolderForWrite(records);
  await rm(join(folder, name), { force: true });
  await syncFolder(folder);
}

// Moves a record dohc can't use out of the way, keeping its bytes beside it.
async function moveRecordAside(records: ShareViewRecords, name: string): Promise<void> {
  const target = join(await recordsFolderForWrite(records), name);
  await rename(target, `${target}.invalid-${Date.now()}`);
}

type RecordRead =
  | { readonly status: "missing" }
  | { readonly status: "read"; readonly content: string }
  | {
      readonly status: "untrusted";
      readonly place: "file" | "folder";
      readonly reason: string;
      // Set when `.dohc` or `.dohc/local` itself is the problem, in words
      // that name the way out.
      readonly words?: string;
    };

// A record only when its folders and the file are this user's alone: read
// folder-first, then on one handle that checks owner, mode and links.
// Creates nothing. Waits for the engine only on Windows, for an open under way.
async function readRecord(rootDir: string, name: string): Promise<RecordRead> {
  try {
    return await readOwnedLocalStateFolder(rootDir, RECORDS_FOLDER, (folder) =>
      recordIn(folder, name),
    );
  } catch (error) {
    // On Windows nothing in `.dohc/local` is read unless the view's open
    // holds it throughout, which is no reason to distrust the records.
    if (error instanceof LocalStateUnavailableError)
      throw new LocalStateUnavailableError(error.refusal, NOT_OPENED_REFUSAL);
    return {
      status: "untrusted",
      place: "folder",
      reason: String(error),
      ...(error instanceof LocalStateFolderError ? { words: error.message } : {}),
    };
  }
}

async function recordIn(folder: string | null | "unusable", name: string): Promise<RecordRead> {
  if (folder === null) return { status: "missing" };
  if (folder === "unusable") {
    return { status: "untrusted", place: "folder", reason: "unusable folder" };
  }
  const path = join(folder, name);
  const read = await readOwnedFile(path, MAX_RECORD_BYTES).catch((error: unknown) => String(error));
  if (typeof read === "string") {
    return { status: "untrusted", place: "file", reason: read };
  }
  if (read.status === "read") return read;
  if (read.status === "missing") return { status: "missing" };
  return { status: "untrusted", place: "file", reason: read.status };
}

async function writePullInFlightMarker(
  records: ShareViewRecords,
  projected: ReadonlyMap<string, string | null>,
): Promise<void> {
  await writeRecord(
    records,
    PULL_IN_FLIGHT_FILE,
    JSON.stringify({ projected: Object.fromEntries(projected) }),
  );
}

// With no marker there is nothing to remove, so nothing waits for the open.
async function clearPullInFlightMarker(records: ShareViewRecords): Promise<void> {
  const read = await readRecord(records.rootPath, PULL_IN_FLIGHT_FILE);
  if (read.status !== "missing") await removeRecord(records, PULL_IN_FLIGHT_FILE);
}

async function readPullInFlightMarker(rootDir: string): Promise<RecordRead> {
  const read = await readRecord(rootDir, PULL_IN_FLIGHT_FILE);
  if (read.status === "untrusted") {
    console.error(
      `[desktop] pull-in-flight marker at ${recordPath(rootDir, PULL_IN_FLIGHT_FILE)} can't be trusted ` +
        `(${read.reason}); verifying every tracked path.`,
    );
  }
  return read;
}

async function pullMayBeInFlight(rootDir: string): Promise<boolean> {
  return (await readPullInFlightMarker(rootDir)).status !== "missing";
}

function isHash(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isRecordOf<T>(
  value: unknown,
  holds: (entry: unknown) => entry is T,
): value is Record<string, T> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every(holds)
  );
}

// Null when the marker can't say, as one an older build left empty can't.
function markerHashes(marker: RecordRead): Map<string, string | null> | null {
  if (marker.status !== "read") return null;
  try {
    const parsed: unknown = JSON.parse(marker.content);
    if (parsed === null || typeof parsed !== "object" || !("projected" in parsed)) return null;
    return isRecordOf(parsed.projected, isHash) ? new Map(Object.entries(parsed.projected)) : null;
  } catch {
    return null;
  }
}

export async function readPendingMaterializationPaths(rootDir: string): Promise<Set<string>> {
  return withExclusiveWorkspaceOperation(
    recordPath(rootDir, PENDING_MATERIALIZATION_FILE),
    async () => new Set(Object.keys((await readPendingFileUnlocked(rootDir)).counts)),
  );
}

// Every path a pull changed, as the store holds it now: the ones its pages
// reported, then any other whose head is not the one it had before the pull.
async function changedSincePull(
  store: CaptureVersionedTextStore,
  workspaceId: string,
  before: ReadonlyMap<string, string | null>,
  reported: PullShareViewResult["changedPaths"],
): Promise<PullShareViewResult["changedPaths"]> {
  const main = await store.ensureMainVersion({ workspaceId });
  const tracked = await store.listTextFileMetadata({ workspaceId, versionId: main.id });
  const heads = new Map(tracked.map((entry) => [entry.path, entry]));
  const moved = [...new Set([...before.keys(), ...heads.keys()])].filter(
    (path) =>
      classifyEngineFilePath(path).kind === "tracked" &&
      (before.has(path) !== heads.has(path) || before.get(path) !== heads.get(path)?.sha256),
  );
  return [...new Set([...reported.map((change) => change.path), ...moved])].map((path) => {
    const head = heads.get(path);
    return {
      path,
      operation: head ? ("write" as const) : ("delete" as const),
      contentKind: head?.contentKind === "binary" ? ("binary" as const) : ("text" as const),
    };
  });
}

// Turns what a stopped refresh left behind into debt for each path it may have
// left stale, then ends the marker. It runs before anything else moves a head:
// later, a head that differs from the marker could be the recipient's own save.
async function settleStoppedPull(
  records: ShareViewRecords,
  store: Pick<CaptureVersionedTextStore, "makeWritesDurable">,
  heads: ReadonlyMap<string, string | null>,
): Promise<{
  pending: PendingMaterializationRecord;
  // The paths recorded before this pass, not ones it added to verify.
  recordedPaths: Set<string>;
}> {
  return withExclusiveWorkspaceOperation(
    recordPath(records.rootPath, PENDING_MATERIALIZATION_FILE),
    async () => {
      let pending: PendingMaterializationRecord;
      let changed = false;
      const owe = (path: string, hash: string | null) => {
        if (classifyEngineFilePath(path).kind !== "tracked") return;
        if (addProjectedHash(pending, path, hash)) changed = true;
        pending.counts[path] ??= 1;
      };
      const marker = await readPullInFlightMarker(records.rootPath);
      // No record in it can be used or replaced, and this says how to fix it.
      if (marker.status === "untrusted" && marker.place === "folder")
        throw untrustedCollisionRecordRefusal(records, new UntrustedCollisionRecordError(marker));
      let recordedPaths = new Set<string>();
      try {
        pending = await readPendingFileUnlocked(records.rootPath);
        recordedPaths = new Set(Object.keys(pending.counts));
      } catch (error) {
        // A read the view's open didn't hold throughout found nothing wrong
        // with the record. The refresh refuses, and the record stays.
        if (error instanceof LocalStateUnavailableError) throw error;
        console.error(
          `[desktop] pending materialization record at ${recordPath(records.rootPath, PENDING_MATERIALIZATION_FILE)} ` +
            "is unreadable; quarantining it and verifying every tracked path. Pending paths " +
            `that are no longer tracked cannot be recovered: ${String(error)}`,
        );
        // Until the new record is written, an empty marker is what says every
        // path needs checking.
        await writeRecord(records, PULL_IN_FLIGHT_FILE, "");
        await moveRecordAside(records, PENDING_MATERIALIZATION_FILE);
        pending = emptyPendingMaterializationRecord();
        for (const path of heads.keys()) owe(path, null);
      }
      if (marker.status !== "missing") {
        // Files written from here on hold what the stopped pull applied. A
        // power cut that undid the pull and kept them would make the owner's
        // newer version look like the recipient's edit.
        await store.makeWritesDurable();
        const projected = markerHashes(marker);
        for (const path of new Set([...heads.keys(), ...(projected?.keys() ?? [])])) {
          const hash = projected?.get(path) ?? null;
          if (hash === null || hash !== heads.get(path)) owe(path, hash);
        }
      }
      if (changed) await writePendingFileUnlocked(records, pending);
      await clearPullInFlightMarker(records);
      return { pending, recordedPaths };
    },
  );
}

type PendingMaterializationCounts = Record<string, number>;
// The hash of everything dohc may have left on disk at each path, which tells
// an old copy from the recipient's edit: the store's head before each pull
// since the path was last settled. Null when dohc can't know.
type ProjectedHashes = Record<string, (string | null)[]>;
interface PendingMaterializationRecord {
  counts: PendingMaterializationCounts;
  // A counted path with no hash is a change made in the app, not a pull's.
  projected: ProjectedHashes;
}

// Call before counting the path. Debt with no hashes is a change made in the
// app that never finished, so what it left on disk is unknown. Returns whether
// anything was added.
function addProjectedHash(
  pending: PendingMaterializationRecord,
  path: string,
  hash: string | null,
): boolean {
  const known = path in pending.projected;
  const hashes = (pending.projected[path] ??= path in pending.counts ? [null] : []);
  if (hashes.includes(hash)) return !known;
  hashes.push(hash);
  return true;
}

const INVALID_PENDING_MATERIALIZATION_RECORD = "Invalid pending-materialization record.";

function emptyPendingMaterializationRecord(): PendingMaterializationRecord {
  return {
    counts: Object.create(null) as PendingMaterializationCounts,
    projected: Object.create(null) as ProjectedHashes,
  };
}

async function readPendingFileUnlocked(rootDir: string): Promise<PendingMaterializationRecord> {
  const read = await readRecord(rootDir, PENDING_MATERIALIZATION_FILE);
  if (read.status === "missing") return emptyPendingMaterializationRecord();
  // Read like a damaged record, so capture checks every tracked path.
  if (read.status === "untrusted") {
    throw new Error(`Untrusted pending-materialization record (${read.reason}).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch {
    throw new Error(INVALID_PENDING_MATERIALIZATION_RECORD);
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !("counts" in parsed) ||
    parsed.counts === null ||
    typeof parsed.counts !== "object" ||
    Array.isArray(parsed.counts) ||
    !Object.entries(parsed.counts).every(
      ([path, count]) =>
        classifyEngineFilePath(path).kind === "tracked" &&
        typeof count === "number" &&
        Number.isInteger(count) &&
        count > 0,
    ) ||
    ("projected" in parsed &&
      !isRecordOf(
        parsed.projected,
        (hashes): hashes is (string | null)[] =>
          Array.isArray(hashes) && hashes.length > 0 && hashes.every(isHash),
      ))
  ) {
    throw new Error(INVALID_PENDING_MATERIALIZATION_RECORD);
  }
  const record = emptyPendingMaterializationRecord();
  Object.assign(record.counts, parsed.counts);
  if ("projected" in parsed) Object.assign(record.projected, parsed.projected);
  // An older build kept no hashes, so its paths could hold old copies or edits.
  else for (const path of Object.keys(record.counts)) record.projected[path] = [null];
  return record;
}

async function writePendingFileUnlocked(
  records: ShareViewRecords,
  pending: Readonly<PendingMaterializationRecord>,
): Promise<void> {
  if (Object.keys(pending.counts).length === 0) {
    await removeRecord(records, PENDING_MATERIALIZATION_FILE);
  } else {
    // Durable before the projection changes, so a crash can't make an
    // interrupted materialization look like a user edit.
    await writeRecord(records, PENDING_MATERIALIZATION_FILE, JSON.stringify(pending));
  }
}

async function writePendingMaterializationPaths(
  records: ShareViewRecords,
  paths: readonly string[],
  // For a pull, the store's head at each path before it.
  projected?: ReadonlyMap<string, string | null>,
): Promise<void> {
  await withExclusiveWorkspaceOperation(
    recordPath(records.rootPath, PENDING_MATERIALIZATION_FILE),
    async () => {
      const pending = await readPendingFileUnlocked(records.rootPath);
      for (const path of new Set(paths)) {
        if (projected) addProjectedHash(pending, path, projected.get(path) ?? null);
        pending.counts[path] = (pending.counts[path] ?? 0) + 1;
      }
      await writePendingFileUnlocked(records, pending);
    },
  );
}

// Clears each path's debt by one, or entirely. Writes only when a path was
// recorded, so a clear with nothing to clear waits for nothing.
async function clearPendingCounts(
  records: ShareViewRecords,
  paths: readonly string[],
  all: boolean,
): Promise<void> {
  if (paths.length === 0) return;
  await withExclusiveWorkspaceOperation(
    recordPath(records.rootPath, PENDING_MATERIALIZATION_FILE),
    async () => {
      const pending = await readPendingFileUnlocked(records.rootPath);
      const { counts, projected } = pending;
      let changed = false;
      const forgotten: string[] = [];
      for (const path of new Set(paths)) {
        const count = counts[path];
        if (count === undefined) continue;
        changed = true;
        if (all || count <= 1) {
          delete counts[path];
          delete projected[path];
          forgotten.push(path);
        } else {
          counts[path] = count - 1;
        }
      }
      if (!changed) return;
      if (forgotten.length > 0) await flushFoldersOf(records.rootPath, forgotten);
      await writePendingFileUnlocked(records, pending);
    },
  );
}

function clearPendingMaterializationPaths(
  records: ShareViewRecords,
  paths: readonly string[],
): Promise<void> {
  return clearPendingCounts(records, paths, false);
}

function clearAllPendingMaterializationPaths(
  records: ShareViewRecords,
  paths: readonly string[],
): Promise<void> {
  return clearPendingCounts(records, paths, true);
}

export function shareViewFilesProjection(owner: ShareViewFilesOwnerCapability) {
  const active = <T>(
    expected: Parameters<typeof assertActiveShareViewFilesOwner>[1],
    operation: () => Promise<T>,
  ): Promise<T> => withActiveShareViewFilesOwnerOperation(owner, expected ?? {}, operation);
  const records = (rootDir: string) => shareViewRecords(owner, rootDir);
  return {
    resolvedTarget: (rootDir: string, relativePath: string) =>
      active({ rootPath: rootDir }, () => resolvedShareViewTarget(rootDir, relativePath)),
    materialize: (
      rootDir: string,
      workspaceId: string,
      changedPaths: readonly ShareViewChangedPath[],
      store: CaptureVersionedTextStore,
    ) =>
      active({ rootPath: rootDir, storeWorkspaceId: workspaceId }, () =>
        materializeSharedViewPaths(rootDir, workspaceId, changedPaths, store),
      ),
    writeStoreContent: (input: {
      store: CaptureVersionedTextStore;
      workspaceId: string;
      versionId: string;
      path: string;
      content: DiskTextState & { kind: "text" | "binary" };
    }) => active({ storeWorkspaceId: input.workspaceId }, () => writeDiskContentToStore(input)),
    markPending: (rootDir: string, paths: readonly string[]) =>
      active({ rootPath: rootDir }, () =>
        writePendingMaterializationPaths(records(rootDir), paths),
      ),
    // Takes back a mark for a change that didn't happen.
    clearPending: (rootDir: string, paths: readonly string[]) =>
      active({ rootPath: rootDir }, () =>
        clearPendingMaterializationPaths(records(rootDir), paths),
      ),
    // The disk now holds the store's head, so a stopped pull's debt ends too.
    settlePending: (rootDir: string, paths: readonly string[]) =>
      active({ rootPath: rootDir }, () =>
        clearAllPendingMaterializationPaths(records(rootDir), paths),
      ),
    clearPullInFlight: (rootDir: string) =>
      active({ rootPath: rootDir }, () => clearPullInFlightMarker(records(rootDir))),
    recordCollisions: (rootDir: string, shareId: string, paths: readonly string[]) =>
      active({ rootPath: rootDir, shareId }, () =>
        recordCollisionPaths(records(rootDir), shareId, paths),
      ),
  };
}

const INVALID_COLLISION_RECORD = "Invalid share collision record.";

// A collision record dohc can't trust or read. Unlike a damaged one, it is
// not set aside: without it a refresh could replace the person's own files.
class UntrustedCollisionRecordError extends Error {
  constructor(readonly read: Extract<RecordRead, { status: "untrusted" }>) {
    super(`Untrusted share collision record (${read.reason}).`);
    this.name = "UntrustedCollisionRecordError";
  }
}

function untrustedCollisionRecordRefusal(
  records: ShareViewRecords,
  error: UntrustedCollisionRecordError,
): Error {
  const { read } = error;
  const file = posix.join(records.shown, COLLISION_RECORD_FILE);
  const keeps = "a refresh from replacing your own files.";
  let words: string;
  if (read.words !== undefined) {
    words = `${NOT_UPDATED} ${read.words}`;
  } else if (read.place === "folder") {
    words =
      `dohc did not update these shared files because it can't trust ${records.shown}. ` +
      `Its records keep ${keeps} Make it a folder only you can change, then try again.`;
  } else if (read.reason === "linked") {
    // Changing the mode can't take away a second name.
    words =
      `dohc did not update these shared files because ${file} has a second name elsewhere. ` +
      `It keeps ${keeps} Remove the other name, or replace this file with a copy of it, then try again.`;
  } else {
    words =
      `dohc did not update these shared files because it can't trust ${file}. ` +
      `It keeps ${keeps} Make it a file only you can change, then try again.`;
  }
  return new Error(words, { cause: error });
}

// Only a refresh may set aside an unreadable saved list of kept paths.
// Until that succeeds, the list still keeps the person's files apart,
// so the refresh changes nothing.
class CollisionRecordRefusal extends Error {
  readonly code = "share-collision-record";

  constructor(records: ShareViewRecords, options: { cause: unknown }) {
    super(
      `dohc did not update these shared files because it could not read ${posix.join(records.shown, COLLISION_RECORD_FILE)}. ` +
        "It keeps a refresh from replacing your own files.",
      options,
    );
    this.name = "Error";
  }
}

// An older build kept the collision record at the top of `.dohc`. A view
// updated from then may have one there still keeping a person's files apart,
// and reading no new record as "no collisions" would let the next capture
// replace them. So a view with no new record refuses while the old one is
// there. Only its presence is checked, never what it says. Remove this check
// once no view can still have the old record.
class OlderCollisionRecordError extends Error {
  constructor() {
    super("An older share collision record is still in .dohc.");
    this.name = "OlderCollisionRecordError";
  }
}

async function refuseOlderCollisionRecord(rootDir: string): Promise<void> {
  const there = await lstat(join(rootDir, ".dohc", COLLISION_RECORD_FILE)).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
  );
  if (there) throw new OlderCollisionRecordError();
}

function olderCollisionRecordRefusal(
  records: ShareViewRecords,
  error: OlderCollisionRecordError,
): Error {
  const older = posix.join(posix.dirname(posix.dirname(records.shown)), COLLISION_RECORD_FILE);
  return new Error(
    `dohc did not update these shared files because an older record at ${older} may be keeping your own files apart from the share. ` +
      "Move the files it lists out of the shared folder, then remove the record and try again. " +
      "Files you leave in place are no longer kept apart. A refresh may replace them or count them as your edits.",
    { cause: error },
  );
}

async function readCollisionRecordUnlocked(
  rootDir: string,
  shareId: string,
): Promise<{ shareId: string; paths: Set<string> }> {
  const read = await readRecord(rootDir, COLLISION_RECORD_FILE);
  if (read.status === "missing") {
    await refuseOlderCollisionRecord(rootDir);
    return { shareId, paths: new Set() };
  }
  if (read.status === "untrusted") throw new UntrustedCollisionRecordError(read);
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch {
    throw new Error(INVALID_COLLISION_RECORD);
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !("shareId" in parsed) ||
    typeof parsed.shareId !== "string" ||
    parsed.shareId.length === 0 ||
    !("paths" in parsed) ||
    !Array.isArray(parsed.paths) ||
    !parsed.paths.every(
      (path): path is string =>
        typeof path === "string" && classifyEngineFilePath(path).kind === "tracked",
    )
  ) {
    throw new Error(INVALID_COLLISION_RECORD);
  }
  return {
    shareId: parsed.shareId,
    paths: new Set(parsed.paths as string[]),
  };
}

async function writeCollisionRecordUnlocked(
  records: ShareViewRecords,
  shareId: string,
  paths: ReadonlySet<string>,
): Promise<void> {
  if (paths.size === 0) {
    await removeRecord(records, COLLISION_RECORD_FILE);
    return;
  }
  await writeRecord(
    records,
    COLLISION_RECORD_FILE,
    JSON.stringify({ shareId, paths: [...paths].sort() }),
  );
}

// Only a refresh can rebuild an unreadable saved list of kept paths. Keep
// its old bytes beside it, then replace it atomically under the same lock.
async function readCollisionRecordLocked(
  records: ShareViewRecords,
  shareId: string,
  recovery?: { rebuild: () => Promise<Set<string>>; onQuarantine: () => void },
): Promise<Set<string>> {
  const target = recordPath(records.rootPath, COLLISION_RECORD_FILE);
  const quarantine = async (problem: string, cause: unknown): Promise<Set<string>> => {
    if (recovery === undefined) throw new CollisionRecordRefusal(records, { cause });
    let paths: Set<string>;
    try {
      paths = await recovery.rebuild();
      const original = await readRecord(records.rootPath, COLLISION_RECORD_FILE);
      if (original.status !== "read") throw new Error(INVALID_COLLISION_RECORD);
      await writeRecord(
        records,
        `${COLLISION_RECORD_FILE}.invalid-${Date.now()}`,
        original.content,
      );
      await writeCollisionRecordUnlocked(records, shareId, paths);
    } catch (quarantineError) {
      if (quarantineError instanceof LocalStateUnavailableError) throw quarantineError;
      console.error(
        `[desktop] share collision record at ${target} ${problem}, and dohc could not set it aside: ${String(quarantineError)}`,
      );
      throw new CollisionRecordRefusal(records, { cause: quarantineError });
    }
    console.error(
      `[desktop] share collision record at ${target} ${problem}; rebuilt it with ${paths.size} paths kept apart.`,
    );
    recovery.onQuarantine();
    return paths;
  };
  let record: { shareId: string; paths: Set<string> };
  try {
    record = await readCollisionRecordUnlocked(records.rootPath, shareId);
  } catch (error) {
    if (error instanceof LocalStateUnavailableError) throw error;
    if (error instanceof UntrustedCollisionRecordError) {
      throw untrustedCollisionRecordRefusal(records, error);
    }
    if (error instanceof OlderCollisionRecordError) {
      throw olderCollisionRecordRefusal(records, error);
    }
    return quarantine(`is unreadable (${String(error)})`, error);
  }
  if (record.shareId !== shareId) {
    return quarantine(
      `belongs to share ${record.shareId}, not ${shareId}`,
      new Error(`The record belongs to share ${record.shareId}, not ${shareId}.`),
    );
  }
  return record.paths;
}

async function readCollisionRecordPaths(
  records: ShareViewRecords,
  shareId: string,
  recovery?: { rebuild: () => Promise<Set<string>>; onQuarantine: () => void },
): Promise<Set<string>> {
  return withExclusiveWorkspaceOperation(recordPath(records.rootPath, COLLISION_RECORD_FILE), () =>
    readCollisionRecordLocked(records, shareId, recovery),
  );
}

async function peekCollisionRecordPaths(rootDir: string, shareId: string): Promise<Set<string>> {
  return withExclusiveWorkspaceOperation(recordPath(rootDir, COLLISION_RECORD_FILE), async () => {
    const record = await readCollisionRecordUnlocked(rootDir, shareId);
    if (record.shareId !== shareId) {
      throw new Error(`Share collision record belongs to ${record.shareId}, not ${shareId}.`);
    }
    return record.paths;
  });
}

// Adds or removes paths. Writes only when that changes the record, so a clear
// with nothing to clear waits for nothing.
async function mutateCollisionRecord(
  records: ShareViewRecords,
  shareId: string,
  paths: readonly string[],
  change: "add" | "delete",
): Promise<void> {
  if (paths.length === 0) return;
  await withExclusiveWorkspaceOperation(
    recordPath(records.rootPath, COLLISION_RECORD_FILE),
    async () => {
      const current = await readCollisionRecordLocked(records, shareId);
      const before = current.size;
      for (const path of paths) current[change](path);
      if (current.size !== before) {
        if (change === "delete") await flushFoldersOf(records.rootPath, paths);
        await writeCollisionRecordUnlocked(records, shareId, current);
      }
    },
  );
}

function recordCollisionPaths(
  records: ShareViewRecords,
  shareId: string,
  paths: readonly string[],
): Promise<void> {
  return mutateCollisionRecord(records, shareId, paths, "add");
}

function clearCollisionRecordPaths(
  records: ShareViewRecords,
  shareId: string,
  paths: readonly string[],
): Promise<void> {
  return mutateCollisionRecord(records, shareId, paths, "delete");
}

export async function readSharedViewProjectionDebt(
  rootDir: string,
  shareId: string,
): Promise<{
  pendingPaths: Set<string>;
  collisionPaths: Set<string>;
  pullInFlight: boolean;
}> {
  const [pendingPaths, collisionPaths, pullInFlight] = await Promise.all([
    readPendingMaterializationPaths(rootDir),
    peekCollisionRecordPaths(rootDir, shareId),
    pullMayBeInFlight(rootDir),
  ]);
  return { pendingPaths, collisionPaths, pullInFlight };
}

type IncomingPathState = "absent" | "file" | "non-file";

async function inspectIncomingPath(resolvedTarget: string): Promise<IncomingPathState> {
  try {
    const stat = await lstat(resolvedTarget);
    return !stat.isSymbolicLink() && stat.isFile() ? "file" : "non-file";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    throw error;
  }
}

async function inspectIncomingPullPath(resolvedTarget: string): Promise<IncomingPathState> {
  const incoming = await inspectIncomingPath(resolvedTarget);
  if (incoming !== "absent") return incoming;
  return (await stat(await existingAncestor(dirname(resolvedTarget)))).isDirectory()
    ? "absent"
    : "file";
}

async function pathConfirmedAbsentOnDisk(resolvedTarget: string): Promise<boolean> {
  return (await inspectIncomingPath(resolvedTarget)) === "absent";
}

async function latestMomentForPath(
  store: CaptureVersionedTextStore,
  workspaceId: string,
  path: string,
) {
  let beforeMomentOrder: number | undefined;
  for (;;) {
    const page = await store.listMoments({
      workspaceId,
      limit: 500,
      ...(beforeMomentOrder === undefined ? {} : { beforeMomentOrder }),
    });
    const summary = page.moments.find((moment) => moment.path === path);
    if (summary) {
      return await store.getMoment({
        workspaceId,
        momentId: summary.id,
      });
    }
    if (page.nextBeforeMomentOrder === null) return null;
    beforeMomentOrder = page.nextBeforeMomentOrder;
  }
}

type CaptureWorkItem = {
  path: string;
  tracked: CaptureTextFileMetadata | null;
  pending: boolean;
  collision: boolean;
};

type CaptureWorkRow =
  | "tracked-collision"
  | "untracked-collision"
  | "tracked-pending"
  | "untracked-pending"
  | "tracked-ordinary";

type CaptureSnapshotIdentity = {
  sha256?: string | null;
};

type CaptureCurrentEntry = {
  contentKind: "text" | "binary";
  sha256: string | null;
  latestMomentId: string;
};

type CaptureObservation =
  | {
      row: "tracked-collision";
      path: string;
      disk: DiskTextState;
      current: CaptureCurrentEntry | null;
    }
  | {
      row: "untracked-collision";
      path: string;
      disk: DiskTextState;
    }
  | {
      row: "tracked-pending";
      path: string;
      disk: DiskTextState;
      current: CaptureCurrentEntry;
      before: CaptureSnapshotIdentity | null | undefined;
      projected: readonly (string | null)[] | undefined;
      pendingRecorded: boolean;
    }
  | {
      row: "untracked-pending";
      path: string;
      disk: DiskTextState;
      preserved: boolean;
      before: CaptureSnapshotIdentity | null | undefined;
      projected: readonly (string | null)[] | undefined;
    }
  | {
      row: "tracked-ordinary";
      path: string;
      disk: DiskTextState | { kind: "raced-present" };
      current: CaptureCurrentEntry | null;
      trackedContentKind: "text" | "binary";
    };

type CaptureAction =
  | { kind: "none" }
  | {
      kind: "write-store";
      content: DiskTextState & { kind: "text" | "binary" };
      beforeWrite: boolean;
    }
  | { kind: "delete-store" }
  | { kind: "materialize-write"; contentKind: "text" | "binary" }
  | { kind: "materialize-delete" };

type CaptureVerdict =
  | {
      kind: "captured";
      action: CaptureAction;
      resolveCollision: false;
    }
  | {
      kind: "repaired";
      action: CaptureAction;
      resolveCollision: boolean;
    }
  | {
      kind: "unchanged";
      action: { kind: "none" };
      resolveCollision: false;
      reportMissingTracked?: boolean;
    }
  | {
      kind: "unjournalable";
      action: { kind: "none" };
      resolveCollision: false;
      path: UnjournalablePath;
    };

function unreachableCaptureState(value: never): never {
  throw new Error(`Unhandled capture state: ${String(value)}`);
}

function captureWorkRow(work: CaptureWorkItem): CaptureWorkRow {
  if (work.collision) {
    return work.tracked === null ? "untracked-collision" : "tracked-collision";
  }
  if (work.pending) {
    return work.tracked === null ? "untracked-pending" : "tracked-pending";
  }
  if (work.tracked !== null) return "tracked-ordinary";
  throw new Error(`Capture work has no source: ${work.path}`);
}

// Equal bytes are an unchanged file. A snapshot stored as binary before its
// path was read as text still matches the same bytes on disk.
function diskMatchesSnapshot(disk: DiskTextState, snapshot: CaptureSnapshotIdentity): boolean {
  if (disk.kind !== "text" && disk.kind !== "binary") return false;
  return typeof snapshot.sha256 === "string" && disk.sha256 === snapshot.sha256;
}

function unjournalableFromDisk(
  path: string,
  disk: DiskTextState & { kind: "untracked-content" | "unreadable" },
): UnjournalablePath {
  if (disk.kind === "unreadable") return { path, reason: "unreadable" };
  return {
    path,
    reason: disk.reason === "non-file" ? "non-file-replacement" : disk.reason,
  };
}

async function keptPath(rootDir: string, path: string, target: string): Promise<UnjournalablePath> {
  const entry: UnjournalablePath = { path, reason: "local-collision" };
  const root = await realpath(rootDir).catch(() => undefined);
  const ancestor = await existingAncestor(dirname(target)).catch(() => undefined);
  if (
    root === undefined ||
    ancestor === undefined ||
    ancestor === root ||
    !isInside(root, ancestor)
  )
    return entry;
  const info = await stat(ancestor).catch(() => undefined);
  if (info?.isFile()) entry.owner = relative(root, ancestor).split(sep).join("/");
  return entry;
}

function unjournalableVerdict(
  path: string,
  reason: UnjournalablePath["reason"],
): Extract<CaptureVerdict, { kind: "unjournalable" }> {
  return {
    kind: "unjournalable",
    action: { kind: "none" },
    resolveCollision: false,
    path: { path, reason },
  };
}

// Whether the file is one dohc left there, not the recipient's. The bytes the
// latest change replaced count only while dohc doesn't know what it left.
function isOldCopy(
  disk: DiskTextState,
  projected: readonly (string | null)[] | undefined,
  before: CaptureSnapshotIdentity | null | undefined,
): boolean {
  if (projected?.some((hash) => hash !== null && diskMatchesSnapshot(disk, { sha256: hash })))
    return true;
  return (
    (projected === undefined || projected.includes(null)) &&
    before !== null &&
    before !== undefined &&
    diskMatchesSnapshot(disk, before)
  );
}

function classifyCaptureObservation(
  observation: CaptureObservation,
  allowLocalJournaling: boolean,
): CaptureVerdict {
  switch (observation.row) {
    case "tracked-collision": {
      if (observation.disk.kind === "unreadable") {
        return unjournalableVerdict(observation.path, "unreadable");
      }
      if (observation.current === null) {
        return {
          kind: "unchanged",
          action: { kind: "none" },
          resolveCollision: false,
          reportMissingTracked: true,
        };
      }
      const alreadyMatchesGranter = diskMatchesSnapshot(observation.disk, observation.current);
      if (observation.disk.kind !== "absent" && !alreadyMatchesGranter) {
        return unjournalableVerdict(observation.path, "local-collision");
      }
      return {
        kind: "repaired",
        action: alreadyMatchesGranter
          ? { kind: "none" }
          : {
              kind: "materialize-write",
              contentKind: observation.current.contentKind,
            },
        resolveCollision: true,
      };
    }
    case "untracked-collision":
      if (observation.disk.kind === "unreadable") {
        return unjournalableVerdict(observation.path, "unreadable");
      }
      if (observation.disk.kind !== "absent") {
        return unjournalableVerdict(observation.path, "local-collision");
      }
      return {
        kind: "repaired",
        action: { kind: "none" },
        resolveCollision: true,
      };
    case "tracked-pending": {
      if (diskMatchesSnapshot(observation.disk, observation.current)) {
        return {
          kind: observation.pendingRecorded ? "repaired" : "unchanged",
          action: { kind: "none" },
          resolveCollision: false,
        };
      }
      if (observation.disk.kind === "untracked-content" || observation.disk.kind === "unreadable") {
        return {
          kind: "unjournalable",
          action: { kind: "none" },
          resolveCollision: false,
          path: unjournalableFromDisk(observation.path, observation.disk),
        };
      }
      const { projected } = observation;
      // The owner has written nothing newer than what dohc last put here, so
      // different bytes are the recipient's. A missing file is not proof of a
      // delete: a failed write leaves none either.
      const ownerUnchanged =
        projected !== undefined &&
        observation.current.sha256 !== null &&
        projected.every((hash) => hash === observation.current.sha256);
      const oldCopy = isOldCopy(observation.disk, projected, observation.before);
      if (observation.disk.kind === "absent" || (oldCopy && !ownerUnchanged)) {
        return {
          kind: "repaired",
          action: {
            kind: "materialize-write",
            contentKind: observation.current.contentKind,
          },
          resolveCollision: false,
        };
      }
      // The owner wrote something newer, and this file is neither that nor the
      // old copy, so both are kept. So is a file dohc knows nothing about.
      if (
        projected !== undefined &&
        !ownerUnchanged &&
        (allowLocalJournaling || projected.includes(null))
      ) {
        return unjournalableVerdict(observation.path, "local-collision");
      }
      return allowLocalJournaling
        ? {
            kind: "captured",
            action: {
              kind: "write-store",
              content: observation.disk,
              beforeWrite: false,
            },
            resolveCollision: false,
          }
        : {
            kind: "repaired",
            action: {
              kind: "materialize-write",
              contentKind: observation.current.contentKind,
            },
            resolveCollision: false,
          };
    }
    case "untracked-pending":
      if (observation.disk.kind === "absent") {
        return {
          kind: "repaired",
          action: { kind: "none" },
          resolveCollision: false,
        };
      }
      if (isOldCopy(observation.disk, observation.projected, observation.before)) {
        return {
          kind: "repaired",
          action: { kind: "materialize-delete" },
          resolveCollision: false,
        };
      }
      if (observation.disk.kind === "untracked-content" || observation.disk.kind === "unreadable") {
        return {
          kind: "unjournalable",
          action: { kind: "none" },
          resolveCollision: false,
          path: unjournalableFromDisk(observation.path, observation.disk),
        };
      }
      // Access narrowed over the recipient's edit, so this is the last pass
      // that can save it.
      if (
        observation.preserved &&
        (observation.disk.kind === "text" || observation.disk.kind === "binary")
      ) {
        return {
          kind: "captured",
          action: { kind: "write-store", content: observation.disk, beforeWrite: false },
          resolveCollision: false,
        };
      }
      return {
        kind: "unchanged",
        action: { kind: "none" },
        resolveCollision: false,
      };
    case "tracked-ordinary": {
      if (observation.disk.kind === "raced-present") {
        return {
          kind: "unchanged",
          action: { kind: "none" },
          resolveCollision: false,
        };
      }
      if (observation.disk.kind === "absent") {
        return allowLocalJournaling
          ? {
              kind: "captured",
              action: { kind: "delete-store" },
              resolveCollision: false,
            }
          : {
              kind: "repaired",
              action: {
                kind: "materialize-write",
                contentKind: observation.trackedContentKind,
              },
              resolveCollision: false,
            };
      }
      if (observation.disk.kind === "untracked-content" || observation.disk.kind === "unreadable") {
        return {
          kind: "unjournalable",
          action: { kind: "none" },
          resolveCollision: false,
          path: unjournalableFromDisk(observation.path, observation.disk),
        };
      }
      if (observation.current === null) {
        return {
          kind: "unchanged",
          action: { kind: "none" },
          resolveCollision: false,
          reportMissingTracked: true,
        };
      }
      if (diskMatchesSnapshot(observation.disk, observation.current)) {
        return {
          kind: "unchanged",
          action: { kind: "none" },
          resolveCollision: false,
        };
      }
      return allowLocalJournaling
        ? {
            kind: "captured",
            action: {
              kind: "write-store",
              content: observation.disk,
              beforeWrite: true,
            },
            resolveCollision: false,
          }
        : {
            kind: "repaired",
            action: {
              kind: "materialize-write",
              contentKind: observation.current.contentKind,
            },
            resolveCollision: false,
          };
    }
    default:
      return unreachableCaptureState(observation);
  }
}

// Capture out-of-app modifications and deletes for paths the standalone share
// view already tracks. A hand-placed file belongs to the recipient and stays
// outside the journal. Comparing disk with the engine head avoids echoing
// in-app writes and prior materialization.
async function captureSharedViewLocalDivergence(
  input: {
    rootDir: string;
    workspaceId: string;
    store: CaptureVersionedTextStore;
    // Whether an edit at this path is journaled to send, or put back.
    journalsAt: (path: string) => boolean;
    shareId: string;
    beforeCaptureWrite?: (path: string) => Promise<void>;
    paths?: readonly string[];
    preservedPaths?: readonly string[] | null;
    bestEffort?: boolean;
    workspaceLease?: WorkspaceOperationLease;
  },
  records: ShareViewRecords,
  recoverCollisionRecord = false,
): Promise<CaptureSharedViewRefreshOutcome> {
  const {
    rootDir,
    workspaceId,
    store,
    journalsAt,
    shareId,
    beforeCaptureWrite,
    paths,
    preservedPaths = [],
    bestEffort = false,
    workspaceLease,
  } = input;
  const preserved = new Set(preservedPaths ?? []);
  const realRoot = await realpath(rootDir).catch(() => null);
  if (realRoot === null) {
    if (bestEffort || preservedPaths === null || preserved.size > 0)
      throw new Error("The share folder could not be read before access changed.");
    return {
      capturedPaths: 0,
      repairedPaths: 0,
      unjournalablePaths: [],
    };
  }

  const main = await store.ensureMainVersion({ workspaceId });
  const pathIsInScope = (path: string) =>
    paths === undefined || paths.some((scope) => path === scope || path.startsWith(`${scope}/`));
  const everyTracked = await store.listTextFileMetadata({
    workspaceId,
    versionId: main.id,
  });
  const tracked = everyTracked.filter((entry) => pathIsInScope(entry.path));
  const spellings = spellingGroups(everyTracked.map((entry) => entry.path));
  if (preservedPaths === null) {
    for (const entry of tracked) preserved.add(entry.path);
  }
  const pendingState = await settleStoppedPull(
    records,
    store,
    new Map(everyTracked.map((entry) => [entry.path, entry.sha256])),
  );
  const { counts: pendingCounts, projected: projectedHashes } = pendingState.pending;
  let collisionRecordQuarantined = false;
  const everyCollisionRecordedPath = await readCollisionRecordPaths(
    records,
    shareId,
    recoverCollisionRecord
      ? {
          rebuild: async () => {
            const kept = new Set<string>();
            for (const entry of everyTracked) {
              if (classifyEngineFilePath(entry.path).kind !== "tracked") continue;
              try {
                await withCaptureMutationLock(
                  rootDir,
                  entry.path,
                  workspaceLease,
                  async (target) => {
                    const disk = await readDiskContent(target);
                    if (diskMatchesSnapshot(disk, entry)) return;
                    if (entry.path in pendingCounts) {
                      const latest = await store.getMoment({
                        workspaceId,
                        momentId: entry.latestMomentId,
                      });
                      if (latest?.payload.before === null && disk.kind === "absent") return;
                      if (isOldCopy(disk, projectedHashes[entry.path], latest?.payload.before))
                        return;
                    }
                    kept.add(entry.path);
                  },
                );
              } catch (error) {
                if (!(error instanceof SharedViewTargetAccessError)) throw error;
                kept.add(entry.path);
              }
            }
            return kept;
          },
          onQuarantine: () => {
            collisionRecordQuarantined = true;
          },
        }
      : undefined,
  );
  const pendingPaths = new Set(Object.keys(pendingCounts).filter(pathIsInScope));
  const collisionRecordedPaths = new Set([...everyCollisionRecordedPath].filter(pathIsInScope));
  if (preservedPaths === null) {
    for (const path of [...pendingPaths, ...collisionRecordedPaths]) preserved.add(path);
  }
  if (collisionRecordQuarantined) {
    // Report the kept paths before doing any other work on this refresh.
    return {
      capturedPaths: 0,
      repairedPaths: 0,
      unjournalablePaths: await Promise.all(
        [...collisionRecordedPaths].map((path) =>
          withCaptureMutationLock(rootDir, path, workspaceLease, (target) =>
            keptPath(rootDir, path, target),
          ).catch((): UnjournalablePath => ({ path, reason: "local-collision" })),
        ),
      ),
      collisionRecordQuarantined: true,
    };
  }
  {
    // Keep blocked paths apart before capture or pull can write them.
    const blocked: string[] = [];
    for (const entry of tracked) {
      if (
        journalsAt(entry.path) ||
        preserved.has(entry.path) ||
        collisionRecordedPaths.has(entry.path)
      )
        continue;
      const blockedPath = await healTamperedProjectionPath(realRoot, entry.path);
      if (blockedPath === null) continue;
      blocked.push(blockedPath);
    }
    if (blocked.length > 0) {
      await recordCollisionPaths(records, shareId, blocked);
      for (const path of blocked) {
        everyCollisionRecordedPath.add(path);
        collisionRecordedPaths.add(path);
      }
    }
  }
  const workByPath = new Map<string, CaptureWorkItem>();
  for (const entry of tracked) {
    if (classifyEngineFilePath(entry.path).kind === "secret") continue;
    workByPath.set(entry.path, {
      path: entry.path,
      tracked: entry,
      pending: pendingPaths.has(entry.path),
      collision: collisionRecordedPaths.has(entry.path),
    });
  }
  const markDebt = (path: string, debt: "pending" | "collision") => {
    const existing = workByPath.get(path);
    if (existing !== undefined) {
      existing[debt] = true;
      return;
    }
    const inserted: CaptureWorkItem = {
      path,
      tracked: null,
      pending: false,
      collision: false,
    };
    inserted[debt] = true;
    workByPath.set(path, inserted);
  };
  for (const path of pendingPaths) {
    markDebt(path, "pending");
  }
  for (const path of collisionRecordedPaths) {
    markDebt(path, "collision");
  }
  for (const path of preserved) {
    if (classifyEngineFilePath(path).kind === "secret") continue;
    if (pathIsInScope(path) && !workByPath.has(path)) markDebt(path, "collision");
  }

  const settlement = {
    capturedPaths: 0,
    repairedPaths: 0,
    unjournalablePaths: [] as UnjournalablePath[],
    resolvedCollisionPaths: [] as string[],
    clearedPendingPaths: [] as string[],
    heldPaths: [] as string[],
    failedPaths: [] as string[],
  };
  // The paths capture keeps its hands off so far: preserved ones, and ones it
  // could not capture or journal, except a spelling collision, whose file is
  // another spelling's.
  const captureProtected = () =>
    new Set([
      ...preserved,
      ...settlement.failedPaths,
      ...settlement.unjournalablePaths
        .filter((path) => path.reason !== "spelling-collision")
        .map((path) => path.path),
    ]);

  const currentEntry = (
    current: Awaited<ReturnType<CaptureVersionedTextStore["readTextFile"]>>,
  ): CaptureCurrentEntry | null =>
    current === null
      ? null
      : {
          contentKind: current.contentKind === "binary" ? "binary" : "text",
          sha256: current.sha256 ?? null,
          latestMomentId: current.latestMomentId,
        };

  const observeLocked = async (
    work: CaptureWorkItem,
    row: CaptureWorkRow,
    resolvedTarget: string,
    ordinaryPreLock?: IncomingPathState,
  ): Promise<CaptureObservation> => {
    switch (row) {
      case "tracked-collision": {
        const disk = await readDiskContent(resolvedTarget);
        return {
          row,
          path: work.path,
          disk,
          current:
            disk.kind === "unreadable"
              ? null
              : currentEntry(
                  await store.readTextFile({
                    workspaceId,
                    versionId: main.id,
                    path: work.path,
                  }),
                ),
        };
      }
      case "untracked-collision":
        return {
          row,
          path: work.path,
          disk: await readDiskContent(resolvedTarget),
        };
      case "tracked-pending": {
        let incoming: IncomingPathState;
        try {
          incoming = await inspectIncomingPath(resolvedTarget);
        } catch (error) {
          throw new SharedViewTargetAccessError({ cause: error });
        }
        const disk: DiskTextState =
          incoming === "non-file"
            ? { kind: "untracked-content", reason: "non-file" }
            : await readDiskContent(resolvedTarget);
        const current =
          currentEntry(
            await store.readTextFile({
              workspaceId,
              versionId: main.id,
              path: work.path,
            }),
          ) ?? work.tracked!;
        const latestMoment = diskMatchesSnapshot(disk, current)
          ? null
          : await store.getMoment({
              workspaceId,
              momentId: current.latestMomentId,
            });
        return {
          row,
          path: work.path,
          disk,
          current,
          before: latestMoment?.payload.before,
          projected: projectedHashes[work.path],
          pendingRecorded: pendingState.recordedPaths.has(work.path),
        };
      }
      case "untracked-pending": {
        let disk: DiskTextState;
        try {
          disk = (await pathConfirmedAbsentOnDisk(resolvedTarget))
            ? { kind: "absent" }
            : await readDiskContent(resolvedTarget);
        } catch {
          return {
            row,
            path: work.path,
            disk: { kind: "unreadable" },
            preserved: preserved.has(work.path),
            before: undefined,
            projected: undefined,
          };
        }
        const latestMoment =
          disk.kind === "absent" ? null : await latestMomentForPath(store, workspaceId, work.path);
        return {
          row,
          path: work.path,
          disk,
          preserved: preserved.has(work.path),
          before: latestMoment?.payload.before,
          projected: projectedHashes[work.path],
        };
      }
      case "tracked-ordinary": {
        let disk: Extract<CaptureObservation, { row: "tracked-ordinary" }>["disk"];
        if (ordinaryPreLock === "absent") {
          try {
            disk = (await pathConfirmedAbsentOnDisk(resolvedTarget))
              ? { kind: "absent" }
              : { kind: "raced-present" };
          } catch {
            disk = { kind: "unreadable" };
          }
        } else {
          disk = await readDiskContent(resolvedTarget);
          if (disk.kind === "absent") {
            try {
              if (!(await pathConfirmedAbsentOnDisk(resolvedTarget))) {
                disk = { kind: "raced-present" };
              }
            } catch {
              disk = { kind: "unreadable" };
            }
          }
        }
        const diskMatchesTracked =
          (disk.kind === "text" || disk.kind === "binary") &&
          work.tracked !== null &&
          diskMatchesSnapshot(disk, work.tracked);
        const needsCurrent =
          (disk.kind === "text" || disk.kind === "binary") && !diskMatchesTracked;
        return {
          row,
          path: work.path,
          disk,
          current: needsCurrent
            ? currentEntry(
                await store.readTextFile({
                  workspaceId,
                  versionId: main.id,
                  path: work.path,
                }),
              )
            : work.tracked,
          trackedContentKind: work.tracked!.contentKind,
        };
      }
      default:
        return unreachableCaptureState(row);
    }
  };

  const applyAction = async (path: string, action: CaptureAction): Promise<void> => {
    switch (action.kind) {
      case "none":
        return;
      case "write-store":
        if (action.beforeWrite) await beforeCaptureWrite?.(path);
        await writeDiskContentToStore({
          store,
          workspaceId,
          versionId: main.id,
          path,
          content: action.content,
        });
        return;
      case "delete-store":
        await store.deleteTextFile({
          workspaceId,
          versionId: main.id,
          path,
          metadata: { origin: "local-file" },
        });
        return;
      case "materialize-write":
        await materializeSharedViewPaths(
          rootDir,
          workspaceId,
          [{ path, operation: "write", contentKind: action.contentKind }],
          store,
          captureProtected(),
        );
        return;
      case "materialize-delete": {
        const { owners } = await materializeSharedViewPaths(
          rootDir,
          workspaceId,
          [{ path, operation: "delete", contentKind: "text" }],
          store,
          captureProtected(),
        );
        // A spelling given the file owns it now, for the rows after this one too.
        if (owners.length > 0) {
          await clearCollisionRecordPaths(records, shareId, owners);
          for (const owner of owners) {
            collisionRecordedPaths.delete(owner);
            everyCollisionRecordedPath.delete(owner);
          }
        }
        return;
      }
      default:
        return unreachableCaptureState(action);
    }
  };

  // Held spellings: their files are other spellings', not unsaved work.
  const held = new Set<string>();
  const knownSpellings = spellingGroups(
    new Set(
      [...spellings.values()]
        .flat()
        .concat([...Object.keys(pendingCounts), ...everyCollisionRecordedPath]),
    ),
  );
  const executeWork = async (work: CaptureWorkItem): Promise<CaptureVerdict> => {
    // A spelling a refresh held back, whose file another live spelling owns,
    // sends and repairs nothing, even when preserved. Its record
    // keeps it from reading as deleted if that file goes, and ends once it is
    // no longer live.
    if (work.collision) {
      const owner = await withCaptureMutationLock<string | null | UnjournalablePath>(
        rootDir,
        work.path,
        workspaceLease,
        async (resolvedTarget) => {
          if (
            work.tracked !== null &&
            collisionRecordedPaths.has(work.path) &&
            !(await stat(await existingAncestor(dirname(resolvedTarget)))).isDirectory()
          )
            return keptPath(rootDir, work.path, resolvedTarget);
          return spellingSharingFile(
            rootDir,
            work.path,
            resolvedTarget,
            spellings,
            (other) => !everyCollisionRecordedPath.has(other),
          );
        },
      ).catch(() => undefined);
      if (owner === undefined) return unjournalableVerdict(work.path, "unreadable");
      if (owner !== null && typeof owner === "object") {
        return { ...unjournalableVerdict(work.path, owner.reason), path: owner };
      }
      if (owner !== null && work.tracked === null) {
        return { kind: "repaired", action: { kind: "none" }, resolveCollision: true };
      }
      if (owner !== null) {
        held.add(work.path);
        return {
          kind: "unjournalable",
          action: { kind: "none" },
          resolveCollision: false,
          path: { path: work.path, reason: "spelling-collision", owner },
        };
      }
    }
    // A recorded spelling whose file is gone, or is the file of another
    // spelling, is never unsaved work of its own, so its collision row
    // settles it instead. Other spellings count when tracked, pending or
    // recorded, as a crashed pull's deleted owner still is. A kept path
    // never takes the preserved branch.
    const hasOtherSpelling = (knownSpellings.get(pathCollisionKey(work.path)) ?? []).some(
      (other) => other !== work.path,
    );
    const sharedSpelling =
      collisionRecordedPaths.has(work.path) &&
      hasOtherSpelling &&
      (await withCaptureMutationLock(
        rootDir,
        work.path,
        workspaceLease,
        async (resolvedTarget) =>
          !(await lstat(resolvedTarget).then(
            () => true,
            () => false,
          )) ||
          (await spellingSharingFile(rootDir, work.path, resolvedTarget, knownSpellings)) !== null,
      ).catch(() => undefined));
    if (sharedSpelling === undefined) return unjournalableVerdict(work.path, "unreadable");
    // A pending path may hold an old copy, or nothing after a failed write, so
    // its row below decides what is the recipient's.
    if (preserved.has(work.path) && !sharedSpelling && !work.collision && !work.pending) {
      // These bytes predate the restriction. Journal them locally before
      // releasing protection, even when this copy is now read-only.
      return withCaptureMutationLock(rootDir, work.path, workspaceLease, async (resolvedTarget) => {
        const disk = await readDiskContent(resolvedTarget);
        if (disk.kind === "unreadable" || disk.kind === "untracked-content") {
          return unjournalableVerdict(work.path, unjournalableFromDisk(work.path, disk).reason);
        }
        if (disk.kind === "absent" && !(await pathConfirmedAbsentOnDisk(resolvedTarget))) {
          return unjournalableVerdict(work.path, "unreadable");
        }
        if (work.tracked !== null && diskMatchesSnapshot(disk, work.tracked)) {
          return { kind: "unchanged", action: { kind: "none" }, resolveCollision: false };
        }
        await applyAction(
          work.path,
          disk.kind === "absent"
            ? work.tracked
              ? { kind: "delete-store" }
              : { kind: "none" }
            : { kind: "write-store", content: disk, beforeWrite: false },
        );
        return { kind: "captured", action: { kind: "none" }, resolveCollision: false };
      });
    }
    const row = captureWorkRow(work);
    let ordinaryPreLock: IncomingPathState | undefined;
    if (row === "tracked-ordinary") {
      // On Windows, keep this pre-lock check: target resolution must not turn
      // an unreadable ancestor into a journaled delete.
      try {
        ordinaryPreLock = await inspectIncomingPath(resolve(realRoot, work.path));
      } catch {
        return unjournalableVerdict(work.path, "unreadable");
      }
      if (ordinaryPreLock === "non-file") {
        return unjournalableVerdict(work.path, "non-file-replacement");
      }
    }
    try {
      return await withCaptureMutationLock(
        rootDir,
        work.path,
        workspaceLease,
        async (resolvedTarget) => {
          const observation = await observeLocked(work, row, resolvedTarget, ordinaryPreLock);
          const verdict = classifyCaptureObservation(
            observation,
            journalsAt(work.path) || (work.pending && preserved.has(work.path)),
          );
          if ("reportMissingTracked" in verdict && verdict.reportMissingTracked) {
            console.error(
              `[desktop] shared view store lost tracked path ${work.path} ` +
                `in workspace ${workspaceId} version ${main.id}`,
            );
          }
          await applyAction(work.path, verdict.action);
          return verdict;
        },
      );
    } catch (error) {
      if (
        error instanceof SharedViewTargetAccessError &&
        (row === "tracked-collision" || row === "untracked-collision")
      ) {
        return unjournalableVerdict(work.path, "unreadable");
      }
      throw error;
    }
  };

  const settleWork = async (work: CaptureWorkItem, verdict: CaptureVerdict): Promise<void> => {
    switch (verdict.kind) {
      case "captured":
        settlement.capturedPaths += 1;
        break;
      case "repaired":
        settlement.repairedPaths += 1;
        break;
      case "unchanged":
        break;
      case "unjournalable":
        settlement.unjournalablePaths.push(verdict.path);
        break;
      default:
        unreachableCaptureState(verdict);
    }
    if (
      verdict.resolveCollision ||
      (preserved.has(work.path) && verdict.kind !== "unjournalable")
    ) {
      settlement.resolvedCollisionPaths.push(work.path);
      // The rows after this one see a resolved spelling as an owner.
      collisionRecordedPaths.delete(work.path);
      everyCollisionRecordedPath.delete(work.path);
      return;
    }
    if (
      verdict.kind === "unjournalable" &&
      verdict.path.reason === "local-collision" &&
      work.pending
    ) {
      settlement.heldPaths.push(work.path);
    }
    if (work.pending && !work.collision && verdict.kind !== "unjournalable") {
      settlement.clearedPendingPaths.push(work.path);
    }
  };

  let failurePath = "";
  try {
    // Collision rows run last: a file the person deleted then reads as the
    // delete of the spelling they saw before a held spelling takes it back.
    const works = [...workByPath.values()].sort(
      (left, right) => Number(left.collision) - Number(right.collision),
    );
    for (const work of works) {
      failurePath = work.path;
      try {
        await settleWork(work, await executeWork(work));
      } catch (error) {
        if (!bestEffort) throw error;
        settlement.failedPaths.push(work.path);
      }
    }

    if (settlement.clearedPendingPaths.length > 0) {
      failurePath = settlement.clearedPendingPaths[0]!;
      const toClear = settlement.clearedPendingPaths.splice(0);
      await clearAllPendingMaterializationPaths(records, toClear);
    }

    if (settlement.heldPaths.length > 0) {
      failurePath = settlement.heldPaths[0]!;
      // Recorded as kept before the debt that protects them ends.
      await recordCollisionPaths(records, shareId, settlement.heldPaths);
      await clearAllPendingMaterializationPaths(records, settlement.heldPaths);
    }

    if (settlement.resolvedCollisionPaths.length > 0) {
      failurePath = settlement.resolvedCollisionPaths[0]!;
      // Collision resolution discharges every retry count, then publishes the
      // collision record once for the whole pass.
      await clearAllPendingMaterializationPaths(records, settlement.resolvedCollisionPaths);
      await clearCollisionRecordPaths(records, shareId, settlement.resolvedCollisionPaths);
    }
  } catch (error) {
    if (settlement.clearedPendingPaths.length > 0) {
      const toClear = settlement.clearedPendingPaths.splice(0);
      await clearAllPendingMaterializationPaths(records, toClear).catch(() => {});
    }
    throw new CapturePartialFailureError(
      settlement.capturedPaths,
      settlement.repairedPaths,
      failurePath,
      error instanceof SharedViewTargetAccessError ? "unreadable" : "other",
      { cause: error },
    );
  }

  const resolvedPaths = new Set(settlement.resolvedCollisionPaths);
  return {
    capturedPaths: settlement.capturedPaths,
    repairedPaths: settlement.repairedPaths,
    unjournalablePaths: settlement.unjournalablePaths,
    ...(settlement.failedPaths.length > 0 ? { failedPaths: settlement.failedPaths } : {}),
    ...(input.preservedPaths !== undefined && (preservedPaths !== null || paths === undefined)
      ? {
          remainingPreservedPaths: [...preserved].filter(
            (path) => !resolvedPaths.has(path) && !held.has(path),
          ),
        }
      : {}),
  };
}

async function captureStandaloneShareViewDivergence(
  input: {
    rootDir: string;
    workspaceId: string;
    store: CaptureVersionedTextStore;
    pinnedSelector: unknown;
    // The reach stored with a joined workspace's share view, which gives each
    // path its level.
    reach?: unknown;
    editingNotReady?: true;
    shareId: string;
    ended: boolean;
    paths?: readonly string[];
    preservedPaths?: readonly string[] | null;
    bestEffort?: boolean;
    workspaceLease?: WorkspaceOperationLease;
  },
  records: ShareViewRecords,
  recoverCollisionRecord = false,
): Promise<CaptureSharedViewRefreshOutcome> {
  const grantedSelector = recordedShareSelector(input.pinnedSelector);
  if (grantedSelector === null) throw new SharePinInvalidError(input.shareId);
  // An edit outside the app is journaled only where the level takes it. One
  // at a view-only path is put back, as the app would have refused it.
  const writes = writeScopeOfLevels(
    grantLevels(grantedSelector, input.reach, input.editingNotReady === true),
    input.ended,
  );
  return captureSharedViewLocalDivergence(
    {
      rootDir: input.rootDir,
      workspaceId: input.workspaceId,
      store: input.store,
      journalsAt: (path) => shareViewWriteLevel(writes, { path }) === "edit",
      shareId: input.shareId,
      paths: input.paths,
      preservedPaths: input.preservedPaths,
      bestEffort: input.bestEffort,
      workspaceLease: input.workspaceLease,
    },
    records,
    recoverCollisionRecord,
  );
}

// One refresh pass: pull the share's filtered ops into the local store,
// materialize what changed, then commit the cursor. Revocation (or a share
// that stopped existing for this account) comes back as status "ended" —
// the local files are left exactly as they were.
async function refreshSharedViewOnce(
  input: {
    rootDir: string;
    workspaceId: string;
    relay: SyncRelayConnection;
    shareId: string;
    pull: (input: {
      rootDir: string;
      workspaceId: string;
      relay: SyncRelayConnection;
      shareId: string;
      grantedSelector: ShareViewSelector;
      recordRefusals: (refusals: ShareViewRefusal[]) => Promise<void>;
      recordCollisions?: (paths: readonly string[]) => Promise<void>;
      recordChangedPaths?: (paths: readonly string[]) => Promise<void>;
      shareStands?: () => Promise<boolean>;
    }) => Promise<PullShareViewResult>;
    store: CaptureVersionedTextStore;
    // The scope this refresh enforces, exactly as the share record holds it.
    // Read before the pull and never repaired from the relay, so no pull ever
    // runs unscoped and no refresh can re-pin a wider selector.
    pinnedSelector: unknown;
    // Where a refused op is written down. Called before the cursor that skips
    // past it is committed, and idempotent by origin coordinate, because a
    // re-fetched page repeats refusals the record already holds.
    recordRefusals: (refusals: ShareViewRefusal[]) => Promise<void>;
    onPullCommitted?: (pulled: ShareViewPullCommitted) => void;
    excludeFromMaterialization?: ReadonlySet<string>;
    // Excluded paths whose files hold local work capture keeps aside, such as
    // preserved paths and ones it could not capture. Nothing removes or rewrites
    // their files, even to settle another spelling.
    protectedPaths?: ReadonlySet<string>;
    unjournalablePaths?: readonly UnjournalablePath[];
    trackPendingMaterialization?: boolean;
    preTrackedPaths?: ReadonlySet<string>;
    // With `trackPendingMaterialization`, the store's hash at each of them.
    projectedHashes?: ReadonlyMap<string, string | null>;
  },
  records: ShareViewRecords,
): Promise<RefreshSharedViewOutcome> {
  const grantedSelector = recordedShareSelector(input.pinnedSelector);
  if (grantedSelector === null) throw new SharePinInvalidError(input.shareId);
  const projectedHashes = input.projectedHashes ?? new Map<string, string | null>();
  if (input.trackPendingMaterialization) {
    // A pull that can't say it is in flight doesn't start.
    await writePullInFlightMarker(records, projectedHashes);
  }
  const recordedChangedPaths = new Set<string>();
  const recordChangedPaths = input.trackPendingMaterialization
    ? async (paths: readonly string[]) => {
        const newPaths = [...new Set(paths)].filter((path) => !recordedChangedPaths.has(path));
        if (newPaths.length === 0) return;
        await writePendingMaterializationPaths(records, newPaths, projectedHashes);
        for (const path of newPaths) recordedChangedPaths.add(path);
      }
    : undefined;
  const preTrackedPaths = input.preTrackedPaths;
  const recordCollisions =
    preTrackedPaths === undefined
      ? undefined
      : async (paths: readonly string[]) => {
          const newlyColliding: string[] = [];
          for (const path of paths) {
            if (preTrackedPaths.has(path)) continue;
            const target = await resolvedShareViewTarget(input.rootDir, path);
            if ((await inspectIncomingPullPath(target)) === "file") {
              newlyColliding.push(path);
            }
          }
          if (newlyColliding.length > 0) {
            await recordCollisionPaths(records, input.shareId, newlyColliding);
          }
        };
  let pull;
  try {
    pull = await input.pull({
      rootDir: input.rootDir,
      workspaceId: input.workspaceId,
      relay: input.relay,
      shareId: input.shareId,
      grantedSelector,
      recordRefusals: input.recordRefusals,
      recordChangedPaths,
      recordCollisions,
      shareStands: () => shareStillStands(input),
    });
  } catch (error) {
    if (error instanceof ShareUnavailableError) {
      if (input.trackPendingMaterialization) {
        // The share ended either way. A marker dohc could not remove only
        // makes the next capture check every tracked path.
        await clearPullInFlightMarker(records).catch((clearError: unknown) => {
          console.error(
            `[desktop] share ${input.shareId} ended, and its pull-in-flight marker stays: ${String(clearError)}`,
          );
        });
      }
      return {
        status: "ended",
        changedPaths: 0,
        excludedPaths: [],
        unjournalablePaths: [...(input.unjournalablePaths ?? [])],
        refusedOps: 0,
        refusedDetail: null,
      };
    }
    throw error;
  }
  // The engine closed the copy for a rebuild and answers only that rebuild
  // now, so nothing here can read it. Its pull-in-flight marker stays: the
  // rebuild replaces what it guards.
  if (pull.rebuildId !== undefined && pull.reachChanged) {
    return {
      status: "unchanged",
      changedPaths: 0,
      excludedPaths: [],
      unjournalablePaths: [...(input.unjournalablePaths ?? [])],
      refusedOps: pull.refusalCount,
      refusedDetail: pull.refusals[0]?.detail ?? null,
      reachChanged: pull.reachChanged,
      rebuildId: pull.rebuildId,
    };
  }
  // The page that says the reach changed reports nothing else, so an earlier
  // try at it may have applied changes no page reported or synced. The store
  // says what changed instead, and each change is recorded as a page's is.
  if (pull.reachChanged && input.projectedHashes) {
    await input.store.makeWritesDurable();
    const changedPaths = await changedSincePull(
      input.store,
      input.workspaceId,
      input.projectedHashes,
      pull.changedPaths,
    );
    pull = { ...pull, changedPaths };
    const paths = changedPaths.map((change) => change.path);
    await recordChangedPaths?.(paths);
    await recordCollisions?.(paths);
  }
  const materializationExclusions = new Set(input.excludeFromMaterialization ?? []);
  if (recordChangedPaths) {
    // Non-daemon test adapters and alternate transports may not implement the
    // page callback yet. Persist anything the completed pull returned before
    // touching the projection; the daemon path records it earlier, per page.
    await recordChangedPaths(pull.changedPaths.map((change) => change.path));
  }
  const unjournalablePaths = [...(input.unjournalablePaths ?? [])];
  let collisionRecordedPaths = new Set<string>();
  // Spellings this pull holds back for an earlier spelling in it, by path.
  const heldSpellings = new Map<string, string>();
  if (input.preTrackedPaths !== undefined) {
    collisionRecordedPaths = await readCollisionRecordPaths(records, input.shareId);
    const newlyCollidingPaths: string[] = [];
    // A file in the way is either this machine's or, on a disk that ignores
    // case, the file of another shared spelling that is not itself held.
    const preTrackedPaths = input.preTrackedPaths;
    let spellings: Map<string, string[]> | undefined;
    const collisionEntry = async (path: string, target: string): Promise<UnjournalablePath> => {
      spellings ??= spellingGroups(preTrackedPaths);
      const owner = await spellingSharingFile(
        input.rootDir,
        path,
        target,
        spellings,
        (other) => !collisionRecordedPaths.has(other),
      ).catch(() => null);
      return owner === null
        ? keptPath(input.rootDir, path, target)
        : { path, reason: "spelling-collision", owner };
    };
    for (const change of pull.changedPaths) {
      if (materializationExclusions.has(change.path)) continue;

      if (collisionRecordedPaths.has(change.path)) {
        // Already-recorded: keep excluding every later write OR delete for
        // this path, regardless of whether the store now tracks it. Only
        // capture's resolution arm clears it.
        materializationExclusions.add(change.path);
        unjournalablePaths.push(
          await resolvedShareViewTarget(input.rootDir, change.path).then(
            (target) => collisionEntry(change.path, target),
            () => ({ path: change.path, reason: "local-collision" as const }),
          ),
        );
        continue;
      }

      if (input.preTrackedPaths.has(change.path)) continue;

      const target = await resolvedShareViewTarget(input.rootDir, change.path);
      const incoming = await inspectIncomingPullPath(target);
      if (incoming === "absent") continue;
      materializationExclusions.add(change.path);
      const entry: UnjournalablePath =
        incoming === "non-file"
          ? { path: change.path, reason: "non-file-replacement" }
          : await collisionEntry(change.path, target);
      unjournalablePaths.push(entry);
      if (entry.reason !== "non-file-replacement") newlyCollidingPaths.push(change.path);
    }
    // Two spellings of one path in this pull, such as `notes.md` and
    // `Notes.md`, share one file on a disk that ignores case. The first is
    // written. Each later one is held back, recorded before that write, and
    // released below if the disk gives it its own file.
    const firstSpellings = new Map<string, string>();
    for (const change of pull.changedPaths) {
      if (change.operation === "delete" || materializationExclusions.has(change.path)) continue;
      const key = pathCollisionKey(change.path);
      const first = firstSpellings.get(key) ?? change.path;
      firstSpellings.set(key, first);
      if (first === change.path) continue;
      materializationExclusions.add(change.path);
      heldSpellings.set(change.path, first);
      unjournalablePaths.push({ path: change.path, reason: "spelling-collision", owner: first });
      newlyCollidingPaths.push(change.path);
    }
    if (newlyCollidingPaths.length > 0) {
      await recordCollisionPaths(records, input.shareId, newlyCollidingPaths);
    }
  }
  const excludedPaths = pull.changedPaths
    .filter((change) => materializationExclusions.has(change.path))
    .map((change) => change.path);
  const pathsToMaterialize = pull.changedPaths.filter(
    (change) => !materializationExclusions.has(change.path),
  );
  const pendingMaterializationPaths = pathsToMaterialize.map((change) => change.path);
  if (input.trackPendingMaterialization) {
    // A collision record is durable debt of its own. Clear duplicate pending
    // counts only for those paths. Other exclusions, including the one-pass
    // protection after a damaged collision record is quarantined, must keep
    // their pending debt until a later capture materializes them.
    await clearAllPendingMaterializationPaths(
      records,
      excludedPaths.filter((path) => collisionRecordedPaths.has(path)),
    );
  }
  const { kept, owners } = await materializeSharedViewPaths(
    input.rootDir,
    input.workspaceId,
    pathsToMaterialize,
    input.store,
    input.protectedPaths,
  );
  // A spelling given a deleted spelling's file owns it now, so it is no
  // longer held, and the spellings still held behind it see it as owner.
  if (owners.length > 0) await clearCollisionRecordPaths(records, input.shareId, owners);
  // A held spelling that reaches none of its group's written files has its
  // own, on a disk that keeps them apart. It is written, and its record ends,
  // one at a time, so a later one that reaches it stays held behind it.
  const releasedPaths = new Set<string>();
  const written = new Map<string, string[]>();
  for (const change of pull.changedPaths) {
    const first = heldSpellings.get(change.path);
    if (first === undefined) continue;
    const key = pathCollisionKey(first);
    const group = written.get(key) ?? [first];
    written.set(key, group);
    const target = await resolvedShareViewTarget(input.rootDir, change.path);
    const owner = await spellingSharingFile(
      input.rootDir,
      change.path,
      target,
      new Map([[key, group]]),
    );
    if (owner !== null) {
      const entry = unjournalablePaths.find(
        (held) => held.path === change.path && held.reason === "spelling-collision",
      );
      if (entry) entry.owner = owner;
      continue;
    }
    await materializeSharedViewPaths(
      input.rootDir,
      input.workspaceId,
      [change],
      input.store,
      input.protectedPaths,
    );
    await clearCollisionRecordPaths(records, input.shareId, [change.path]);
    group.push(change.path);
    releasedPaths.add(change.path);
    pendingMaterializationPaths.push(change.path);
  }
  if (input.trackPendingMaterialization) {
    // The latest canonical value discharges every earlier attempt recorded
    // for this path. A page retried after failing before cursor commit can
    // increment its debt more than once, so decrementing once would leave a
    // clean projection reported as pending. A delete left undone keeps its debt.
    await clearAllPendingMaterializationPaths(
      records,
      pendingMaterializationPaths.filter((path) => !kept.includes(path)),
    );
    await clearPullInFlightMarker(records);
  }
  await pull.commitCursor();
  input.onPullCommitted?.({
    cursor: pull.nextCursor,
    changes: pull.changedPaths.map(({ path, operation }) => ({ path, operation })),
  });
  // Logged one line per refusal, because the count alone cannot be diagnosed.
  // The engine's message names the constraint, and for a version refusal its
  // limit, unit and observed usage.
  for (const refusal of pull.refusals) {
    console.error(
      `[desktop] share ${input.shareId} skipped ${refusal.opKind} ` +
        `${refusal.originId}@${refusal.originSeq} (${refusal.code}): ${refusal.detail}`,
    );
  }
  return {
    status: pull.changedPaths.length > 0 ? "updated" : "unchanged",
    changedPaths: pull.changedPaths.length,
    excludedPaths: excludedPaths.filter((path) => !releasedPaths.has(path)),
    unjournalablePaths: unjournalablePaths.filter((entry) => !releasedPaths.has(entry.path)),
    refusedOps: pull.refusalCount,
    refusedDetail: pull.refusals[0]?.detail ?? null,
    ...(pull.reachChanged ? { reachChanged: pull.reachChanged } : {}),
  };
}

type ShareViewRefreshCompositionInput = {
  preservedPaths?: readonly string[] | null;
  // Told which unsent edits this pull replaced, whether it finished or failed.
  onKeptEdits?: ((edits: readonly KeptShareEdit[]) => void) | undefined;
} & Omit<
  Parameters<typeof refreshSharedViewOnce>[0],
  | "excludeFromMaterialization"
  | "unjournalablePaths"
  | "trackPendingMaterialization"
  | "preTrackedPaths"
  | "projectedHashes"
>;

async function refreshCapturedShareView(
  input: ShareViewRefreshCompositionInput & {
    captured: CaptureSharedViewRefreshOutcome;
  },
  records: ShareViewRecords,
): Promise<RefreshSharedViewOutcome> {
  const { captured, preservedPaths = [], onKeptEdits, ...refreshInput } = input;
  const localChanges = captured.capturedPaths + captured.repairedPaths;
  const main = await refreshInput.store.ensureMainVersion({
    workspaceId: refreshInput.workspaceId,
  });
  const tracked = await refreshInput.store.listTextFileMetadata({
    workspaceId: refreshInput.workspaceId,
    versionId: main.id,
  });
  const projectedHashes = new Map(tracked.map((entry) => [entry.path, entry.sha256]));
  const preTrackedPaths = new Set(projectedHashes.keys());
  const { store, workspaceId, shareId } = refreshInput;
  const grantedSelector = recordedShareSelector(refreshInput.pinnedSelector);
  const unsent =
    onKeptEdits && grantedSelector
      ? await unsentShareEdits({ store, workspaceId, shareId, grantedSelector, files: tracked })
      : [];
  const outcome = await refreshSharedViewOnce(
    {
      ...refreshInput,
      excludeFromMaterialization: new Set([
        ...(preservedPaths ?? preTrackedPaths),
        ...(captured.failedPaths ?? []),
        ...captured.unjournalablePaths.map((path) => path.path),
        ...(captured.collisionRecordQuarantined ? preTrackedPaths : []),
      ]),
      // A spelling collision is left out: its file is another spelling's, which
      // a delete of that spelling settles.
      protectedPaths: new Set([
        ...(preservedPaths ?? preTrackedPaths),
        ...(captured.failedPaths ?? []),
        ...captured.unjournalablePaths
          .filter((path) => path.reason !== "spelling-collision")
          .map((path) => path.path),
        ...(captured.collisionRecordQuarantined ? preTrackedPaths : []),
      ]),
      unjournalablePaths: captured.unjournalablePaths,
      trackPendingMaterialization: true,
      preTrackedPaths,
      projectedHashes,
    },
    records,
  ).finally(async () => {
    const versionId = main.id;
    const kept = await replacedShareEdits({
      store,
      workspaceId,
      shareId,
      versionId,
      before: tracked,
      unsent,
    });
    if (kept.length > 0) onKeptEdits?.(kept);
  });
  return {
    ...outcome,
    ...setAsideCollisionRecord(captured),
    status: outcome.status === "unchanged" && localChanges > 0 ? "updated" : outcome.status,
    changedPaths: outcome.changedPaths + localChanges,
  };
}

// The ShareViewFiles owner holds the refresh lifecycle lock around this body.
// Keeping this function unlocked avoids reacquiring that same tail and
// deadlocking the operation that already owns it.
async function reconcileStandaloneShareView(
  input: ShareViewRefreshCompositionInput & {
    captured: CaptureSharedViewRefreshOutcome;
  },
  records: ShareViewRecords,
): Promise<StandaloneShareViewRefreshOutcome> {
  let totalLocalChanges = 0;
  try {
    const { captured } = input;
    totalLocalChanges = captured.capturedPaths + captured.repairedPaths;
    const outcome = await refreshCapturedShareView(input, records);
    return {
      ok: true,
      ...outcome,
      collisionRecordQuarantined: captured.collisionRecordQuarantined ?? false,
    };
  } catch (error) {
    return {
      ...standaloneShareViewFailureOutcome(error, totalLocalChanges),
      ...setAsideCollisionRecord(input.captured),
    };
  }
}

export function createShareViewLifecycle(owner: ShareViewFilesOwnerCapability) {
  const active = <T>(
    input: {
      rootDir: string;
      workspaceId: string;
      shareId: string;
    },
    operation: (records: ShareViewRecords) => Promise<T>,
  ): Promise<T> =>
    withActiveShareViewFilesOwnerOperation(
      owner,
      {
        rootPath: input.rootDir,
        storeWorkspaceId: input.workspaceId,
        shareId: input.shareId,
      },
      () => operation(shareViewRecords(owner, input.rootDir)),
    );
  return {
    captureShared: (
      input: Parameters<typeof captureSharedViewLocalDivergence>[0],
    ): Promise<CaptureSharedViewLocalDivergenceOutcome> => {
      return active(input, (records) => captureSharedViewLocalDivergence(input, records));
    },
    captureSharedRefresh: (input: Parameters<typeof captureSharedViewLocalDivergence>[0]) =>
      active(input, (records) => captureSharedViewLocalDivergence(input, records, true)),
    // For a change that captures nothing first, so its own writes are never
    // read as the owner's.
    settleStoppedPull: (input: {
      rootDir: string;
      workspaceId: string;
      shareId: string;
      store: CaptureVersionedTextStore;
    }): Promise<void> =>
      active(input, async (records) => {
        if (!(await pullMayBeInFlight(input.rootDir))) return;
        const { workspaceId, store } = input;
        const main = await store.ensureMainVersion({ workspaceId });
        const tracked = await store.listTextFileMetadata({ workspaceId, versionId: main.id });
        await settleStoppedPull(
          records,
          store,
          new Map(tracked.map((entry) => [entry.path, entry.sha256])),
        );
      }),
    captureStandalone: (
      input: Parameters<typeof captureStandaloneShareViewDivergence>[0],
    ): Promise<CaptureSharedViewLocalDivergenceOutcome> => {
      return active(input, (records) => captureStandaloneShareViewDivergence(input, records));
    },
    captureStandaloneRefresh: (input: Parameters<typeof captureStandaloneShareViewDivergence>[0]) =>
      active(input, async (records) => {
        try {
          const captured = await captureStandaloneShareViewDivergence(input, records, true);
          return {
            ok: true as const,
            captured: {
              ...captured,
              collisionRecordQuarantined: captured.collisionRecordQuarantined ?? false,
            },
          };
        } catch (error) {
          return standaloneShareViewFailureOutcome(error, 0);
        }
      }),
    refreshOnce: (input: Parameters<typeof refreshSharedViewOnce>[0]) => {
      return active(input, (records) => refreshSharedViewOnce(input, records));
    },
    refreshCaptured: (input: Parameters<typeof refreshCapturedShareView>[0]) => {
      return active(input, (records) => refreshCapturedShareView(input, records));
    },
    reconcileStandalone: (input: Parameters<typeof reconcileStandaloneShareView>[0]) => {
      return active(input, (records) => reconcileStandaloneShareView(input, records));
    },
  };
}
