import { filesystemSpace } from "./relaySnapshot";
import { SecondCopyTakenError } from "./secondCopyLog";
import { SecondCopyProblem } from "./secondCopyStart";
import { serverLogLine } from "./serverLogWords";
import type { SyncRelayStorage } from "./storage/types";
import { RelayHistoryChangedError } from "./storage/writeOwner";

const CHECK_EVERY_MS = 60_000;
/** SQLITE_CORRUPT and SQLITE_NOTADB. A restart would write more to a damaged database. */
const damaged = (error: unknown) =>
  error instanceof Error &&
  "errcode" in error &&
  typeof error.errcode === "number" &&
  [11, 26].includes(error.errcode & 255);

/**
 * After a write whose outcome is uncertain, storage refuses everything for the life of the process, and only a start
 * settles that write. This exits so the restart policy starts the relay again. It waits until every folder has room,
 * because on a full disk small writes can pass between the ones that fail, which hides the trouble, and a start fails.
 */
export function restartAfterFailedWrite(options: {
  storage: Pick<SyncRelayStorage, "unavailable" | "failure">;
  folders: readonly string[];
  shuttingDown(): boolean;
  exit?: () => void;
  checkEveryMs?: number;
  space?: typeof filesystemSpace;
}): void {
  const { storage, folders, shuttingDown } = options,
    exit = options.exit ?? (() => process.exit(1)),
    space = options.space ?? filesystemSpace;

  const folderWithoutRoom = async () => {
    for (const folder of folders) {
      try {
        const disk = await space(folder);
        const needed = Math.min(100e6, disk.total / 10);
        if (disk.free < needed)
          return {
            about: folder,
            words: `${folder} has ${Math.floor(disk.free / 1e6)} MB free and needs ${Math.ceil(needed / 1e6)} MB. Make room on its disk.`,
          };
      } catch (error) {
        // A folder that is not there may never come back. The next start makes it or says what is missing.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        return {
          about: `unreadable ${folder}`,
          words: `The free space of ${folder} cannot be read (${serverLogLine(error)}). Check its disk.`,
        };
      }
    }
    return undefined;
  };

  const stopped = () => {
    const error = storage.failure;
    // Closing storage at shutdown also makes it unavailable.
    if (error === undefined || shuttingDown()) return;
    if (error instanceof SecondCopyTakenError) {
      console.error(
        `[sync-relay] ${error.message} Syncing stays stopped. Find out which server should go on before you restart this one.`,
      );
      return;
    }
    if (error instanceof SecondCopyProblem) {
      console.error(`[sync-relay] ${error.message} Syncing stays stopped.`);
      return;
    }
    if (error instanceof RelayHistoryChangedError) {
      console.error(
        "[sync-relay] Something else changed the relay's database or its continuity record. Syncing stays stopped. Find and stop any other relay that uses these files before you restart this one.",
      );
      return;
    }
    if (damaged(error)) {
      console.error(
        `[sync-relay] The relay's database is damaged (${serverLogLine(error)}). Syncing stays stopped. Follow docs/how-to/self-host-recovery.md.`,
      );
      return;
    }
    console.error(
      `[sync-relay] A write failed (${serverLogLine(error)}). Syncing is stopped until the relay restarts.`,
    );
    let reported: string | undefined;
    const check = async () => {
      const problem = await folderWithoutRoom();
      if (shuttingDown()) return;
      if (problem === undefined) {
        console.error(
          "[sync-relay] Exiting so the relay can restart. If nothing restarts it, start it again.",
        );
        exit();
        return;
      }
      if (reported !== problem.about)
        console.error(`[sync-relay] ${problem.words} The relay restarts after that.`);
      reported = problem.about;
      schedule();
    };
    const schedule = () => setTimeout(() => void check(), options.checkEveryMs ?? CHECK_EVERY_MS);
    schedule();
  };
  if (storage.unavailable.aborted) stopped();
  else storage.unavailable.addEventListener("abort", stopped, { once: true });
}
