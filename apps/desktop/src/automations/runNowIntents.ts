import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { atomicReplaceFile, retryWhileWindowsBusy } from "../atomicReplaceFile";
import { dirname } from "node:path";
import type { NoticeRef } from "../ipc/bridgeContract";

// A Run now this computer began: saved before the notice's dismissal, and
// taken away once the run's claim exists or the relay says another computer
// won. A crash between the dismissal and the claim leaves it here, and the
// next start resumes it, whether or not the notice still shows.

export interface RunNowIntent {
  notice: NoticeRef;
  // The signed-in account whose notice list it came from, or null.
  account: string | null;
  workspaceId: string;
  automationId: string;
}

function isIntent(value: unknown): value is RunNowIntent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { notice, account, workspaceId, automationId } = value as Record<string, unknown>;
  if (!notice || typeof notice !== "object") return false;
  const { store, noticeId } = notice as Record<string, unknown>;
  return (
    (store === "local" || store === "account") &&
    typeof noticeId === "string" &&
    noticeId.length > 0 &&
    (account === null || typeof account === "string") &&
    typeof workspaceId === "string" &&
    workspaceId.length > 0 &&
    typeof automationId === "string" &&
    automationId.length > 0
  );
}

export function createRunNowIntents(file: string) {
  // Writes go one at a time, so the last one lands last.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };
  // A missing file holds none. One that could not be read throws, so a save
  // never replaces it. A damaged one is set aside.
  const read = async (): Promise<RunNowIntent[]> => {
    let raw: string;
    try {
      raw = await retryWhileWindowsBusy(() => readFile(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(isIntent);
    } catch {
      // Set aside below.
    }
    await rename(file, `${file}.damaged`);
    console.warn(`[desktop] Run now: ${file} was damaged and was moved aside.`);
    return [];
  };
  const write = async (intents: RunNowIntent[]) => {
    await mkdir(dirname(file), { recursive: true });
    await atomicReplaceFile(file, (temporary) =>
      writeFile(temporary, `${JSON.stringify(intents)}\n`),
    );
  };
  const same = (left: NoticeRef, right: NoticeRef) =>
    left.store === right.store && left.noticeId === right.noticeId;

  return {
    list: () => serial(read),
    save: (intent: RunNowIntent) =>
      serial(async () =>
        write([...(await read()).filter((kept) => !same(kept.notice, intent.notice)), intent]),
      ),
    remove: (notice: NoticeRef) =>
      serial(async () => write((await read()).filter((kept) => !same(kept.notice, notice)))),
  };
}
