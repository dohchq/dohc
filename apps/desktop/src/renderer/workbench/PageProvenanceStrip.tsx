import { Lock, MessageSquare, RotateCcw, Users } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { bridge } from "../bridge";
import { useDocumentVisible } from "../documentVisible";
import { cornerTime, relativeTime } from "../relativeTime";
import { ROW_PRESS } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import type { AboutNotices } from "./About";
import type { EngineMomentRecord } from "../../ipc/bridgeContract";
import { summarizePageAccess } from "./accessSummary";
import {
  MomentAuthor,
  OriginMark,
  engineMomentAuthorName,
  engineOriginLabel,
  reversibleRestoreBatchId,
  soleAgentRunId,
} from "./EngineHistory";
import { useFileComments } from "./fileComments";

const TONE = { neutral: "", warn: "text-warning", muted: "text-subtle" } as const;

function Pill(props: {
  id: string;
  title: string;
  label?: string;
  onClick: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={`page-provenance-${props.id}`}
      title={props.title}
      aria-label={props.label}
      onClick={props.onClick}
      className={`inline-flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 hover:bg-hover hover:text-ink dohc-focus-row ${ROW_PRESS} ${props.className ?? ""}`}
    >
      {props.children}
    </button>
  );
}

// Shared post-paint read of recent engine moments for a page or App/folder,
// with 1s retry while History is updating and Notices reporting on failure.
export function useLatestEngineMoments(options: {
  workspaceId: string;
  queryKey: string;
  objectId?: string | null;
  pathPrefix?: string;
  limit: number;
  enabled: boolean;
  visible?: boolean;
  refreshKey?: number | undefined;
  noticeIdentity: string;
  noticeMessage: string;
  notices?: Pick<AboutNotices, "report" | "clear"> | undefined;
}): {
  moments: readonly EngineMomentRecord[];
  error: unknown;
  retry: () => Promise<void>;
} {
  const {
    workspaceId,
    queryKey,
    objectId,
    pathPrefix,
    limit,
    enabled,
    visible = true,
    refreshKey,
    noticeIdentity,
    noticeMessage,
    notices,
  } = options;
  const session = useWorkspaceSession();
  const query = useWorkspaceQuery(session, {
    key: queryKey,
    load: () =>
      bridge().listEngineMoments({
        workspaceId,
        ...(objectId != null ? { objectId } : {}),
        ...(pathPrefix !== undefined ? { pathPrefix } : {}),
        limit,
      }),
    manual: true,
  });
  const readMoments = query.retry;
  const lastFetchedRef = useRef<string | null>(null);
  const fetchToken = `${queryKey}\0${refreshKey ?? ""}`;
  useEffect(() => {
    if (!enabled || !visible) return;
    if (lastFetchedRef.current === fetchToken) return;
    lastFetchedRef.current = fetchToken;
    void readMoments();
  }, [enabled, visible, fetchToken, readMoments]);
  const momentsUpdating =
    enabled &&
    visible &&
    query.value !== undefined &&
    "status" in query.value &&
    query.value.status === "updating";
  // A hidden window waits to ask again until it shows.
  const documentVisible = useDocumentVisible();
  useEffect(() => {
    if (!momentsUpdating || !documentVisible) return;
    const timer = setTimeout(() => void readMoments(), 1_000);
    return () => clearTimeout(timer);
  }, [momentsUpdating, readMoments, documentVisible]);
  useEffect(() => {
    if (!notices) return;
    if (enabled && query.error) {
      notices.report({
        identity: noticeIdentity,
        message: noticeMessage,
        cause: query.error,
        retry: () => {
          lastFetchedRef.current = null;
          void readMoments();
        },
      });
    } else {
      notices.clear(noticeIdentity);
    }
    return () => notices.clear(noticeIdentity);
  }, [enabled, noticeIdentity, noticeMessage, notices, query.error, readMoments]);
  const moments = enabled && query.value && !("status" in query.value) ? query.value.moments : [];
  return { moments, error: query.error, retry: readMoments };
}

