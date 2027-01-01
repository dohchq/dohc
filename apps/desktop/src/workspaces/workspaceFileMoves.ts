import { randomUUID } from "node:crypto";
import { OPERATION_ID_PREFIX } from "@dohc/workspace-contracts/engine";
import { constants } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import type { CliResultByVerb } from "@dohc/cli/protocol";
import type { MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { meetsEnginePathBounds, validateUserMaterializePath } from "@dohc/workspace-core";
import {
  workspaceDestinationError,
  workspaceNameError,
} from "@dohc/workspace-contracts/workspace-paths";
import {
  HISTORY_OFF_FOLDER_BODY,
  HISTORY_OFF_PAGE_BODY,
  historyOffTitle,
  isLivePageOwnedRefusal,
} from "../ipc/errorWords";
import type { WorkspaceAuthorityOperation } from "./workspaceAuthorityOwner";
import { withExclusiveWorkspaceOperation } from "./workspaceAssets";
import {
  LiveDocumentMutationError,
  type AuthoredPathChanges,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import {
  historyExcludesSubtree,
  historyAdmission,
  historyPathAdmission,
  policyAdmitsNewPath,
  readWorkspaceEnginePolicy,
} from "./workspaceEnginePolicyFile";
import {
  assertMoveParentCase,
  checkCaseRename,
  deleteIdentityUnavailable,
  deletePath,
  moveIdentityUnavailable,
  moveIntoWorkspaceTrash,
  movePath,
  prepareWorkspaceMove,
  prepareWorkspaceDelete,
  removeEmptyWorkspaceFolder,
} from "./workspaceFiles";
import { storedEntryPath, StoredEntryIdentityUnavailable } from "./storedEntryPath";
import { absentAsNull, entryExists } from "./diskSpelling";
import { AccessChangeError, moveAccessWarning } from "./moveAccessWarning";
import { assertResolvedWorkspacePath } from "./workspaceRealPath";
import {
  beginPendingRecovery,
  finishDeleteRecovery,
  protectedRemovedNote,
  removeRecoveryRecord,
  saveRecoveryRecord,
  stageDeleteRecovery,
  type OperationRecovery,
  type DeleteRecoveryPlan,
} from "./workspaceDeleteRecovery";

import {
  finishMoveRecovery,
  finishFolderMoveRecovery,
  listStoppedMoves,
  moveBack,
  moveWord,
  type StoppedMove,
} from "./workspaceMoveRecovery";
import type { RecordShareMove } from "./workspaceShareMoves";
import { scheduleLinkRewrite, type LinkRewriteContext } from "./workspaceLinkRewrites";
import { ICloudCheckRefusal } from "./workspaceICloudOnly";
import { WORKSPACE_TRASH, workspaceTrashForWrite } from "./workspaceTrash";
import { MAX_PROTECTED_HISTORY_BYTES } from "./protectedWriteCopies";

// The workspace's id and attachment name the engine open whose `.dohc/local`
// holds the workspace trash.
type PathChangeWorkspace = {
  workspaceId: string;
  rootPath: string;
  attachmentId?: symbol;
  readOnly?: boolean;
  shareView?: unknown;
};

export interface PathChangeOptions {
  capture: Pick<WorkspaceEngineCapture, "changePathsAs"> &
    Partial<Pick<WorkspaceEngineCapture, "checkMove" | "notVersioned">>;
  requestId: string;
  linkRewrites?: LinkRewriteContext;
  recordShareMove?: RecordShareMove;
  trashItem(absolutePath: string): Promise<void>;
  // Tells open editors that the documents at or under a path are gone.
  markDeleted(path: string): void;
  // Runs before a move takes the workspace lock. It catches a live page up
  // with the server and never refuses. It reads the source's stored spelling
  // only when it needs it. A folder the move refuses for a live page rejects
  // that read, so nothing is caught up and the move reports the refusal.
  beforeMove?(storedSpelling: () => Promise<string>): Promise<void>;
}

// A path as spelled and where it resolves, and for a tree the files in it,
// relative to it. A lone file is the one file "".
interface AdmittedPath {
  path: string;
  relative: string;
  physical: string;
}
interface AdmittedTree extends AdmittedPath {
  files: string[];
}

type MoveFailure = Extract<CliResultByVerb["fileMove"], { ok: false }>;
type DeleteFailure = Extract<CliResultByVerb["fileDelete"], { ok: false }>;

// What a change leaves once capture is released: its answer, and the entry
// in the workspace trash that then leaves for the system trash. The system
// trash runs through the returned completion, after capture and workspace authority are released.
type Changed<Done, Failed> = { done: Done; trash?: string } | { failed: Failed };

const under = (base: string, sub: string) => (sub ? `${base}/${sub}` : base);
const errnoOf = (error: unknown) =>
  error instanceof Error && "syscall" in error && "code" in error ? String(error.code) : undefined;
const exists = (absolute: string) =>
  lstat(absolute).then(
    () => true,
    () => false,
  );
const workspaceTrashPath = (staged: string) => `${WORKSPACE_TRASH}/${basename(staged)}`;
// History holds nothing the engine cannot address, and no live document can open it.
const engineAddresses = meetsEnginePathBounds;

// Node's own messages name absolute host paths, so a system error becomes
// what happened, in the agent's words. dohc's own refusals pass through.
function reason(error: unknown, failed: string): string {
  const code = errnoOf(error);
  if (code === undefined) {
    if (error instanceof Error && error.message === "capture-hold-ended") {
      return `${failed} dohc stopped holding History for this workspace while it worked. Try again.`;
    }
    return error instanceof Error ? error.message : failed;
  }
  const next =
    code === "ENOENT" || code === "ENOTDIR"
      ? "Something changed the path while dohc worked. Check it, then try again."
      : code === "ENOSPC"
        ? "The disk is full. Free space, then try again."
        : "Close any program using it, then try again.";
  return `${failed} (${code}). ${next}`;
}

type PathChangeOperation = { readonly workspace: PathChangeWorkspace; assertCurrent(): void };

function assertWritable(operation: PathChangeOperation) {
  operation.assertCurrent();
  if (operation.workspace.readOnly || operation.workspace.shareView !== undefined) {
    throw new Error("This workspace is read-only. Change files in the owning workspace.");
  }
}

function checkedPath(path: string): string {
  const checked = validateUserMaterializePath(path, { platform: process.platform });
  if (checked.ok || checked.reason === "unsupported-name") {
    for (const name of (checked.ok ? checked.normalized : path.replaceAll("\\", "/")).split("/")) {
      const error = workspaceNameError(name, process.platform);
      if (error) throw new Error(error);
    }
  }
  if (!checked.ok)
    throw new Error(`Cannot change ${path}: ${checked.reason}. Choose a visible workspace path.`);
  return checked.normalized;
}

// The path as spelled and where it resolves. A move or delete renames the
// entry itself, so its last segment is not followed. An entry already on
// disk also answers to its own name there (`physical`), as
// prepareWorkspaceDelete does: on a disk that ignores case, Notes.txt then
// reaches the notes.txt History holds. A link keeps its spelled name, and
// admitTree refuses it.
export async function admitPath(rootPath: string, path: string): Promise<AdmittedPath> {
  const normalized = checkedPath(path);
  const target = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: join(rootPath, normalized),
    spelled: path,
    label: "Path",
    access: "entry",
  });
  const info = await lstat(target.resolvedAbsolute).catch(absentAsNull);
  const physical =
    info && !info.isSymbolicLink()
      ? await storedEntryPath(await realpath(rootPath), target.resolvedAbsolute)
      : target.relative;
  return { path: normalized, relative: target.relative, physical };
}

