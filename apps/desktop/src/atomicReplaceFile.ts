import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync } from "node:fs";
import { link, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

const WINDOWS_BUSY_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

/** Windows refused a file, as it does for a moment while another program, such as a virus scanner, holds it. */
export function isWindowsBusy(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return platform === "win32" && typeof code === "string" && WINDOWS_BUSY_CODES.has(code);
}

// Six attempts, with 8 + 16 + 32 + 64 + 128 = 248 ms of requested waits.
// The success path never waits or allocates a wait buffer.
function retryDelay(
  error: unknown,
  attempt: number,
  platform: NodeJS.Platform,
): number | undefined {
  return attempt < 5 && isWindowsBusy(error, platform) ? 8 * 2 ** attempt : undefined;
}

function waitSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

interface ReplaceDependencies<Operation, Wait> {
  rename?: Operation;
  wait?: Wait;
  platform?: NodeJS.Platform;
  /**
   * False when the writer flushes its file itself, or when losing the file in
   * a power cut costs nothing.
   */
  flush?: boolean;
}

// Windows flushes a file only through a handle that can write to it.
const FLUSH_FLAGS = process.platform === "win32" ? "r+" : "r";

type AsyncReplaceDependencies = ReplaceDependencies<
  (source: string, destination: string) => Promise<void>,
  (milliseconds: number) => Promise<void>
>;

interface SyncHandle {
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface DurableFileOperations extends AsyncReplaceDependencies {
  open?: (
    path: string,
    flags: string,
    mode?: number,
  ) => Promise<
    SyncHandle & {
      writeFile(data: string): Promise<void>;
    }
  >;
}

export async function syncAndClose(handle: SyncHandle): Promise<void> {
  try {
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  await handle.close();
}

async function writeAndFlush(
  handle: SyncHandle & { writeFile(data: string): Promise<void> },
  data: string,
): Promise<void> {
  try {
    await handle.writeFile(data);
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  await syncAndClose(handle);
}

/** Opt-in durable data and, on POSIX, directory replacement. */
export async function atomicWriteFile(
  destination: string,
  data: string,
  { open: openFile = open, ...dependencies }: DurableFileOperations = {},
): Promise<void> {
  await atomicReplaceFile(
    destination,
    async (temporary) => writeAndFlush(await openFile(temporary, "w", 0o600), data),
    { ...dependencies, open: openFile, syncDirectory: true, flush: false },
  );
}

function flushFileSync(
  path: string,
  wait: (milliseconds: number) => void,
  platform: NodeJS.Platform,
): void {
  let descriptor: number;
  for (let attempt = 0; ; attempt += 1) {
    try {
      descriptor = openSync(path, FLUSH_FLAGS);
      break;
    } catch (error) {
      const delay = retryDelay(error, attempt, platform);
      if (delay === undefined) throw error;
      wait(delay);
    }
  }
  flushAndCloseSync(descriptor);
}

function flushAndCloseSync(descriptor: number): void {
  try {
    fsyncSync(descriptor);
  } catch (error) {
    try {
      closeSync(descriptor);
    } catch {
      // Keep the flush error.
    }
    throw error;
  }
  closeSync(descriptor);
}

/** Flush a renamed directory entry where Node can open directory handles. */
export function flushDirectorySync(directory: string): void {
  if (process.platform !== "win32") flushAndCloseSync(openSync(directory, "r"));
}

/**
 * The writer must close its temp file before returning. The file is flushed
 * before its rename, so a power cut leaves the old file or the whole new one.
 */
export function atomicReplaceFileSync(
  destination: string,
  writeTemporary: (temporary: string) => void,
  {
    temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`,
    rename: replace = renameSync,
    wait = waitSync,
    platform = process.platform,
    flush = true,
  }: ReplaceDependencies<
    (source: string, destination: string) => void,
    (milliseconds: number) => void
  > & { temporary?: string } = {},
): void {
  try {
    writeTemporary(temporary);
    if (flush) flushFileSync(temporary, wait, platform);
    for (let attempt = 0; ; attempt += 1) {
      try {
        replace(temporary, destination);
        return;
      } catch (error) {
        const delay = retryDelay(error, attempt, platform);
        if (delay === undefined) throw error;
        wait(delay);
      }
    }
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Cleanup must not replace the write or rename error.
    }
    throw error;
  }
}

function waitAsync(milliseconds: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

/** Runs `operation` again while Windows says its file is busy, then gives up with the last error. */
export async function retryWhileWindowsBusy<T>(
  operation: () => Promise<T>,
  {
    wait = waitAsync,
    platform = process.platform,
  }: Pick<AsyncReplaceDependencies, "wait" | "platform"> = {},
  beforeRetry?: () => Promise<void>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const delay = retryDelay(error, attempt, platform);
      if (delay === undefined) throw error;
      await wait(delay);
      if (beforeRetry) await beforeRetry();
    }
  }
}

export function renameWithRetry(
  source: string,
  destination: string,
  { rename: replace = rename, ...retry }: AsyncReplaceDependencies = {},
  beforeRetry?: () => Promise<void>,
): Promise<void> {
  return retryWhileWindowsBusy(() => replace(source, destination), retry, beforeRetry);
}

/** As {@link atomicReplaceFileSync}, with the folder flushed too when `syncDirectory` asks. */
export async function atomicReplaceFile(
  destination: string,
  writeTemporary: (temporary: string) => Promise<void>,
  dependencies: AsyncReplaceDependencies & {
    syncDirectory?: boolean;
    open?: (path: string, flags: string) => Promise<SyncHandle>;
    /** A sibling of `destination` that nothing else uses. */
    temporary?: string;
  } = {},
): Promise<void> {
  const {
    syncDirectory = false,
    open: openDirectory = open,
    platform = process.platform,
    flush = true,
    temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`,
  } = dependencies;
  try {
    await writeTemporary(temporary);
    if (flush) {
      await syncAndClose(
        await retryWhileWindowsBusy(() => open(temporary, FLUSH_FLAGS), dependencies),
      );
    }
    await renameWithRetry(temporary, destination, dependencies);
    if (syncDirectory && platform !== "win32") {
      await syncAndClose(await openDirectory(dirname(destination), "r"));
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Create without replacing an existing entry. True means this creator won.
 * Hard links publish complete, flushed bytes. Failed direct writes remove
 * their new entry; a crash during a direct write can still leave it cut off.
 * Node cannot open directories for fsync on Windows.
 */
export async function atomicCreateFile(
  destination: string,
  data: string,
  mode: number,
  {
    open: openFile = open,
    link: publish = link,
    allowDirectWrite = false,
    platform = process.platform,
    temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`,
  }: Pick<DurableFileOperations, "open" | "platform"> & {
    link?: (source: string, destination: string) => Promise<void>;
    allowDirectWrite?: boolean;
    /** A sibling of `destination` that nothing else uses. */
    temporary?: string;
  } = {},
): Promise<boolean> {
  try {
    await writeAndFlush(await openFile(temporary, "wx", mode), data);
    let created = true;
    try {
      await publish(temporary, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        created = false;
      } else {
        if (!allowDirectWrite) throw error;
        let handle;
        try {
          handle = await openFile(destination, "wx", mode);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          created = false;
        }
        if (handle) {
          try {
            await writeAndFlush(handle, data);
          } catch (error) {
            await rm(destination, { force: true }).catch(() => undefined);
            throw error;
          }
        }
      }
    }
    await rm(temporary).catch(() => undefined);
    if (platform !== "win32") {
      await syncAndClose(await openFile(dirname(destination), "r"));
    }
    return created;
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
