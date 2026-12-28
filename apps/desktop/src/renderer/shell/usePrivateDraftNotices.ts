import { useCallback, useEffect, useRef } from "react";
import type {
  ActOnPrivateDraftResult,
  PrivateDraft,
  PrivateDraftAction,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { formatStorage } from "../settings/CloudUsageRow";
import { formatDayClock } from "../time";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import type { useShellError } from "./useShellError";

const KIND = "private-draft";
const READ_ERROR = "private-draft-list";
const SUMMARY = "private-draft-summary";
const rowOf = (key: string) => `private-draft:${key}`;
const outcomeOf = (key: string) => `private-draft-outcome:${key}`;

// What one owner of one workspace may see. A new sign-in, account or workspace
// starts another, and answers for the old one change nothing.
interface Scope {
  workspaceId: string;
  // By key, since main gives a draft a new id each time it lists.
  drafts: Map<string, PrivateDraft>;
  busy: Map<string, PrivateDraftAction>;
  // Drafts already shown. One that returns after a failed read has no toast.
  shown: Set<string>;
  // Lists and actions run one at a time, so no list replaces the ids an open
  // dialog is working with.
  queue: Promise<void>;
  refreshQueued: boolean;
}

const newScope = (workspaceId: string): Scope => ({
  workspaceId,
  drafts: new Map(),
  busy: new Map(),
  shown: new Set(),
  queue: Promise.resolve(),
  refreshQueued: false,
});

function byKey(drafts: readonly PrivateDraft[]): Map<string, PrivateDraft> {
  const keyed = new Map<string, PrivateDraft>();
  for (const draft of drafts) {
    const facts = [draft.path, draft.keptAtMs, draft.bytes];
    let copy = 0;
    while (keyed.has(JSON.stringify([...facts, copy]))) copy += 1;
    keyed.set(JSON.stringify([...facts, copy]), draft);
  }
  return keyed;
}

type Answer = { ok: true; drafts: readonly PrivateDraft[] } | { ok: false; error: unknown };

type Outcome = { tone?: "success" | "warning"; title?: string; message: string };

function outcomeWords(
  status: ActOnPrivateDraftResult["status"],
  action: PrivateDraftAction,
  path: string,
): Outcome | null {
  switch (status) {
    case "saved":
      return {
        tone: "success",
        message: `Saved a copy of your version of ${path}. dohc still keeps the original until you discard it.`,
      };
    case "discarded":
      return { tone: "success", message: `Discarded your kept version of ${path}.` };
    case "cancelled":
      return null;
    case "changed":
      return {
        tone: "warning",
        message: `Your kept version of ${path} changed or is no longer listed, so dohc did nothing. Check Notices before you try again.`,
      };
    case "unavailable":
      return {
        message: `dohc could not ${action === "saveAs" ? "save" : "discard"} your kept version of ${path} right now. Nothing changed.`,
      };
    case "uncertain":
      return action === "saveAs"
        ? {
            tone: "warning",
            title: "Check whether your copy was saved",
            message: `dohc could not confirm that it saved your version of ${path}. Look in the folder you chose before you save it again. dohc did not discard the original.`,
          }
        : {
            tone: "warning",
            title: "Check your kept version",
            message: `dohc could not confirm what happened to your version of ${path}. If you chose to save a copy, look in the folder you chose.`,
          };
  }
}

/**
 * One Notices row for each completed save a pull replaced or removed, which
 * dohc keeps privately on this computer for the account that made it. Save As
 * opens main's dialog; Discard opens main's warning. Main owns every proof,
 * path and file step: this hook only shows what main lists for this window.
 * Rows go as soon as the account, workspace or a read of the list changes
 * who may see them. Returns a refresh for workspace activity.
 */
export function usePrivateDraftNotices(
  input: {
    workspaceId: string;
    rootPath: string;
    enabled: boolean;
    // Null or absent while signed out or unread, so only a session event says
    // the person signed out.
    sessionKey: string | null | undefined;
    sync: WorkspaceSummary["sync"];
    lastSyncedAtMs: number | null | undefined;
  } & Pick<ReturnType<typeof useShellError>, "reportShellFailure" | "clearIdentity" | "clearKind">,
): () => void {
  const { workspaceId, rootPath, enabled, sessionKey, sync, lastSyncedAtMs, clearKind } = input;
  // The newest read's answer, or null when that read was dropped.
  const answer = useRef<Answer | null>(null);
  const { retry } = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, rootPath]),
    manual: true,
    load: async (signal) => {
      try {
        const { drafts } = await bridge().listPrivateDrafts({ workspaceId });
        if (!signal.aborted) answer.current = { ok: true, drafts };
      } catch (error) {
        if (!signal.aborted) answer.current = { ok: false, error };
      }
    },
  });
  const latest = useRef({ ...input, retry });
  latest.current = { ...input, retry };
  const scope = useRef<Scope | null>(null);
  const account = useRef<string | null | undefined>(undefined);
  const accountChanging = useRef(false);

  const refresh = useCallback((): void => {
    const mine = scope.current;
    if (!mine || mine.refreshQueued || accountChanging.current) return;
    mine.refreshQueued = true;
    enqueue(mine, async () => {
      mine.refreshQueued = false;
      await load(mine);
    });

    function isCurrent(asked: Scope): boolean {
      return scope.current === asked;
    }

    function enqueue(asked: Scope, job: () => Promise<void>): void {
      asked.queue = asked.queue.then(async () => {
        if (isCurrent(asked)) await job();
      });
    }

    // False when the list could not be read, or no longer matters.
    async function load(asked: Scope): Promise<boolean> {
      if (accountChanging.current) return false;
      answer.current = null;
      await latest.current.retry();
      // The ready event that ends an account change reads again.
      if (!isCurrent(asked) || accountChanging.current) return false;
      const read = answer.current as Answer | null;
      if (!read) return false;
      if (!read.ok) {
        // Without an answer, nothing says this window may still see them.
        show(asked, new Map());
        latest.current.reportShellFailure({
          identity: READ_ERROR,
          kind: KIND,
          message:
            "dohc could not check for versions it kept when another computer’s changes arrived.",
          cause: read.error,
          repeat: true,
          retry: refresh,
        });
        return false;
      }
      latest.current.clearIdentity(READ_ERROR);
      show(asked, byKey(read.drafts));
      return true;
    }

    function show(asked: Scope, next: Map<string, PrivateDraft>): void {
      const before = asked.drafts;
      asked.drafts = next;
      for (const key of before.keys()) if (!next.has(key)) latest.current.clearIdentity(rowOf(key));
      if (next.size === 0) latest.current.clearIdentity(SUMMARY);
      const added = [...next.keys()].filter((key) => !before.has(key));
      const arrived = added.filter((key) => !asked.shown.has(key));
      for (const key of arrived) asked.shown.add(key);
      const toast = arrived.length === 1 ? arrived[0] : undefined;
      for (const key of added) file(asked, key, key !== toast);
      if (arrived.length > 1)
        latest.current.reportShellFailure({
          identity: SUMMARY,
          kind: KIND,
          tone: "warning",
          message: `dohc kept ${arrived.length} of your versions when changes from another computer arrived. Save or discard each one in Notices.`,
        });
    }

    function file(asked: Scope, key: string, quiet: boolean): void {
      const draft = asked.drafts.get(key);
      if (!draft) return;
      const running = asked.busy.get(key);
      latest.current.reportShellFailure({
        identity: rowOf(key),
        kind: KIND,
        tone: "warning",
        quiet,
        title: `Kept your version of ${draft.path}`,
        message:
          "A change from another computer replaced or removed this file. Your version is only on this computer. Save a copy where you want it.",
        rows: [`${formatDayClock(draft.keptAtMs)}, ${formatStorage(draft.bytes)}`],
        noDismiss: true,
        target: { to: "file", path: draft.path },
        action: {
          label: "Save As…",
          run: () => act(asked, key, "saveAs"),
          additional: [{ label: "Discard…", run: () => act(asked, key, "discard") }],
          ...(running ? { busy: running === "saveAs" ? 0 : 1 } : {}),
        },
      });
    }

    function act(asked: Scope, key: string, action: PrivateDraftAction): void {
      const path = asked.drafts.get(key)?.path;
      if (!isCurrent(asked) || path === undefined || asked.busy.has(key)) return;
      asked.busy.set(key, action);
      latest.current.clearIdentity(outcomeOf(key));
      file(asked, key, true);
      enqueue(asked, async () => {
        // The id the row was drawn with may have expired.
        const listed = await load(asked);
        if (!isCurrent(asked)) return;
        const id = listed ? asked.drafts.get(key)?.id : undefined;
        let status: ActOnPrivateDraftResult["status"] = listed ? "changed" : "unavailable";
        let cause: unknown;
        if (id !== undefined) {
          try {
            ({ status } = await bridge().actOnPrivateDraft({
              workspaceId: asked.workspaceId,
              id,
              action,
            }));
          } catch (error) {
            // Main may have failed after its last file step.
            status = "uncertain";
            cause = error;
          }
          if (!isCurrent(asked)) return;
        }
        asked.busy.delete(key);
        file(asked, key, true);
        const words = outcomeWords(status, action, path);
        if (words)
          latest.current.reportShellFailure({
            ...words,
            identity: outcomeOf(key),
            kind: KIND,
            ...(cause === undefined ? {} : { cause }),
          });
        if (id !== undefined) await load(asked);
      });
    }
  }, []);

  // Drops every row and pending answer, then starts over if a workspace shows.
  const restart = useCallback((): void => {
    if (!scope.current) return;
    scope.current = newScope(scope.current.workspaceId);
    latest.current.clearKind(KIND);
  }, []);

  useEffect(
    () =>
      bridge().onCloudSessionChanged((event) => {
        const changed = account.current !== event.sessionKey;
        account.current = event.sessionKey;
        accountChanging.current = event.phase === "changing";
        if (changed) restart();
        if (event.phase === "ready") refresh();
      }),
    [refresh, restart],
  );

  useEffect(() => {
    if (!sessionKey) return;
    const changed = account.current !== undefined && account.current !== sessionKey;
    account.current = sessionKey;
    if (!changed) return;
    restart();
    refresh();
  }, [sessionKey, refresh, restart]);

  useEffect(() => {
    if (!enabled) return;
    scope.current = newScope(workspaceId);
    return () => {
      scope.current = null;
      clearKind(KIND);
    };
  }, [enabled, workspaceId, rootPath, clearKind]);

  // The first read, then one after each sync pass, which may have kept a draft
  // after its file change was announced.
  useEffect(() => {
    if (enabled) refresh();
  }, [enabled, workspaceId, rootPath, sync, lastSyncedAtMs, refresh]);

  return refresh;
}
