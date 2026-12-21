import type {
  OwnerLiveQuarantine,
  SaveOwnerLiveRecoveryCopyResult,
  StopOwnerLiveDocumentResult,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";

// What a live-editing Notice's Try again did: how many it tried, and each
// one that failed, named by its file.
export interface LiveTryAgain {
  tried: number;
  failed: { names: readonly string[]; error: unknown }[];
  // What a step that worked tells the person, such as where a copy is.
  told?: LiveTold[];
  // The files whose step the answer says did what it set out to.
  done?: string[];
}
export type LiveTold =
  | { tone: "success"; message: string; open: string }
  | { tone: "warning"; message: string; paths: readonly string[] };

/**
 * Resumes live editing for each of the owner's documents the server offers a
 * Resume for and gives a reason, as a Notice does. A document its owner
 * stopped stays stopped, and one released without a reason starts again when
 * it is opened.
 */
export async function resumeLiveEditing(workspaceId: string): Promise<LiveTryAgain> {
  const result: LiveTryAgain = { tried: 0, failed: [], done: [] };
  // Each page repeats the live documents ahead of its retired ones.
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await bridge().listOwnerLiveDocuments({
      workspaceId,
      ...(cursor ? { retiredAfter: cursor } : {}),
    });
    for (const document of page.documents) {
      if (!document.canResume || !document.reason || document.stopped || document.stopping)
        continue;
      if (seen.has(document.path)) continue;
      seen.add(document.path);
      result.tried += 1;
      try {
        const answer = await bridge().resumeOwnerLiveDocument({ workspaceId, path: document.path });
        // An ended document stays off: it moved or was replaced since the list.
        if (!answer.ended) result.done!.push(document.path);
      } catch (error) {
        result.failed.push({ names: [document.path], error });
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  return result;
}

/** Starts live editing again for each share the server refused it for. */
export async function retryLiveShares(workspaceId: string): Promise<LiveTryAgain> {
  const result: LiveTryAgain = { tried: 0, failed: [] };
  let after: string | null = null;
  do {
    const page = await bridge().listOwnerLiveRefusals({
      workspaceId,
      ...(after ? { after } : {}),
    });
    for (const refusal of page.refusals) {
      result.tried += 1;
      try {
        await bridge().retryOwnerLiveShare({ workspaceId, shareId: refusal.shareId });
      } catch (error) {
        result.failed.push({ names: refusal.paths, error });
      }
    }
    after = page.nextCursor;
  } while (after);
  return result;
}

// A page whose edits the server refused can try them again unless a Try
// again already waits or the server keeps them in an earlier copy of the
// workspace. Only a Stop of edits this computer keeps puts them in the file:
// edits the server keeps stay there.
export const canRetryRefused = (row: OwnerLiveQuarantine): boolean =>
  !row.earlier &&
  (row.recovery === "paused" || row.recovery === "copied" || row.recovery === "unreadable");
export const canStopRefused = (row: OwnerLiveQuarantine): boolean =>
  row.storedOn === "this-computer" && row.recovery === "paused";
// A Stop took these edits but could not write them to the file: it can try
// writing them again, unless it cannot, and save a copy next to the file.
export const unwrittenKeptEdits = (row: OwnerLiveQuarantine): boolean =>
  row.storedOn === "this-computer" &&
  !row.saveOnly &&
  (row.recovery === "not-written" || row.recovery === "cannot-write");
// Of those, a Stop can try writing these to the file again.
export const canWriteKeptEditsAgain = (row: OwnerLiveQuarantine): boolean =>
  unwrittenKeptEdits(row) && row.recovery === "not-written";

// Runs `step` for each row `takes`, naming each one that fails by its file,
// and each one whose answer says it `worked`.
async function eachRow(
  rows: readonly OwnerLiveQuarantine[],
  takes: (row: OwnerLiveQuarantine) => boolean,
  step: (row: OwnerLiveQuarantine) => Promise<unknown>,
  tell?: (row: OwnerLiveQuarantine, answer: unknown) => LiveTold,
  worked: (answer: unknown) => boolean = () => true,
): Promise<LiveTryAgain> {
  const result: LiveTryAgain = { tried: 0, failed: [], told: [], done: [] };
  for (const row of rows.filter(takes)) {
    result.tried += 1;
    try {
      const answer = await step(row);
      if (worked(answer)) result.done!.push(row.path);
      if (tell) result.told!.push(tell(row, answer));
    } catch (error) {
      result.failed.push({ names: [row.path], error });
    }
  }
  return result;
}

/** Sends each refused page's kept edits to the server again. */
export const retryRefusedEdits = (workspaceId: string, rows: readonly OwnerLiveQuarantine[]) =>
  eachRow(rows, canRetryRefused, (row) =>
    bridge().retryOwnerLiveQuarantine({
      workspaceId,
      objectId: row.objectId,
      incident: row.incident,
    }),
  );

/** Stops live editing for each refused page this computer keeps the edits for, which puts them in the file. */
export const stopRefusedPages = (workspaceId: string, rows: readonly OwnerLiveQuarantine[]) =>
  eachRow(rows, canStopRefused, (row) =>
    bridge().stopOwnerLiveDocument({ workspaceId, path: row.path, objectId: row.objectId }),
  );

/** Tries again to write the kept edits a Stop took into each page's file. Only "recovered" says it wrote them. */
export const writeKeptEditsAgain = (workspaceId: string, rows: readonly OwnerLiveQuarantine[]) =>
  eachRow(
    rows,
    canWriteKeptEditsAgain,
    (row) =>
      bridge().stopOwnerLiveDocument({
        workspaceId,
        path: row.path,
        again: { objectId: row.objectId, recovery: "not-written" },
      }),
    undefined,
    (answer) => (answer as StopOwnerLiveDocumentResult).keptEdits === "recovered",
  );

/** Saves a copy of the kept edits next to each page's file a Stop could not write. */
export const saveKeptEditsCopy = (workspaceId: string, rows: readonly OwnerLiveQuarantine[]) =>
  eachRow(
    rows,
    unwrittenKeptEdits,
    (row) =>
      bridge().saveOwnerLiveRecoveryCopy({ workspaceId, path: row.path, incident: row.incident }),
    (row, answer) => savedCopyTold(row.path, answer as SaveOwnerLiveRecoveryCopyResult),
  );

// Where a saved copy is. Without a readable copy the edits are in a package
// in .dohc/local, which dohc does not open as a file, so the row names it.
// Unless dohc still keeps the edits, the package is their only record, so it
// is not called a copy.
export function savedCopyTold(path: string, saved: SaveOwnerLiveRecoveryCopyResult): LiveTold {
  const kept =
    saved.keptEdits === "copied"
      ? " The server can now release your kept edits."
      : saved.keptEdits === "kept"
        ? ` Your kept edits stay ${saved.storedOn === "server" ? "on the server" : "on this computer"}.`
        : "";
  const copy = saved.copyPath;
  if (copy === null) {
    const them = saved.keptEdits === "kept" ? "A copy of them is" : "They are";
    return {
      tone: "warning",
      message: `dohc could not make a readable copy of your kept edits for ${path}. ${them} saved on this computer, in the file below.${kept}`,
      paths: [saved.packagePath],
    };
  }
  const slash = copy.lastIndexOf("/");
  const folder = slash < 0 ? "the workspace folder" : copy.slice(0, slash);
  const listed =
    saved.notInNote === 0
      ? ""
      : saved.notInNote === 1
        ? " 1 edit did not fit in the note and is listed at the end."
        : ` ${saved.notInNote} edits did not fit in the note and are listed at the end.`;
  return {
    tone: "success",
    message: `Saved a recovery copy of ${path} in ${folder}.${listed}${kept}`,
    open: copy,
  };
}
