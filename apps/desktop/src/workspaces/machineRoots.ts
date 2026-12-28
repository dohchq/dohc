import { createHash } from "node:crypto";
import { realpath, readdir } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Every dohc profile on this Windows computer agrees here on which folders are
// becoming workspaces, so a private save can't land in one. Profiles share no
// folder, so nothing here lives in userData.
//
// Both the lock and the reservations are named pipes. Windows lets one process
// own a pipe name, shows every process the names, and drops a name when its
// process ends, so a crash leaves nothing to clean up. Another program can take
// a name, which only makes dohc refuse.
//
// Lock order: a workspace lease first, then this lock. Take no lease inside it.

const PIPES = "\\\\.\\pipe\\";
const NAMESPACE = "dohc-roots-v1";
const LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 25;

export class MachineRootsError extends Error {
  override name = "MachineRootsError";
  readonly code: "busy" | "unavailable";

  constructor(code: MachineRootsError["code"], cause?: unknown) {
    super(
      code === "busy"
        ? "Another dohc window is changing folders on this computer. Try again."
        : "dohc could not check for other dohc windows on this computer. Restart dohc, then try again.",
      { cause },
    );
    this.code = code;
  }
}

export interface MachineRoots {
  /** Runs `work` while no other dohc process makes a workspace folder or saves a private copy. */
  withLock<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Folders passed to `reserve` count as workspaces on this computer until
   * `work` ends. Reserve a folder before making it.
   */
  withReservations<T>(
    work: (reserve: (rootPath: string) => Promise<void>) => Promise<T>,
  ): Promise<T>;
  /** Whether any of these real folders is reserved. Ask while holding the lock. */
  anyReserved(realFolders: readonly string[]): Promise<boolean>;
}

/** One spelling for every way Windows accepts the same path. */
export function foldWindowsPath(path: string): string {
  const parts = win32.normalize(path).split("\\");
  return parts
    .map((part, index) => (index === 0 ? part : part.replace(/[. ]+$/u, "")))
    .filter((part, index) => index === 0 || part !== "")
    .join("\\")
    .toLowerCase();
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Where a folder is, or will be once it is made. Links above it are followed. */
async function realPlace(path: string): Promise<string> {
  const missing: string[] = [];
  for (let at = win32.resolve(path); ; at = win32.dirname(at)) {
    try {
      return win32.join(await realpath(at), ...missing);
    } catch (error) {
      if (!isMissing(error) || win32.dirname(at) === at) throw error;
      missing.unshift(win32.basename(at));
    }
  }
}

/** Null when another process owns the name. */
function ownPipe(name: string): Promise<Server | null> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(null);
      else reject(new MachineRootsError("unavailable", error));
    });
    server.listen(PIPES + name, () => {
      server.unref();
      resolve(server);
    });
  });
}

const closePipe = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

export function createMachineRoots(
  options: { platform?: NodeJS.Platform; namespace?: string; waitMs?: number } = {},
): MachineRoots {
  const { platform = process.platform, namespace = NAMESPACE, waitMs = LOCK_WAIT_MS } = options;
  if (platform !== "win32") {
    return {
      withLock: (work) => work(),
      withReservations: (work) => work(async () => undefined),
      anyReserved: async () => false,
    };
  }

  const reservedName = (realFolder: string) =>
    `${namespace}-root-${createHash("sha256").update(foldWindowsPath(realFolder)).digest("hex")}`;

  async function withLock<T>(work: () => Promise<T>): Promise<T> {
    const deadline = performance.now() + waitMs;
    let lock: Server | null;
    while ((lock = await ownPipe(`${namespace}-lock`)) === null) {
      if (performance.now() >= deadline) throw new MachineRootsError("busy");
      await delay(LOCK_RETRY_MS);
    }
    try {
      return await work();
    } finally {
      await closePipe(lock);
    }
  }

  return {
    withLock,
    async withReservations(work) {
      const held: Server[] = [];
      try {
        return await work(async (rootPath) => {
          const name = reservedName(await realPlace(rootPath));
          // Two profiles can want the same folder. Making it settles who gets it.
          await withLock(async () => {
            for (let copy = 0; ; copy += 1) {
              const server = await ownPipe(`${name}-${copy}`);
              if (server === null) continue;
              held.push(server);
              return;
            }
          });
        });
      } finally {
        await Promise.all(held.map(closePipe));
      }
    },
    async anyReserved(realFolders) {
      const wanted = new Set(realFolders.map(reservedName));
      const names = await readdir(PIPES).catch((error: unknown) => {
        throw new MachineRootsError("unavailable", error);
      });
      return names.some((name) => wanted.has(name.slice(0, name.lastIndexOf("-"))));
    },
  };
}

export const machineRoots = createMachineRoots();
