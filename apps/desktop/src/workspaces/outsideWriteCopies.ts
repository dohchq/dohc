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
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join, posix, relative, sep } from "node:path";
import { z } from "zod";
import type { StoredContent } from "@dohc/workspace-engine-client";
import { atomicWriteFile } from "../atomicReplaceFile";
import { identityOf } from "./folderIdentity";
import {
  localStateFolder,
  localStateOpened,
  LocalStateUnavailableError,
  type LocalStateWorkspace,
} from "./workspaceLocalState";
import { assertResolvedWorkspacePath } from "./workspaceRealPath";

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
type CopySource = { absolute: string; entry: BigIntStats; sha256: string };
type KeepOriginal = (
  diskSha256: string,
  keepAs: string,
  diskIdentity: string,
  moveReceiptId?: string,
) => Promise<void>;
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

// The first line is the notice's title. The next step and what dohc did with
// the file follow on a line each, so the notice shows both whole.
export class OutsideWriteCopyError extends Error {
  override name = "OutsideWriteCopyError";
  constructor(path: string, cause: unknown, rootPath: string, blockingPath?: string) {
    const next = blockingPath
      ? `Move ${blockingPath} out of the way, then choose Try again.`
      : "Check that dohc can write to the workspace folder, then choose Try again.";
    const location = blockingPath
      ? `Blocking file: ${join(rootPath, blockingPath)}`
      : `Workspace folder: ${rootPath}`;
    super(
      `dohc could not keep a copy of ${path}\n${next}\nUntil then, dohc leaves ${path} as it was.\n${location}\nCause: ${cause instanceof Error ? cause.message : String(cause)}`,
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
async function digest(path: string): Promise<string> {
  const sha = createHash("sha256");
  for await (const chunk of createReadStream(path)) sha.update(chunk);
  return sha.digest("hex");
}

export function outsideWriteCopies(workspace: LocalStateWorkspace) {
  let pending = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = pending.then(task);
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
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
  // An unresolved folder cannot be the resolved destination of this write.
  // Keep its receipts and report the problem when listing them. Never turn
  // an unreadable path into permission to replace a file there.
  async function copyPath(path: string, writing?: string) {
    return checked(path).catch((error: unknown) => {
      if (writing === undefined || posix.dirname(path) === posix.dirname(writing)) throw error;
      return undefined;
    });
  }
  async function copyEntry(path: string, writing?: string) {
    const absolute = await copyPath(path, writing);
    if (!absolute) return undefined;
    const entry = await lstat(absolute, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    return entry?.isFile() ? entry : null;
  }
  // If the engine stopped without a reply, only the original file counts.
  // Another program might have taken the name first, or kept writing through
  // an open handle after the move. Neither the name nor the digest suffices.
  async function recoverMove(dir: string, name: string, retry: (error: unknown) => undefined) {
    const match =
      /^(moved-[a-f0-9-]{36}\.json)\.(\d+)\.(\d+)(?:\.([a-f0-9]{64})\.(\d+)\.(\d+))?\.moving$/.exec(
        name,
      );
    if (!match) return;
    const moving = join(dir, name);
    const record = await readRecord(moving);
    const copy = await copyEntry(record.copy).catch(retry);
    if (copy === undefined) return { ...record, name };
    const original = (entry: BigIntStats | null) =>
      entry !== null && String(entry.dev) === match[2] && String(entry.ino) === match[3];
    // Each attempt has its own pending name. A failed attempt can still
    // protect an uncertain destination after a later one has succeeded.
    if (!/^[a-f0-9-]{36}$/.test(record.id))
      throw new CopyRecordError(moving, new Error("Invalid kept copy id."));
    const receipt = join(dir, `moved-${record.id}.json`);
    if (original(copy)) {
      await rename(moving, receipt);
      return;
    }
    // A second move can finish and lose its reply, then the person can
    // move that copy away. The old notice must not point to the arrival.
    const previous = await readRecord(receipt).catch((error: unknown) => {
      if (
        error instanceof CopyRecordError &&
        (error.cause as NodeJS.ErrnoException)?.code === "ENOENT"
      )
        return null;
      throw error;
    });
    if (previous?.id === record.id) {
      const prior = await copyEntry(previous.copy).catch(retry);
      if (prior === undefined) return { ...record, name };
      // An editor can even save the incoming bytes before the move. Require
      // the identity of the file the engine actually staged as well.
      if (
        !prior ||
        (String(prior.dev) === match[5] &&
          String(prior.ino) === match[6] &&
          (await digest(await checked(previous.copy))) === match[4])
      )
        await unlink(receipt);
    }
    if (copy) {
      // A save may have won the last race before the rename, followed by
      // a stop before the engine could put it back. Don't claim this file
      // as the original, or let an incoming change unlink its writer.
      return { ...record, name };
    }
    await unlink(moving);
  }
  let loaded: Promise<{
    rows: SavedCopy[];
    errors: CopyRecordError[];
    deferred: unknown[];
  }> | null = null;
  async function records() {
    if (loaded === null)
      loaded = directory()
        .then(async (dir) => {
          const errors: CopyRecordError[] = [];
          const deferred: unknown[] = [];
          const names = await readdir(dir);
          const moves = names.filter((name) => name.endsWith(".moving"));
          const uncertain: SavedCopy[] = [];
          for (const name of moves) {
            const row = await recoverMove(dir, name, (error) => {
              deferred.push(error);
            });
            if (row) uncertain.push(row);
          }
          const rows = await Promise.all(
            (moves.length ? await readdir(dir) : names)
              .filter((name) => name.endsWith(".json"))
              .map(async (name) =>
                readRecord(join(dir, name))
                  .then((record) => ({ ...record, name }))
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
    if (result.errors.length || result.deferred.length) loaded = null;
    return result;
  }
  async function readSource(path: string) {
    const { relative, resolvedAbsolute: absolute } = await resolved(path);
    const entry = await lstat(absolute, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const unlinked =
      process.platform === "linux"
        ? relative === path
        : relative.toLowerCase() === path.toLowerCase();
    const plain = unlinked && (entry === null || entry.isFile());
    if (!entry?.isFile() || entry.isSymbolicLink()) return { plain, unlinked, source: null };
    return { plain, unlinked, source: { absolute, entry, sha256: await digest(absolute) } };
  }
  function keptName(path: string) {
    return posix.basename(path).toLowerCase().includes(" (kept copy");
  }
  // Another page can take a kept name, even through an alias of its folder.
  // Check the original itself before allowing an ordinary write to replace it.
  async function movedOriginal(path: string, source: CopySource) {
    // A Windows short name can alias a copy only while the entry exists.
    if (!keptName(path) && !(process.platform === "win32" && posix.basename(path).includes("~")))
      return;
    const { rows, errors } = await records();
    if (errors.length) throw errors[0];
    let moved: SavedCopy | undefined;
    for (const row of rows) {
      if (!row.name.startsWith("moved-")) continue;
      const saved = await copyPath(row.copy, path);
      if (!saved) continue;
      if (saved === source.absolute) {
        moved = row;
        break;
      }
      if (dirname(saved) !== dirname(source.absolute)) continue;
      const entry = await lstat(saved, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!entry?.isFile() || entry.dev !== source.entry.dev || entry.ino !== source.entry.ino)
        continue;
      // One entry can have several spellings. Two hard links can also
      // share a file number, but only the entry being moved loses its name.
      if (
        (entry.nlink === 1n && entry.ino !== 0n) ||
        (await realpath(saved)) === (await realpath(source.absolute))
      )
        moved = row;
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
  async function beforeReuse(path: string) {
    const { rows, errors } = await records();
    if (errors.length) throw errors[0];
    const leaf = (name: string) => posix.basename(name).normalize("NFC").toLowerCase();
    const name = leaf(path);
    for (const row of [...rows]) {
      if (leaf(row.copy) !== name) continue;
      if ((await copyEntry(row.copy, path)) === null) await forget(rows, row);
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
    deferred.forEach(onReadError);
    for (const record of [...savedRecords].sort((a, b) => a.createdAtMs - b.createdAtMs)) {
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
    const { rows: savedRecords, errors } = await records();
    if (errors.length) throw errors[0];
    const dir = await directory();
    // Copies of the same bytes can be reused. Moved originals can have
    // separate open writers, so each keeps its own notice through later moves.
    const id = moved?.id ?? randomUUID();
    const name =
      moved?.name ??
      (keepOriginal
        ? `moved-${id}.json`
        : createHash("sha256").update(path).update(sha256).digest("hex") + ".json");
    const receipt = join(dir, name);
    const previous = keepOriginal
      ? null
      : await readRecord(receipt).catch((error: unknown) => {
          if (
            error instanceof CopyRecordError &&
            (error.cause as NodeJS.ErrnoException)?.code === "ENOENT"
          )
            return null;
          throw error;
        });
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
          await keepOriginal(sha256, posix.basename(copy), identity, moved && attempt);
          // On a second move the engine added the staged file's identity.
          const stamped =
            moved &&
            (await readdir(dir)).find(
              (file) => file.startsWith(prefix) && file.endsWith(".moving"),
            );
          await rename(stamped ? join(dir, stamped) : moving, receipt);
        } catch (cause) {
          loaded = null;
          throw cause;
        }
      } else {
        await atomicWriteFile(receipt, JSON.stringify(record));
      }
      const previousIndex = savedRecords.findIndex((row) => row.name === name);
      if (previousIndex === -1) savedRecords.push({ ...record, name });
      else savedRecords[previousIndex] = { ...record, name };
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
      await beforeReuse(copy);
      if (keepOriginal) {
        // The engine moves the original itself, so an editor that still has
        // it open keeps writing into the kept copy. Both moves are exclusive.
        await remember(copy);
        return true;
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
    list(
      onReadError: (error: unknown) => void = () => undefined,
    ): Promise<[string, string, string][]> {
      // Right after launch the sync client's first request reopens the
      // engine's binding, so a list refused meanwhile waits once for that open.
      return enqueue(() =>
        list(onReadError).catch(async (error: unknown) => {
          if (!(error instanceof LocalStateUnavailableError) || error.refusal !== "not-opened")
            throw error;
          await localStateOpened(workspace);
          return list(onReadError);
        }),
      );
    },
    beforeWrite(
      path: string,
      incoming: Uint8Array | StoredContent | null,
      admitCopy: (path: string) => boolean,
      isRecorded: (path: string, sha256: string) => Promise<boolean>,
      keepOriginal?: KeepOriginal,
    ): Promise<{
      kept: boolean;
      useHead: boolean;
      diskSha256: string | null;
      unchanged?: boolean;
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
        if (moved && !keepOriginal)
          throw new Error(`Move the kept copy at ${moved.copy} before deleting ${path}.`);
        // History failures stop the write without suggesting a folder-access fix.
        if (same || (!moved && (await isRecorded(path, diskSha256))))
          return { kept: false, useHead: plain, diskSha256 };
        return {
          kept: await keepCopy(
            path,
            source,
            admitCopy,
            stored || moved ? keepOriginal : undefined,
            moved,
          ).catch((cause) => copyFailure(path, cause)),
          useHead: false,
          diskSha256,
        };
      });
    },
  };
}
