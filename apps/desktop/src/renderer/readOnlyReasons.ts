import type { SharedDocumentOpenState } from "../ipc/sharedDocumentOpenState";
import type { UseEngineDoc } from "./collab/useEngineDoc";

// The save chip's shared title covers every kind of file, so a page says its own.
export const SHARED_REASON = "This page is shared with you to read.";
// The save chip's tooltip says the same when a person's access ends.
export const ACCESS_ENDED_REASON = "Your access to this page ended.";
// The chip's Try again finishes the replacement.
export const REPLACEMENT_FAILED_REASON =
  "dohc could not replace this page. Choose Try again to finish.";
export const CONNECTION_LOST_REASON =
  "dohc lost its live connection to this page. Choose Reopen to keep editing.";
export const LIVE_STOPPED_REASON =
  "Live editing stopped for this page. Choose Reopen to try again.";
// An edit dohc refused for good, once its set-aside row is dismissed.
export const NOT_SAVED_REASON = "dohc could not save this page. Choose Reopen to edit it again.";
// The server refused the document's edits and holds them. Live documents
// lists it in every such state, with Try again, Stop and Save recovery copy;
// a Notices row can be dismissed.
export const LIVE_EDITING_PAUSED_REASON =
  "Live editing is paused for this page. Open Live documents to continue.";
// Too many of its edits wait to reach the server. This ends by itself.
export const LIVE_EDITS_WAITING_REASON =
  "Live editing is paused until pending edits reach the server.";

// Why this session became read-only, beside any row it set aside, since no row
// says why. None when access ended, which has its own reason.
export function transitionReason(
  engine: Pick<UseEngineDoc, "readOnlyWhileEditing" | "readOnlyCause">,
): string | undefined {
  if (!engine.readOnlyWhileEditing) return undefined;
  if (engine.readOnlyCause === "lineage-failure") return REPLACEMENT_FAILED_REASON;
  if (engine.readOnlyCause === "reconnecting") return CONNECTION_LOST_REASON;
  if (engine.readOnlyCause === "live-stopped") return LIVE_STOPPED_REASON;
  return undefined;
}

const stopped = (reason: string): SharedDocumentOpenState => ({
  state: "failed",
  message: reason,
  reason,
});
const CONNECTION_LOST_OPEN = stopped("dohc lost its live connection to this page.");
const LIVE_STOPPED_OPEN = stopped("Live editing stopped for this page.");
const NOT_SAVED_OPEN = stopped("dohc could not save this page.");

export function editingStopped(
  engine: Pick<
    UseEngineDoc,
    "readOnlyWhileEditing" | "readOnlyCause" | "permanentFailureWhileEditing"
  >,
): SharedDocumentOpenState | null {
  if (engine.permanentFailureWhileEditing) return NOT_SAVED_OPEN;
  if (!engine.readOnlyWhileEditing) return null;
  if (engine.readOnlyCause === "reconnecting") return CONNECTION_LOST_OPEN;
  if (engine.readOnlyCause === "live-stopped") return LIVE_STOPPED_OPEN;
  return null;
}

// Why a page is read-only, one sentence for each reason. The source strip
// and the save chip's tooltip both say it. A cause with its own notice above
// the page, such as a lossy note, a truncated file or a deleted one, adds no
// sentence here, and a gone file's notice is the only reason given.
export function readOnlyReasons(causes: {
  gone: boolean;
  accessEnded: boolean;
  shared: boolean;
  transition: string | undefined;
  // Refused for good, with its set-aside row dismissed.
  notSaved: boolean;
  // Live editing is paused: the server refused its edits, or too many wait.
  livePaused: "refused" | "full" | undefined;
}): string[] {
  if (causes.gone) return [];
  const reasons = [
    causes.accessEnded ? ACCESS_ENDED_REASON : undefined,
    // Ended access says more than shared access.
    causes.shared && !causes.accessEnded ? SHARED_REASON : undefined,
    causes.transition,
    causes.notSaved ? NOT_SAVED_REASON : undefined,
    causes.livePaused === "refused"
      ? LIVE_EDITING_PAUSED_REASON
      : causes.livePaused === "full"
        ? LIVE_EDITS_WAITING_REASON
        : undefined,
  ];
  return reasons.filter((reason): reason is string => reason !== undefined);
}
