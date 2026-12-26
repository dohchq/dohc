import type { CloudSyncFailure } from "./relaySyncEngine";

/** A stale placement refusal identifies the batch, not which entry changed. */
export class IncomingFileChangedError extends Error {
  constructor(files: readonly { path: string }[], cause: unknown) {
    const changed =
      files.length === 1
        ? `${files[0]!.path.replace(/\s+/g, " ")} changed during sync`
        : `A file changed while dohc was syncing ${files.length} files`;
    super(`${changed}. Finish saving your changes. dohc will keep trying to sync this workspace.`, {
      cause,
    });
  }
}

/** The server answered, and doesn't have this workspace for the signed-in account. */
export const NOT_ON_SERVER = "This server doesn't have this workspace for your account.";

// The engine stops receiving once changes waiting on a record's open conflict
// reach their limit. Its refusal is three sentences, then the counts in
// parentheses for a report.
const CONFLICT_WAIT_LIMIT = "DaemonRefusalError: conflict-wait-limit: ";
const CONFLICT_WAIT_LIMIT_END = "Resolve the conflict to receive changes again.";

// A failed sync pass, as both a person and an agent read it: a stable code and
// one account of it. Neither claims this computer's copy is saved.
export function syncFailureWords(failure: Pick<CloudSyncFailure, "cause" | "detail">): {
  code: CloudSyncFailure["cause"] | "conflict-wait-limit";
  message: string;
} {
  if (failure.cause === "claim-refused" || failure.cause === "files-blocked")
    return { code: failure.cause, message: failure.detail };
  if (failure.detail.startsWith(CONFLICT_WAIT_LIMIT)) {
    const sentences = failure.detail.slice(CONFLICT_WAIT_LIMIT.length);
    const end = sentences.indexOf(CONFLICT_WAIT_LIMIT_END);
    return {
      code: "conflict-wait-limit",
      message: end < 0 ? sentences : sentences.slice(0, end + CONFLICT_WAIT_LIMIT_END.length),
    };
  }
  return {
    code: failure.cause,
    message:
      failure.cause === "server-busy"
        ? "The server is busy. dohc will keep trying to sync this workspace."
        : failure.cause === "server-unreachable"
          ? "dohc could not reach the server. Check your connection."
          : failure.cause === "workspace-unavailable"
            ? `${NOT_ON_SERVER} dohc will keep trying to sync.`
            : failure.cause === "limit-reached"
              ? "dohc can't send new changes because this account or home reached a limit on the server. Changes from your other devices still arrive. Your existing work stays readable and exportable."
              : "dohc could not sync this workspace. Try again.",
  };
}
