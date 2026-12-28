import { ENGINE_STORE_BACKUP_DIR, engineStoreRefusalRecovery } from "../ipc/bridgeConstants";
import type { EngineStoreRefusal } from "@dohc/workspace-engine-client";
import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats, type Stats } from "node:fs";
import { sameFsEntry } from "@dohc/workspace-core";
import { z } from "zod";
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename as renameFile,
  rmdir,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { type RebuildEngineStoreResult } from "../ipc/bridgeContract";
import { withErrorWords } from "../ipc/errorWords";
import { errnoCode } from "@dohc/workspace-core/realPath";
import { atomicWriteFile, syncAndClose } from "../atomicReplaceFile";
import { mayHoldPrivateDrafts } from "./privateDraftLifecycle";

const MOVE_IN_PROGRESS = "MOVE_IN_PROGRESS";
const MOVE_COMPLETE = "MOVE_COMPLETE";
const VERIFY_DUPLICATE = "VERIFY_DUPLICATE-";
// Move transient SHM first, durable WAL and journal next, and the database last.
const ENGINE_STORE_FILES = [
  "engine.db-shm",
  "engine.db-wal",
  "engine.db-journal",
  "engine.db",
] as const;

type MoveOutcome = RebuildEngineStoreResult["outcome"];
type EngineStoreFileName = (typeof ENGINE_STORE_FILES)[number];
const engineStoreMoveManifestSchema = z.object({
  privateDraftFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  files: z.array(
    z.object({
      name: z.enum(ENGINE_STORE_FILES),
      size: z.number().nonnegative(),
      mtimeMs: z.number(),
    }),
  ),
});
type EngineStoreMoveManifest = z.infer<typeof engineStoreMoveManifestSchema>;
/**
 * Whether every private draft in the folder can be recovered without this
 * engine.db: its file, its proof, the root binding and the desktop's own
 * record all agree. Asked before the first file moves and again before the
 * move counts as complete, also when a later open resumes it. The store is
 * closed and may be unreadable, and the rebuild gate refuses its sessions, so
 * the answer can't come from an open workspace. False or a throw stops the move.
 */
export type PrivateDraftsSurviveRebuild = (
  rootPath: string,
  step: "before-move" | "before-complete",
) => Promise<boolean | string>;

type EngineStoreRecoveryDependencies = {
  privateDraftsSurvive?: PrivateDraftsSurviveRebuild;
  rebuildGate?: {
    begin: () => void;
    end: () => void;
  };
};

class EngineStoreManifestDriftError extends Error {
  constructor(path: string, cause?: unknown) {
    super(`The data store file at ${path} changed or disappeared during the rebuild.`, { cause });
    this.name = "EngineStoreManifestDriftError";
  }
}

class EngineStoreCopiesDifferError extends Error {
  constructor(from: string, to: string) {
    super(
      `The data store copies at ${from} and ${to} differ. dohc kept both. Check both copies before you retry.`,
    );
    this.name = "EngineStoreCopiesDifferError";
  }
}

// Rebuild moves engine.db files only. The root binding, the private drafts and
// their proof stay where they are.
export class EngineStorePrivateDraftsError extends Error {
  constructor(cause?: unknown) {
    super(
      "dohc couldn't confirm that this workspace's private drafts are protected, so it stopped the rebuild. The drafts are still in the workspace folder.",
      cause === undefined ? undefined : { cause },
    );
    this.name = "EngineStorePrivateDraftsError";
  }
}

// Without proof to read, only a folder with no private drafts can go on.
const noPrivateDrafts: PrivateDraftsSurviveRebuild = async (rootPath) =>
  !(await mayHoldPrivateDrafts(rootPath));