// Every entry at or under an existing path must be a regular file or folder
// History records at each of `bases`, as spelled and where it resolves. A
// reserved or ignored folder, such as .git or node_modules, refuses before
// dohc reads inside it.
async function admitTree(
  rootPath: string,
  admitted: AdmittedPath,
  allowed: (path: string) => boolean,
  otherBases: readonly string[] = [],
): Promise<AdmittedTree> {
  const spelled = admitted.path;
  // The tree is named by its entry on disk from here on.
  const target = { ...admitted, relative: admitted.physical };
  const bases = [target.path, target.relative, ...otherBases];
  const files: string[] = [];
  const walk = async (sub: string): Promise<void> => {
    const absolute = join(rootPath, target.relative, sub);
    const info = await lstat(absolute).catch((error: unknown) => {
      if (!sub && errnoOf(error) === "ENOENT")
        throw new Error(`Nothing is at ${spelled}. List the folder to see what is there.`);
      throw error;
    });
    if (!info.isFile() && !info.isDirectory()) {
      throw new Error(
        `dohc does not move or delete ${under(spelled, sub)}: History keeps regular files and folders, not links. Change it yourself.`,
      );
    }
    for (const base of bases) {
      const path = under(base, sub);
      const checked = validateUserMaterializePath(path, { platform: process.platform });
      if (!checked.ok || checked.normalized !== path || (info.isFile() && !allowed(path))) {
        throw new Error(
          `History cannot record ${under(base === target.relative ? spelled : base, sub)}. Choose a path with no reserved, secret, or excluded files.`,
        );
      }
    }
    if (info.isFile()) {
      files.push(sub);
      return;
    }
    for (const name of (await readdir(absolute)).sort()) await walk(sub ? `${sub}/${name}` : name);
  };
  await walk("");
  return { ...target, files };
}

// A rename, move or delete, in a version, of files that version does not
// track. Each has one copy for every version, so the change happens in Main
// too. The message is a sentence, then one file per line.
export class NotVersionedError extends Error {
  override name = "NotVersionedError";
  constructor(readonly paths: readonly string[]) {
    super([notVersionedSentence(paths), ...paths].join("\n"));
  }
}

function notVersionedSentence(paths: readonly string[]): string {
  return paths.length === 1
    ? `This change also happens in Main, because ${paths[0]} isn't versioned.`
    : `This change also happens in Main, because ${paths.length} files here aren't versioned.`;
}

// An agent's answer: the same refusal, and how to change the files anyway.
export function notVersionedReason(paths: readonly string[]): string {
  const one = paths.length === 1;
  return [
    notVersionedSentence(paths),
    one ? "" : `They are ${paths.join(", ")}.`,
    `To change ${one ? "it" : "them"} anyway, repeat the call with confirmNotVersioned set to true.`,
  ]
    .filter(Boolean)
    .join(" ");
}

// The files at or under the entries, which `spell` names as on disk, that the
// active version does not track. None on Main, which reads no disk for it, or
// without capture. An agent's change refuses files the History policy leaves
// out, and entries History cannot address, so for an agent only files the
// policy admits count. A person's change carries them all along.
async function notVersionedAt(
  rootPath: string,
  capture: Partial<Pick<WorkspaceEngineCapture, "notVersioned">> | null,
  spell: () => Promise<readonly string[]>,
  agent = false,
): Promise<string[]> {
  if (!capture?.notVersioned) return [];
  // Entries History cannot address, such as .git, are never tracked, so they
  // skip the engine's lookup.
  const unaddressed: string[] = [];
  const untracked = await capture.notVersioned(async () => {
    const allowed = agent
      ? historyPathAdmission(await readWorkspaceEnginePolicy(rootPath))
      : () => true;
    const files: string[] = [];
    for (const entry of await spell()) {
      // Even ENOENT can mean a child vanished after readdir. An incomplete
      // listing says nothing about the files that would move with it.
      const listed = await historyFilesUnder(
        rootPath,
        entry,
        allowed,
        () => false,
        agent ? undefined : (path) => unaddressed.push(path),
      ).catch((error: unknown) => {
        throw new Error(
          reason(error, `dohc could not check which files in ${entry} also change in Main.`),
          { cause: error },
        );
      });
      for (const path of listed) files.push(path);
    }
    return files;
  });
  return untracked === null ? [] : [...untracked, ...unaddressed];
}

// The regular files at or under `entry` that History records. A link moves
// as itself and is never followed; a folder the policy wholly excludes, or
// one History cannot address, is not read. `unaddressed` hears of each entry
// History cannot address, such as .git.
async function historyFilesUnder(
  rootPath: string,
  entry: string,
  allowed: (path: string) => boolean,
  excludedFolder: (path: string) => boolean,
  unaddressed?: (path: string) => void,
): Promise<string[]> {
  const files: string[] = [];
  const walk = async (path: string): Promise<void> => {
    const info = await lstat(join(rootPath, path));
    const addressed =
      validateUserMaterializePath(path, { platform: process.platform }).ok && engineAddresses(path);
    if (!addressed) {
      unaddressed?.(path);
      return;
    }
    if (info.isFile()) {
      if (allowed(path)) files.push(path);
      return;
    }
    if (!info.isDirectory() || excludedFolder(path)) return;
    for (const name of (await readdir(join(rootPath, path))).sort()) await walk(`${path}/${name}`);
  };
  await walk(entry);
  return files;
}

// An agent's change refuses a file the rules leave out, unless History has it.
async function refuseLeftOut(
  engine: Pick<AuthoredPathChanges, "policy" | "hasPath">,
  files: readonly string[],
): Promise<void> {
  for (const file of files)
    if (!policyAdmitsNewPath(engine.policy, file) && !(await engine.hasPath(file)))
      throw new Error(
        `History cannot record ${file}. Choose a path with no reserved, secret, or excluded files.`,
      );
}

// Private staged sources can be copied. Visible sources require a hard link,
// so edits through either name survive removal of the moved name.
async function checkPlacement(rootPath: string, to: string): Promise<void> {
  const path = relative(rootPath, to).split(sep).join("/");
  await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: to,
    spelled: path,
    label: "Path",
    access: "entry",
  });
}
async function placeFile(
  rootPath: string,
  from: string,
  to: string,
  visibleSource: boolean,
): Promise<void> {
  await checkPlacement(rootPath, to);
  await mkdir(dirname(to), { recursive: true });
  const source = await lstat(from, { bigint: true }),
    target = await lstat(to, { bigint: true }).catch(() => null);
  const alreadyPlaced =
    target?.isFile() &&
    source.ino !== 0n &&
    source.dev === target.dev &&
    source.ino === target.ino &&
    source.size === target.size;
  if (!alreadyPlaced)
    await link(from, to).catch(async (error: unknown) => {
      // Node has no conditional unlink of a visible name. Copying and removing
      // that name could discard a concurrent edit or replacement.
      if (visibleSource || errnoOf(error) === "EEXIST") throw error;
      await copyFile(from, to, constants.COPYFILE_EXCL);
      const copy = await open(to, "r+");
      try {
        await copy.sync();
      } finally {
        await copy.close();
      }
    });
  await unlink(from).catch((error) => {
    if (visibleSource) throw error;
  });
}

// Places `from`, an entry staged in the workspace trash, at `to` without
// replacing anything there, even an empty folder: a folder is created fresh,
// and each entry moves into it the same way. Answers the files, relative to
// `from`, that stayed in the trash; a folder dohc could not read stays whole
// under its own name. Never throws.
export async function placeBack(
  rootPath: string,
  from: string,
  to: string,
  sub = "",
  visibleSource = false,
): Promise<string[]> {
  let entries: string[];
  try {
    const entry = await lstat(from);
    if (entry.isSymbolicLink()) return [sub];
    if (!entry.isDirectory()) {
      await placeFile(rootPath, from, to, visibleSource);
      return [];
    }
    entries = await readdir(from);
    await checkPlacement(rootPath, to);
    await mkdir(dirname(to), { recursive: true });
    await mkdir(to);
  } catch {
    return [sub];
  }
  const left: string[] = [];
  for (const name of entries)
    left.push(
      ...(await placeBack(
        rootPath,
        join(from, name),
        join(to, name),
        sub ? `${sub}/${name}` : name,
        visibleSource,
      )),
    );
  // Whichever folder is empty now goes: the staged one, or the fresh one when nothing reached it.
  await rmdir(left.length ? to : from).catch(() => undefined);
  return left;
}

// Whether `file`, relative to a staged entry, is among what placeBack left.
const stayed = (left: readonly string[], file: string) =>
  left.some((sub) => sub === "" || file === sub || file.startsWith(`${sub}/`));

