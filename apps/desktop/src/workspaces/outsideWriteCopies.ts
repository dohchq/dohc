import { sha256Hex } from "@dohc/workspace-core/hash";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, type BigIntStats } from "node:fs";
import {
  lstat,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join, posix, relative, sep } from "node:path";
import { z } from "zod";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import type { StoredContent } from "@dohc/workspace-engine-client";
import { atomicWriteFile } from "../atomicReplaceFile";
import { fileSha256 as digest } from "./fileSha256";
import { identityOf } from "./folderIdentity";
import {
  currentLocalStateOpen,
  existingLocalStateDir,
  localStateFolder,
  retryAfterLocalStateOpen,
  type LocalStateWorkspace,
} from "./workspaceLocalState";
import { assertResolvedWorkspacePath } from "./workspaceRealPath";
import { createWriteCopyQueue } from "./writeCopyQueue";

const CopyRecord = z
  .object({
    path: z.string(),
    copy: z.string(),
    sha256: z.string(),
    createdAtMs: z.number(),
    id: z.string(),
  })
  .strict();
type SavedCopy = z.infer<typeof CopyRecord> & { name: string };
type SwitchTarget = { path: string; sha256: string | null };
type CopySource = { absolute: string; entry: BigIntStats; sha256: string };
type KeepOriginal = (
  diskSha256: string,
  keepAs: string,
  diskIdentity: string,
  moveReceiptId?: string,
) => Promise<void | "superseded">;
const guard = {
  path: ".dohc/local/outside-write-copies",
  lead: "dohc could not keep a copy of a changed file, so it left the file as it was.",
};

class CopyRecordError extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    super(`Could not read ${path}: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
  }
}

async function readRecord(path: string) {
  try {
    const text = await readFile(path, "utf8");
    return CopyRecord.parse(JSON.parse(text));
  } catch (cause) {
    throw new CopyRecordError(path, cause);
  }
}

async function existingRecord(path: string) {
  try {
    return await readRecord(path);
  } catch (error) {
    if (
      error instanceof CopyRecordError &&
      (error.cause as NodeJS.ErrnoException)?.code === "ENOENT"
    )
      return null;
    throw error;
  }
}

// The first line is the notice's title. The next step and what dohc did with
// the file follow on a line each, so the notice shows both whole.
export class OutsideWriteCopyError extends Error {
  override name = "OutsideWriteCopyError";
  constructor(
    path: string,
    cause: unknown,
    rootPath: string,
    blockingPath?: string,
    attemptedCopy?: string,
  ) {
    const next = blockingPath
      ? `Move ${blockingPath} out of the way, then choose Try again.`
      : "Check that dohc can write to the workspace folder, then choose Try again.";
    const location = blockingPath
      ? `Blocking file: ${join(rootPath, blockingPath)}`
      : `Workspace folder: ${rootPath}`;
    const message = attemptedCopy
      ? `dohc could not confirm the move of ${path}\nCheck ${path} and ${attemptedCopy}, then choose Try again.\nThe original may already be at ${attemptedCopy}.`
      : `dohc could not keep a copy of ${path}\n${next}\nUntil then, dohc leaves ${path} as it was.`;
    super(
      `${message}\n${location}\nCause: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }

  static async from(
    path: string,
    cause: unknown,
    rootPath: string,
    copiesPath: string = guard.path,
  ): Promise<OutsideWriteCopyError> {
    if (cause instanceof OutsideWriteCopyError) return cause;
    for (const candidate of [".dohc", ".dohc/local", copiesPath]) {
      if ((await lstat(join(rootPath, candidate)).catch(() => null))?.isFile()) {
        return new OutsideWriteCopyError(path, cause, rootPath, candidate);
      }
    }
    return new OutsideWriteCopyError(
      path,
      cause,
      rootPath,
      cause instanceof CopyRecordError
        ? relative(rootPath, cause.path).split(sep).join("/")
        : undefined,
    );
  }
}