export class EngineStoreRecoveryFailedError extends Error {
  constructor(cause: unknown) {
    const driftDetail =
      cause instanceof EngineStoreManifestDriftError ||
      cause instanceof EngineStoreCopiesDifferError ||
      cause instanceof EngineStorePrivateDraftsError
        ? ` ${cause.message}`
        : "";
    super(
      `dohc could not finish rebuilding this workspace's data store.${driftDetail} Rebuild files remain at ${ENGINE_STORE_BACKUP_DIR}. Reopen this workspace to try again.`,
      { cause },
    );
    this.name = "EngineStoreRecoveryFailedError";
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function lstatIfExists(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

function matchesManifestEntry(
  metadata: Stats | null,
  entry: EngineStoreMoveManifest["files"][number],
): boolean {
  return (
    metadata !== null &&
    metadata.isFile() &&
    metadata.size === entry.size &&
    metadata.mtimeMs === entry.mtimeMs
  );
}

async function scanEngineStoreFiles(
  engineDir: string,
): Promise<Map<EngineStoreFileName, Stats | null>> {
  const files = new Map<EngineStoreFileName, Stats | null>();
  for (const name of ENGINE_STORE_FILES) {
    const path = join(engineDir, name);
    const metadata = await lstatIfExists(path);
    if (metadata !== null && !metadata.isFile()) {
      throw new EngineStoreManifestDriftError(path);
    }
    files.set(name, metadata);
  }
  return files;
}

function parseMoveManifest(contents: string): EngineStoreMoveManifest {
  const manifest = engineStoreMoveManifestSchema.parse(JSON.parse(contents));
  const names = new Set<EngineStoreFileName>();
  for (const entry of manifest.files) {
    if (names.has(entry.name)) {
      throw new Error("The engine store move manifest is invalid.");
    }
    names.add(entry.name);
  }
  return manifest;
}

async function captureMoveManifest(engineDir: string): Promise<EngineStoreMoveManifest> {
  const scan = await scanEngineStoreFiles(engineDir);
  return {
    files: ENGINE_STORE_FILES.flatMap((name) => {
      const metadata = scan.get(name);
      return metadata ? [{ name, size: metadata.size, mtimeMs: metadata.mtimeMs }] : [];
    }),
  };
}

async function readMoveManifest(path: string): Promise<EngineStoreMoveManifest> {
  try {
    return parseMoveManifest(await readFile(path, "utf8"));
  } catch (cause) {
    throw new Error(`The recovery manifest at ${path} is unreadable or corrupt.`, { cause });
  }
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") {
    // Windows cannot fsync a directory handle the way POSIX can.
    return;
  }
  await syncAndClose(await open(path, "r"));
}

async function assertNoUnlistedStoreFiles(
  engineDir: string,
  manifest: EngineStoreMoveManifest,
): Promise<void> {
  const listedNames = new Set(manifest.files.map(({ name }) => name));
  const scan = await scanEngineStoreFiles(engineDir);
  for (const [name, metadata] of scan) {
    if (metadata !== null && !listedNames.has(name)) {
      throw new EngineStoreManifestDriftError(join(engineDir, name));
    }
  }
}

async function assertEngineDirHasNoStoreFiles(engineDir: string): Promise<void> {
  const scan = await scanEngineStoreFiles(engineDir);
  const remaining = ENGINE_STORE_FILES.find((name) => scan.get(name) !== null);
  if (remaining !== undefined) {
    throw new EngineStoreManifestDriftError(join(engineDir, remaining));
  }
}

function sameFileVersion(before: BigIntStats, after: BigIntStats): boolean {
  return (
    before.isFile() &&
    after.isFile() &&
    sameFsEntry(before, after) === "same" &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

// Only a move with duplicate copies reads the database. Hash in bounded
// chunks and check the opened file around the read, including partial reads.
async function checkedDigest(path: string, entry: BigIntStats, flush = false): Promise<string> {
  const changed = () => new EngineStoreManifestDriftError(path);
  if (!entry.isFile() || entry.ino === 0n) throw changed();
  const access = flush && process.platform === "win32" ? constants.O_RDWR : constants.O_RDONLY;
  const file = await open(path, access | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFileVersion(entry, await file.stat({ bigint: true }))) throw changed();
    const hash = createHash("sha256");
    const stream = file.createReadStream({ autoClose: false });
    for await (const chunk of stream) {
      if (BigInt(stream.bytesRead) > entry.size) throw changed();
      hash.update(chunk);
    }
    if (BigInt(stream.bytesRead) !== entry.size) throw changed();
    if (flush) await file.sync();
    if (!sameFileVersion(entry, await file.stat({ bigint: true }))) throw changed();
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

async function removeDuplicate(
  from: string,
  to: string,
  staged: string,
  rename: typeof renameFile,
): Promise<void> {
  const source = await lstat(from, { bigint: true });
  const backup = await lstat(to, { bigint: true });
  const saved = await checkedDigest(to, backup, true);
  if ((await checkedDigest(from, source)) !== saved)
    throw new EngineStoreCopiesDifferError(from, to);
  // The backup and its name must survive a crash before the source goes.
  await syncDirectory(dirname(to));
  let moved = source;
  if (from !== staged) {
    // unlink cannot condition on identity. Verify what actually moved under a
    // fresh name. A late edit stays in the backup folder for the next open.
    if (!sameFileVersion(source, await lstat(from, { bigint: true })))
      throw new EngineStoreManifestDriftError(from);
    await rename(from, staged);
    moved = await lstat(staged, { bigint: true });
    if (sameFsEntry(source, moved) !== "same" || (await checkedDigest(staged, moved)) !== saved)
      throw new EngineStoreManifestDriftError(staged);
  }
  // Renaming a hard link changes ctime at both names.
  const expected = sameFsEntry(backup, moved) === "same" ? moved : backup;
  if (!sameFileVersion(expected, await lstat(to, { bigint: true })))
    throw new EngineStoreManifestDriftError(to);
  if (!sameFileVersion(moved, await lstat(staged, { bigint: true })))
    throw new EngineStoreManifestDriftError(staged);
  await unlink(staged);
}

async function completeManifestMove(
  rootPath: string,
  backupDir: string,
  inProgressMarker: string,
  completeMarker: string,
  manifest: EngineStoreMoveManifest,
  privateDraftsSurvive: PrivateDraftsSurviveRebuild = noPrivateDrafts,
  rename = renameFile,
  onMoved?: () => void,
): Promise<void> {
  const engineDir = join(rootPath, ".dohc", "engine");
  // Older manifests predate private drafts. Pin their first verified
  // inventory before continuing. A resume must never reset a known one.
  const assertPrivateDraftsSurvive = async (step: "before-move" | "before-complete") => {
    let evidence: boolean | string;
    try {
      evidence = await privateDraftsSurvive(rootPath, step);
    } catch (error) {
      throw new EngineStorePrivateDraftsError(error);
    }
    if (
      typeof evidence === "string" &&
      !manifest.privateDraftFingerprint &&
      step === "before-move"
    ) {
      if (!/^[a-f0-9]{64}$/u.test(evidence)) throw new EngineStorePrivateDraftsError();
      manifest.privateDraftFingerprint = evidence;
      await atomicWriteFile(inProgressMarker, JSON.stringify(manifest));
      await syncDirectory(backupDir);
    }
    if (evidence !== (manifest.privateDraftFingerprint ?? true))
      throw new EngineStorePrivateDraftsError();
  };
  await assertPrivateDraftsSurvive("before-move");
  await assertNoUnlistedStoreFiles(engineDir, manifest);
  // A crash during the last comparison can leave an unverified source here.
  // Never treat its absence at the original path as a completed move.
  const staged = (await readdir(backupDir)).filter((name) => name.startsWith(VERIFY_DUPLICATE));
  const interrupted = manifest.files.find(
    ({ name }) =>
      staged[0]?.endsWith(`-${name}`) &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(
        staged[0].slice(VERIFY_DUPLICATE.length, -name.length - 1),
      ),
  );
  if (staged.length && (staged.length !== 1 || !interrupted))
    throw new EngineStoreManifestDriftError(join(backupDir, staged[0]!));
  for (const name of ENGINE_STORE_FILES) {
    const entry = manifest.files.find((candidate) => candidate.name === name);
    if (!entry) continue;
    const from = join(engineDir, entry.name);
    const to = join(backupDir, entry.name);
    const backup = await lstatIfExists(to);
    const source = entry === interrupted ? join(backupDir, staged[0]!) : from;
    if (entry === interrupted && (!backup || (await lstatIfExists(from)) !== null))
      throw new EngineStoreManifestDriftError(source);
    if (backup !== null) {
      if (!matchesManifestEntry(backup, entry)) {
        throw new EngineStoreManifestDriftError(to);
      }
      const duplicate = await lstatIfExists(source);
      if (duplicate === null && entry !== interrupted) continue;
      if (!matchesManifestEntry(duplicate, entry)) {
        throw new EngineStoreManifestDriftError(source);
      }
      onMoved?.();
      const temporary =
        entry === interrupted
          ? source
          : join(backupDir, `${VERIFY_DUPLICATE}${randomUUID()}-${name}`);
      await removeDuplicate(source, to, temporary, rename);
      continue;
    }

    const live = await lstatIfExists(from);
    if (!matchesManifestEntry(live, entry)) {
      throw new EngineStoreManifestDriftError(from);
    }

    try {
      await rename(from, to);
      onMoved?.();
      const moved = await lstatIfExists(to);
      if (!matchesManifestEntry(moved, entry)) {
        throw new EngineStoreManifestDriftError(to);
      }
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        throw new EngineStoreManifestDriftError(from, error);
      }
      throw error;
    }
  }
  await syncDirectory(backupDir);
  await syncDirectory(engineDir);
  await assertPrivateDraftsSurvive("before-complete");
  await assertEngineDirHasNoStoreFiles(engineDir);
  // The final rescan cannot exclude a process outside dohc's control. If such a
  // process creates a store file in the gap before this rename, no later open
  // will detect it because MOVE_COMPLETE is terminal.
  await rename(inProgressMarker, completeMarker);
  await syncDirectory(backupDir);
}

export async function completePendingEngineStoreMove(
  rootPath: string,
  deps: EngineStoreRecoveryDependencies = {},
): Promise<void> {
  // Looking for a move left unfinished is not a rebuild. A folder dohc can't
  // read fails here with its own error, not as a failed rebuild.
  const backupDir = join(rootPath, ENGINE_STORE_BACKUP_DIR);
  const backupEntry = await lstatIfExists(backupDir);
  if (backupEntry === null || !backupEntry.isDirectory()) return;
  const inProgressMarker = join(backupDir, MOVE_IN_PROGRESS);
  const completeMarker = join(backupDir, MOVE_COMPLETE);
  if ((await exists(completeMarker)) || !(await exists(inProgressMarker))) return;
  try {
    deps.rebuildGate?.begin();
    const manifest = await readMoveManifest(inProgressMarker);
    await completeManifestMove(
      rootPath,
      backupDir,
      inProgressMarker,
      completeMarker,
      manifest,
      deps.privateDraftsSurvive,
    );
    deps.rebuildGate?.end();
  } catch (error) {
    throw new EngineStoreRecoveryFailedError(error);
  }
}

async function throwAfterReservationCleanup(
  engineDir: string,
  backupDir: string,
  inProgressMarker: string,
  triggeringError: unknown,
): Promise<never> {
  const cleanupErrors: unknown[] = [];
  try {
    await unlink(inProgressMarker);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") cleanupErrors.push(error);
  }
  try {
    await rmdir(backupDir);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") cleanupErrors.push(error);
  }
  try {
    await syncDirectory(engineDir);
  } catch (error) {
    cleanupErrors.push(error);
  }

  if (cleanupErrors.length === 0) throw triggeringError;
  throw new AggregateError(
    [triggeringError, ...cleanupErrors],
    "The data store move failed, and dohc could not remove its unused rebuild reservation.",
    { cause: triggeringError },
  );
}

export async function moveEngineStoreAside(
  rootPath: string,
  {
    rename = renameFile,
    privateDraftsSurvive,
  }: { rename?: typeof renameFile; privateDraftsSurvive?: PrivateDraftsSurviveRebuild } = {},
): Promise<MoveOutcome> {
  const engineDir = join(rootPath, ".dohc", "engine");
  const backupDir = join(rootPath, ENGINE_STORE_BACKUP_DIR);
  const inProgressMarker = join(backupDir, MOVE_IN_PROGRESS);
  const completeMarker = join(backupDir, MOVE_COMPLETE);
  let freshReservation = false;

  try {
    await mkdir(backupDir);
    freshReservation = true;
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") throw error;
    const entry = await lstat(backupDir);
    if (!entry.isDirectory()) return "backup-exists";
    // A completed or unmarked path is not ours to overwrite.
    if ((await exists(completeMarker)) || !(await exists(inProgressMarker))) {
      return "backup-exists";
    }
  }
  let manifest: EngineStoreMoveManifest;
  if (freshReservation) {
    try {
      manifest = await captureMoveManifest(engineDir);
      if (!manifest.files.some(({ name }) => name === "engine.db")) {
        const liveDatabase = join(engineDir, "engine.db");
        throw Object.assign(new Error(`ENOENT: no engine database at ${liveDatabase}`), {
          code: "ENOENT",
        });
      }
      await atomicWriteFile(inProgressMarker, JSON.stringify(manifest), { rename });
      await syncDirectory(engineDir);
    } catch (error) {
      await throwAfterReservationCleanup(engineDir, backupDir, inProgressMarker, error);
      throw error;
    }
  } else {
    manifest = await readMoveManifest(inProgressMarker);
  }

  let movedAny = false;
  try {
    await completeManifestMove(
      rootPath,
      backupDir,
      inProgressMarker,
      completeMarker,
      manifest,
      privateDraftsSurvive,
      rename,
      () => {
        movedAny = true;
      },
    );
    return "moved";
  } catch (error) {
    if (freshReservation && !movedAny) {
      await throwAfterReservationCleanup(engineDir, backupDir, inProgressMarker, error);
    }
    throw error;
  }
}

type EngineStoreRebuildRequestFailure =
  | "not-refused"
  | "update-required"
  | "agent-run-active"
  | "close-failed";

const engineStoreRebuildRequestMessages: Record<EngineStoreRebuildRequestFailure, string> = {
  "not-refused": "dohc can read this workspace's current data store. Nothing moved.",
  "update-required":
    "This workspace's data store needs a newer version of dohc. Nothing moved. Update dohc to continue.",
  "agent-run-active":
    "An agent is working in this workspace. Wait for it to finish, then try again.",
  "close-failed":
    "dohc could not finish closing this workspace's data store. Nothing moved. Quit dohc and open this workspace again, then choose Rebuild.",
};

export class EngineStoreRebuildRequestError extends Error {
  readonly reason: EngineStoreRebuildRequestFailure;

  constructor(reason: EngineStoreRebuildRequestFailure, cause?: unknown) {
    super(engineStoreRebuildRequestMessages[reason], cause === undefined ? undefined : { cause });
    this.name = "EngineStoreRebuildRequestError";
    this.reason = reason;
  }
}

interface RebuildEngineStoreDependencies {
  probeStoreRefusal: () => Promise<EngineStoreRefusal | null>;
  closeActivity: () => Promise<void>;
  reopenActivity: () => Promise<void>;
  moveStoreAside: (rootPath: string) => Promise<MoveOutcome>;
  rebuildGate: { begin: () => void; end: () => void };
}

async function rebuildEngineStore(
  rootPath: string,
  deps: RebuildEngineStoreDependencies,
): Promise<RebuildEngineStoreResult> {
  try {
    await deps.closeActivity();
  } catch (error) {
    throw new EngineStoreRebuildRequestError("close-failed", error);
  }

  let outcome: MoveOutcome | undefined;
  let moveAttempted = false;
  let operationError: unknown;
  let reopenError: unknown;

  try {
    // The status that admitted this request can be stale. Another build may
    // have replaced the store since, so the fresh answer decides the move.
    const refusal = await deps.probeStoreRefusal();
    if (refusal === null) {
      throw new EngineStoreRebuildRequestError("not-refused");
    }
    if (engineStoreRefusalRecovery(refusal) !== "rebuild") {
      throw new EngineStoreRebuildRequestError("update-required");
    }
    moveAttempted = true;
    deps.rebuildGate.begin();
    outcome = await deps.moveStoreAside(rootPath);
  } catch (error) {
    operationError = error;
  } finally {
    try {
      await deps.reopenActivity();
    } catch (error) {
      reopenError = error;
    }
    if (!(reopenError instanceof EngineStoreRecoveryFailedError)) {
      deps.rebuildGate.end();
    }
  }

  let reopenFailed: string | undefined;
  if (reopenError instanceof EngineStoreRecoveryFailedError) {
    reopenFailed = reopenError.message;
  } else if (reopenError !== undefined) {
    console.error("The engine store could not reopen after the rebuild.", reopenError);
    reopenFailed = moveAttempted
      ? "dohc could not finish rebuilding this workspace's data store."
      : "dohc could not reopen this workspace.";
  }

  if (operationError !== undefined) {
    const failures: unknown[] = [operationError];
    if (reopenError !== undefined) failures.push(reopenError);
    const moveCompleted =
      moveAttempted &&
      (await exists(join(rootPath, ENGINE_STORE_BACKUP_DIR, MOVE_COMPLETE)).catch((error) => {
        failures.push(error);
        return false;
      }));
    if (!moveCompleted) {
      if (failures.length === 1) throw operationError;
      // Electron carries only the message. On a retry the probe may have
      // hit the rebuild gate, whose retry advice would contradict recovery.
      const message =
        !moveAttempted && reopenError instanceof EngineStoreRecoveryFailedError
          ? reopenError.message
          : withErrorWords(
              reopenFailed ?? "dohc could not check whether this workspace's data store moved.",
              operationError,
            );
      throw new AggregateError(failures, message, { cause: operationError });
    }
    console.error(
      "The engine store move reported an error, but reopening completed the move.",
      operationError,
    );
    outcome = "moved";
  }
  if (outcome === undefined) {
    throw new Error("The data store rebuild finished without an outcome.");
  }
  return {
    outcome,
    ...(reopenFailed ? { reopenFailed } : {}),
  };
}

export async function rebuildEngineStoreRequest(
  rootPath: string,
  deps: RebuildEngineStoreDependencies & {
    isStoreRefused: () => boolean;
    hasActiveAgentRun: () => boolean;
    previousResult: () => RebuildEngineStoreResult | undefined;
    rememberResult: (result: RebuildEngineStoreResult) => void;
  },
): Promise<RebuildEngineStoreResult> {
  const previousResult = deps.previousResult();
  if (!deps.isStoreRefused()) {
    if (previousResult) return previousResult;
    throw new EngineStoreRebuildRequestError("not-refused");
  }
  if (deps.hasActiveAgentRun()) {
    throw new EngineStoreRebuildRequestError("agent-run-active");
  }

  try {
    const result = await rebuildEngineStore(rootPath, deps);
    deps.rememberResult(result);
    return result;
  } catch (error) {
    if (
      error instanceof EngineStoreRebuildRequestError &&
      error.reason === "not-refused" &&
      previousResult
    ) {
      return previousResult;
    }
    throw error;
  }
}