// From the workspace trash to the system trash. The entry never returns to
// its place first, where another program may have written since. When the
// system refuses, it stays in the workspace trash.
async function toSystemTrash(
  options: Pick<PathChangeOptions, "trashItem">,
  staged: string,
): Promise<boolean> {
  try {
    await options.trashItem(staged);
    return true;
  } catch {
    return false;
  }
}

export function assertMoveDocumentKind(from: string, to: string, word: "move" | "rename"): void {
  const fromKind = liveDocumentKindForPath(from),
    toKind = liveDocumentKindForPath(to);
  if (fromKind !== null && fromKind !== toKind)
    throw new Error(
      `A ${word} cannot change a live document's kind from ${fromKind} to ${toKind ?? "a plain file"}. Create a new file and copy the content instead.`,
    );
}

type MoveOptions = Omit<PathChangeOptions, "capture"> & {
  capture:
    | (Pick<WorkspaceEngineCapture, "changePathsAs"> &
        Partial<Pick<WorkspaceEngineCapture, "beginFileRename" | "checkMove" | "notVersioned">>)
    | null;
  prepared?: Awaited<ReturnType<typeof prepareWorkspaceMove>>;
  markChanged?: () => void;
  onRecorded?: (path: string, operationId: string) => () => void;
  byHand?: boolean;
  admit?: () => Promise<void>;
  // The last look before a move by hand changes the disk. Throwing leaves everything as it was.
  beforeRename?: () => Promise<void>;
};

export function prepareMoveWorkspacePathAs<Workspace extends PathChangeWorkspace, State>(
  operation: WorkspaceAuthorityOperation<Workspace, State>,
  input: { fromPath: string; toPath: string; overwrite?: boolean; confirmNotVersioned?: boolean },
  author: MomentWriteAuthor,
  options: PathChangeOptions,
): Promise<() => Promise<CliResultByVerb["fileMove"]>> {
  // The source's spelling on disk, read before the lock only if the guard needs it.
  const rootPath = operation.workspace.rootPath,
    preCheck = movePreCheck(options.capture);
  return Promise.resolve(
    options.beforeMove?.(async () => {
      const { physical } = await admitPath(rootPath, input.fromPath);
      await preCheck.check(
        physical,
        await lstat(join(rootPath, physical)).then(
          (entry) => entry.isDirectory(),
          () => false,
        ),
      );
      return physical;
    }),
  ).then(async () => {
    // A refusal is answered as every failed move is, not thrown.
    const refusal = preCheck.refusal();
    if (refusal)
      return async (): Promise<MoveFailure> => ({
        ok: false,
        path: input.fromPath,
        reason: refusal.message,
      });
    if (!input.confirmNotVersioned) {
      try {
        const paths = await notVersionedAt(
          rootPath,
          options.capture,
          async () => {
            const entries = [(await admitPath(rootPath, input.fromPath)).physical];
            if (input.overwrite) {
              const to = (await admitPath(rootPath, input.toPath)).physical;
              if (await entryExists(join(rootPath, to))) entries.push(to);
            }
            return entries;
          },
          true,
        );
        if (paths.length)
          return async (): Promise<MoveFailure> => ({
            ok: false,
            path: input.fromPath,
            reason: notVersionedReason(paths),
          });
      } catch (error) {
        return async (): Promise<MoveFailure> => ({
          ok: false,
          path: input.fromPath,
          reason: reason(error, `dohc could not move ${input.fromPath}.`),
        });
      }
    }
    // An agent's move goes, and its answer carries the warning a person is asked.
    // A path the move refuses gets no warning; the move's answer names it.
    let accessWarning: string | null = null;
    try {
      accessWarning = await moveAccessWarning(
        rootPath,
        checkedPath(input.fromPath),
        checkedPath(input.toPath),
      );
    } catch {}
    const move = await prepareMoveWorkspacePath(operation, input, author, options);
    if (!accessWarning) return move;
    return async () => {
      const result = await move();
      return result.ok ? { ...result, accessWarning } : result;
    };
  });
}

// The guard's check of a folder or page before the lock. Only a refusal skips
// the guard's catch-up, and it is the move's answer, so a refusal that clears
// before the lock can't let the move go without one. Any other error leaves the
// guard to catch up and the check inside the lock to decide.
function movePreCheck(capture: Partial<Pick<WorkspaceEngineCapture, "checkMove">> | null) {
  let refused: LiveDocumentMutationError | undefined;
  return {
    async check(path: string, folder: boolean): Promise<void> {
      try {
        await capture?.checkMove?.(path, folder);
      } catch (error) {
        if (!(error instanceof LiveDocumentMutationError)) return;
        refused = error;
        throw error;
      }
    },
    refusal: () => refused,
  };
}

// A move or delete of a page or folder that can have live editing, while
// History is off. The message is the title, a line break, then the body.
export class HistoryOffError extends Error {
  override name = "HistoryOffError";
}
function historyOff(
  path: string,
  action: "move" | "rename" | "delete",
  folder: boolean,
): HistoryOffError {
  return new HistoryOffError(
    `${historyOffTitle(path, action)}\n${folder ? HISTORY_OFF_FOLDER_BODY : HISTORY_OFF_PAGE_BODY}`,
  );
}

export async function moveWorkspacePathByHand(
  operation: PathChangeOperation,
  input: {
    fromPath: string;
    toPath: string;
    confirmNotVersioned?: boolean;
    // The person agreed that the move may change who can see the item.
    confirmAccessChange?: boolean;
  },
  person: Extract<MomentWriteAuthor, { kind: "human" }>,
  options: Omit<MoveOptions, "capture" | "markChanged" | "byHand"> & {
    capture:
      | (Pick<WorkspaceEngineCapture, "changePathsAs" | "beginFileRename"> &
          Partial<Pick<WorkspaceEngineCapture, "checkMove" | "notVersioned">>)
      | null;
  },
): Promise<{ path: string; operationId?: string; undo: OperationRecovery["undo"] }> {
  // The app's own source check, which accepts names admitPath refuses.
  const rootPath = operation.workspace.rootPath,
    preCheck = movePreCheck(options.capture);
  await options.beforeMove?.(async () => {
    const { physicalFromPath } = await prepareWorkspaceMove(rootPath, input.fromPath, input.toPath);
    const folder = (await stat(join(rootPath, physicalFromPath))).isDirectory();
    if (folder && !options.capture) throw historyOff(physicalFromPath, "move", true);
    await preCheck.check(physicalFromPath, folder);
    return physicalFromPath;
  });
  const refusal = preCheck.refusal();
  if (refusal) throw refusal;
  if (!input.confirmNotVersioned) {
    const paths = await notVersionedAt(rootPath, options.capture, async () => [
      (await prepareWorkspaceMove(rootPath, input.fromPath, input.toPath)).physicalFromPath,
    ]);
    if (paths.length) throw new NotVersionedError(paths);
  }
  return withExclusiveWorkspaceOperation(operation.workspace.rootPath, async (markChanged) => {
    assertWritable(operation);
    await options.admit?.();
    const prepared = await prepareWorkspaceMove(
      operation.workspace.rootPath,
      input.fromPath,
      input.toPath,
    );
    const destinationError = workspaceDestinationError(prepared.physicalToPath, process.platform);
    if (destinationError) throw new Error(destinationError);
    // Under the lock, so a rule written before the move runs is counted.
    if (!input.confirmAccessChange) {
      const warning = await moveAccessWarning(
        rootPath,
        prepared.physicalFromPath,
        prepared.physicalToPath,
      );
      if (warning) throw new AccessChangeError(warning);
    }
    const folder = (
      await stat(join(operation.workspace.rootPath, prepared.physicalFromPath))
    ).isDirectory();
    if (folder && !options.capture) throw historyOff(prepared.physicalFromPath, "move", true);
    // Where the disk ignores case, capture keeps History's name for a folder that
    // changes only its case, so the move below records each file.
    const onlyCase =
      pathCollisionKey(prepared.physicalFromPath) === pathCollisionKey(prepared.physicalToPath);
    if (folder && options.capture && !onlyCase) {
      assertMoveDocumentKind(prepared.physicalFromPath, prepared.physicalToPath, "rename");
      const finishRename = await options.capture.beginFileRename(
        prepared.physicalFromPath,
        prepared.physicalToPath,
        true,
      );
      try {
        const followShare = await options.recordShareMove?.(
          operation.workspace,
          prepared.physicalFromPath,
          prepared.physicalToPath,
        );
        await options.beforeRename?.();
        await movePath(
          operation.workspace.rootPath,
          prepared.physicalFromPath,
          prepared.physicalToPath,
        );
        markChanged();
        options.markDeleted(prepared.physicalFromPath);
        await finishRename(true);
        void followShare?.();
        return {
          path: prepared.visibleResultPath,
          ...(await finishFolderMoveRecovery(
            operation.workspace,
            `${OPERATION_ID_PREFIX}${randomUUID()}`,
            prepared.physicalFromPath,
            prepared.physicalToPath,
          )),
        };
      } catch (error) {
        await finishRename(false);
        throw error;
      }
    }
    const result = await (
      await prepareMoveWorkspacePath(operation, input, person, {
        ...options,
        byHand: true,
        markChanged,
        prepared,
      })
    )();
    if (!result.ok) throw new Error(result.reason);
    return { path: result.toPath, operationId: result.operationId, undo: result.undo };
  });
}