// A page's latest change, who else has it, and its comments, above its text.
// Each reads after the page paints, and opens where its whole story is.
export function PageProvenanceStrip(props: {
  workspaceId: string;
  path: string;
  versionId?: string | null | undefined;
  engineObjectId: string | null;
  historyEnabled: boolean;
  accessEnabled: boolean;
  online: boolean;
  signedIn: boolean;
  receivedShare: boolean;
  // Changes with workspace activity, so the latest change follows edits.
  refreshKey?: number | undefined;
  // Share dialog open state and share removal count keep Access fresh after sharing.
  sharing?: boolean | undefined;
  sharesRevision?: number | undefined;
  // True when About/FileCommentsReader already owns this page's comment read.
  isActiveDocument?: boolean | undefined;
  notices?: AboutNotices | undefined;
  onOpenMomentDiff: (momentId: string, path: string) => void;
  onOpenAboutSection: (section: "access" | "chats") => void;
  onUndoAgentRun?: ((agentRunId: string, agentName: string | null) => void) | undefined;
  onUndoRestoreBatch?: ((correlationId: string) => void) | undefined;
}) {
  const { workspaceId, path, historyEnabled, accessEnabled, notices } = props;
  const versionId = props.versionId ?? null;
  const session = useWorkspaceSession();
  // About publishes the focused page's comments. An unfocused split page reads its own.
  const published = useFileComments(workspaceId, path);
  const listed = useWorkspaceQuery(session, {
    key: JSON.stringify(["provenance-chats", workspaceId, path]),
    load: () => bridge().listFileChats({ workspaceId, path }),
    manual: true,
  });
  const chats = listed.value && !("status" in listed.value) ? listed.value : null;
  const threadCount = props.isActiveDocument
    ? (published?.threadCount ?? chats?.threads.length ?? 0)
    : (chats?.threads.length ?? published?.threadCount ?? 0);
  const objectId = props.engineObjectId ?? published?.fileObjectId ?? chats?.fileObjectId ?? null;
  const { moments: latestMoments } = useLatestEngineMoments({
    workspaceId,
    queryKey: JSON.stringify(["provenance-moments", workspaceId, objectId]),
    objectId,
    limit: 1,
    enabled: historyEnabled && objectId !== null,
    refreshKey: props.refreshKey,
    noticeIdentity: `provenance-moments:${path}`,
    noticeMessage: "dohc could not check the latest change on this page.",
    notices,
  });
  const [shareCloseEpoch, setShareCloseEpoch] = useState(0);
  const refreshNextAccess = useRef(false);
  const access = useWorkspaceQuery(session, {
    key: JSON.stringify([
      "provenance-access",
      workspaceId,
      path,
      versionId,
      props.sharesRevision ?? 0,
      shareCloseEpoch,
    ]),
    load: async () => {
      if (refreshNextAccess.current) {
        refreshNextAccess.current = false;
        await bridge()
          .requestAccessRefresh({ workspaceId, reason: "access-expand" })
          .catch(() => undefined);
      }
      return bridge().getObjectAccess({
        workspaceId,
        ref: { kind: "path", path, versionId },
      });
    },
    manual: true,
  });
  const [readChats, readAccess] = [listed.retry, access.retry];
  useEffect(
    () => void (!props.isActiveDocument && readChats()),
    [props.isActiveDocument, props.refreshKey, readChats],
  );
  const sharing = props.sharing === true;
  const wasSharing = useRef(sharing);
  useEffect(() => {
    const shareClosed = wasSharing.current && !sharing;
    wasSharing.current = sharing;
    if (shareClosed) {
      refreshNextAccess.current = true;
      setShareCloseEpoch((epoch) => epoch + 1);
    }
  }, [sharing]);
  useEffect(() => {
    if (accessEnabled) void readAccess();
  }, [
    accessEnabled,
    versionId,
    props.online,
    props.signedIn,
    props.sharesRevision,
    shareCloseEpoch,
    readAccess,
  ]);

  // Route read failures to Notices with Try again, and clear on recovery or leave.
  useEffect(() => {
    if (!notices) return;
    const reports: readonly [string, unknown, string, () => Promise<void>][] = [
      [
        `provenance-access:${path}`,
        accessEnabled ? access.error : null,
        "dohc could not check who has access to this page.",
        readAccess,
      ],
      [
        `provenance-chats:${path}`,
        !props.isActiveDocument ? listed.error : null,
        "dohc could not check comments on this page.",
        readChats,
      ],
    ];
    for (const [identity, error, message, retry] of reports) {
      if (error) notices.report({ identity, message, cause: error, retry: () => void retry() });
      else notices.clear(identity);
    }
    return () => {
      for (const [identity] of reports) notices.clear(identity);
    };
  }, [
    access.error,
    accessEnabled,
    listed.error,
    notices,
    path,
    props.isActiveDocument,
    readAccess,
    readChats,
  ]);

  const moment = latestMoments[0];
  const summary = accessEnabled && access.value ? summarizePageAccess(access.value, props) : null;
  const name = moment ? (engineMomentAuthorName(moment) ?? engineOriginLabel(moment.origin)) : "";
  const agentRunId = !props.receivedShare && moment ? soleAgentRunId(moment) : undefined;
  const restoreBatchId =
    !props.receivedShare && moment && agentRunId === undefined
      ? reversibleRestoreBatchId(moment)
      : undefined;
  const AccessIcon = summary?.label === "Only you" ? Lock : Users;
  if (!moment && !summary && threadCount === 0) return null;
  return (
    <div
      data-testid="page-provenance"
      role="group"
      aria-label="About this page"
      className="flex min-h-[30px] shrink-0 items-center gap-1 overflow-hidden border-b border-line/50 px-4 text-[12px] text-muted"
    >
      {moment ? (
        <Pill
          id="change"
          title="Open this change"
          label={`Latest change by ${name}, ${relativeTime(moment.recordedAtMs)}`}
          onClick={() => props.onOpenMomentDiff(moment.id, moment.path)}
        >
          <MomentAuthor moment={moment} fallback={<OriginMark moment={moment} />} />
          <span className="truncate">
            {name} · {cornerTime(moment.recordedAtMs)}
          </span>
        </Pill>
      ) : null}
      {agentRunId !== undefined && props.onUndoAgentRun ? (
        <Pill
          id="undo-run"
          title="Preview and undo this agent run"
          onClick={() => props.onUndoAgentRun!(agentRunId, engineMomentAuthorName(moment!) ?? null)}
        >
          <RotateCcw size={12} aria-hidden className="shrink-0" />
          <span className="shrink-0">Undo run…</span>
        </Pill>
      ) : restoreBatchId !== undefined && props.onUndoRestoreBatch ? (
        <Pill
          id="undo-restore-batch"
          title="Preview and undo this restore batch"
          onClick={() => props.onUndoRestoreBatch!(restoreBatchId)}
        >
          <RotateCcw size={12} aria-hidden className="shrink-0" />
          <span className="shrink-0">Undo restore…</span>
        </Pill>
      ) : null}
      {summary ? (
        <Pill
          id="access"
          title="Show access"
          onClick={() => props.onOpenAboutSection("access")}
          className={TONE[summary.tone]}
        >
          <AccessIcon size={12} aria-hidden className="shrink-0" />
          <span className="truncate">{summary.label}</span>
        </Pill>
      ) : null}
      {threadCount > 0 ? (
        <Pill id="comments" title="Show comments" onClick={() => props.onOpenAboutSection("chats")}>
          <MessageSquare size={12} aria-hidden className="shrink-0" />
          <span className="tabular-nums">
            {threadCount} {threadCount === 1 ? "comment" : "comments"}
          </span>
        </Pill>
      ) : null}
    </div>
  );
}
