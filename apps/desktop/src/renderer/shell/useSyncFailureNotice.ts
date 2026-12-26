import { useCallback, useEffect, useRef, useState } from "react";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import { syncFailureWords } from "../../workspaces/syncFailureWords";

type SyncFailure = NonNullable<SyncStatusResult["syncFailure"]>;

export type SyncFailureNotice = {
  title?: string;
  message: string;
  detail: string;
  toast: boolean;
  // Trying again can't make room, so the row opens the account's usage.
  opensSettings?: boolean;
};

const COPY_FAILURE = "OutsideWriteCopyError: ";
// Windows: the engine refuses to replace a file whose own permissions it
// cannot read, rather than give the new copy the folder's.
const PERMISSIONS_NOT_KEPT = /^Error: Could not update (.+) on disk: permissions-not-kept$/;

// Neither message vouches for this machine's copy: a failed sync pass does
// not prove local writes are healthy, and each document shows its own save.
// A copy dohc could not keep has a title, then its next step and what dohc
// did with the file. Only a sync pass waits on the copy, so only it says so.
export function syncFailureNotice(
  failure: SyncFailure,
  limitWords: string | null = null,
): Pick<SyncFailureNotice, "title" | "message" | "opensSettings"> {
  if (failure.cause === "claim-refused") return { message: failure.detail };
  const unreadPermissions = PERMISSIONS_NOT_KEPT.exec(failure.detail)?.[1];
  if (unreadPermissions) {
    return {
      title: "dohc could not sync this workspace",
      message: `dohc could not read the permissions of ${unreadPermissions}, so it left the file as it was.\nIn Properties › Security › Advanced, give your account Read permissions.`,
    };
  }
  if (failure.detail.startsWith(COPY_FAILURE)) {
    const [title = "", next = "", left = ""] = failure.detail
      .slice(COPY_FAILURE.length)
      .split("\n");
    return { title, message: `${next}\n${left.replace(/\.$/, "")} and sync waits.` };
  }
  const words = syncFailureWords(failure);
  if (failure.cause === "limit-reached")
    return {
      title: "Server limit reached",
      message: limitWords ? `${limitWords} ${words.message}` : words.message,
      opensSettings: true,
    };
  return words.code === "conflict-wait-limit"
    ? { title: "dohc could not sync this workspace", message: words.message }
    : { message: words.message };
}

// A busy server is a state dohc fixes by itself. The title bar shows its ring
// at once, and the toast and row wait until the failure has lasted this long.
export const BUSY_SERVER_NOTICE_MS = 15_000;

// One failed pass, named the same way whether the retry's answer or the
// status reports it, so the two file one row. A reconnect retry changes the
// cause or detail without counting an attempt, and still needs a new key.
// The limit's figures arrive after the refusal, and refile the row.
function failedPassKey(failure: SyncFailure, limitWords: string | null): string {
  return `${failure.sinceMs}:${failure.attempts}:${failure.cause}:${failure.detail}:${limitWords ?? ""}`;
}

// What an outage can turn into that needs the person: room on the server, a
// server that came back without this home, or a file to close here.
const NEEDS_PERSON = new Set<SyncFailure["cause"]>([
  "limit-reached",
  "workspace-unavailable",
  "files-blocked",
]);

// Another file to close is news too: sync can stop at one file after another.
function newsOf(failure: SyncFailure): string {
  return failure.cause === "files-blocked" ? failure.detail : failure.cause;
}

// What one failure has already shown, per workspace, with the news it
// named. Module state, because the shell remounts on every workspace switch
// and a dismissed failure must not come back when the person returns.
const shownFailures = new Map<
  string,
  { sinceMs: number; toasted: boolean; dismissed: boolean; named: Set<string> }
>();

export function forgetSyncFailureNoticesForTests(): void {
  shownFailures.clear();
}