async function prepareMoveWorkspacePath(
  operation: PathChangeOperation,
  input: { fromPath: string; toPath: string; overwrite?: boolean },
  author: MomentWriteAuthor,
  options: MoveOptions,
): Promise<() => Promise<CliResultByVerb["fileMove"]>> {
  const workspace = operation.workspace,
    rootPath = workspace.rootPath;
  const failed = `dohc could not move ${input.fromPath}.`;
  const operationId = `${OPERATION_ID_PREFIX}${randomUUID()}`;
  try {
    assertWritable(operation);
    const change = async (markChanged: () => void) => {
      let gone: string[] = [];
      let followShare: (() => Promise<void>) | undefined;
      if (!options.byHand)
        await assertMoveParentCase(await realpath(rootPath), {
          fromPath: checkedPath(input.fromPath),
          toPath: checkedPath(input.toPath),
        });
      // The capture settles, closes and checks these endpoints before the hold.
      const prepared = options.prepared;
      if (prepared && options.capture)
        assertMoveDocumentKind(prepared.physicalFromPath, prepared.physicalToPath, "rename");
      const endpoints = prepared
        ? [prepared.physicalFromPath, prepared.physicalToPath]
        : [
            (await admitPath(rootPath, input.fromPath)).physical,
            (await admitPath(rootPath, input.toPath)).physical,
          ];
      const destinationError = workspaceDestinationError(endpoints[1]!, process.platform);
      if (destinationError) throw new Error(destinationError);
      const work = async (
        engine: AuthoredPathChanges | null,
      ): Promise<
        Changed<
          {
            fromPath: string;
            toPath: string;
            withoutHistory: string[];
            replacedWithoutHistory: string[];
            recovery: DeleteRecoveryPlan | undefined;
            from: string;
            to: string;
            overwritten: boolean;
          },
          MoveFailure
        >
      > => {
        // Admission runs here, with capture held, right before the disk changes.
        assertWritable(operation);
        await options.admit?.();
        const checked = options.byHand
          ? await prepareWorkspaceMove(rootPath, input.fromPath, input.toPath)
          : undefined;
        const allowed = engine ? historyAdmission(engine.policy) : () => false;
        const to = await admitPath(rootPath, input.toPath);
        const spelledFrom = checked
          ? {
              path: checkedPath(input.fromPath),
              relative: checked.physicalFromPath,
              physical: checked.physicalFromPath,
            }
          : await admitPath(rootPath, input.fromPath);
        if (checked) to.relative = checked.physicalToPath;
        if (!options.byHand)
          await assertMoveParentCase(await realpath(rootPath), {
            fromPath: spelledFrom.path,
            toPath: to.path,
          });
        if (
          spelledFrom.physical !== endpoints[0] ||
          (options.byHand ? to.relative : to.physical) !== endpoints[1]
        ) {
          throw new Error(
            `${input.fromPath} or ${input.toPath} now leads somewhere else. Check both paths, then try again.`,
          );
        }
        // Two spellings of one entry on disk are a rename of its case.
        const renamedTarget = join(dirname(spelledFrom.physical), basename(to.relative))
          .split(sep)
          .join("/");
        const caseOnly =
          spelledFrom.physical === to.physical && renamedTarget !== spelledFrom.physical;
        if (caseOnly) to.relative = renamedTarget;
        const pairs = [
          [spelledFrom.path, to.path],
          [spelledFrom.relative, to.relative],
          ...(caseOnly ? [] : [[spelledFrom.physical, to.physical]]),
        ];
        for (const [a = "", b = ""] of pairs) {
          if (a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`)) {
            throw new Error(
              `Cannot move ${input.fromPath} to ${input.toPath}: one holds the other. Choose a destination outside both.`,
            );
          }
        }
        // A person's file moved to where the rules leave it out leaves History:
        // capture records its delete. An agent's is refused.
        const staysInHistory = async (sub: string) => {
          const path = under(to.relative, sub);
          return (
            engine === null ||
            (allowed(path) &&
              (policyAdmitsNewPath(engine.policy, path, under(spelledFrom.physical, sub)) ||
                (await engine.hasPath(path))))
          );
        };
        const from = options.byHand
          ? {
              ...spelledFrom,
              relative: spelledFrom.physical,
              files: (engine
                ? await historyFilesUnder(rootPath, spelledFrom.physical, allowed, (folder) =>
                    historyExcludesSubtree(engine.policy, folder),
                  )
                : []
              ).map((file) => file.slice(spelledFrom.physical.length).replace(/^\//u, "")),
            }
          : await admitTree(rootPath, spelledFrom, allowed, [to.path, to.relative]);
        const leaves: string[] = [];
        for (const sub of from.files) if (!(await staysInHistory(sub))) leaves.push(sub);
        if (leaves[0] !== undefined && !options.byHand)
          throw new Error(
            `History cannot record ${under(input.toPath, leaves[0])}. Choose a path with no reserved, secret, or excluded files.`,
          );
        for (const sub of from.files)
          assertMoveDocumentKind(
            under(from.relative, sub),
            under(to.relative, sub),
            options.byHand ? "rename" : "move",
          );
        const source = join(rootPath, from.relative);
        const target = join(rootPath, to.relative);
        let dest: AdmittedTree | undefined;
        if ((await exists(target)) && !caseOnly) {
          if (!input.overwrite)
            throw new Error(
              `${input.toPath} already exists. Choose another destination, or move with overwrite.`,
            );
          dest = await admitTree(rootPath, to, allowed);
        }
        // A replaced destination is named by its entry on disk.
        const destBase = dest?.relative ?? to.relative;
        const fromFiles = from.files.map((sub) => under(from.relative, sub));
        const replacedFiles = (dest?.files ?? []).map((sub) => under(destBase, sub));
        const destFiles = (await engine?.orderFilePaths?.(replacedFiles, true)) ?? replacedFiles;
        if (engine && !options.byHand) await refuseLeftOut(engine, [...fromFiles, ...destFiles]);
        // Oversized files and text with invalid UTF-8 move without a History row.
        const recorded = new Set((await engine?.recordDisk(from.relative, fromFiles)) ?? []);
        for (const sub of leaves) recorded.delete(under(from.relative, sub));
        const destRecorded = new Set(
          caseOnly ? [] : ((await engine?.recordDisk(destBase, destFiles)) ?? []),
        );
        const rebase = (path: string) => to.relative + path.slice(from.relative.length);
        const shownTo = (path: string) => to.path + path.slice(to.relative.length);
        const withoutHistory = fromFiles
          .filter((file) => !recorded.has(file))
          .map((file) => shownTo(rebase(file)));
        // History can still have a file from before it grew too large. That
        // older version moves along, or the move would delete it elsewhere.
        const followed = new Set(recorded);
        for (const [index, file] of fromFiles.entries()) {
          if (recorded.has(file) || leaves.includes(from.files[index]!)) continue;
          if (await engine?.hasPath(file)) followed.add(file);
        }
        const replacedWithoutHistory = destFiles
          .filter((file) => !destRecorded.has(file))
          .map((file) => to.path + file.slice(destBase.length));

        const recovery = (await lstat(source)).isDirectory()
          ? undefined
          : await stageDeleteRecovery(operationId, source, from.relative, [...recorded]);
        let stopped: StoppedMove | undefined;
        if (dest) {
          const entry = await lstat(source, { bigint: true });
          stopped = {
            operationId,
            from: from.relative,
            to: to.relative,
            place: destBase,
            staged: `${Date.now()}-${randomUUID()}-`,
            ...(entry.ino ? { moved: `${entry.dev}:${entry.ino}` } : {}),
          };
        }
        const change: MoveProgress = {
          staged: undefined,
          sourceStaged: undefined,
          destDeleted: [],
          moved: false,
          renamed: [],
        };
        try {
          followShare = await options.recordShareMove?.(workspace, from.relative, to.relative);
          if (dest && stopped) {
            // The replaced destination waits in the workspace trash, so the
            // move can still put it back, or the next open after a stop can.
            const staging = `move ${basename(destBase)} to the workspace trash`;
            await saveRecoveryRecord(workspace, stopped, "replace", staging);
            change.staged = await moveIntoWorkspaceTrash(
              workspace,
              join(rootPath, destBase),
              stopped.staged,
            );
            markChanged();
            for (const path of destFiles) {
              const sub = path.slice(destBase.length).replace(/^\//u, "");
              // History can still have a file from before it grew too large.
              if (!destRecorded.has(path) && !(await engine?.hasPath(path))) continue;
              change.destDeleted.push({ path, sub, momentId: await engine!.delete(path) });
            }
          }
          if (options.byHand) {
            await options.beforeRename?.();
            await movePath(rootPath, from.relative, to.relative);
          } else if (engine && from.files.length === 1 && from.files[0] === "" && !caseOnly) {
            await mkdir(dirname(target), { recursive: true });
            // One rename that refuses to replace, where this filesystem has
            // one. Elsewhere the file leaves its visible name in one rename,
            // so the placement below only ever links and removes a private
            // copy, and copies only where links are refused.
            let moved: boolean;
            const before = await lstat(source, { bigint: true });
            try {
              moved = await engine!.moveFile(from.relative, to.relative);
            } catch (error) {
              // A lost reply can follow a completed rename. Only the same
              // disk entry at the target establishes that it moved.
              const after = await lstat(target, { bigint: true }).catch(() => undefined);
              change.moved =
                after !== undefined &&
                before.ino !== 0n &&
                before.dev === after.dev &&
                before.ino === after.ino;
              if (!change.moved) {
                const original = await lstat(source, { bigint: true }).catch(() => undefined);
                change.uncertain =
                  original === undefined ||
                  before.ino === 0n ||
                  before.dev !== original.dev ||
                  before.ino !== original.ino;
              }
              if (change.moved) markChanged();
              throw error;
            }
            if (!moved) {
              change.sourceStaged = await moveIntoWorkspaceTrash(workspace, source);
              markChanged();
              if ((await placeBack(rootPath, change.sourceStaged, target)).length) {
                throw new Error(`Something new is at ${input.toPath}. Choose another destination.`);
              }
              change.sourceStaged = undefined;
            }
          } else {
            // A folder moves in one rename, so no half-moved folder is ever
            // visible. Its target was checked empty above; only an empty
            // folder made since then could be replaced, and it holds no bytes.
            await mkdir(dirname(target), { recursive: true });
            await rename(source, target);
          }
          change.moved = true;
          markChanged();
          if (caseOnly && !options.byHand) {
            const spelling = await realpath(rootPath)
              .then((root) => storedEntryPath(root, target))
              .catch(() => null);
            checkCaseRename(spelling, target, input);
          }
          for (const file of followed) {
            await engine!.rename(file, rebase(file));
            change.renamed.push(file);
          }
          // A record that outlived a finished move would put it back at the next open.
          if (stopped) await removeRecoveryRecord(workspace, operationId, "replace");
        } catch (error) {
          const undone = await undoMove(
            workspace,
            engine,
            change,
            from.relative,
            fromFiles,
            followed,
            rebase,
            source,
            target,
            join(rootPath, destBase),
            caseOnly,
            input,
          );
          if (stopped)
            await removeRecoveryRecord(workspace, operationId, "replace").catch(() => undefined);
          gone = [...undone.destDeleted, ...undone.sourceDeleted];
          for (const path of gone) options.markDeleted(path);
          const rowless = undone.rowlessSource.map(({ path, atTarget }) =>
            atTarget ? shownTo(rebase(path)) : from.path + path.slice(from.relative.length),
          );
          const replaced =
            change.staged === undefined || !undone.destLeft.length
              ? undefined
              : {
                  path: to.path,
                  trashed: false,
                  trashPath: workspaceTrashPath(change.staged),
                  withoutHistory: destFiles
                    .filter(
                      (file) =>
                        !destRecorded.has(file) &&
                        stayed(undone.destLeft, file.slice(destBase.length).replace(/^\//u, "")),
                    )
                    .map((file) => to.path + file.slice(destBase.length)),
                };
          const deleted = [
            ...undone.destDeleted.map((path) => to.path + path.slice(destBase.length)),
            ...undone.sourceDeleted.map((path) => from.path + path.slice(from.relative.length)),
          ];
          return {
            failed: {
              ok: false as const,
              path: input.fromPath,
              reason: `${reason(error, failed)}${undone.notes}`,
              ...(deleted.length ? { deleted } : {}),
              ...(rowless.length ? { withoutHistory: rowless } : {}),
              ...(replaced ? { replaced } : {}),
            },
          };
        }
        // The watcher ignores removals while the move holds these paths. A
        // replaced destination still exists on disk but its old document is gone.
        gone = [from.relative, ...(dest ? [destBase] : [])];
        for (const path of gone) options.markDeleted(path);
        return {
          done: {
            fromPath: from.path,
            toPath: to.path,
            withoutHistory,
            replacedWithoutHistory,
            recovery,
            from: from.relative,
            to: to.relative,
            overwritten: dest !== undefined,
          },
          ...(change.staged !== undefined ? { trash: change.staged } : {}),
        };
      };
      // A folder's pages are refused while any is live on this computer.
      const folder = await lstat(join(rootPath, endpoints[0]!)).then(
        (entry) => entry.isDirectory(),
        () => false,
      );
      const fallback = async () => {
        // Without capture, nothing can check a page for live editing.
        if (!options.capture && !folder && liveDocumentKindForPath(endpoints[0]!) !== null) {
          throw historyOff(
            endpoints[0]!,
            dirname(endpoints[0]!) === dirname(endpoints[1]!) ? "rename" : "move",
            false,
          );
        }
        // History can't record a move to a path it can't address, but it still checks the source.
        const finish =
          options.byHand || engineAddresses(endpoints[0]!)
            ? await options.capture?.beginFileRename?.(endpoints[0]!, endpoints[1]!, folder)
            : undefined;
        let ok = false;
        try {
          const changed = await work(null);
          ok = "done" in changed;
          return changed;
        } finally {
          await finish?.(ok);
        }
      };
      const changed = await (options.capture && endpoints.every(engineAddresses)
        ? options.capture.changePathsAs(
            endpoints,
            { operation: "move", author, operationId, ...(folder ? { folder } : {}) },
            work,
            () => gone,
          )
        : fallback());
      if ("failed" in changed) return changed;
      void followShare?.();
      const { recovery, from, to, overwritten, ...done } = changed.done;
      if (!recovery)
        return {
          ...changed,
          done: { ...done, ...(await finishFolderMoveRecovery(workspace, operationId, from, to)) },
        };
      const release =
        recovery.record && !recovery.noUndo
          ? options.onRecorded?.(done.toPath, operationId)
          : undefined;
      try {
        const saved = await finishMoveRecovery(
          workspace,
          recovery,
          from,
          to,
          overwritten,
          options.linkRewrites ? { requestId: `move-links:${operationId}`, author } : undefined,
        );
        if (saved.record && options.linkRewrites)
          scheduleLinkRewrite(workspace, saved.record, options.linkRewrites);
        return { ...changed, done: { ...done, ...saved.recovery } };
      } finally {
        release?.();
      }
    };
    const changed = await (options.markChanged
      ? change(options.markChanged)
      : withExclusiveWorkspaceOperation(rootPath, change));
    if ("failed" in changed) return async () => changed.failed;
    // The replaced destination leaves the workspace trash for the system
    // trash, as a deleted file does, or stays when the system refuses.
    return async () => {
      const { withoutHistory, replacedWithoutHistory, ...done } = changed.done;
      const staged = changed.trash;
      const trashed = staged !== undefined && (await toSystemTrash(options, staged));
      return {
        ok: true,
        ...done,
        ...(withoutHistory.length ? { withoutHistory } : {}),
        ...(staged === undefined
          ? {}
          : {
              replaced: {
                path: done.toPath,
                trashed,
                withoutHistory: replacedWithoutHistory,
                ...(trashed ? {} : { trashPath: workspaceTrashPath(staged) }),
              },
            }),
      };
    };
  } catch (caught) {
    let error = caught;
    // Explorer reads these refusals by their names, to split the words and offer what each allows.
    if (options.byHand && (isLivePageOwnedRefusal(error) || error instanceof HistoryOffError))
      throw error;
    if (error instanceof StoredEntryIdentityUnavailable)
      error = moveIdentityUnavailable(input.fromPath, input.toPath);
    return async () => ({ ok: false, path: input.fromPath, reason: reason(error, failed) });
  }
}

interface MoveProgress {
  staged: string | undefined;
  sourceStaged: string | undefined;
  destDeleted: Array<{ path: string; sub: string; momentId: string }>;
  moved: boolean;
  uncertain?: boolean;
  renamed: string[];
}

// Puts a failed move back without replacing anything that appeared since.
// Visible entries are staged in the trash first, so only private copies are
// ever placed and removed. The source goes back first, so undoing a binary
// file's rename finds the file where History puts it. What cannot go back
// returns to where the move put it, and what cannot go there either stays in
// the trash with its delete recorded. History follows each file it holds to
// where it is; a file it holds no row for only moves. Never throws: the
// notes say what stayed.
async function undoMove(
  workspace: PathChangeWorkspace,
  engine: AuthoredPathChanges | null,
  change: MoveProgress,
  fromBase: string,
  fromFiles: readonly string[],
  recorded: ReadonlySet<string>,
  rebase: (path: string) => string,
  source: string,
  target: string,
  destPlace: string,
  caseOnly: boolean,
  input: { fromPath: string; toPath: string },
): Promise<{
  notes: string;
  destLeft: string[];
  destDeleted: string[];
  sourceDeleted: string[];
  rowlessSource: { path: string; atTarget: boolean }[];
}> {
  const rootPath = workspace.rootPath;
  const notes: string[] = change.uncertain
    ? [`dohc could not confirm where ${input.fromPath} is. Check both paths before trying again.`]
    : [];
  const sourceDeleted: string[] = [];
  const recordOrNote = (work: Promise<unknown>, note: string) =>
    work.then(
      () => true,
      () => {
        notes.push(note);
        return false;
      },
    );
  const subOf = (file: string) => file.slice(fromBase.length).replace(/^\//u, "");
  // Where each source file is now, and the trash entry that holds the rest.
  let where = (_file: string): "source" | "target" | "trash" => "source";
  let trashed: string | undefined;
  // Why the moved entry did not reach the workspace trash, from where it goes back.
  let notStaged: unknown;
  if (change.moved) {
    if (caseOnly) {
      const back = await rename(target, source).then(
        () => true,
        () => false,
      );
      where = () => (back ? "source" : "target");
    } else {
      trashed = await moveIntoWorkspaceTrash(workspace, target).catch((error: unknown) => {
        notStaged = error;
        return undefined;
      });
      const notBack = trashed === undefined ? [""] : await placeBack(rootPath, trashed, source);
      const inTrash =
        trashed === undefined || !notBack.length ? [] : await placeBack(rootPath, trashed, target);
      where = (file) =>
        !stayed(notBack, subOf(file))
          ? "source"
          : trashed !== undefined && stayed(inTrash, subOf(file))
            ? "trash"
            : "target";
    }
  } else if (change.sourceStaged !== undefined) {
    trashed = change.sourceStaged;
    const notBack = await placeBack(rootPath, trashed, source);
    where = () => (notBack.length ? "trash" : "source");
  }
  const restored = [...recorded].filter((file) => where(file) !== "trash");
  const retired = [...recorded].reverse().filter((file) => where(file) === "trash");
  for (const file of [...restored, ...retired]) {
    const renamed = change.renamed.includes(file);
    const now = where(file);
    if (now === "source" && renamed)
      await recordOrNote(
        engine!.rename(rebase(file), file),
        `History still shows ${file} at ${rebase(file)}.`,
      );
    if (now === "target" && !renamed)
      await recordOrNote(
        engine!.rename(file, rebase(file)),
        `History still shows ${rebase(file)} at ${file}.`,
      );
    if (
      now === "trash" &&
      (await recordOrNote(
        engine!.delete(renamed ? rebase(file) : file),
        `History still shows ${file}; its file is in ${workspaceTrashPath(trashed!)}.`,
      ))
    ) {
      sourceDeleted.push(file);
    }
  }
  if (notStaged !== undefined) {
    const because =
      notStaged instanceof ICloudCheckRefusal
        ? notStaged.because
        : "dohc could not move it to the workspace trash to put it back";
    notes.push(
      `It stays at ${input.toPath}, because ${because}. ${moveBack(moveWord(input.fromPath, input.toPath))}`,
    );
  } else if (fromFiles.some((file) => where(file) === "target")) {
    notes.push(
      `Part of it stays at ${input.toPath}, because something new is at ${input.fromPath}.`,
    );
  }
  if (trashed !== undefined && fromFiles.some((file) => where(file) === "trash")) {
    notes.push(
      `Part of it stays in the workspace trash as ${workspaceTrashPath(trashed)}, because something new is at both paths.`,
    );
  }
  const destDeleted: string[] = [];
  let destLeft: string[] = [];
  if (change.staged !== undefined) {
    const left = await placeBack(rootPath, change.staged, destPlace);
    destLeft = left;
    if (left.length)
      notes.push(
        `Part of the replaced ${input.toPath} stays in the workspace trash as ${workspaceTrashPath(change.staged)}.`,
      );
    for (const { path, sub, momentId } of [...change.destDeleted].reverse()) {
      if (stayed(left, sub)) {
        // Still in the trash, with its delete recorded: `deleted` names it.
        destDeleted.push(path);
        continue;
      }
      // Back on disk. A delete row History would not take back is not a
      // deleted file: capture records the file again, without an author.
      await recordOrNote(
        engine!.undoDelete(path, momentId),
        `History still shows ${path} as deleted. The file is back at ${path}. History records it again as a local file edit.`,
      );
    }
  }
  const rowlessSource =
    change.moved || change.sourceStaged !== undefined
      ? fromFiles
          .filter((file) => !recorded.has(file))
          .map((path) => ({ path, atTarget: where(path) === "target" }))
      : [];
  return {
    notes: notes.length ? ` ${notes.join(" ")}` : " dohc put everything back.",
    destLeft,
    destDeleted,
    sourceDeleted,
    rowlessSource,
  };
}

// Finishes putting back each replacing move dohc stopped during, as a failed
// move puts itself back: the moved entry, while it is still where the move put
// it, then the replaced entry. Nothing that appeared since is replaced, and what
// cannot go back stays in the workspace trash. History records what changes as
// local file edits. A record stays for the next open while that open could
// still finish: the replaced entry waits and its place is free, or the moved
// entry still holds it.
export async function putBackStoppedMoves(
  workspace: PathChangeWorkspace,
  markChanged: () => void,
): Promise<void> {
  const root = workspace.rootPath;
  for (const record of await listStoppedMoves(root)) {
    try {
      const trash = await workspaceTrashForWrite(workspace, `put back the replaced ${record.to}`);
      const name = (await readdir(trash)).find((entry) => entry.startsWith(record.staged));
      const from = join(root, record.from),
        to = join(root, record.to),
        place = join(root, record.place);
      const identity = (path: string) =>
        lstat(path, { bigint: true }).then(
          (at) => `${at.dev}:${at.ino}`,
          () => undefined,
        );
      // A stop between its link and unlink leaves the moved file at both names.
      // Its folder may lead outside the workspace now, under the same path.
      const movedStays = async () =>
        record.moved !== undefined &&
        (await identity(to)) === record.moved &&
        [undefined, record.moved].includes(await identity(from)) &&
        (await checkPlacement(root, to).then(
          () => true,
          () => false,
        ));
      if (name !== undefined) {
        // The moved entry keeps a visible name throughout, so a stop here hides nothing.
        if (await movedStays()) {
          await placeBack(root, to, from, "", true);
          markChanged();
        }
        if (!(await exists(place))) {
          await placeBack(root, join(trash, name), place);
          markChanged();
        }
      }
      if (
        name === undefined ||
        !(await exists(join(trash, name))) ||
        ((await exists(place)) && !(await movedStays()))
      ) {
        await removeRecoveryRecord(workspace, record.operationId, "replace");
      }
    } catch {
      /* The next open tries again. */
    }
  }
}

export async function prepareDeleteWorkspacePathAs<Workspace extends PathChangeWorkspace, State>(
  operation: WorkspaceAuthorityOperation<Workspace, State>,
  path: string,
  author: MomentWriteAuthor,
  options: PathChangeOptions,
  confirmNotVersioned?: boolean,
): Promise<() => Promise<CliResultByVerb["fileDelete"] & Partial<OperationRecovery>>> {
  const workspace = operation.workspace,
    rootPath = workspace.rootPath;
  const failed = `dohc could not delete ${path}.`;
  const operationId = `${OPERATION_ID_PREFIX}${randomUUID()}`;
  const releaseRecovery = beginPendingRecovery(operationId);
  try {
    assertWritable(operation);
    if (!confirmNotVersioned) {
      const paths = await notVersionedAt(
        rootPath,
        options.capture,
        async () => [(await admitPath(rootPath, path)).physical],
        true,
      );
      if (paths.length) {
        releaseRecovery();
        return async () => ({ ok: false, deleted: [], path, reason: notVersionedReason(paths) });
      }
    }
    const changed = await withExclusiveWorkspaceOperation(rootPath, async (markChanged) => {
      let gone: string[] = [];
      // The capture settles, closes and checks this endpoint before the hold.
      const endpoint = (await admitPath(rootPath, path)).physical;
      const changed = await options.capture.changePathsAs<
        Changed<
          { path: string; withoutHistory: string[]; recovery: DeleteRecoveryPlan },
          DeleteFailure
        >
      >(
        [endpoint],
        { operation: "delete", author, operationId },
        async (engine) => {
          // Admission runs here, with capture held, right before the disk changes.
          assertWritable(operation);
          const target = await admitTree(
            rootPath,
            await admitPath(rootPath, path),
            historyAdmission(engine.policy),
          );
          if (target.relative !== endpoint)
            throw new Error(`${path} now leads somewhere else. Check the path, then try again.`);
          const targets = target.files.map((sub) => under(target.relative, sub));
          await refuseLeftOut(engine, targets);
          const files = (await engine.orderFilePaths?.(targets, true)) ?? targets;
          const shown = (file: string) => target.path + file.slice(target.relative.length);
          // Oversized files and text with invalid UTF-8 go without a History row.
          const recorded = new Set(await engine.recordDisk(target.relative, files));
          const withoutHistory = files.filter((file) => !recorded.has(file)).map(shown);
          const original = join(rootPath, target.relative);
          // The workspace trash first, a move dohc can put back while History
          // records each file's delete.
          const staged = await moveIntoWorkspaceTrash(workspace, original);
          markChanged();
          const recovery = await stageDeleteRecovery(operationId, staged, target.relative, [
            ...recorded,
          ]);
          const deleted: string[] = [];
          let at = 0;
          try {
            for (; at < files.length; at += 1) {
              const file = files[at]!;
              // History can still have a file from before it grew too large.
              if (!recorded.has(file)) {
                if (await engine.hasPath(file)) await engine.delete(file);
                continue;
              }
              await engine.delete(file);
              deleted.push(file);
            }
          } catch (error) {
            // Every file before the one History refused is gone: its delete
            // is recorded, or History holds no row for it. The rest go back.
            const left = files.slice(0, at);
            gone = left;
            for (const file of left) options.markDeleted(file);
            const kept = await restoreUnrecorded(
              rootPath,
              staged,
              original,
              files.slice(at).map((file) => file.slice(target.relative.length).replace(/^\//u, "")),
              at === 0,
            );
            const failedPath = shown(files[at] ?? target.relative);
            const trash = workspaceTrashPath(staged);
            const notes = [reason(error, `History could not record the delete of ${failedPath}.`)];
            if (deleted.length) {
              notes.push(
                `${deleted.map(shown).join(", ")} left ${target.path} for the workspace trash as ${trash}. Restore in History brings each back.`,
              );
            }
            const noRow = left.filter((file) => !recorded.has(file)).map(shown);
            if (noRow.length)
              notes.push(
                `${noRow.join(", ")} left ${target.path} for the workspace trash as ${trash}, with no History row.`,
              );
            if (kept.length) {
              notes.push(
                `${kept.map((sub) => under(target.path, sub)).join(", ")} stay in the workspace trash as ${trash}, because dohc could not put them back without replacing what is at their place.`,
              );
            }
            return {
              failed: {
                ok: false as const,
                deleted: deleted.map(shown),
                path: failedPath,
                reason: notes.join(" "),
                ...(noRow.length ? { withoutHistory: noRow } : {}),
              },
            };
          }
          gone = [target.relative];
          options.markDeleted(target.relative);
          return { done: { path: target.path, withoutHistory, recovery }, trash: staged };
        },
        () => gone,
      );
      if ("failed" in changed) return changed;
      const recovery = await finishDeleteRecovery(workspace, changed.done.recovery, {
        trashed: false,
        staged: changed.trash,
      });
      return { ...changed, recovery };
    });
    if ("failed" in changed) {
      releaseRecovery();
      return async () => changed.failed;
    }
    return async () => {
      try {
        const trashed =
          changed.trash !== undefined && (await toSystemTrash(options, changed.trash));
        const { withoutHistory, recovery: plan, ...done } = changed.done;
        // Only this delete writes the record until releaseRecovery admits Undo.
        const recovery = trashed
          ? await finishDeleteRecovery(workspace, plan, { trashed: true })
          : changed.recovery;
        return {
          ok: true,
          ...done,
          trashed,
          ...recovery,
          ...(trashed || changed.trash === undefined
            ? {}
            : { trashPath: workspaceTrashPath(changed.trash) }),
          ...(withoutHistory.length ? { withoutHistory } : {}),
        };
      } finally {
        releaseRecovery();
      }
    };
  } catch (caught) {
    let error = caught;
    releaseRecovery();
    if (error instanceof StoredEntryIdentityUnavailable) error = deleteIdentityUnavailable(path);
    return async () => ({ ok: false, deleted: [], path, reason: reason(error, failed) });
  }
}

// Puts back each staged file History did not record as deleted, without
// replacing anything that appeared at its place since. `whole` puts back the
// whole staged entry. Answers the files that stay in the trash.
async function restoreUnrecorded(
  rootPath: string,
  staged: string,
  original: string,
  unrecorded: readonly string[],
  whole: boolean,
): Promise<string[]> {
  if (whole) {
    const left = await placeBack(rootPath, staged, original);
    return unrecorded.filter((sub) => stayed(left, sub));
  }
  const kept: string[] = [];
  for (const sub of unrecorded) {
    if ((await placeBack(rootPath, join(staged, sub), join(original, sub))).length) kept.push(sub);
  }
  return kept;
}

type KeepsProtectedBytes = NonNullable<AuthoredPathChanges["keepsProtectedBytes"]>;

async function stageKeptProtectedFiles(
  workspace: PathChangeWorkspace,
  endpoint: string,
  keeps: KeepsProtectedBytes,
): Promise<{ path: string; staged: string }[]> {
  const rootPath = workspace.rootPath;
  const kept: { path: string; staged: string }[] = [];
  const small = (size: number) => size <= MAX_PROTECTED_HISTORY_BYTES;
  const walk = async (path: string): Promise<void> => {
    const absolute = join(rootPath, path);
    const info = await lstat(absolute).catch(() => null);
    if (info?.isDirectory()) {
      if (classifyEngineFilePath(path).kind === "ignored") return;
      for (const name of (await readdir(absolute).catch(() => [] as string[])).sort())
        await walk(`${path}/${name}`);
      return;
    }
    const checked = validateUserMaterializePath(path, { platform: process.platform });
    if (
      !info?.isFile() ||
      !small(info.size) ||
      classifyEngineFilePath(path).kind !== "secret" ||
      !checked.ok ||
      checked.normalized !== path
    )
      return;
    const staged = await moveIntoWorkspaceTrash(workspace, absolute).catch(() => null);
    if (staged === null) return;
    const held = await lstat(staged)
      .then(
        async (copy) =>
          copy.isFile() && small(copy.size) && (await keeps(path, await readFile(staged))),
      )
      .catch(() => false);
    if (held) kept.push({ path, staged });
    else if ((await placeBack(rootPath, staged, absolute)).length) stranded.push({ path, staged });
  };
  const stranded: { path: string; staged: string }[] = [];
  await walk(endpoint);
  if (!stranded.length) return kept;
  for (const file of kept)
    if ((await placeBack(rootPath, file.staged, join(rootPath, file.path))).length)
      stranded.push(file);
  const where = stranded
    .map(({ path, staged }) => `${path} is in the workspace trash as ${workspaceTrashPath(staged)}`)
    .join(", ");
  throw new Error(`${where}, because a new file appeared at its place. Nothing was deleted.`);
}

/**
 * A person's delete. An open document settles first, then the entry goes
 * from its own place to the system trash, whose Restore puts it back there;
 * the workspace trash takes it when the system refuses. History then records
 * each file's delete under the person, and a delete History refuses leaves
 * the entry in the trash, whole. Without capture, the trash move alone is
 * the delete. Throws, saying where the entry is, when the delete did not
 * finish.
 */
export async function deleteWorkspacePathByHand(
  operation: PathChangeOperation,
  path: string,
  person: Extract<MomentWriteAuthor, { kind: "human" }>,
  options: Omit<PathChangeOptions, "capture"> & {
    capture: PathChangeOptions["capture"] | null;
    emptyFolderOnly?: boolean;
    expectedVersionId?: string;
    markChanged?: () => void;
    admit?: () => Promise<void>;
    confirmNotVersioned?: boolean;
  },
): Promise<{ trashed: boolean } & Partial<OperationRecovery>> {
  const workspace = operation.workspace,
    rootPath = workspace.rootPath;
  assertWritable(operation);
  const { capture, expectedVersionId } = options;
  if (expectedVersionId !== undefined && (options.emptyFolderOnly || !capture))
    throw new Error("Could not check the open version. Nothing was deleted.");
  if (!options.emptyFolderOnly && !options.confirmNotVersioned) {
    const paths = await notVersionedAt(rootPath, capture, async () => [
      await prepareWorkspaceDelete(rootPath, path),
    ]);
    if (paths.length) throw new NotVersionedError(paths);
  }
  const operationId = `${OPERATION_ID_PREFIX}${randomUUID()}`;
  const change = async (markChanged: () => void) => {
    if (options.emptyFolderOnly) {
      assertWritable(operation);
      if (await removeEmptyWorkspaceFolder(rootPath, path)) markChanged();
      return { trashed: false, refused: undefined };
    }
    const endpoint = await prepareWorkspaceDelete(rootPath, path);
    if (expectedVersionId !== undefined && !engineAddresses(endpoint))
      throw new Error("Could not check the open version. Nothing was deleted.");
    const trash = async (recorded: readonly string[], keeps?: KeepsProtectedBytes) => {
      assertWritable(operation);
      await options.admit?.();
      const kept = keeps ? await stageKeptProtectedFiles(workspace, endpoint, keeps) : [];
      const removed = kept.map((file) => file.path);
      const discard = async () =>
        await Promise.all(kept.map(async ({ staged }) => await rm(staged, { force: true }))).catch(
          () => undefined,
        );
      if (removed.includes(endpoint)) {
        await discard();
        markChanged();
        options.markDeleted(endpoint);
        return {
          trashed: false,
          skippedTrash: true,
          recovery: {
            operationId,
            undo: {
              available: false,
              reason: `Cannot undo the delete. ${protectedRemovedNote(removed)}`,
              paths: [],
            },
          },
        };
      }
      const plan = await stageDeleteRecovery(
        operationId,
        join(rootPath, endpoint),
        endpoint,
        recorded,
      );
      let staged: string | undefined;
      const trashed = await deletePath(workspace, endpoint, options.trashItem, (path) => {
        staged = path;
      }).catch(async (error: unknown) => {
        for (const file of kept) await placeBack(rootPath, file.staged, join(rootPath, file.path));
        throw error;
      });
      await discard();
      markChanged();
      options.markDeleted(endpoint);
      const collected =
        staged === undefined
          ? plan
          : await stageDeleteRecovery(operationId, staged, endpoint, recorded);
      return {
        ...trashed,
        recovery: await finishDeleteRecovery(workspace, collected, {
          trashed: trashed.trashed,
          staged,
          removed,
        }),
      };
    };
    // Without capture, nothing can check a page, or a folder's pages, for live editing.
    if (capture === null && engineAddresses(endpoint)) {
      const entry = join(rootPath, endpoint);
      const folder = (await lstat(entry)).isDirectory();
      const pages = folder
        ? (await readdir(entry, { recursive: true })).map(
            (sub) => `${endpoint}/${sub.split(sep).join("/")}`,
          )
        : [endpoint];
      if (pages.some((page) => liveDocumentKindForPath(page) !== null))
        throw historyOff(endpoint, "delete", folder);
    }
    // History holds nothing the engine cannot address, and nothing is open there.
    if (capture === null || !engineAddresses(endpoint)) {
      return { ...(await trash([])), refused: undefined };
    }
    let gone: string[] = [];
    return await capture.changePathsAs(
      [endpoint],
      {
        operation: "delete",
        author: person,
        operationId,
        ...(expectedVersionId !== undefined && { expectedVersionId }),
      },
      async (engine) => {
        // Checked again here, with capture held, right before the disk changes.
        assertWritable(operation);
        if ((await prepareWorkspaceDelete(rootPath, path)) !== endpoint) {
          throw new Error(`${path} now leads somewhere else. Check the path, then try again.`);
        }
        const files = await historyFilesUnder(
          rootPath,
          endpoint,
          historyAdmission(engine.policy),
          (folder) => historyExcludesSubtree(engine.policy, folder),
        );
        // Edits capture has not seen yet land as their own rows first.
        const recorded = await engine.recordDisk(endpoint, files);
        const trashed = await trash(recorded, engine.keepsProtectedBytes);
        gone = [endpoint];
        const held = new Set(recorded);
        for (const file of (await engine.orderFilePaths?.(files, true)) ?? files) {
          try {
            // History can still have a file from before it grew too large.
            if (held.has(file) || (await engine.hasPath(file))) await engine.delete(file);
          } catch (error) {
            return {
              ...trashed,
              refused: reason(error, `History could not record the delete of ${file}.`),
            };
          }
        }
        return { ...trashed, refused: undefined };
      },
      () => gone,
    );
  };
  const outcome = await (options.markChanged
    ? change(options.markChanged)
    : withExclusiveWorkspaceOperation(rootPath, change));
  if (outcome.refused !== undefined) {
    if ("skippedTrash" in outcome)
      throw new Error(`${protectedRemovedNote([path])} ${outcome.refused}`);
    const where = outcome.trashed ? "the system trash" : `the workspace trash, ${WORKSPACE_TRASH}`;
    throw new Error(`${path} is in ${where}. ${outcome.refused}`);
  }
  return { trashed: outcome.trashed, ...("recovery" in outcome ? outcome.recovery : {}) };
}