// These copies are ordinary files. The native keptCopies API can list and
// move native displacements, but cannot register a desktop preimage.
export function outsideWriteCopies(workspace: LocalStateWorkspace) {
  const enqueue = createWriteCopyQueue();
  const copyFailure = async (path: string, cause: unknown): Promise<never> => {
    throw await OutsideWriteCopyError.from(path, cause, workspace.rootPath);
  };
  const directory = () => localStateFolder(workspace, "outside-write-copies", guard);
  const resolved = (path: string) =>
    assertResolvedWorkspacePath({
      rootPath: workspace.rootPath,
      absolutePath: join(workspace.rootPath, path),
      spelled: path,
      label: "Kept copy path",
      access: "entry",
    });
  const checked = async (path: string) => (await resolved(path)).resolvedAbsolute;
  async function copyEntry(path: string) {
    const absolute = await checked(path);
    const entry = await lstat(absolute, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    return entry?.isFile() ? entry : null;
  }
  async function parentIdentity(path: string) {
    const folder = await stat(dirname(path), { bigint: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      },
    );
    return folder?.isDirectory() ? identityOf(folder) : null;
  }
  // Keep an inaccessible receipt and report it when listing. Do not let
  // another directory's failure block this write. Compare the folders on
  // disk too, since realpath can preserve the case supplied by the caller.
  async function relatedPath(copy: string, path: string, target: string) {
    const sameSpelling = () =>
      pathCollisionKey(posix.dirname(copy)) === pathCollisionKey(posix.dirname(path));
    try {
      const saved = await checked(copy);
      if (dirname(saved) === dirname(target)) return saved;
      const folder = await parentIdentity(saved);
      // Before creating a missing folder, retire stale notices even if
      // the incoming name uses a different spelling on a folding disk.
      if (folder === (await parentIdentity(target)) && (folder || sameSpelling())) return saved;
    } catch (error) {
      if (sameSpelling()) throw error;
    }
    return undefined;
  }
  async function sameLink(saved: string, target: string) {
    const left = basename(await realpath(saved));
    const right = basename(await realpath(target));
    if (left === right) return true;
    const key = pathCollisionKey(left);
    if (key !== pathCollisionKey(right)) return false;
    // On a case-folding disk realpath can preserve the caller's spelling,
    // but the directory still lists a single name for that link.
    const names = (await readdir(dirname(saved))).filter((name) => pathCollisionKey(name) === key);
    if (names.length === 1) return true;
    if (names.includes(left) && names.includes(right)) return false;
    throw new Error(`Cannot identify the entry for the kept copy at ${saved}.`);
  }
  // If the engine stopped without a reply, only the original file counts.
  // Another program might have taken the name first, or kept writing through
  // an open handle after the move. Neither the name nor the digest suffices.
  async function recoverMove(dir: string, name: string, deferred: Map<string, unknown>) {
    const match =
      /^(moved-[a-f0-9-]{36}\.json)\.(\d+)\.(\d+)(?:\.([a-f0-9]{64})\.(\d+)\.(\d+))?\.moving$/.exec(
        name,
      );
    if (!match) return;
    const moving = join(dir, name);
    const record = await readRecord(moving);
    const retry = (error: unknown) => {
      deferred.set(record.id, error);
      return { ...record, name };
    };
    const original = (entry: BigIntStats | null) =>
      entry !== null && String(entry.dev) === match[2] && String(entry.ino) === match[3];
    // Each attempt has its own pending name. A failed attempt can still
    // protect an uncertain destination after a later one has succeeded.
    if (!/^[a-f0-9-]{36}$/.test(record.id))
      throw new CopyRecordError(moving, new Error("Invalid kept copy id."));
    const receipt = join(dir, `moved-${record.id}.json`);
    let copy: BigIntStats | null;
    try {
      copy = await copyEntry(record.copy);
    } catch (error) {
      return retry(error);
    }
    if (copy && original(copy)) {
      // A competing hard link can take the destination before the exclusive
      // rename. If the source also survived, keep the notice where it was.
      if (copy.nlink > 1n) {
        try {
          const previous = await existingRecord(receipt);
          if (original(await copyEntry(previous?.copy ?? record.path))) {
            await unlink(moving);
            return;
          }
        } catch (error) {
          return retry(error);
        }
      }
      await rename(moving, receipt);
      return;
    }
    // A second move can finish and lose its reply, then the person can
    // move that copy away. The old notice must not point to the arrival.
    const previous = await existingRecord(receipt);
    if (previous?.id === record.id) {
      try {
        const prior = await copyEntry(previous.copy);
        // An editor can even save the incoming bytes before the move. Require
        // the identity of the file the engine actually staged as well.
        if (
          !prior ||
          (String(prior.dev) === match[5] &&
            String(prior.ino) === match[6] &&
            (await digest(await checked(previous.copy))) === match[4])
        )
          await unlink(receipt);
      } catch (error) {
        return retry(error);
      }
    }
    if (copy) {
      // A save may have won the last race before the rename, followed by
      // a stop before the engine could put it back. Don't claim this file
      // as the original, or let an incoming change unlink its writer.
      return { ...record, name };
    }
    await unlink(moving);
  }
  // A switch can skip an identical file or place it later during replay.
  // Only the engine's own staged file can retire the old notice.
  async function finishSwitch(dir: string, row: SavedCopy, deferred: Map<string, unknown>) {
    if (!isSwitch(row)) return row;
    const match =
      /^switch-[a-f0-9]{64}\.([a-f0-9-]{36})(?:\.([a-f0-9]{64})\.(\d+)\.(\d+))?\.json$/.exec(
        row.name,
      );
    const staged = join(dir, row.name);
    if (!match || match[1] !== row.id)
      throw new CopyRecordError(staged, new Error("Invalid kept copy id."));
    const [, , sha256, device, index] = match;
    try {
      const entry = await copyEntry(row.copy);
      if (
        !entry ||
        (identityOf(entry) === `${device}:${index}` &&
          (await digest(await checked(row.copy))) === sha256 &&
          identityOf(await lstat(await checked(row.copy), { bigint: true })) === identityOf(entry))
      ) {
        await unlink(staged);
        return null;
      }
      // A poll can see the stamp before replay places the temp. Leave
      // both the stamp and the original's protection in place.
      return row;
    } catch (error) {
      deferred.set(row.id, error);
      return row;
    }
  }
  let loaded: Promise<{
    rows: SavedCopy[];
    errors: CopyRecordError[];
    deferred: Map<string, unknown>;
  }> | null = null;
  async function records() {
    if (loaded === null)
      loaded = directory()
        .then(async (dir) => {
          const errors: CopyRecordError[] = [];
          const deferred = new Map<string, unknown>();
          const names = await readdir(dir);
          const moves = names.filter((name) => name.endsWith(".moving"));
          const uncertain: SavedCopy[] = [];
          for (const name of moves) {
            const row = await recoverMove(dir, name, deferred);
            if (row) uncertain.push(row);
          }
          const rows = await Promise.all(
            (moves.length ? await readdir(dir) : names)
              .filter((name) => name.endsWith(".json"))
              .map(async (name) =>
                readRecord(join(dir, name))
                  .then((record) => finishSwitch(dir, { ...record, name }, deferred))
                  .catch((error: unknown) => {
                    if (!(error instanceof CopyRecordError)) throw error;
                    errors.push(error);
                    return null;
                  }),
              ),
          );
          errors.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
          return { rows: [...rows.filter((row) => row !== null), ...uncertain], errors, deferred };
        })
        .catch((error) => {
          loaded = null;
          throw error;
        });
    const result = await loaded;
    // A merge or conflict resolution can place a file directly through
    // the engine, without going through the desktop's beforeWrite.
    if (
      result.errors.length ||
      result.deferred.size ||
      result.rows.some((row) => isSwitch(row) || row.name.startsWith("moved-"))
    )
      loaded = null;
    return result;
  }
  // A directory on Windows can have two spellings that JavaScript's
  // contextual lowercase distinguishes (for example final sigma). Confirm
  // every differently spelled ancestor is an actual directory, not a link.
  async function sameParents(path: string, relative: string) {
    if (relative === path) return true;
    if (process.platform === "linux" || pathCollisionKey(path) !== pathCollisionKey(relative))
      return false;
    const actual = relative.split("/");
    const parts = path.split("/");
    if (parts.length !== actual.length || parts.at(-1) !== actual.at(-1)) return false;
    let spelled = workspace.rootPath;
    let resolved = workspace.rootPath;
    for (let index = 0; index < parts.length - 1; index++) {
      const segment = parts[index]!;
      spelled = join(spelled, segment);
      resolved = join(resolved, actual[index]!);
      if (segment === actual[index]) continue;
      const directoryEntry = (name: string) =>
        lstat(name, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
          throw error;
        });
      const left = await directoryEntry(spelled);
      const right = await directoryEntry(resolved);
      if (
        !left?.isDirectory() ||
        !right?.isDirectory() ||
        left.ino === 0n ||
        left.dev !== right.dev ||
        left.ino !== right.ino
      )
        return false;
    }
    return true;
  }
  async function readSource(path: string) {
    const { relative, resolvedAbsolute: absolute } = await resolved(path);
    const entry = await lstat(absolute, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const unlinked = await sameParents(path, relative);
    // A directory can become a file between inspection and placement.
    // Keep it on the checked path with an absent file preimage.
    const plain = unlinked && (entry === null || entry.isFile() || entry.isDirectory());
    if (!entry?.isFile() || entry.isSymbolicLink()) return { plain, unlinked, source: null };
    return { plain, unlinked, source: { absolute, entry, sha256: await digest(absolute) } };
  }
  function keptName(path: string) {
    return pathCollisionKey(posix.basename(path)).includes(" (kept copy");
  }
  function isSwitch(row: SavedCopy) {
    return row.name.startsWith("switch-");
  }
  async function matchingEntries<T extends { path: string }>(
    copy: string,
    entry: BigIntStats,
    candidates: readonly T[],
  ) {
    const matching = candidates.filter((file) => file.path === copy);
    // NTFS can resolve a to A while keeping fullwidth Ａ separate.
    // A collision key narrows the list, but only the disk can pick the entry.
    for (const candidate of candidates) {
      if (candidate.path === copy) continue;
      const other = await copyEntry(candidate.path);
      if (!other || entry.dev !== other.dev || entry.ino !== other.ino) continue;
      if (entry.nlink === 1n && entry.ino !== 0n) {
        matching.push(candidate);
        continue;
      }
      const path = await checked(candidate.path);
      const saved = await relatedPath(copy, candidate.path, path);
      if (saved && (await sameLink(saved, path))) matching.push(candidate);
    }
    return matching;
  }
  // Another page can take a kept name, even through an alias of its folder.
  // Check the original itself before allowing an ordinary write to replace it.
  async function movedOriginal(path: string, source: CopySource) {
    // A Windows short name can alias a copy only while the entry exists.
    if (!keptName(path) && !(process.platform === "win32" && posix.basename(path).includes("~")))
      return;
    const { rows, errors, deferred } = await records();
    if (errors.length) throw errors[0];
    let moved: SavedCopy | undefined;
    for (const row of rows) {
      if (!row.name.startsWith("moved-") && !isSwitch(row)) continue;
      const saved = await relatedPath(row.copy, path, source.absolute);
      if (!saved) continue;
      if (saved === source.absolute) {
        if (deferred.has(row.id)) throw deferred.get(row.id);
        moved = row;
        break;
      }
      const entry = await lstat(saved, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!entry?.isFile() || entry.dev !== source.entry.dev || entry.ino !== source.entry.ino)
        continue;
      // One entry can have several spellings. Two hard links can also
      // share a file number, but only the entry being moved loses its name.
      if ((entry.nlink === 1n && entry.ino !== 0n) || (await sameLink(saved, source.absolute))) {
        if (deferred.has(row.id)) throw deferred.get(row.id);
        moved = row;
      }
    }
    // An editor can save identical bytes through a rename while we hash
    // or look up the notice. Never downgrade that race to an ordinary write.
    const current = await lstat(source.absolute, { bigint: true });
    if (!current.isFile() || current.dev !== source.entry.dev || current.ino !== source.entry.ino)
      throw new Error(`${path} changed while dohc checked its kept copy.`);
    return moved;
  }
  async function forget(savedRecords: SavedCopy[], record: SavedCopy) {
    await unlink(join(await directory(), record.name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const index = savedRecords.indexOf(record);
    if (index !== -1) savedRecords.splice(index, 1);
  }
  // Someone may have moved a copy away since the last notice poll. Reuse
  // its name only after retiring the old receipt, including a pending move.
  async function beforeReuse(path: string, snapshot?: Awaited<ReturnType<typeof records>>) {
    const { rows, errors, deferred } = snapshot ?? (await records());
    if (errors.length) throw errors[0];
    const leaf = (name: string) => pathCollisionKey(posix.basename(name));
    const name = leaf(path);
    const target = await checked(path);
    for (const row of [...rows]) {
      if (leaf(row.copy) !== name) continue;
      if (!(await relatedPath(row.copy, path, target))) continue;
      if (deferred.has(row.id)) throw deferred.get(row.id);
      if (!(await copyEntry(row.copy))) await forget(rows, row);
    }
  }
  async function list(onReadError: (error: unknown) => void): Promise<[string, string, string][]> {
    const rows: [string, string, string][] = [];
    // Cached rows can't show that the folder was blocked or replaced since.
    await directory().catch((error) => {
      loaded = null;
      throw error;
    });
    const { rows: savedRecords, errors, deferred } = await records();
    errors.forEach(onReadError);
    for (const error of deferred.values()) onReadError(error);
    for (const record of [...savedRecords].sort((a, b) => a.createdAtMs - b.createdAtMs)) {
      if (deferred.has(record.id)) continue;
      const exists = await copyEntry(record.copy).catch((error: unknown) => {
        onReadError(error);
      });
      if (exists === undefined) continue;
      if (exists && record.name.endsWith(".moving")) continue;
      if (exists) rows.push([record.path, record.copy, record.id]);
      else await forget(savedRecords, record);
    }
    return rows;
  }
  async function keepCopy(
    path: string,
    source: CopySource,
    admitCopy: (path: string) => boolean,
    keepOriginal?: KeepOriginal,
    moved?: SavedCopy,
  ) {
    const { absolute, entry, sha256 } = source;
    // Use one snapshot through name selection and publication. Retrying
    // deferred recovery midway could leave the new notice out of the cache.
    const snapshot = await records();
    const { rows: savedRecords, errors } = snapshot;
    if (errors.length) throw errors[0];
    const dir = await directory();
    // Copies of the same bytes can be reused. Moved originals can have
    // separate open writers, so each keeps its own notice through later moves.
    const id = moved?.id ?? randomUUID();
    if (moved && isSwitch(moved)) {
      // A second move has its own recovery record. Publish its preimage
      // under the stable name recoverMove checks before starting that move.
      const name = `moved-${id}.json`;
      await rename(join(dir, moved.name), join(dir, name));
      moved.name = name;
    }
    const name =
      moved?.name ??
      (keepOriginal
        ? `moved-${id}.json`
        : createHash("sha256").update(path).update(sha256).digest("hex") + ".json");
    const receipt = join(dir, name);
    const previous = keepOriginal ? null : await existingRecord(receipt);
    if (previous !== null) {
      const record = previous;
      const savedPath = await checked(record.copy);
      const savedEntry = await lstat(savedPath, { bigint: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
          throw error;
        },
      );
      if (
        record.path === path &&
        record.sha256 === sha256 &&
        savedEntry?.isFile() &&
        !(savedEntry.dev === entry.dev && savedEntry.ino === entry.ino) &&
        (await digest(savedPath).then(
          (saved) => saved === sha256,
          () => false,
        ))
      )
        return false;
    }
    async function remember(copy: string) {
      const record = {
        path: moved?.path ?? path,
        copy,
        sha256,
        createdAtMs: moved?.createdAtMs ?? Date.now(),
        id,
      };
      if (keepOriginal) {
        // Flush the receipt before the move, then publish it in the same
        // format that older versions read.
        const identity = identityOf(entry);
        if (!identity) throw new Error(`Could not identify the original file at ${path}.`);
        const attempt = moved ? randomUUID() : id;
        const prefix = `moved-${attempt}.json.${entry.dev}.${entry.ino}.`;
        const moving = join(dir, prefix + "moving");
        await atomicWriteFile(moving, JSON.stringify(record));
        try {
          const result = await keepOriginal(
            sha256,
            posix.basename(copy),
            identity,
            moved && attempt,
          );
          if (result === "superseded") {
            await unlink(moving);
            return result;
          }
          // On a second move the engine added the staged file's identity.
          const stamped =
            moved &&
            (await readdir(dir)).find(
              (file) => file.startsWith(prefix) && file.endsWith(".moving"),
            );
          await rename(stamped ? join(dir, stamped) : moving, receipt);
        } catch (cause) {
          loaded = null;
          throw new OutsideWriteCopyError(path, cause, workspace.rootPath, undefined, copy);
        }
      } else {
        await atomicWriteFile(receipt, JSON.stringify(record));
      }
      const previousIndex = savedRecords.findIndex((row) => row.name === name);
      if (previousIndex === -1) savedRecords.push({ ...record, name });
      else savedRecords[previousIndex] = { ...record, name };
      if (keepOriginal) loaded = null;
    }
    const original = moved?.path ?? path;
    const extension = posix.extname(original);
    const stem = posix.basename(original, extension);
    let copy: string;
    let destination: string;
    let file: FileHandle;
    for (let n = 1; ; n++) {
      const suffix = ` (kept copy${n === 1 ? "" : ` ${n}`})${extension}`;
      let shortStem = "";
      if (Buffer.byteLength(suffix) > 255 || suffix.length > 255)
        throw new Error(`The extension of ${path} is too long to keep a copy.`);
      for (const character of stem) {
        const candidate = shortStem + character;
        if (Buffer.byteLength(candidate + suffix) > 255 || (candidate + suffix).length > 255) break;
        shortStem = candidate;
      }
      copy = posix.join(posix.dirname(moved?.copy ?? path), `${shortStem}${suffix}`);
      if (!admitCopy(copy)) continue;
      destination = await checked(copy);
      const taken = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (taken) continue;
      await beforeReuse(copy, snapshot);
      if (keepOriginal) {
        // The engine moves the original itself, so an editor that still has
        // it open keeps writing into the kept copy. Both moves are exclusive.
        return (await remember(copy)) ?? true;
      }
      try {
        file = await open(destination, "wx", 0o600);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    try {
      try {
        const copied = createHash("sha256");
        for await (const chunk of createReadStream(absolute)) {
          copied.update(chunk);
          await file.writeFile(chunk);
        }
        await file.sync();
        if (copied.digest("hex") !== sha256)
          throw new Error(`${path} changed while dohc kept its copy.`);
      } finally {
        await file.close();
      }
      if (process.platform !== "win32") {
        const parent = await open(dirname(destination), "r");
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
      }
      await remember(copy);
      return true;
    } catch (error) {
      await file.close().catch(() => undefined);
      await unlink(destination).catch(() => undefined);
      throw error;
    }
  }
  return {
    switchVersion(
      files: () => Promise<readonly SwitchTarget[]>,
      change: () => Promise<void>,
      onError: (error: unknown) => void,
    ) {
      return enqueue(async () => {
        loaded = null;
        if (!currentLocalStateOpen(workspace) && !(await existingLocalStateDir(workspace.rootPath)))
          return change();
        const targets = (await files()).filter((file) => keptName(file.path));
        if (!targets.length) return change();
        const snapshot = await records();
        if (snapshot.errors.length) throw snapshot.errors[0];
        const folded = Map.groupBy(targets, (file) => pathCollisionKey(file.path));
        // A failure to stage a relevant notice must stop the switch before
        // the engine is asked to change any files. Recheck even after a
        // partial attempt, and do not hide the first error with a read error.
        loaded = null;
        try {
          for (const row of [...snapshot.rows]) {
            const candidates = folded.get(pathCollisionKey(row.copy));
            if (!candidates) continue;
            if (snapshot.deferred.has(row.id)) throw snapshot.deferred.get(row.id);
            const entry = await copyEntry(row.copy);
            if (!entry) {
              await forget(snapshot.rows, row);
              continue;
            }
            const matching = await matchingEntries(row.copy, entry, candidates);
            const target = matching[0];
            if (!target) continue;
            if (row.name.endsWith(".moving")) {
              const current = await digest(await checked(row.copy));
              if (matching.every((file) => file.sha256 === current)) continue;
              throw new Error(
                `Move ${row.copy} before trying again. dohc couldn't verify where this file came from.`,
              );
            }
            if (!/^moved-[a-f0-9-]{36}\.json$/.test(row.name) && !isSwitch(row)) continue;
            if (!isSwitch(row) && row.name !== `moved-${row.id}.json`)
              throw new CopyRecordError(
                join(await directory(), row.name),
                new Error("Invalid kept copy id."),
              );
            const name = `switch-${sha256Hex(target.path)}.${row.id}.json`;
            if (row.name === name) continue;
            const dir = await directory();
            await rename(join(dir, row.name), join(dir, name));
          }
          await change();
        } finally {
          await records().catch(onError);
        }
      });
    },
    list(
      onReadError: (error: unknown) => void = () => undefined,
    ): Promise<[string, string, string][]> {
      // Right after launch the sync client's first request reopens the
      // engine's binding, so a list refused meanwhile waits once for that open.
      return enqueue(() => retryAfterLocalStateOpen(workspace, () => list(onReadError)));
    },
    beforeWrite(
      path: string,
      incoming: Uint8Array | StoredContent | null,
      admitCopy: (path: string) => boolean,
      isRecorded: (path: string, sha256: string) => Promise<boolean>,
      keepOriginal?: KeepOriginal,
      privatePullLimit?: number,
      arriving?: readonly { path: string }[],
    ): Promise<{
      keepPrivately?: boolean;
      kept: boolean;
      useHead: boolean;
      diskSha256: string | null;
      unchanged?: boolean;
      recordedArrivals?: string[];
    }> {
      return enqueue(async () => {
        const { plain, unlinked, source } = await readSource(path).catch((cause) =>
          copyFailure(path, cause),
        );
        const stored = incoming !== null && !(incoming instanceof Uint8Array);
        // The engine cannot settle a file under a linked parent. Two such
        // names could otherwise displace one another on every pull.
        if (stored && !unlinked && incoming.sha256 !== source?.sha256)
          throw new Error(`Cannot place ${path} through a linked folder.`);
        if (source === null) {
          if (keptName(path)) await beforeReuse(path).catch((cause) => copyFailure(path, cause));
          return { kept: false, useHead: plain, diskSha256: null };
        }
        // A case-only rename can give the same entry both a removal and
        // a write. Let the write keep the original under its new name.
        // Match the directory entry itself, not just a folded string or inode.
        if (plain && !incoming && arriving?.length) {
          const matches = await matchingEntries(path, source.entry, arriving).catch((cause) =>
            copyFailure(path, cause),
          );
          if (matches.length) {
            const recorded = await isRecorded(path, source.sha256);
            return {
              kept: false,
              useHead: false,
              diskSha256: source.sha256,
              unchanged: true,
              recordedArrivals: recorded ? matches.map((match) => match.path) : [],
            };
          }
        }
        const diskSha256 = source.sha256;
        const moved = await movedOriginal(path, source).catch((cause) => copyFailure(path, cause));
        const incomingSha256 =
          incoming instanceof Uint8Array ? sha256Hex(incoming) : (incoming?.sha256 ?? null);
        const same = incomingSha256 === diskSha256;
        if (same && moved) return { kept: false, useHead: false, diskSha256, unchanged: true };
        if (moved?.name.endsWith(".moving"))
          throw new Error(
            `Move ${moved.copy} before trying again. dohc couldn't verify where this file came from.`,
          );
        if (moved && (!keepOriginal || !incoming))
          throw new Error(`Move the kept copy at ${moved.copy} before deleting ${path}.`);
        if (same) return { kept: false, useHead: plain, diskSha256 };
        // Never fall back to a visible copy of a Windows pull original.
        // A hard link or linked parent leaves the original in place.
        if (process.platform === "win32" && !moved && privatePullLimit !== undefined) {
          if (!plain || source.entry.nlink !== 1n)
            throw new Error(
              `Sync paused because ${path} has a link. Keep a single file here and try again.`,
            );
          if (source.entry.size > privatePullLimit)
            throw new Error(
              `Sync paused to protect ${path} (${source.entry.size} bytes). The private save limit is ${privatePullLimit} bytes.`,
            );
        }
        // No new shared path for an unobserved save, including on redelivery.
        // Keep existing move receipts on their original recovery path.
        if (
          plain &&
          !moved &&
          privatePullLimit !== undefined &&
          source.entry.nlink === 1n &&
          source.entry.size <= privatePullLimit
        )
          return { kept: false, useHead: true, diskSha256, keepPrivately: true };
        // History failures stop the write without suggesting a folder-access fix.
        if (!moved && (await isRecorded(path, diskSha256)))
          return { kept: false, useHead: plain, diskSha256 };
        const kept = await keepCopy(
          path,
          source,
          admitCopy,
          stored || moved || (plain && privatePullLimit !== undefined) ? keepOriginal : undefined,
          moved,
        ).catch((cause) => copyFailure(path, cause));
        if (kept === "superseded")
          return { kept: false, unchanged: true, useHead: false, diskSha256 };
        return { kept, useHead: false, diskSha256 };
      });
    },
  };
}
