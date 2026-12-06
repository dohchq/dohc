import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isRefusalNoticeKind } from "../../notices/refusalNoticeKind";
import { sharingWords } from "@dohc/interface-words/sharing";
import type { AutomationControlsTarget } from "@dohc/workspace-contracts/relay";
import type {
  ChatDispatchFailedRun,
  GetRelayReceivedShareResult,
  NoticeRow,
  RelayShareReceivedRow,
  ShareAccess,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { shareLevel } from "../OpenSharedView";
import { useAutomationRetry } from "../collections/useAutomationRetry";
import { useRequestSequence } from "../useRequestSequence";
import { workspaceName } from "../Titlebar";
import type { SentNotice } from "../workbench/NoticeCenter";
import { inputCount } from "../ui/inputCount";
import type { ShellErrorKind, useShellError } from "./useShellError";
import type { useKeptTyping } from "./useKeptTyping";
import { withErrorWords } from "../../ipc/errorWords";
import {
  sentNoticeFolder,
  sentNoticePlace,
  serverRunOfNotice,
} from "../../notices/sentNoticePlace";
import {
  ACCESS_ENDED_NOTE,
  AUTOMATION_NOTICE_KINDS,
  opensControls,
  sentNoticeTarget,
  targetLookupFailedNote,
  type NoticeTarget,
} from "../../notices/noticeTarget";
import { sentNoticeRef, type SentNotices } from "./useSentNotices";
import {
  agentLinesScreenKey,
  chatOnScreen,
  messageOnScreen,
  watchChatsOnScreen,
} from "../workbench/chatsOnScreen";
import { directScreenKey } from "../workbench/directConversations";
import { DIRECT_NOTICE_KIND } from "../../notices/directNotices";

export const NOT_HERE_NOTE =
  "This workspace is not on this computer. Join it from Manage workspaces, then open this Notice again.";
export const NO_OWN_WORKSPACE_NOTE =
  "This opens in Chats inside one of your own workspaces. Create a workspace from Manage workspaces, then open this Notice again.";
// The lookup failures below go to the shell's errors with their cause and Try again.
export const SHARE_LOOKUP_FAILED_NOTE = "dohc could not open this share.";

// The shell's error for a notice whose Open failed. A later Open of the
// notice replaces it or takes it back.
const openErrorIdentity = (notice: NoticeRow) =>
  `sent-notice-open:${notice.store}:${notice.noticeId}`;

// Main dismisses a failed run's notice once its run is queued again.
const nothingToReread = () => undefined;

const SENT_NOTICES_LIST = "sent-notices-list";
const AGENT_RUN_RETRY_FAILED = "dohc could not start your agent's run again.";
const NO_FAILED_RUNS: ReadonlyMap<string, ChatDispatchFailedRun> = new Map();

// The run an agent run's notice names, when this computer ran it in this
// workspace.
function agentRunOfNotice(
  notice: NoticeRow,
  workspaceId: string,
): { threadId: string; runId: string } | null {
  const target = notice.target;
  return notice.kind === "agent-run" &&
    notice.postedHere &&
    notice.workspaceId === workspaceId &&
    target?.thread &&
    target.run
    ? { threadId: target.thread, runId: target.run }
    : null;
}

// A share a notice named, for the Open a share surface, and the notice's
// file, to open once the share is added. `controls` opens an automation's
// switch instead when the share opens as its own workspace.
export interface NoticeShare {
  resolvedShare: { shareId: string; shareCode: string; share?: RelayShareReceivedRow };
  level: ShareAccess | null;
  path: string | null;
  controls?: Extract<NoticeTarget, { to: "automation-controls" }>;
}

// The workspace of this person's own, not a shared view, they opened last:
// where a Group invitation or message request waits in Chats.
export function lastOpenedOwnWorkspace(
  workspaces: readonly WorkspaceSummary[],
): WorkspaceSummary | null {
  return workspaces
    .filter((candidate) => candidate.shareView === undefined)
    .reduce<WorkspaceSummary | null>(
      (latest, candidate) =>
        latest === null || (candidate.lastOpenedAt ?? 0) > (latest.lastOpenedAt ?? 0)
          ? candidate
          : latest,
      null,
    );
}

/**
 * The shell's side of Notices sent to this person: where each one opens from
 * this workspace, and the actions the notice center offers on them. Opening
 * marks a notice read, then goes to its file here, switches to the workspace
 * that holds it, or offers to add the share it came through.
 */
export function useSentNoticeProps(input: {
  sentNotices: SentNotices | undefined;
  workspaceId: string;
  workspaces: readonly WorkspaceSummary[];
  /**
   * Opens a target in this workspace; resolves to a sentence for the row
   * when it cannot, and throws when a lookup fails. Nothing opens once
   * `signal` aborts.
   */
  openTarget: (target: NoticeTarget, signal: AbortSignal) => Promise<string | null>;
  onSwitchWorkspace: (workspace: WorkspaceSummary, open?: NoticeTarget) => void;
  onOpenShare: (share: NoticeShare) => void;
  reportShellError: (
    fallback: string,
    error: unknown,
    retry?: (() => void) | null,
    kind?: ShellErrorKind,
    identity?: string,
  ) => void;
  clearShellError: (identity: string) => void;
  reportShellFailure: ReturnType<typeof useShellError>["reportShellFailure"];
  keptTyping: Pick<ReturnType<typeof useKeptTyping>, "settled" | "failure" | "retry">;
}) {
  const {
    sentNotices,
    workspaceId,
    workspaces,
    openTarget,
    onSwitchWorkspace,
    onOpenShare,
    reportShellError,
    clearShellError,
    reportShellFailure,
    keptTyping,
  } = input;

  // Each conversation's run that didn't reply. A notice offers Try again on
  // that run while its conversation does. When the read fails the notice
  // just offers no Try again.
  const [failedRuns, setFailedRuns] = useState(NO_FAILED_RUNS);
  const [failedRunsRevision, setFailedRunsRevision] = useState(0);
  // The runs the notices name, as a key, so a new list naming the same runs
  // reads nothing again.
  const agentRunsKey = useMemo(() => {
    const notices = [
      ...(sentNotices?.notices ?? []),
      ...(sentNotices?.toast ? [sentNotices.toast] : []),
    ];
    const runs = notices.flatMap((notice) => {
      const run = agentRunOfNotice(notice, workspaceId);
      return run ? [JSON.stringify([run.threadId, run.runId])] : [];
    });
    return `[${[...new Set(runs)].sort().join(",")}]`;
  }, [sentNotices?.notices, sentNotices?.toast, workspaceId]);
  const failedRunReads = useRequestSequence([workspaceId]);
  useEffect(() => {
    const request = failedRunReads.next();
    const threadIds = [
      ...new Set((JSON.parse(agentRunsKey) as [string, string][]).map(([threadId]) => threadId)),
    ];
    if (threadIds.length === 0) {
      setFailedRuns(NO_FAILED_RUNS);
      return;
    }
    void Promise.all(
      threadIds.map(async (threadId) => {
        try {
          return [
            threadId,
            (await bridge().chatDispatchStateForThread({ workspaceId, threadId })).failedRun,
          ] as const;
        } catch {
          return [threadId, undefined] as const;
        }
      }),
    ).then((states) => {
      if (!failedRunReads.isCurrent(request)) return;
      setFailedRuns(
        new Map(
          states.flatMap(([threadId, failed]) => (failed ? [[threadId, failed] as const] : [])),
        ),
      );
    });
  }, [agentRunsKey, failedRunReads, failedRunsRevision, workspaceId]);
  const retriesFailedRun = useCallback(
    (notice: NoticeRow) => {
      const run = agentRunOfNotice(notice, workspaceId);
      const failed = run ? failedRuns.get(run.threadId) : undefined;
      return failed !== undefined && failed.runId === run?.runId && failed.retryable;
    },
    [failedRuns, workspaceId],
  );

  const describe = useCallback(
    (notice: NoticeRow): SentNotice => {
      const place = sentNoticePlace(notice, workspaces, workspaceId);
      // A share in this workspace's shared-with-me still comes from
      // someone else's workspace, so it names its folder.
      const here =
        place.kind === "workspace" &&
        place.workspace.workspaceId === workspaceId &&
        place.mount === null;
      return {
        notice,
        folder: here
          ? null
          : (sentNoticeFolder(notice) ??
            (place.kind === "workspace" ? (place.mount ?? workspaceName(place.workspace)) : null)),
        openable:
          place.kind !== "none" &&
          (place.kind !== "workspace" ||
            sentNoticeTarget(notice, place, opensControls(notice)) !== null),
        // Open takes a notice from another workspace there first.
        retryable:
          (notice.store === "local" &&
            notice.kind === "share-move-failed" &&
            place.kind === "workspace") ||
          serverRunOfNotice(notice)?.workspaceId === workspaceId ||
          retriesFailedRun(notice),
      };
    },
    [retriesFailedRun, workspaceId, workspaces],
  );
  const rows = useMemo(
    () =>
      (sentNotices?.notices ?? [])
        .filter((notice) => !isRefusalNoticeKind(notice.kind) || notice.workspaceId !== workspaceId)
        .map(describe),
    [describe, sentNotices?.notices, workspaceId],
  );
  const seenRun = useMemo(() => {
    const notice = sentNotices?.toast;
    const run = notice ? agentRunOfNotice(notice, workspaceId) : null;
    const replied = notice?.target?.message !== undefined;
    return notice && run && (replied || notice.body !== "") && chatOnScreen(run.threadId)
      ? { notice, replied }
      : null;
  }, [sentNotices?.toast, workspaceId]);
  const dismissNotice = sentNotices?.dismiss;
  const readNotices = sentNotices?.read;
  const hideToast = sentNotices?.hideToast;
  useEffect(() => {
    if (!seenRun || !dismissNotice || !readNotices || !hideToast) return;
    hideToast(seenRun.notice);
    // A dismiss or read that fails leaves the row in Notices, unread, which
    // is harmless.
    const ref = sentNoticeRef(seenRun.notice);
    (seenRun.replied ? dismissNotice([ref]) : readNotices([ref])).catch(() => undefined);
  }, [dismissNotice, hideToast, readNotices, seenRun]);
  // A "Shared … with you" row is about its share. While this workspace holds
  // that share, as its own view or in shared-with-me, the person has opened
  // it: the row reads and its toast closes, and the row stays until dismissed.
  // Each row asks once. A read shows the row read until main answers, so a
  // read that fails shows it unread again, and the person can still reach it.
  const here = workspaces.find((candidate) => candidate.workspaceId === workspaceId);
  const askedRead = useRef(new Set<string>());
  useEffect(() => {
    if (!readNotices) return;
    const shares = new Set([
      ...(here?.shareView?.shareId === undefined ? [] : [here.shareView.shareId]),
      ...(here?.shareMounts ?? []).map((mount) => mount.shareId),
    ]);
    const refs = (sentNotices?.notices ?? [])
      .filter(
        (notice) =>
          notice.kind === "share-received" &&
          notice.readAtMs === null &&
          notice.recipientShareId !== null &&
          shares.has(notice.recipientShareId) &&
          !askedRead.current.has(`${notice.store}:${notice.noticeId}`),
      )
      .map(sentNoticeRef);
    for (const ref of refs) askedRead.current.add(`${ref.store}:${ref.noticeId}`);
    if (refs.length > 0) readNotices(refs).catch(() => undefined);
  }, [here, readNotices, sentNotices?.notices]);
  // "Sam mentioned you in #events" is about one message. Once that message
  // shows here, however the person got there, the row reads and its toast
  // closes. A reply folded into a post's card does not show. The owner's row sits on this workspace; a member's on the share
  // this view joined it through.
  const viewShareId = here?.shareView?.shareId;
  const seenMessage = useCallback(
    (notice: NoticeRow): boolean => {
      // A direct message's row is about its conversation, wherever it shows.
      if (notice.kind === DIRECT_NOTICE_KIND)
        return (
          notice.target?.thread !== undefined && chatOnScreen(directScreenKey(notice.target.thread))
        );
      if (notice.kind === "agent-run" && notice.target?.run === undefined)
        return (
          notice.workspaceId === workspaceId &&
          notice.target?.thread !== undefined &&
          chatOnScreen(agentLinesScreenKey(notice.target.thread))
        );
      const message = notice.kind === "chat-message" ? notice.target?.message : undefined;
      const placed =
        notice.workspaceId === null
          ? notice.recipientShareId !== null && notice.recipientShareId === viewShareId
          : notice.workspaceId === workspaceId;
      return message !== undefined && placed && messageOnScreen(message);
    },
    [viewShareId, workspaceId],
  );
  const toastNotice = sentNotices?.toast;
  useEffect(() => {
    if (!readNotices || !hideToast) return;
    const readSeen = () => {
      const refs = (sentNotices?.notices ?? [])
        .filter(
          (notice) =>
            notice.readAtMs === null &&
            !askedRead.current.has(`${notice.store}:${notice.noticeId}`) &&
            seenMessage(notice),
        )
        .map(sentNoticeRef);
      if (toastNotice && seenMessage(toastNotice)) hideToast(toastNotice);
      if (refs.length === 0) return;
      for (const ref of refs) askedRead.current.add(`${ref.store}:${ref.noticeId}`);
      readNotices(refs).catch(() => undefined);
    };
    readSeen();
    return watchChatsOnScreen(readSeen);
  }, [hideToast, readNotices, seenMessage, sentNotices?.notices, toastNotice]);
  const toast = useMemo(
    () =>
      sentNotices?.toast &&
      sentNotices.toast !== seenRun?.notice &&
      !seenMessage(sentNotices.toast) &&
      (!isRefusalNoticeKind(sentNotices.toast.kind) ||
        sentNotices.toast.workspaceId !== workspaceId)
        ? describe(sentNotices.toast)
        : null,
    [describe, seenMessage, seenRun, sentNotices?.toast, workspaceId],
  );

  const listFailure = sentNotices?.listFailure ?? null;
  const relist = sentNotices?.relist;
  useEffect(() => {
    if (!listFailure || !relist) {
      clearShellError(SENT_NOTICES_LIST);
      return;
    }
    reportShellFailure({
      message: withErrorWords("dohc could not read Notices sent to you.", listFailure.error),
      cause: listFailure.error,
      retry: relist,
      retryStays: true,
      repeat: true,
      identity: SENT_NOTICES_LIST,
    });
  }, [listFailure, relist, reportShellFailure, clearShellError]);

  const account = sentNotices?.account ?? null;
  const runNow = useCallback(
    async (notice: NoticeRow): Promise<string | null> =>
      (await bridge().runSkippedScheduleNow({ account, notice: sentNoticeRef(notice) })).note,
    [account],
  );
  const requestRetry = useCallback(
    (notice: NoticeRow, startOver: boolean) => {
      const run = serverRunOfNotice(notice);
      return run?.workspaceId === workspaceId
        ? bridge().retryCollectionAutomation({ ...run, startOver, onServer: true })
        : bridge().retryAutomationNotice({ account, notice: sentNoticeRef(notice), startOver });
    },
    [account, workspaceId],
  );

  const read = useCallback(
    (notices: readonly NoticeRow[]) => {
      if (!sentNotices || notices.length === 0) return;
      const refs = notices.map(sentNoticeRef);
      const attempt = () => {
        sentNotices.read(refs).catch((error: unknown) => {
          reportShellError("dohc could not mark Notices as read.", error, attempt);
        });
      };
      attempt();
    },
    [reportShellError, sentNotices],
  );

  const workspace = useRequestSequence([workspaceId]);
  const latestOpens = useRef(new Map<string, number>());
  const go = useCallback(
    async function go(
      notice: NoticeRow,
      signal: AbortSignal,
      controls: boolean,
    ): Promise<string | null> {
      const identity = openErrorIdentity(notice);
      const epoch = workspace.current();
      const inputs = inputCount();
      const attempt = (latestOpens.current.get(identity) ?? 0) + 1;
      latestOpens.current.set(identity, attempt);
      const stale = () =>
        signal.aborted ||
        !workspace.isCurrent(epoch) ||
        latestOpens.current.get(identity) !== attempt;
      let lookupFailed = false;
      const failed = (note: string, error: unknown): null => {
        lookupFailed = true;
        if (stale()) return null;
        const retry = () => {
          if (!workspace.isCurrent(epoch)) return;
          void go(notice, new AbortController().signal, controls).then((again) => {
            if (again !== null && workspace.isCurrent(epoch))
              reportShellError(again, new Error(again), null, undefined, identity);
          });
        };
        reportShellError(note, error, retry, undefined, identity);
        return null;
      };
      const note = await open();
      if (!lookupFailed && !stale()) clearShellError(identity);
      return note;

      async function open(): Promise<string | null> {
        const noteOf = async (
          opening: Promise<string | null>,
          failedNote: string,
        ): Promise<string | null> => {
          let note: string | null;
          try {
            note = await opening;
          } catch (error) {
            return failed(failedNote, error);
          }
          return stale() ? null : note;
        };
        const place = sentNoticePlace(notice, workspaces, workspaceId);
        switch (place.kind) {
          case "none":
            return null;
          case "access-ended":
            return ACCESS_ENDED_NOTE;
          case "not-here":
            return NOT_HERE_NOTE;
          case "direct":
            return await openTarget({ to: "direct", conversationId: place.conversationId }, signal);
          case "agents-settings":
            return await openTarget(
              place.agent === null
                ? { to: "agents-settings" }
                : { to: "agents-settings", agent: place.agent },
              signal,
            );
          case "workspace": {
            const target = sentNoticeTarget(notice, place, controls);
            if (place.workspace.workspaceId !== workspaceId) {
              onSwitchWorkspace(place.workspace, target ?? undefined);
              return null;
            }
            return target === null
              ? null
              : await noteOf(openTarget(target, signal), targetLookupFailedNote(target));
          }
          case "share": {
            let found: GetRelayReceivedShareResult;
            try {
              found = await bridge().getRelayReceivedShare({ shareId: place.shareId });
            } catch (error) {
              return failed(SHARE_LOOKUP_FAILED_NOTE, error);
            }
            if (stale()) return null;
            if (!found.found) return ACCESS_ENDED_NOTE;
            if ("chats" in found) {
              // A shared view holds no Chats, so Open goes to the workspace of
              // this person's own they opened last.
              if (
                workspaces.some(
                  (candidate) =>
                    candidate.workspaceId === workspaceId && candidate.shareView === undefined,
                )
              ) {
                return await openTarget(
                  { to: "chats-invitation", shareId: place.shareId, inputs },
                  signal,
                );
              }
              const own = lastOpenedOwnWorkspace(workspaces);
              if (own === null) return NO_OWN_WORKSPACE_NOTE;
              onSwitchWorkspace(own, { to: "chats-invitation", shareId: place.shareId, inputs });
              return null;
            }
            const automation =
              controls && AUTOMATION_NOTICE_KINDS.has(notice.kind)
                ? notice.target?.automation
                : undefined;
            onOpenShare({
              resolvedShare: {
                shareId: found.share.shareId,
                shareCode: found.share.shareCode,
                share: found.share,
              },
              level: shareLevel(found.share),
              path: place.path,
              ...(automation === undefined || place.path === null
                ? {}
                : {
                    controls: {
                      to: "automation-controls",
                      automation,
                      sharedFile: place.path,
                    } as const,
                  }),
            });
            return null;
          }
        }
      }
    },
    [
      clearShellError,
      onOpenShare,
      onSwitchWorkspace,
      openTarget,
      reportShellError,
      workspace,
      workspaceId,
      workspaces,
    ],
  );

  // Resolves to null once the notice opened, or to a sentence for its row.
  // Nothing opens once `signal` aborts: the panel closed, the notice was
  // dismissed, or another Open started. A switched-off automation's notice
  // opens its switch rather than its runs.
  const onOpenSentNotice = useCallback(
    (notice: NoticeRow, signal: AbortSignal): Promise<string | null> => {
      if (notice.readAtMs === null) read([notice]);
      return go(notice, signal, opensControls(notice));
    },
    [go, read],
  );

  // Try again on a switched-off automation queues nothing and goes where
  // its Open goes, on the switch that turns it on.
  const onSwitchedOff = useCallback(
    (_controls: AutomationControlsTarget, notice: NoticeRow) => {
      const epoch = workspace.current();
      void go(notice, new AbortController().signal, true).then((note) => {
        if (note !== null && workspace.isCurrent(epoch))
          reportShellError(note, new Error(note), null, undefined, openErrorIdentity(notice));
      });
    },
    [go, reportShellError, workspace],
  );
  const noticeRetry = useAutomationRetry({
    workspaceId,
    request: requestRetry,
    onError: reportShellError,
    onQueued: nothingToReread,
    onSwitchedOff,
  });

  const retryAutomationNotice = noticeRetry.retry;
  // Try again on an eligible failed run puts its request back in line, then
  // reads again whether the notice still offers it. Main queues nothing when
  // the request is already back in line, as after a second press or a Try
  // again in the conversation, so the read just takes the button away.
  const retrySentNotice = useCallback(
    (notice: NoticeRow) => {
      if (notice.store === "local" && notice.kind === "share-move-failed" && notice.workspaceId) {
        const epoch = workspace.current();
        const id = notice.workspaceId;
        const attempt = () => {
          void bridge()
            .retryShareMove({ workspaceId: id })
            .catch((error: unknown) => {
              if (workspace.isCurrent(epoch))
                reportShellError(sharingWords.appLinkMoveFailed, error, attempt);
            });
        };
        attempt();
        return;
      }
      const run = agentRunOfNotice(notice, workspaceId);
      if (!run) {
        retryAutomationNotice(notice);
        return;
      }
      const epoch = workspace.current();
      const attempt = () => {
        void bridge()
          .retryStoppedRun({ workspaceId, ...run })
          .then(
            () => {
              if (workspace.isCurrent(epoch)) setFailedRunsRevision((revision) => revision + 1);
            },
            (error: unknown) => {
              if (workspace.isCurrent(epoch))
                reportShellError(AGENT_RUN_RETRY_FAILED, error, attempt);
            },
          );
      };
      attempt();
    },
    [reportShellError, retryAutomationNotice, workspace, workspaceId],
  );

  const onDismissSentNotices = useCallback(
    (notices: readonly NoticeRow[]) => {
      if (!sentNotices || notices.length === 0) return;
      const refs = notices.map(sentNoticeRef);
      const message =
        refs.length === 1 ? "dohc could not dismiss this Notice." : "dohc could not clear Notices.";
      const attempt = () => {
        sentNotices.dismiss(refs).catch((error: unknown) => {
          reportShellError(message, error, attempt);
        });
      };
      attempt();
    },
    [reportShellError, sentNotices],
  );

  const onReadSentNotice = useCallback((notice: NoticeRow) => read([notice]), [read]);

  const onReadAllSentNotices = useCallback(
    () => read((sentNotices?.notices ?? []).filter((notice) => notice.readAtMs === null)),
    [read, sentNotices?.notices],
  );

  return {
    sentNoticesAccount: sentNotices?.account ?? null,
    sentNotices: rows,
    listsLoading: (sentNotices ? !sentNotices.settled : false) || !keptTyping.settled,
    onRetryLists:
      keptTyping.failure || listFailure
        ? () => {
            if (keptTyping.failure) keptTyping.retry();
            if (listFailure) relist?.();
          }
        : undefined,
    sentNoticeToast: toast,
    onHideSentNoticeToast: sentNotices?.hideToast,
    onOpenSentNotice,
    onDismissSentNotices,
    onReadSentNotice,
    onReadAllSentNotices,
    onRunSentNoticeNow: runNow,
    onRetrySentNotice: retrySentNotice,
    retryDialog: noticeRetry.dialog,
  };
}