// A failed sync goes to the titlebar, a toast, and a Notices row at once,
// except a busy server's, whose toast and row wait out BUSY_SERVER_NOTICE_MS,
// and an unreachable server's, which has no toast: working offline is fine, and
// sync catches up by itself. A server busy as it comes back only changes the row.
// One failure toasts once, however many passes fail before it ends; later passes
// only update the row, unless they need the person for something new. A retry
// the person asked for that fails toasts again.
// Recovery clears the row and any open toast. Try again runs a pass now.
// Coming back online checks the server without a toast of its own.
export function useSyncFailureNotice(input: {
  workspaceId: string;
  // `undefined` while the status is still loading: unknown, not recovered.
  failure: SyncFailure | null | undefined;
  // How much of the limit the account uses, once its server says.
  limitWords?: string | null;
  retryCloudSync: (
    workspaceId: string,
    reason: "person" | "reconnect",
  ) => Promise<SyncStatusResult>;
  report: (notice: SyncFailureNotice, retry: () => void) => void;
  clear: () => void;
}): { retry: () => void; noteDismissed: () => void } {
  const { workspaceId, failure, retryCloudSync, report, clear } = input;
  const limitWords = failure?.cause === "limit-reached" ? (input.limitWords ?? null) : null;
  const limitWordsRef = useRef(limitWords);
  limitWordsRef.current = limitWords;
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  // A retry can answer after this shell unmounted on a workspace switch. Its
  // answer then belongs to no surface and must not touch what the next mount
  // reads.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const failureRef = useRef(failure);
  failureRef.current = failure;
  // The failed pass this mount last filed, and whether it toasted, so a
  // status read or a retry's answer that repeats it does not file it twice.
  const filedRef = useRef<{ key: string; toast: boolean } | null>(null);

  const retryRef = useRef<() => void>(() => undefined);
  const file = useCallback(
    (notice: SyncFailureNotice, key: string) => {
      filedRef.current = { key, toast: notice.toast };
      report(notice, () => retryRef.current());
    },
    [report],
  );

  const retry = useCallback(() => {
    const askedFor = workspaceRef.current;
    void retryCloudSync(askedFor, "person").then(
      (status) => {
        if (!mountedRef.current || workspaceRef.current !== askedFor) return;
        const next = status.syncFailure;
        if (!next) {
          shownFailures.delete(askedFor);
          filedRef.current = null;
          clear();
          return;
        }
        // The status already toasted this failed pass.
        const words = limitWordsRef.current;
        const key = failedPassKey(next, words);
        if (filedRef.current?.key === key && filedRef.current.toast) return;
        // The person asked and it failed: say so, whatever was shown before.
        const shown = shownFailures.get(askedFor);
        if (shown?.sinceMs === next.sinceMs) {
          shown.toasted = true;
          shown.dismissed = false;
          shown.named.add(newsOf(next));
        } else {
          shownFailures.set(askedFor, {
            sinceMs: next.sinceMs,
            toasted: true,
            dismissed: false,
            named: new Set([newsOf(next)]),
          });
        }
        file({ ...syncFailureNotice(next, words), detail: next.detail, toast: true }, key);
      },
      (error: unknown) => {
        if (!mountedRef.current || workspaceRef.current !== askedFor) return;
        file(
          {
            message: "dohc could not retry sync for this workspace.",
            detail: error instanceof Error ? error.message : String(error),
            toast: true,
          },
          "retry-request",
        );
      },
    );
  }, [clear, file, retryCloudSync]);
  retryRef.current = retry;

  const known = failure !== undefined;
  const sinceMs = failure?.sinceMs ?? null;
  const attempts = failure?.attempts ?? null;
  const cause = failure?.cause ?? null;
  const detail = failure?.detail ?? null;
  // Counts the ends of busy-server waits, so the effect below runs again.
  const [busyWaitsEnded, setBusyWaitsEnded] = useState(0);
  useEffect(() => {
    const current = failureRef.current;
    // A status still loading says nothing. Only a status with no failure
    // ends one, so a remount does not forget what was shown or dismissed.
    if (current === undefined) return;
    if (current === null) {
      shownFailures.delete(workspaceId);
      filedRef.current = null;
      clear();
      return;
    }
    // Refiling after a reconnect retry keeps the row in step and cannot
    // raise a toast, because the attempts did not grow.
    const key = failedPassKey(current, limitWords);
    if (filedRef.current?.key === key) return;
    // A failure that already shows its row changes it to the busy words now.
    if (
      current.cause === "server-busy" &&
      shownFailures.get(workspaceId)?.sinceMs !== current.sinceMs
    ) {
      const waitMs = current.sinceMs + BUSY_SERVER_NOTICE_MS - Date.now();
      if (waitMs > 0) {
        const timer = setTimeout(() => setBusyWaitsEnded((ended) => ended + 1), waitMs);
        return () => clearTimeout(timer);
      }
    }
    let shown = shownFailures.get(workspaceId);
    const listed = shown?.sinceMs === current.sinceMs;
    if (shown?.sinceMs !== current.sinceMs) {
      shown = { sinceMs: current.sinceMs, toasted: false, dismissed: false, named: new Set() };
      shownFailures.set(workspaceId, shown);
    }
    // An outage that ends this way is news, even to someone who dismissed the outage.
    if (NEEDS_PERSON.has(current.cause) && !shown.named.has(newsOf(current))) {
      shown.toasted = false;
      shown.dismissed = false;
    }
    shown.named.add(newsOf(current));
    if (shown.dismissed) return;
    const toast =
      !shown.toasted &&
      current.cause !== "server-unreachable" &&
      !(listed && current.cause === "server-busy");
    if (toast) shown.toasted = true;
    file({ ...syncFailureNotice(current, limitWords), detail: current.detail, toast }, key);
  }, [
    attempts,
    busyWaitsEnded,
    cause,
    clear,
    detail,
    file,
    known,
    limitWords,
    sinceMs,
    workspaceId,
  ]);

  // Back online: a failing sync tries now instead of waiting out the backoff,
  // and a healthy one asks its server for changes it may have missed. The
  // outcome arrives as status, like any automatic pass.
  useEffect(() => {
    const onOnline = () => {
      void retryCloudSync(workspaceRef.current, "reconnect").catch(() => undefined);
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [retryCloudSync]);

  const noteDismissed = useCallback(() => {
    const shown = shownFailures.get(workspaceRef.current);
    if (shown) shown.dismissed = true;
  }, []);

  return { retry, noteDismissed };
}
