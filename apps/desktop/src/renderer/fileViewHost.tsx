import { createContext, useContext } from "react";
import type { OwnerLiveQuarantine, SyncStatusResult } from "../ipc/bridgeContract";
import type { AboutNotices } from "./workbench/AccessStatus";

// What the home around a file view knows about its files from its status
// reads, so each view looks up its own path and its callers pass nothing. The
// canvas provides it for the home it runs. A view of another workspace gets
// none.
export type FileViewHost = {
  workspaceId: string;
  // Notes whose live edits can't reach the server: too many wait ("full"), or
  // the server refused them and still holds them ("refused"). Their editors
  // stay read-only rather than set each keystroke aside.
  liveEditingPaused: ReadonlyMap<string, "refused" | "full">;
  retryablePages: ReadonlySet<string>;
  retryRefused: (path: string) => void;
  // Pages a live-editing step runs on: their own Try again reads as working.
  busyPages: ReadonlySet<string>;
  // Notes a share shows that the server has no file for yet.
  pendingShare: ReadonlySet<string>;
  // Notes capture holds because the editor can't keep their Markdown as
  // written, and the retry that asks capture to try them again.
  captureHeld: ReadonlySet<string>;
  retryHeldCapture: (path: string) => void;
  // Whether History records here, so a page can mark another hand's latest
  // change, and where a mark's full change opens.
  historyEnabled: boolean;
  openMomentDiff: (momentId: string, path: string) => void;
  // Opens a table in the file dialog, leaving canvas placements alone.
  openTable?(path: string, tableId: string): boolean;
  // Where a page reports that it could not read its marks.
  markNotices: AboutNotices;
};

const FileViewHostContext = createContext<FileViewHost | null>(null);
export const FileViewHostProvider = FileViewHostContext.Provider;

export function useFileViewHost(workspaceId: string): FileViewHost | null {
  const host = useContext(FileViewHostContext);
  return host?.workspaceId === workspaceId ? host : null;
}

// Whether a refused queue in each state still holds the note's current edits.
// A finished Stop has released the note; a row that was not written says
// whether the note is live itself. A new state fails to compile here until
// someone decides.
const HOLDS = {
  paused: true,
  // A recovery copy is saved, and the server still holds the queue.
  copied: true,
  retrying: true,
  stopping: true,
  unreadable: true,
  "not-written": false,
  "cannot-write": false,
} as const satisfies Record<OwnerLiveQuarantine["recovery"], boolean>;

// A row kept after a restore, or in an earlier copy of the workspace, holds
// none of the note's current edits.
export function queueHoldsNote(row: OwnerLiveQuarantine): boolean {
  return !row.saveOnly && !row.earlier && HOLDS[row.recovery];
}

// A refused queue wins over a full one for the same note.
export function liveEditingPausedEntries(
  paused: SyncStatusResult["ownerLivePausedPaths"],
  quarantines: SyncStatusResult["ownerLiveQuarantines"],
): Array<[string, "refused" | "full"]> {
  return [
    ...(paused ?? []).map((path): [string, "full"] => [path, "full"]),
    ...(quarantines ?? [])
      .filter(queueHoldsNote)
      .map((row): [string, "refused"] => [row.path, "refused"]),
  ];
}
