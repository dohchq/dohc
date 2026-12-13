import type { AccessAnswer, AccessObjectRef } from "@dohc/workspace-contracts/access";
import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import type { LinksInResult } from "@dohc/workspace-contracts/links";
import { isSharedWithMePath } from "@dohc/workspace-core/paths";
import { pathAllows } from "../shell/pathAllows";
import {
  ChevronRight,
  CloudOff,
  Eye,
  EyeOff,
  FileX,
  History,
  Link2Off,
  LoaderCircle,
  Lock,
  LogIn,
  MessageSquare,
  Pencil,
  Share2,
  User,
  type LucideIcon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { WorkspaceMembersView } from "@dohc/security-contract/workspace-members";
import type {
  ChatFileMentionRecord,
  ChatThreadRecord,
  EngineMomentRecord,
} from "../../ipc/bridgeContract";
import { isChatMentionPageChanged, isWorkspaceUpdatingError } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { SYNC_UNCONFIRMED_ACCOUNT } from "../cloudSyncWords";
import { ipcErrorMessage } from "../ipcError";
import { formatChatTime, formatShortTime } from "../time";
import { PrimaryButton, RetryRow, SecondaryButton, SectionActionButton } from "../ui/controls";
import { KindGlyph, ObjectGlyph } from "../ui/KindGlyph";
import { PendingState } from "../ui/PendingState";
import { StateMark } from "../ui/StateMark";
import { PresenceFaces } from "../collab/PresenceIndicators";
import type { AboutConversation } from "./aboutConversation";
import {
  accessReasonForLane,
  serverName,
  type AccessContext,
  type AccessFacts,
  type AccessReason,
} from "./accessReason";
import { ChatAvatar, LinkMark } from "./ChatAvatar";
import {
  neutralPresentation,
  ownPresentation,
  ownAgentPresentation,
  relayPresentation,
} from "./actorPresentation";
import {
  HistoryPaused,
  HistoryRow,
  HistoryUpdating,
  MARK_BOX,
  groupTimeline,
} from "./EngineHistory";
import { historyHiddenWords } from "./HistoryPolicyStates";
import { listsOnlyOwner } from "./accessSummary";

// The About tab: everything about the open file or chat, one section each. A
// section shows only what its own query answers, and every answer is held to
// the workspace and object it was asked for, so a slow answer for one never
// lands under another.

export type AboutSectionId = "links" | "chats" | "history" | "access";

// The shell's error hook. A section read that fails is one Notices row per
// section and file, with Try again. A read that succeeds clears it, and so
// does the file leaving About. The section itself shows no error words, only
// the way to read again. An unchanged failure keeps an existing row's toast
// state. A changed message, or a missing row, toasts again.
export type AboutNotices = {
  report(failure: { identity: string; message: string; cause?: unknown; retry: () => void }): void;
  clear(identity: string): void;
};

export type AccessSetup = {
  reason: AccessReason;
  server?: string | null;
  openSyncSettings: () => void;
  connect: () => void;
};

// The cause for one file, the way main answers it (accessOwner.ts). The
// workspace's own files are listed from its owner's roster, which needs the
// workspace to sync and its account to be signed in. A shared view's files
// and files under shared-with-me/ are listed from the account's received
// shares, which need only a signed-in account. Signed in, a received file
// can still go unanswered: the account or server the share went to differs,
// or the list has not arrived. The renderer cannot tell those apart.
export function accessReasonFor(facts: AccessFacts, path: string): AccessReason {
  return accessReasonForLane(facts, pathAllows(facts, path).received ? "received" : "granted");
}

// A row in a section, inset from the panel's edges like the drawing's rows.
export const ABOUT_ROW =
  "flex w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-muted transition-colors";
export const ABOUT_ROW_BUTTON = `${ABOUT_ROW} cursor-pointer hover:bg-hover hover:text-ink dohc-focus-row`;
// A row of two lines, as History draws a change: its mark, what it is and
// when, then the words under it.
const ABOUT_TWO_LINES =
  "grid h-12 w-full min-w-0 cursor-pointer grid-cols-[18px_minmax(0,1fr)_auto] content-center gap-x-2 rounded-md px-2 text-left text-[13px] text-muted transition-colors hover:bg-hover hover:text-ink dohc-focus-row";

export function AboutHeader(props: { subject: { path: string } | AboutConversation }) {
  const { subject } = props;
  const name = "path" in subject ? fileDisplayName(subject.path) : subject.name;
  const person =
    "path" in subject || subject.kind !== "person"
      ? undefined
      : subject.present.find((peer) => !peer.isSelf);
  return (
    <div
      data-testid="about-header"
      className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3 text-[13px]"
    >
      {"path" in subject ? (
        <KindGlyph kind={fileKindForPath(subject.path)} size={14} className="text-muted" />
      ) : subject.kind === "group" ? (
        <ObjectGlyph kind="group" size={14} className="text-muted" />
      ) : (
        <ChatAvatar
          presentation={
            subject.kind === "agent"
              ? ownAgentPresentation
              : person
                ? relayPresentation(person.paletteSlot)
                : neutralPresentation
          }
          name={subject.name}
          kind={subject.kind === "agent" ? "agent" : "human"}
          size="strip"
        />
      )}
      <span
        title={"path" in subject ? subject.path : subject.name}
        className="min-w-0 truncate font-semibold text-ink"
      >
        {name}
      </span>
      {/* The conversation's own header announces who arrives; this copy
          only shows them. */}
      {"path" in subject ? null : (
        <PresenceFaces others={subject.present} live={false} className="ml-auto" />
      )}
    </div>
  );
}

// A section head is its disclosure, drawn like the Explorer's: the label, the
// count, then the chevron, with the section's own actions at the right. A
// section with nothing to show is its head alone: its count, or `summary` in
// its place, and no chevron, since there is nothing to open.
export function AboutSection(props: {
  id: AboutSectionId;
  label: string;
  count?: string;
  empty?: boolean;
  summary?: ReactNode;
  // What the head's pointer shows, such as when Access was checked.
  title?: string;
  expanded: boolean;
  onToggle: () => void;
  // For a section that hands focus to its own head.
  toggleRef?: RefObject<HTMLButtonElement | null>;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const bodyId = useId();
  const label = <span className="min-w-0 truncate">{props.label}</span>;
  const count =
    props.count !== undefined && (props.empty || props.count !== "0") ? (
      <span
        data-testid={`about-${props.id}-count`}
        className="rounded bg-line/70 px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-subtle"
      >
        {props.count}
      </span>
    ) : null;
  return (
    <section data-testid={`about-${props.id}`} aria-label={props.label} className="mt-4 first:mt-2">
      <div
        title={props.title}
        className={`group mx-1 flex h-6 items-center gap-1 rounded-md ${props.empty ? "" : "hover:bg-hover"}`}
      >
        {props.empty ? (
          <h3 className="dohc-section-label m-0 flex h-full min-w-0 flex-1 items-center gap-2 px-2">
            {label}
            {props.summary ?? count}
          </h3>
        ) : (
          <h3 className="m-0 flex h-full min-w-0 flex-1">
            <button
              ref={props.toggleRef}
              type="button"
              data-testid={`about-${props.id}-toggle`}
              aria-expanded={props.expanded}
              aria-controls={bodyId}
              onClick={props.onToggle}
              className="dohc-section-label dohc-focus-row flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 text-left group-hover:text-muted"
            >
              {label}
              {count}
              <ChevronRight
                size={11}
                aria-hidden
                className={`shrink-0 transition-transform ${props.expanded ? "rotate-90" : ""}`}
              />
            </button>
          </h3>
        )}
        {props.actions ? (
          <div className="flex shrink-0 items-center gap-1">{props.actions}</div>
        ) : null}
      </div>
      {props.expanded && !props.empty ? (
        <div id={bodyId} className="px-1">
          {props.children}
        </div>
      ) : null}
    </section>
  );
}

// One line inside a section that is not a row: what an answer means, with
// the one action that can change it.
export function AboutNote(props: {
  testId: string;
  icon?: LucideIcon;
  children: ReactNode;
  action?: { label: string; run: () => void };
  reason?: string;
  introduction?: ReactNode;
}) {
  const Icon = props.icon;
  if (props.introduction && props.action) {
    return (
      <div
        data-testid={props.testId}
        data-reason={props.reason}
        className="mx-auto flex max-w-60 flex-col items-center gap-3 px-2 pt-[clamp(1rem,7vh,4rem)] text-center"
      >
        {props.introduction}
        <p className="m-0 text-pretty text-[13px] leading-5 text-muted wrap-anywhere">
          {props.children}
        </p>
        <PrimaryButton className="mt-2 w-full max-w-48" onClick={props.action.run}>
          {props.action.label}
        </PrimaryButton>
      </div>
    );
  }
  return (
    <div
      data-testid={props.testId}
      data-reason={props.reason}
      className="flex flex-col items-start gap-2 px-2 py-1"
    >
      <p className="m-0 flex items-start gap-1.5 text-[12px] leading-4 text-muted">
        {Icon ? <Icon size={12} aria-hidden className="mt-0.5 shrink-0 text-subtle" /> : null}
        <span>{props.children}</span>
      </p>
      {props.action ? (
        <SecondaryButton size="compact" onClick={props.action.run}>
          {props.action.label}
        </SecondaryButton>
      ) : null}
    </div>
  );
}

// Said while a link index builds: the rows shown may grow. Its words start
// where a row's name does.
export function AboutGathering(props: { testId: string }) {
  return (
    <p
      role="status"
      data-testid={props.testId}
      className="m-0 flex items-center gap-2 px-2 py-1 text-[12px] text-muted"
    >
      <span aria-hidden className={`${MARK_BOX} text-subtle`}>
        <LoaderCircle size={12} className="animate-spin" />
      </span>
      Gathering links
    </p>
  );
}

// The row that reads a list's next page, the same control while pages arrive,
// so focus on it stays. `onMore` hears whether the row had focus when it was
// pressed. With `onSeen`, the row coming into view reads the page too, and it
// checks again whether it is in view each time `watch` changes. A caller
// passes the rows: only a read that lands makes new rows, so a page that
// failed, or was refused while the workspace updated, does not check again,
// and the list's read guard pauses the row coming back into view until a
// read lands.
export function AboutMore(props: {
  testId: string;
  onMore: (focused: boolean) => void;
  onSeen?: () => void;
  watch?: unknown;
}) {
  const node = useRef<HTMLButtonElement>(null);
  const onSeen = useRef(props.onSeen);
  onSeen.current = props.onSeen;
  const watches = props.onSeen !== undefined;
  const { watch } = props;
  useEffect(() => {
    const button = node.current;
    if (!watches || !button || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onSeen.current?.();
    });
    observer.observe(button);
    return () => observer.disconnect();
  }, [watch, watches]);
  return (
    <button
      ref={node}
      type="button"
      data-testid={props.testId}
      onClick={() => props.onMore(node.current === document.activeElement)}
      className={`${ABOUT_ROW_BUTTON} h-7 text-[12px]`}
    >
      Show more
    </button>
  );
}

// One comment on the file, which is a chat about it: its first line, then
// when it last changed.
export function AboutChatRow(props: {
  thread: ChatThreadRecord;
  title?: string;
  onOpen: () => void;
}) {
  const when = formatChatTime(props.thread.updatedAtMs);
  const { quote } = props.thread;
  return (
    <button
      type="button"
      data-testid="linked-chat-open"
      data-thread-id={props.thread.id}
      onClick={props.onOpen}
      {...(quote ? { title: quote } : {})}
      className={quote ? ABOUT_TWO_LINES : `${ABOUT_ROW_BUTTON} h-7`}
    >
      <span aria-hidden className={`${MARK_BOX} text-subtle`}>
        <MessageSquare size={14} />
      </span>
      <span className="min-w-0 flex-1 truncate">{props.title ?? props.thread.title}</span>
      <time
        dateTime={when.iso}
        title={when.label}
        className="shrink-0 text-[12px] tabular-nums text-subtle"
      >
        {formatShortTime(props.thread.updatedAtMs)}
      </time>
      {quote ? (
        <span
          data-testid="linked-chat-quote"
          className="col-start-2 col-end-4 min-w-0 truncate border-l-2 border-accent/60 pl-1.5 text-[12px] leading-4 text-subtle"
        >
          {quote}
        </span>
      ) : null}
    </button>
  );
}

// Main checked less than a minute ago and checks again when the minute ends.
// Until then a fresh answer is the earlier check's: May be out of date.
export const awaitingCheck = (answer: AccessAnswer): AccessAnswer =>
  answer.freshness === "fresh" ? { ...answer, freshness: "stale" } : answer;

// A later page keeps an earlier page's stale mark, since its rows are older.
export const appendAccessPage = (after: AccessAnswer, answer: AccessAnswer): AccessAnswer => ({
  ...(after.freshness === "stale" ? awaitingCheck(answer) : answer),
  rows: [...after.rows, ...answer.rows],
});

// The answer for one workspace and file. A key that is not the current one is
// still loading, so the first render after a switch shows nothing stale.
type Keyed<View> = { key: string; view: View };
const LOADING = { status: "loading" } as const;

// A read for the current workspace and file. Its answer lands only while it
// is the newest read for the file still on screen. A failure files one
// Notices row, and the row goes when the file leaves About, so every row
// left has a Try again that reads.
export function useSectionRead<View>(
  key: string,
  identity: string,
  notices: AboutNotices,
  initialView?: View,
) {
  const [state, setState] = useState<Keyed<View | typeof LOADING>>(() =>
    initialView !== undefined ? { key, view: initialView } : { key: "", view: LOADING },
  );
  const token = useRef(0);
  const currentKey = useRef(key);
  currentKey.current = key;
  const begin = useCallback(() => {
    if (currentKey.current !== key) {
      return {
        current: () => false,
        settle() {},
        fail() {},
        fill() {},
      };
    }
    const request = ++token.current;
    const current = () => request === token.current && currentKey.current === key;
    return {
      current,
      settle(view: View) {
        if (!current()) return;
        notices.clear(identity);
        setState({ key, view });
      },
      fail(view: View, message: string, cause: unknown, retry: () => void) {
        if (!current()) return;
        setState({ key, view });
        notices.report({ identity, message, cause, retry });
      },
      // A read a newer one replaced still fills a section that shows
      // nothing yet, so files that keep changing never keep it loading.
      fill(view: View) {
        if (currentKey.current !== key) return;
        setState((shown) => (shown.key === key && shown.view !== LOADING ? shown : { key, view }));
      },
    };
  }, [identity, key, notices]);
  const cancel = useCallback(() => {
    token.current += 1;
  }, []);
  // A new read key, even for the same path, ends the last one's row.
  useEffect(
    () => () => {
      token.current += 1;
      notices.clear(identity);
    },
    [identity, key, notices],
  );
  return { view: state.key === key ? state.view : LOADING, begin, cancel };
}

type LinkEntry = NonNullable<LinksInResult>["entries"][number];

// A list read a page at a time. A read again from the start reads on until it
// holds as many rows as it showed, so the list never shrinks under the person
// reading, and pages that came back sparse while the index built cost nothing
// once it has. `gathering` counts the reads in a row that found the
// workspace's files still being read, or its link index still building. Each
// is read again from the start, soon at first. Nothing failed, so it files no
// row.
type PagedRows<Row> = { status: "ready"; rows: Row[]; next: string | null; gathering: number };
type ReadyLinks = PagedRows<LinkEntry>;
type ReadyChatLinks = PagedRows<ChatFileMentionRecord>;
export type LinksView = typeof LOADING | { status: "failed" } | ReadyLinks;
export type ChatLinksView = typeof LOADING | { status: "failed" } | ReadyChatLinks;

const GATHER_FIRST_MS = 250;
const GATHER_LAST_MS = 8_000;
export const gatherDelay = (reads: number) =>
  Math.min(GATHER_FIRST_MS * 2 ** (reads - 1), GATHER_LAST_MS);
// A read the engine refused while it reads the workspace's files keeps the
// rows it would replace and gathers on.
const gatheringOn = <Row,>(kept: PagedRows<Row> | undefined): PagedRows<Row> => ({
  status: "ready",
  rows: kept?.rows ?? [],
  next: kept?.next ?? null,
  gathering: (kept?.gathering ?? 0) + 1,
});
// A read that failed keeps the rows it would replace and stops gathering.
// With no rows to keep, only Try again shows, so nothing claims the list is
// empty.
const failedOver = <Row,>(
  kept: PagedRows<Row> | undefined,
): PagedRows<Row> | { status: "failed" } =>
  kept && kept.rows.length > 0 ? { ...kept, gathering: 0 } : { status: "failed" };

// One read at a time for one list. A read from the start replaces one in
// flight, since it answers for newer rows. Show more pressed while a read
// from the start runs waits for it, then reads the page after it, so a page
// never lands on rows that read replaced. Pressed again while the next page
// is read, it asks for nothing. Show more coming into view during any read
// is checked again once the read lands.
//
// A read that failed, or was refused while the workspace updated, pauses
// Show more coming into view until a read lands: Try again, or the
// gathering's read from the start. Pressing Show more still asks at once.
type ReadGuard = { reading: "start" | "more" | null; moreAfter: boolean; paused: boolean };
const NO_READ: ReadGuard = { reading: null, moreAfter: false, paused: false };
function asksMore(guard: ReadGuard, seen: boolean | undefined): boolean {
  if (seen && guard.paused) return false;
  if (guard.reading === "start" && !seen) guard.moreAfter = true;
  return guard.reading === null;
}
function readEnds(guard: ReadGuard, landed: boolean): boolean {
  const more = guard.moreAfter && landed;
  guard.reading = null;
  guard.moreAfter = false;
  guard.paused = !landed;
  return more;
}

const LINKS_FAILED = "dohc could not load the links to this file.";
const CHAT_LINKS_FAILED = "dohc could not load the chats that link to this file.";
// Without chats to open, no chat rows are drawn to press.
const OPENS_NO_CHAT = () => undefined;

export function AboutLinks(props: {
  workspaceId: string;
  path: string;
  // Changes when the workspace's files change, so the rows follow edits.
  revision: number;
  expanded: boolean;
  onToggle: () => void;
  onOpenLink: (path: string, line: number) => void;
  onOpenChat?: (mention: ChatFileMentionRecord) => void;
  notices: AboutNotices;
}) {
  const { workspaceId, path, revision, notices } = props;
  // A file under shared-with-me/ is linked from its share's own workspace,
  // which this one does not read yet.
  const shared = isSharedWithMePath(path);
  const reads = props.expanded && !shared;
  const readsChats = reads && props.onOpenChat !== undefined;
  const key = `${workspaceId}\0${path}`;
  const links = useSectionRead<LinksView>(key, `about-links:${path}`, notices);
  const chats = useSectionRead<ChatLinksView>(key, `about-chat-links:${path}`, notices);
  const { begin: beginLinks, cancel: cancelLinks } = links;
  const { begin: beginChats, cancel: cancelChats } = chats;
  // What each list holds, for a read that keeps or extends it: the newest
  // answer, set as it lands and again as it renders. Show more pressed or
  // seen after a page lands, but before React draws it, reads after that
  // page, never after the one its own render held.
  const shownLinks = useRef<ReadyLinks | null>(null);
  shownLinks.current = links.view.status === "ready" ? links.view : null;
  const shownChats = useRef<ReadyChatLinks | null>(null);
  shownChats.current = chats.view.status === "ready" ? chats.view : null;
  const linksGuard = useRef<ReadGuard>({ ...NO_READ });
  const chatsGuard = useRef<ReadGuard>({ ...NO_READ });

  // A read from the start, until it holds as many rows as `again` showed, or
  // the page after `after`. A read that fails keeps the rows it would replace.
  const loadLinks = useCallback(
    async (from: { after?: ReadyLinks; again?: ReadyLinks }) => {
      const request = beginLinks();
      linksGuard.current.reading = from.after ? "more" : "start";
      const kept = from.after ?? from.again;
      let rows = from.after?.rows ?? [];
      let cursor = from.after?.next ?? undefined;
      let building = false;
      let landed: ReadyLinks | null = null;
      try {
        do {
          const page = await bridge().linksIn({
            workspaceId,
            subject: { path },
            ...(cursor ? { cursor } : {}),
          });
          if (!request.current()) {
            if (!kept)
              request.fill({
                status: "ready",
                rows: page?.entries ?? [],
                next: page?.nextCursor ?? null,
                gathering: 0,
              });
            return;
          }
          rows = rows.concat(page?.entries ?? []);
          building ||= page?.indexBuilding ?? false;
          cursor = page?.nextCursor ?? undefined;
        } while (cursor && rows.length < (from.again?.rows.length ?? 0));
        landed = {
          status: "ready",
          rows,
          next: cursor ?? null,
          // Rows read while the index built are read again, even when the
          // index finished before the page after them.
          gathering: building ? (kept?.gathering ?? 0) + 1 : (from.after?.gathering ?? 0),
        };
        shownLinks.current = landed;
        request.settle(landed);
      } catch (error) {
        if (!request.current()) return;
        if (isWorkspaceUpdatingError(error)) {
          shownLinks.current = gatheringOn(kept);
          request.settle(shownLinks.current);
        } else {
          const view = failedOver(kept);
          shownLinks.current = view.status === "ready" ? view : null;
          request.fail(
            view,
            ipcErrorMessage(error, LINKS_FAILED),
            error,
            () => void loadLinks({ again: shownLinks.current ?? undefined }),
          );
        }
      } finally {
        if (request.current() && readEnds(linksGuard.current, landed !== null) && landed?.next)
          void loadLinks({ after: landed });
      }
    },
    [beginLinks, path, workspaceId],
  );

  const loadChats = useCallback(
    async (from: { after?: ReadyChatLinks; again?: ReadyChatLinks; restarted?: boolean }) => {
      const request = beginChats();
      chatsGuard.current.reading = from.after ? "more" : "start";
      const rows = new Map(
        (from.after?.rows ?? []).map((row) => [row.attachment.attachmentId, row]),
      );
      let cursor = from.after?.next ?? undefined;
      let landed: ReadyChatLinks | null = null;
      try {
        do {
          const page = await bridge().chatFileMentionsPage({
            workspaceId,
            subject: { path },
            ...(cursor ? { cursor } : {}),
          });
          if (!request.current()) {
            if (!from.after && !from.again)
              request.fill({
                status: "ready",
                rows: page?.entries ?? [],
                next: page?.nextCursor ?? null,
                gathering: 0,
              });
            return;
          }
          for (const row of page?.entries ?? []) rows.set(row.attachment.attachmentId, row);
          cursor = page?.nextCursor ?? undefined;
        } while (cursor && rows.size < (from.again?.rows.length ?? 0));
        landed = { status: "ready", rows: [...rows.values()], next: cursor ?? null, gathering: 0 };
        shownChats.current = landed;
        request.settle(landed);
      } catch (error) {
        if (!request.current()) return;
        // A cursor that lost the access or version its rows were read under
        // takes those rows with it, and the list reads once from the start.
        if (isChatMentionPageChanged(error) && !from.restarted) {
          shownChats.current = null;
          request.settle(LOADING);
          void loadChats({ restarted: true });
          return;
        }
        const kept = from.after ?? from.again;
        if (isWorkspaceUpdatingError(error)) {
          shownChats.current = gatheringOn(kept);
          request.settle(shownChats.current);
        } else {
          const view = failedOver(kept);
          shownChats.current = view.status === "ready" ? view : null;
          request.fail(
            view,
            ipcErrorMessage(error, CHAT_LINKS_FAILED),
            error,
            () => void loadChats({ again: shownChats.current ?? undefined }),
          );
        }
      } finally {
        if (request.current() && readEnds(chatsGuard.current, landed !== null) && landed?.next)
          void loadChats({ after: landed });
      }
    },
    [beginChats, path, workspaceId],
  );

  // Coming back to the window reads again: an edit in another app may have
  // added or removed a link.
  const [returns, setReturns] = useState(0);
  useEffect(() => {
    if (!reads) return;
    const onFocus = () => setReturns((count) => count + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reads]);

  // Another file, or the section closing, ends every read and what waited on
  // one. Declared before the reads, so it ends them before the next begins.
  useEffect(
    () => () => {
      linksGuard.current = { ...NO_READ };
      chatsGuard.current = { ...NO_READ };
    },
    [key, reads],
  );

  useEffect(() => {
    if (!reads) return;
    void loadLinks({ again: shownLinks.current ?? undefined });
    return cancelLinks;
  }, [cancelLinks, loadLinks, reads, returns, revision]);

  useEffect(() => {
    if (!readsChats) return;
    void loadChats({ again: shownChats.current ?? undefined });
    return cancelChats;
  }, [cancelChats, loadChats, readsChats, returns, revision]);

  const linksView = links.view;
  useEffect(() => {
    if (!reads || linksView.status !== "ready" || linksView.gathering === 0) return;
    const timer = setTimeout(
      () => void loadLinks({ again: linksView }),
      gatherDelay(linksView.gathering),
    );
    return () => clearTimeout(timer);
  }, [linksView, loadLinks, reads]);
  const chatsView = chats.view;
  useEffect(() => {
    if (!readsChats || chatsView.status !== "ready" || chatsView.gathering === 0) return;
    const timer = setTimeout(
      () => void loadChats({ again: chatsView }),
      gatherDelay(chatsView.gathering),
    );
    return () => clearTimeout(timer);
  }, [chatsView, loadChats, readsChats]);

  // As Search keeps focus in its own panel after a jump, a link that opens
  // another file keeps it in About: on this section's head, which stays as
  // About turns to that file, where the row pressed goes.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const { onOpenLink } = props;
  const openLink = useCallback(
    (source: string, line: number) => {
      const toggle = toggleRef.current;
      if (source !== path && toggle?.closest("section")?.contains(document.activeElement))
        toggle.focus();
      onOpenLink(source, line);
    },
    [onOpenLink, path],
  );

  return (
    <AboutLinksView
      links={shared ? null : linksView}
      chats={shared || props.onOpenChat === undefined ? null : chatsView}
      expanded={props.expanded}
      onToggle={props.onToggle}
      toggleRef={toggleRef}
      onOpenLink={openLink}
      onOpenChat={props.onOpenChat ?? OPENS_NO_CHAT}
      onMoreLinks={(seen) => {
        const shown = shownLinks.current;
        if (shown?.next && asksMore(linksGuard.current, seen)) void loadLinks({ after: shown });
      }}
      onMoreChats={(seen) => {
        const shown = shownChats.current;
        if (shown?.next && asksMore(chatsGuard.current, seen)) void loadChats({ after: shown });
      }}
      onRetryLinks={() => void loadLinks({})}
      onRetryChats={() => void loadChats({})}
    />
  );
}

// About for a file where this workspace's chats cannot be read: its links,
// which the engine's own index answers, then why the rest is missing.
export function AboutFileChatsOff(props: {
  workspaceId: string;
  path: string;
  revision: number;
  onOpenLink: (path: string, line: number) => void;
  notices: AboutNotices;
  words: string;
}) {
  const [linksOpen, setLinksOpen] = useState(true);
  return (
    <div data-testid="about-panel" className="flex min-h-0 flex-1 flex-col">
      <AboutHeader subject={{ path: props.path }} />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-2">
        <AboutLinks
          workspaceId={props.workspaceId}
          path={props.path}
          revision={props.revision}
          expanded={linksOpen}
          onToggle={() => setLinksOpen((open) => !open)}
          onOpenLink={props.onOpenLink}
          notices={props.notices}
        />
        <p data-testid="about-rail-off" className="m-0 px-4 py-6 text-center text-sm text-muted">
          {props.words}
        </p>
      </div>
    </div>
  );
}

// The rows shown, with "+" while more may come. With none shown yet, no count:
// while the index builds, a page can hold only files not yet read in.
function linksCount(links: ReadyLinks, chats: ReadyChatLinks | null): string | undefined {
  const shown = links.rows.length + (chats?.rows.length ?? 0);
  const more =
    links.next !== null ||
    links.gathering > 0 ||
    (chats !== null && (chats.next !== null || chats.gathering > 0));
  if (shown === 0) return more ? undefined : "0";
  return `${shown}${more ? "+" : ""}`;
}

// Show more reads a list's next page, though not while the list gathers with
// no rows: its pages then hold only files not yet read in, and the gathering
// reads the list again from the start.
const pagesOn = <Row,>(list: PagedRows<Row>) =>
  list.next !== null && (list.rows.length > 0 || list.gathering === 0);

// A link as its reader sees it: a wikilink's alias or target, a Markdown
// link's label, without the brackets.
function linkWords(source: string): string {
  const wiki = /^!?\[\[([^\]|]*)(?:\|([^\]]*))?\]\]$/.exec(source);
  const words = wiki ? (wiki[2] ?? wiki[1]) : /^!?\[([^\]]*)\]\(/.exec(source)?.[1];
  return words?.trim() || source;
}

// Words kept before a link that starts far into its line, so the link and
// what follows it stay in view in a narrow rail.
const LEAD_WORDS = 3;
const LEAD_CHARS = 16;

// The words around a link, with the link's own words marked. Main clamps the
// range; this guards a range that drifted anyway, so it never throws.
function LinkSnippet(props: { link: LinkEntry }) {
  const { snippet } = props.link;
  const start = Math.max(0, Math.min(props.link.highlightStart, snippet.length));
  const end = Math.max(start, Math.min(props.link.highlightEnd, snippet.length));
  let before = snippet.slice(0, start);
  if (before.length > LEAD_CHARS) {
    const words = before.split(/(?<=\s)(?=\S)/);
    if (words.length > LEAD_WORDS) before = `…${words.slice(-LEAD_WORDS).join("")}`;
  }
  return (
    <span className="col-start-2 col-end-4 min-w-0 truncate text-[12px] leading-4 text-subtle">
      {before}
      <mark className="bg-transparent text-muted">{linkWords(snippet.slice(start, end))}</mark>
      {snippet.slice(end)}
    </span>
  );
}

// One link into the file: the file it is in, then the words around it. The
// tooltip holds the whole line and the file's path.
function LinkRow(props: { link: LinkEntry; onOpen: () => void }) {
  const { link } = props;
  return (
    <button
      type="button"
      data-testid="about-link"
      data-path={link.source}
      data-line={link.line}
      title={`${link.snippet}\n${link.source}`}
      onClick={props.onOpen}
      className={ABOUT_TWO_LINES}
    >
      <span aria-hidden className={`${MARK_BOX} text-subtle`}>
        <KindGlyph kind={fileKindForPath(link.source)} size={14} />
      </span>
      <span className="col-start-2 col-end-4 min-w-0 truncate text-ink">{link.title}</span>
      <LinkSnippet link={link} />
    </button>
  );
}

export const OFFSCREEN_ROW = "[content-visibility:auto] [contain-intrinsic-size:auto_28px]";
const OFFSCREEN_TWO_LINES = "[content-visibility:auto] [contain-intrinsic-size:auto_48px]";

const linkKey = (link: LinkEntry) => `${link.source}\0${link.ordinal}`;
const chatLinkKey = (mention: ChatFileMentionRecord) => mention.attachment.attachmentId;

const LinkList = memo(function LinkList(props: {
  rows: LinkEntry[];
  onOpenLink: (path: string, line: number) => void;
}) {
  return (
    <ul data-testid="about-links-list" className="m-0 list-none p-0">
      {props.rows.map((link) => (
        <li key={linkKey(link)} className={OFFSCREEN_TWO_LINES}>
          <LinkRow link={link} onOpen={() => props.onOpenLink(link.source, link.line)} />
        </li>
      ))}
    </ul>
  );
});

const ChatLinkList = memo(function ChatLinkList(props: {
  rows: ChatFileMentionRecord[];
  onOpenChat: (mention: ChatFileMentionRecord) => void;
}) {
  return (
    <ul data-testid="chat-file-mentions" className="m-0 list-none p-0">
      {props.rows.map((mention) => (
        <li key={chatLinkKey(mention)} className={OFFSCREEN_TWO_LINES}>
          <ChatLinkRow mention={mention} onOpen={() => props.onOpenChat(mention)} />
        </li>
      ))}
    </ul>
  );
});

// A chat message that links to the file: where it was said and when, then
// who said what. The record names no author kind, so no avatar guesses one.
function ChatLinkRow(props: { mention: ChatFileMentionRecord; onOpen: () => void }) {
  const { mention } = props;
  const when = formatChatTime(mention.message.createdAtMs);
  const where = mention.channelName ?? mention.thread.title;
  return (
    <button
      type="button"
      data-testid="chat-file-mention"
      data-thread-id={mention.thread.id}
      title={`${mention.message.authorDisplayName}: ${mention.message.preview}`}
      onClick={props.onOpen}
      className={ABOUT_TWO_LINES}
    >
      <span aria-hidden className={`${MARK_BOX} text-subtle`}>
        <ObjectGlyph kind={mention.channelKind === "channel" ? "group" : "chat"} size={14} />
      </span>
      <span className="min-w-0 truncate text-ink">{where}</span>
      <time
        dateTime={when.iso}
        title={when.label}
        className="shrink-0 text-[12px] tabular-nums text-subtle"
      >
        {formatShortTime(mention.message.createdAtMs)}
      </time>
      <span className="col-start-2 col-end-4 min-w-0 truncate text-[12px] leading-4 text-subtle">
        <span className="text-muted">{mention.message.authorDisplayName}</span>{" "}
        {mention.message.preview}
      </span>
    </button>
  );
}

// Show more pressed with focus on it hands focus to the first row the page
// adds, so a keyboard reader goes on from there, and keeps a place when the
// last page takes Show more away. Only while focus is still on Show more, or
// was lost with it: a person who moved on keeps their place.
export function useFocusAddedRow<Row>(
  rows: readonly Row[] | null,
  keyOf: (row: Row) => string,
  toggle: RefObject<HTMLButtonElement | null>,
  selector: string,
) {
  const pressedFrom = useRef<Element | null | undefined>(undefined);
  const shown = useRef(rows);
  useEffect(() => {
    const before = shown.current;
    shown.current = rows;
    const from = pressedFrom.current;
    if (from === undefined) return;
    if (rows === null) {
      pressedFrom.current = undefined;
      return;
    }
    // A page adds rows after the ones shown, the same rows by key, though a
    // row the page repeats is a new record. A read from the start that lands
    // first replaces them instead, and the press waits on its page.
    const added =
      before !== null &&
      rows.length > before.length &&
      before.every((row, index) => keyOf(rows[index]!) === keyOf(row));
    if (!added) return;
    pressedFrom.current = undefined;
    const section = toggle.current?.closest("section");
    const active = document.activeElement;
    const lost =
      active === null || active === document.body || (section != null && active.contains(section));
    if (active === from || lost)
      section?.querySelectorAll<HTMLElement>(selector)[before.length]?.focus();
  }, [keyOf, rows, selector, toggle]);
  return useCallback(() => {
    pressedFrom.current = document.activeElement;
  }, []);
}

// The Links section for answers already in hand. The states page draws it.
export function AboutLinksView(props: {
  // Null for a file under shared-with-me/, whose links dohc does not list yet.
  links: LinksView | null;
  // Null where this workspace's chats are not read.
  chats: ChatLinksView | null;
  expanded: boolean;
  onToggle: () => void;
  toggleRef?: RefObject<HTMLButtonElement | null>;
  onOpenLink: (path: string, line: number) => void;
  onOpenChat: (mention: ChatFileMentionRecord) => void;
  // The page after the newest answer the owner holds, which may be newer than
  // the one drawn here. `seen` when a Show more row came into view rather
  // than being pressed.
  onMoreLinks: (seen?: boolean) => void;
  onMoreChats: (seen?: boolean) => void;
  onRetryLinks: () => void;
  onRetryChats: () => void;
}) {
  const { links, chats } = props;
  const linkRows = links?.status === "ready" ? links : null;
  const chatRows = chats?.status === "ready" ? chats : null;
  const count =
    linkRows !== null && (chats === null || chatRows !== null)
      ? linksCount(linkRows, chatRows)
      : undefined;
  const empty = count === "0";
  const ownToggle = useRef<HTMLButtonElement>(null);
  const toggleRef = props.toggleRef ?? ownToggle;
  const focusAddedLink = useFocusAddedRow(
    linkRows?.rows ?? null,
    linkKey,
    toggleRef,
    '[data-testid="about-link"]',
  );
  const focusAddedChat = useFocusAddedRow(
    chatRows?.rows ?? null,
    chatLinkKey,
    toggleRef,
    '[data-testid="chat-file-mention"]',
  );
  return (
    <AboutSection
      id="links"
      label="Links"
      count={count}
      empty={empty}
      expanded={props.expanded}
      onToggle={props.onToggle}
      toggleRef={toggleRef}
    >
      {links === null ? (
        <AboutNote testId="about-links-shared" icon={Link2Off}>
          dohc does not list links into files shared with you yet.
        </AboutNote>
      ) : links.status === "loading" ? (
        <PendingState className="px-2 py-1" />
      ) : links.status === "failed" ? (
        <RetryRow testId="about-links-failed" onRetry={props.onRetryLinks} />
      ) : (
        <>
          {links.gathering > 0 || (chatRows?.gathering ?? 0) > 0 ? (
            <AboutGathering testId="about-links-gathering" />
          ) : null}
          {links.rows.length > 0 ? (
            <LinkList rows={links.rows} onOpenLink={props.onOpenLink} />
          ) : null}
          {pagesOn(links) ? (
            <AboutMore
              testId="about-links-more"
              watch={links.rows}
              onMore={(focused) => {
                if (focused) focusAddedLink();
                props.onMoreLinks();
              }}
              onSeen={() => props.onMoreLinks(true)}
            />
          ) : null}
        </>
      )}
      {chats === null ? null : chats.status === "loading" ? (
        // Below rows already shown, chats that link here arrive without a
        // placeholder. With none shown, the section is still loading.
        linkRows !== null && linksCount(linkRows, null) === "0" ? (
          <PendingState className="px-2 py-1" />
        ) : null
      ) : chats.status === "failed" ? (
        <RetryRow testId="about-chat-links-failed" onRetry={props.onRetryChats} />
      ) : (
        <>
          {chats.rows.length > 0 ? (
            <ChatLinkList rows={chats.rows} onOpenChat={props.onOpenChat} />
          ) : null}
          {pagesOn(chats) ? (
            <AboutMore
              testId="about-chat-links-more"
              watch={chats.rows}
              onMore={(focused) => {
                if (focused) focusAddedChat();
                props.onMoreChats();
              }}
              onSeen={() => props.onMoreChats(true)}
            />
          ) : null}
        </>
      )}
    </AboutSection>
  );
}

// The file History asks about. Its object id comes from the file's chats
// read: loading until that answers, updating while the engine still reads the
// workspace's files in, null for a file the engine does not track, and a
// failed read offers that read's Try again.
export type AboutFile =
  | typeof LOADING
  | { status: "updating" }
  | { status: "failed"; retry: () => void }
  | { status: "ready"; objectId: string | null };

// `held` is History holding the file's changes back because its rules can't
// be read, a state of the surface drawn in place (HistoryPolicyStates.tsx).
// `updating` is History still taking in recent changes, read again soon at
// first. Nothing failed in either, so neither files a row.
export type HistoryView =
  | typeof LOADING
  | { status: "ready"; moments: EngineMomentRecord[]; more: boolean }
  | { status: "untracked" }
  | { status: "updating" }
  | { status: "held"; words: string; retry: () => void }
  | { status: "failed"; retry: () => void };

// Enough of a file's changes to fill its latest groups, of which About shows
// a few. The rest are one press away in History.
const HISTORY_READ = 20;
const HISTORY_GROUPS = 3;

export function AboutHistory(props: {
  workspaceId: string;
  path: string;
  file: AboutFile;
  // Changes when the workspace's history grows, so the rows follow edits.
  revision: number;
  // History stopped recording, so its answers may be missing changes.
  paused: boolean;
  expanded: boolean;
  onToggle: () => void;
  onOpenMoment: (momentId: string, filePath: string) => void;
  onOpenHistory?: () => void;
  notices: AboutNotices;
}) {
  const { workspaceId, file } = props;
  const objectId = file.status === "ready" ? file.objectId : null;
  const read = useSectionRead<HistoryView>(
    `${workspaceId}\0${props.path}\0${objectId ?? ""}`,
    `about-history:${props.path}`,
    props.notices,
  );
  const { begin, cancel } = read;
  // History can finish taking in changes without adding one, so no newer
  // revision is sure to come: an updating answer schedules the next read.
  // Any read that starts first replaces it.
  const nextRead = useRef<ReturnType<typeof setTimeout>>(undefined);
  const load = useCallback(
    async (updatingReads = 0) => {
      if (objectId === null) return;
      clearTimeout(nextRead.current);
      const request = begin();
      const failed = { status: "failed", retry: () => void load() } as const;
      try {
        const response = await bridge().listEngineMoments({
          workspaceId,
          objectId,
          limit: HISTORY_READ,
        });
        if (!("status" in response)) {
          request.settle({
            status: "ready",
            moments: response.moments,
            more: response.nextCursor !== null,
          });
          return;
        }
        if (response.status === "updating") {
          if (!request.current()) return;
          request.settle({ status: "updating" });
          nextRead.current = setTimeout(
            () => void load(updatingReads + 1),
            gatherDelay(updatingReads + 1),
          );
          return;
        }
        request.settle({
          status: "held",
          words: historyHiddenWords(response.unreadable),
          retry: failed.retry,
        });
      } catch (error) {
        request.fail(
          failed,
          ipcErrorMessage(error, "dohc could not load History for this file."),
          error,
          failed.retry,
        );
      }
    },
    [begin, objectId, workspaceId],
  );
  useEffect(() => {
    if (!props.expanded || objectId === null) return;
    void load();
    return () => {
      cancel();
      clearTimeout(nextRead.current);
    };
  }, [cancel, load, objectId, props.expanded, props.revision]);

  const view: HistoryView =
    file.status === "loading" || file.status === "updating"
      ? file
      : file.status === "failed"
        ? { status: "failed", retry: file.retry }
        : file.objectId === null
          ? { status: "untracked" }
          : read.view;
  return (
    <AboutHistoryView
      view={view}
      paused={props.paused}
      expanded={props.expanded}
      onToggle={props.onToggle}
      onOpenMoment={props.onOpenMoment}
      {...(props.onOpenHistory ? { onOpenHistory: props.onOpenHistory } : {})}
    />
  );
}

// The History section for an answer already in hand. The states page draws it.
export function AboutHistoryView(props: {
  view: HistoryView;
  // History stopped recording: the line replaces taking in changes and heads
  // any rows, which may be missing changes.
  paused?: boolean;
  expanded: boolean;
  onToggle: () => void;
  onOpenMoment: (momentId: string, filePath: string) => void;
  onOpenHistory?: () => void;
}) {
  const { view } = props;
  // Consecutive changes fold as History folds them, so a run of edits is one row.
  const groups = useMemo(
    () =>
      view.status === "ready"
        ? groupTimeline(view.moments.map((moment) => ({ kind: "file" as const, moment }))).flatMap(
            (item) => (item.kind === "files" ? [item.group] : []),
          )
        : [],
    [view],
  );
  const shown = groups.slice(0, HISTORY_GROUPS);
  const readMore = view.status === "ready" && view.more;
  // The head counts changes, as a run's "5+ changes" does, not rows.
  const count =
    view.status === "ready" ? `${view.moments.length}${readMore ? "+" : ""}` : undefined;
  const [openRuns, setOpenRuns] = useState<ReadonlySet<string>>(() => new Set());
  const toggleRun = (key: string) =>
    setOpenRuns((open) => {
      const next = new Set(open);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  // Its words start where a row's name does.
  const paused = props.paused ? (
    <HistoryPaused testId="about-history-paused" className="px-2 py-1" />
  ) : null;
  return (
    <AboutSection
      id="history"
      label="History"
      count={count}
      empty={view.status === "ready" && view.moments.length === 0 && !view.more && !paused}
      expanded={props.expanded}
      onToggle={props.onToggle}
      actions={
        props.onOpenHistory ? (
          <SectionActionButton
            testId="about-history-all"
            label="Open History"
            onClick={props.onOpenHistory}
          >
            <History size={13} aria-hidden />
          </SectionActionButton>
        ) : undefined
      }
    >
      {view.status === "loading" ? (
        <PendingState className="px-2 py-1" />
      ) : view.status === "failed" ? (
        <RetryRow testId="about-history-failed" onRetry={view.retry} />
      ) : view.status === "untracked" ? (
        <AboutNote testId="about-history-untracked">
          History does not track this file yet.
        </AboutNote>
      ) : view.status === "updating" ? (
        (paused ?? <HistoryUpdating testId="about-history-updating" className="px-2 py-1" />)
      ) : view.status === "held" ? (
        // The words end in "try again", so the control they name is here.
        <AboutNote
          testId="about-history-held"
          icon={EyeOff}
          action={{ label: "Try again", run: view.retry }}
        >
          {view.words}
        </AboutNote>
      ) : view.moments.length === 0 ? (
        paused
      ) : (
        <ul className="m-0 list-none p-0">
          {paused ? <li>{paused}</li> : null}
          {shown.map(({ key, run, moments }, index) => {
            const [newest, ...earlier] = moments;
            const expanded = openRuns.has(key);
            return (
              <li key={key}>
                <HistoryRow
                  moment={newest!}
                  context="file"
                  onOpen={props.onOpenMoment}
                  {...(earlier.length > 0
                    ? {
                        // The read's last group may go on past it.
                        fold: {
                          count: moments.length,
                          more: readMore && index === groups.length - 1,
                          expanded,
                          onToggle: () => toggleRun(key),
                        },
                      }
                    : {})}
                />
                {expanded
                  ? earlier.map((moment) => (
                      <HistoryRow
                        key={moment.id}
                        moment={moment}
                        context="file"
                        nested={run ? "run" : "pass"}
                        onOpen={props.onOpenMoment}
                      />
                    ))
                  : null}
              </li>
            );
          })}
        </ul>
      )}
    </AboutSection>
  );
}

export type AccessView =
  | typeof LOADING
  | { status: "ready"; answer: AccessAnswer }
  | { status: "failed" };

type AccessRow = AccessAnswer["rows"][number];
type ShareLevel = NonNullable<Extract<AccessRow, { kind: "share" }>["access"]>;

// The level a share grants, in the words the share lists use.
export const LEVELS: Record<ShareLevel, { icon: LucideIcon; label: string }> = {
  view: { icon: Eye, label: "View" },
  "read-only": { icon: Eye, label: "View" },
  comment: { icon: MessageSquare, label: "Comment" },
  edit: { icon: Pencil, label: "Edit" },
  "read-write": { icon: Pencil, label: "Edit" },
};

// What Access is about, in the words its notes use.
export type AccessNoun = "file" | "chat";

// What an empty list means, within what it covers. Never "no access": an
// answer with no coverage is unknown, not empty. Others reach a file through
// a share or the workspace's members, who are listed with it, so a complete
// answer with no row, or no permission on a Collection, leaves only its
// owner: one row says so. A listing that has not finished claims nothing.
type EmptyWithin = { only: true } | { only: false; words: string };
const EMPTY_WITHIN: Record<
  Exclude<AccessAnswer["coverage"]["kind"], "unavailable">,
  (noun: AccessNoun) => EmptyWithin
> = {
  granted: () => ({ only: true }),
  "received-own-grant": (noun) => ({
    only: false,
    words: `No share with you includes this ${noun}.`,
  }),
  "received-account": (noun) => ({
    only: false,
    words: `No share with you includes this ${noun}.`,
  }),
  collection: () => ({ only: true }),
};

function emptyWithin(answer: AccessAnswer, noun: AccessNoun): EmptyWithin | null {
  const kind = answer.coverage.kind;
  return answer.freshness === "unknown" || kind === "unavailable" ? null : EMPTY_WITHIN[kind](noun);
}

function OnlyYou() {
  return (
    <span
      data-testid="about-access-empty"
      className="flex min-w-0 items-center gap-1 text-[12px] font-normal text-muted"
    >
      <Lock size={12} aria-hidden className="shrink-0" />
      <span className="truncate">Only you</span>
    </span>
  );
}

function OnlyYouRow() {
  return (
    <div data-testid="about-access-empty" className={`${ABOUT_ROW} h-7`}>
      <span aria-hidden className={`${MARK_BOX} text-muted`}>
        <Lock size={14} />
      </span>
      <span className="min-w-0 flex-1 truncate text-ink">Only you</span>
    </div>
  );
}

// The count is who has access now: ended and damaged grants stay listed, but
// do not count.
function grantedCount(answer: AccessAnswer, people = 0): string {
  const active =
    people +
    answer.rows.filter((row) => row.kind === "collection" || row.status === "active").length;
  return `${active}${answer.nextCursor ? "+" : ""}`;
}

type ShareAccessRow = Extract<AccessRow, { kind: "share" }>;

function AccessRowView(props: {
  row: AccessRow;
  ownName?: string;
  onManageShare?: (row: ShareAccessRow) => void;
}) {
  const { row } = props;
  if (row.kind === "collection") {
    return (
      <div className={`${ABOUT_ROW} h-7`}>
        {row.appId === null ? (
          <ChatAvatar
            presentation={neutralPresentation}
            name={row.principal}
            kind="human"
            size="strip"
          />
        ) : (
          <span className={`${MARK_BOX} text-subtle`}>
            <ObjectGlyph kind="app" size={14} />
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{row.principal}</span>
      </div>
    );
  }
  const who =
    row.via === "link"
      ? "Anyone with the link"
      : row.via === "received"
        ? "You"
        : (row.recipientEmail ?? row.recipientUserId ?? "Unnamed person");
  const level = row.access === null ? null : LEVELS[row.access];
  const sharer = row.via === "received" ? (row.sharerName ?? row.granterEmail) : null;
  const actionable =
    props.onManageShare !== undefined &&
    row.via !== "received" &&
    row.status === "active" &&
    row.selector?.kind !== "workspace";
  const content = (
    <>
      {row.via === "link" ? (
        <LinkMark />
      ) : (
        // Your own row reads "You", and its avatar takes your name's letter.
        <ChatAvatar
          presentation={row.via === "received" ? ownPresentation : neutralPresentation}
          name={row.via === "received" && props.ownName ? props.ownName : who}
          kind="human"
          size="strip"
        />
      )}
      {/* An ended or damaged grant is listed but not counted, so its name steps down from ink. */}
      <span className={`min-w-0 flex-1 truncate ${row.status === "active" ? "text-ink" : ""}`}>
        {who}
      </span>
      {row.status !== "active" ? (
        <span className="shrink-0 text-[12px] text-muted">
          {row.selector?.kind === "workspace" && row.selector.role
            ? `${ROLE_WORDS[row.selector.role]} · `
            : ""}
          {row.status === "damaged" ? "Damaged" : "Ended"}
        </span>
      ) : level ? (
        <span className="shrink-0 text-[12px] text-muted">Can {level.label.toLowerCase()}</span>
      ) : null}
    </>
  );
  if (actionable) {
    return (
      <button
        type="button"
        data-testid="about-access-row"
        data-via={row.via}
        data-status={row.status}
        title="Manage share"
        aria-label={`Manage share for ${who}${level ? `, Can ${level.label.toLowerCase()}` : ""}`}
        onClick={() => props.onManageShare?.(row)}
        className={`${ABOUT_ROW_BUTTON} group h-7`}
      >
        {content}
        <ChevronRight size={12} aria-hidden className="shrink-0 text-subtle group-hover:text-ink" />
      </button>
    );
  }
  return (
    <div
      data-testid="about-access-row"
      data-via={row.via}
      data-status={row.status}
      title={sharer ? `Shared by ${sharer}` : undefined}
      className={`${ABOUT_ROW} h-7`}
    >
      {content}
    </div>
  );
}

// A level change applies at once, as it does to the composer, so the
// membership's own row shows the level the relay last named. Once the
// membership ends, that row says so.
function withMembershipLevel(
  view: AccessView,
  level: AccessContext["membershipLevel"],
  ended: boolean,
): AccessView {
  if (!level || view.status !== "ready") return view;
  const rows = view.answer.rows.map((row) =>
    row.kind !== "share" ||
    row.via !== "received" ||
    row.status !== "active" ||
    row.selector?.kind !== "workspace"
      ? row
      : ended
        ? { ...row, status: "revoked" as const }
        : row.access !== level
          ? { ...row, access: level }
          : row,
  );
  return rows.some((row, index) => row !== view.answer.rows[index])
    ? { ...view, answer: { ...view.answer, rows } }
    : view;
}

const ROLE_WORDS = { owner: "Owner", admin: "Admin", member: "Member" } as const;
// A workspace with members reaches everyone in it, so Access lists the people
// on the Members page, as the relay names them to this account.
type MemberPeople =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "refused" }
  | { status: "ready"; view: WorkspaceMembersView };

// The owner's listing names each membership as a share. Access shows them as people.
const isMembershipRow = (row: AccessRow): boolean =>
  row.kind === "share" && row.via !== "received" && row.selector?.kind === "workspace";

// It reads while the section is open, and keeps what it read while closed.
function useMemberPeople(
  workspaceId: string,
  member: boolean,
  expanded: boolean,
  notices: AboutNotices,
) {
  const [read, setRead] = useState<{ key: string; people: MemberPeople } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const identity = `about-access-members:${workspaceId}`;
  useEffect(() => {
    if (!member || !expanded) return;
    let current = true;
    // A list already shown stays while it reads again.
    setRead((shown) =>
      shown?.key === workspaceId && shown.people.status === "ready"
        ? shown
        : { key: workspaceId, people: { status: "loading" } },
    );
    void (async () => {
      let result: Awaited<ReturnType<ReturnType<typeof bridge>["workspaceMembers"]>>;
      try {
        result = await bridge().workspaceMembers({ workspaceId, request: { action: "list" } });
      } catch (cause) {
        if (!current) return;
        setRead({ key: workspaceId, people: { status: "failed" } });
        notices.report({
          identity,
          message: ipcErrorMessage(cause, "dohc could not load Members."),
          cause,
          retry: () => setAttempt((count) => count + 1),
        });
        return;
      }
      if (!current) return;
      notices.clear(identity);
      setRead({
        key: workspaceId,
        people:
          result?.status === "ready"
            ? { status: "ready", view: result.view }
            : { status: "refused" },
      });
    })();
    return () => {
      current = false;
    };
  }, [attempt, expanded, identity, member, notices, workspaceId]);
  return {
    people: !member
      ? null
      : read?.key === workspaceId
        ? read.people
        : { status: "loading" as const },
    retry: () => setAttempt((count) => count + 1),
  };
}

// The people in the workspace, as the Members page lists them. The owner and
// admins also read each email, and the members' one level.
function MemberPeopleList(props: { view: WorkspaceMembersView }) {
  const { view } = props;
  const people = view.people.filter((person) => person.state === "active");
  const manager = view.viewer.role !== "member";
  return (
    <>
      <ul className="m-0 list-none p-0" data-testid="about-access-people">
        {people.map((person) => {
          const self = person.memberId === view.viewer.memberId;
          const name = person.name?.trim() || person.email || "No name";
          return (
            <li key={person.memberId}>
              <div
                data-testid="about-access-person"
                title={person.email ?? name}
                className={`${ABOUT_ROW} h-7`}
              >
                <ChatAvatar
                  presentation={relayPresentation(person.paletteSlot, self)}
                  name={name}
                  kind="human"
                  size="strip"
                />
                {/* "You" sits beside the name, as on the Members page, so the role reads on its own. */}
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="min-w-0 truncate text-ink">{name}</span>
                  {self ? <span className="shrink-0 text-[11px] text-subtle">You</span> : null}
                </span>
                <span className="shrink-0 text-[11px] text-muted">{ROLE_WORDS[person.role]}</span>
              </div>
            </li>
          );
        })}
      </ul>
      {manager ? (
        <p data-testid="about-access-member-level" className="m-0 px-2 py-1 text-[11px] text-muted">
          Members can {LEVELS[view.memberLevel].label.toLowerCase()}
        </p>
      ) : null}
    </>
  );
}

const activePeople = (view: WorkspaceMembersView) =>
  view.people.filter((person) => person.state === "active").length;

function AboutMemberAccess(props: {
  people: Exclude<MemberPeople, { status: "refused" }>;
  expanded: boolean;
  onToggle: () => void;
  onRetry: () => void;
  toggleRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { people } = props;
  return (
    <AboutSection
      id="access"
      label="Access"
      count={people.status === "ready" ? String(activePeople(people.view)) : undefined}
      expanded={props.expanded}
      onToggle={props.onToggle}
      toggleRef={props.toggleRef}
    >
      {people.status === "loading" ? (
        <PendingState className="px-2 py-1" />
      ) : people.status === "failed" ? (
        <RetryRow testId="about-access-failed" onRetry={props.onRetry}>
          dohc could not load Members.
        </RetryRow>
      ) : (
        <MemberPeopleList view={people.view} />
      )}
    </AboutSection>
  );
}

// What Access asks about: a file by its path, or a chat by its wire identity.
export type AccessSubject =
  | { kind: "path"; path: string; versionId?: string | null }
  | { kind: "chat"; channelWireId: string };

export function AboutAccess(props: {
  workspaceId: string;
  subject: AccessSubject;
  // For a chat: whether this workspace reads it through someone else's
  // share. Null until the Chats page knows, which explains nothing.
  received?: boolean | null;
  // True while the active workspace version is still loading or switching.
  versionPending?: boolean;
  expanded: boolean;
  onToggle: () => void;
  notices: AboutNotices;
  context: AccessContext;
  toggleRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { workspaceId, subject } = props;
  const { facts, openSyncSettings, connect } = props.context;
  const noun = subject.kind === "path" ? "file" : "chat";
  const reason: AccessReason =
    subject.kind === "path"
      ? accessReasonFor(facts, subject.path)
      : props.received == null
        ? "unexplained"
        : accessReasonForLane(facts, props.received ? "received" : "granted");
  // The workspace's server answers for its own shares only. What was shared
  // with this account may live on another, so that cause names none.
  const allows = subject.kind === "path" ? pathAllows(facts, subject.path) : null;
  const owned = allows ? !allows.received : props.received === false;
  const server = owned ? props.context.server : null;
  // Only the owner shares a file further, from the same dialog as its header's Share.
  const { share, openSharing } = props.context;
  const sharePath = subject.kind === "path" && allows?.shareable && share ? subject.path : null;
  const versionId = subject.kind === "path" ? (subject.versionId ?? null) : null;
  // The key names the subject in full, kind first so a path never reads as a
  // wire id, and a read keyed on it asks about the ref it was built from.
  const subjectKey =
    subject.kind === "path"
      ? versionId
        ? `file:${subject.path}\0${versionId}`
        : `file:${subject.path}`
      : `chat:${subject.channelWireId}`;
  const ref: AccessObjectRef =
    subject.kind === "path"
      ? { kind: "path", path: subject.path, versionId }
      : { kind: "chat", channelWireId: subject.channelWireId };
  // The server connection the last refresh was asked under. A new one, such
  // as a Connect server that signed in, refreshes and reads again. A session
  // change reads the status twice, passing through "checking" each time, so
  // only a connection that was read counts.
  const connection =
    typeof facts.cloud === "string"
      ? facts.cloud
      : `${facts.cloud.connected}:${facts.cloud.workspaceSynced}:${facts.cloud.workspaceSyncConnected}`;
  const waitingForVersion = subject.kind === "path" && props.versionPending === true;
  const waitingForVersionRef = useRef(waitingForVersion);
  waitingForVersionRef.current = waitingForVersion;
  const read = useSectionRead<AccessView>(
    `${workspaceId}\0${subjectKey}`,
    `about-access:${subjectKey}`,
    props.notices,
  );
  const { begin, cancel } = read;
  // One read: from the start, or the page after `after`. Asking main to
  // check again happens when a person opens the section or tries again, not
  // on every file they pass through with it open. Its outcome is the
  // answer's own freshness, so a refused refresh is not reported apart.
  const load = useCallback(
    async (options: { refresh?: boolean | "reconnected"; after?: AccessAnswer }) => {
      if (waitingForVersionRef.current) return;
      const request = begin();
      const retry = () => void load({ refresh: true });
      try {
        let paced = false;
        if (options.refresh) {
          const refreshed = await bridge()
            .requestAccessRefresh({ workspaceId, reason: "access-expand" })
            .catch(() => undefined);
          if (!request.current()) return;
          paced = refreshed?.status === "paced";
        }
        const cursor = options.after?.nextCursor ?? undefined;
        const answer = await bridge().getObjectAccess({
          workspaceId,
          ref,
          ...(cursor ? { cursor } : {}),
        });
        // A page cursor belongs to the listing it came from. When that
        // listing changed, main refuses the cursor, so read from the start.
        if (options.after && answer.coverage.kind === "unavailable") {
          if (request.current()) void load({});
          return;
        }
        request.settle({
          status: "ready",
          answer: options.after
            ? appendAccessPage(options.after, answer)
            : paced && options.refresh === true
              ? awaitingCheck(answer)
              : answer,
        });
        // When main's next check ends, read again in place.
        if (paced) {
          const checked = await bridge()
            .requestAccessRefresh({ workspaceId, reason: "access-expand", wait: true })
            .catch(() => undefined);
          if (checked && request.current()) void load({});
        }
      } catch (error) {
        request.fail(
          { status: "failed" },
          ipcErrorMessage(error, `dohc could not check who has access to this ${noun}.`),
          error,
          retry,
        );
      }
    },
    // `ref` follows `subjectKey`.
    [begin, noun, subjectKey, workspaceId],
  );
  const refreshedUnder = useRef<string | null>(null);
  useEffect(() => {
    if (!props.expanded || waitingForVersion) {
      refreshedUnder.current = null;
      if (waitingForVersion) props.notices.clear(`about-access:${subjectKey}`);
      return;
    }
    const checking = connection === "checking";
    const refresh = !checking && refreshedUnder.current !== connection;
    if (!checking) refreshedUnder.current = connection;
    void load({ refresh });
    return cancel;
  }, [cancel, connection, load, props.expanded, props.notices, subjectKey, waitingForVersion]);
  // A share made in the dialog changes who has access, so Access reads again
  // when it closes. An "Only you" head has no toggle to ask again with.
  const sharing = props.context.sharing === true;
  const wasSharing = useRef(sharing);
  useEffect(() => {
    const closed = wasSharing.current && !sharing;
    wasSharing.current = sharing;
    if (closed && props.expanded && !waitingForVersion) void load({ refresh: true });
  }, [load, props.expanded, sharing, waitingForVersion]);
  // Sync works again: an open Access not showing a fresh answer reads again, as main has it.
  const reconnects = props.context.reconnects;
  const readReconnects = useRef(reconnects);
  const fresh = read.view.status === "ready" && read.view.answer.freshness === "fresh";
  useEffect(() => {
    if (readReconnects.current === reconnects) return;
    readReconnects.current = reconnects;
    if (props.expanded && !waitingForVersion && !fresh) void load({ refresh: "reconnected" });
  }, [fresh, load, props.expanded, reconnects, waitingForVersion]);

  const setup = useMemo<AccessSetup>(
    () => ({ reason, server, openSyncSettings, connect }),
    [connect, openSyncSettings, reason, server],
  );
  const { membershipLevel } = props.context,
    membershipEnded = props.context.membershipEnded === true;
  const view = useMemo(
    () => withMembershipLevel(read.view, membershipLevel, membershipEnded),
    [membershipEnded, membershipLevel, read.view],
  );
  const joined = membershipLevel !== undefined;
  // The owner's answer names each membership. Access then reads the people from the Members page.
  const ownedMembers =
    !waitingForVersion &&
    !joined &&
    view.status === "ready" &&
    view.answer.rows.some(isMembershipRow);
  // Members answers only the account that joined, so another one reads nothing a Try again could fix.
  const otherAccount = joined ? props.context.otherAccount : undefined;
  const members = useMemberPeople(
    workspaceId,
    (joined && !membershipEnded && !otherAccount) || ownedMembers,
    props.expanded,
    props.notices,
  );
  if (otherAccount && !membershipEnded) {
    return (
      <AboutSection id="access" label="Access" expanded={props.expanded} onToggle={props.onToggle}>
        {/* The band says why, with Switch account. Access only says why it lists no one. */}
        <AboutNote testId="about-access-other-account" reason="other-account" icon={User}>
          Signed in as another account
        </AboutNote>
      </AboutSection>
    );
  }
  // A relay that lists no Members page for this account leaves main's answer.
  if (joined && members.people && members.people.status !== "refused") {
    return (
      <AboutMemberAccess
        people={members.people}
        expanded={props.expanded}
        onToggle={props.onToggle}
        onRetry={members.retry}
        toggleRef={props.toggleRef}
      />
    );
  }
  const people =
    ownedMembers && members.people?.status === "ready" ? members.people.view : undefined;
  return (
    <AboutAccessView
      view={
        waitingForVersion || (ownedMembers && members.people?.status === "loading")
          ? { status: "loading" }
          : view
      }
      {...(people ? { people } : {})}
      expanded={props.expanded}
      onToggle={props.onToggle}
      toggleRef={props.toggleRef}
      onRetry={() => {
        if (!waitingForVersion) void load({ refresh: true });
      }}
      onMore={(answer) => {
        if (!waitingForVersion) void load({ after: answer });
      }}
      setup={setup}
      noun={noun}
      {...(props.context.ownName ? { ownName: props.context.ownName } : {})}
      {...(sharePath !== null && share ? { onShare: () => share(sharePath) } : {})}
      {...(owned && openSharing
        ? { onManageShare: (row) => openSharing({ lane: "granted", shareId: row.shareId }) }
        : {})}
    />
  );
}

// The freshness of an answer, when main checked it, and for a list, what it covers.
export function AccessChecked(props: { testId: string; answer: AccessAnswer; scope?: string }) {
  const { answer } = props;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-2 pb-1">
      <StateMark
        testId={props.testId}
        state={answer.freshness}
        shown={`access-${answer.freshness}`}
        className="shrink-0"
      />
      {answer.checkedAtMs !== null ? (
        <time
          dateTime={formatChatTime(answer.checkedAtMs).iso}
          title={formatChatTime(answer.checkedAtMs).label}
          className="shrink-0 text-[12px] tabular-nums text-subtle"
        >
          {/* Beside "Checked" the time reads on its own. Beside any other state it says what it is. */}
          {answer.freshness === "fresh" ? "" : "Last checked "}
          {formatShortTime(answer.checkedAtMs)}
        </time>
      ) : null}
      {props.scope ? (
        <span
          data-testid={`${props.testId}-scope`}
          className="whitespace-nowrap text-[12px] text-subtle"
        >
          {props.scope}
        </span>
      ) : null}
    </div>
  );
}

const unexplainedFor = (noun: AccessNoun) =>
  `dohc could not check access for this ${noun}. Someone may still have access.`;
export const SIGNED_OUT_ACCESS = "Connect your server to check who has access.";
const MISSING: Record<AccessNoun, string> = {
  file: "This file is no longer available at this path.",
  chat: "This chat is no longer in this workspace.",
};

// Why an answer covers nothing, in the words and the one action that can
// change it. Only a cause dohc cannot name offers Try again. `testId` names
// the surface; `unexplained` is what an answer dohc cannot explain means
// there, and `signedOut` what connecting would show there.
export function AccessUnknown(props: {
  testId: string;
  unexplained: string;
  signedOut: string;
  answer: AccessAnswer;
  setup: AccessSetup;
  onRetry: () => void;
  noun?: AccessNoun;
  introduction?: ReactNode;
}) {
  const { answer, setup, testId } = props;
  if (answer.visibility === "hidden") {
    return (
      <AboutNote testId={`${testId}-unknown`} reason="hidden" icon={EyeOff}>
        Shares do not include this {props.noun ?? "file"}.
      </AboutNote>
    );
  }
  if (answer.visibility === "missing") {
    return (
      <AboutNote testId={`${testId}-unknown`} reason="missing" icon={FileX}>
        {MISSING[props.noun ?? "file"]}
      </AboutNote>
    );
  }
  switch (setup.reason) {
    case "checking":
      return <PendingState className="px-2 py-1" />;
    case "not-synced":
      return (
        <AboutNote
          testId={`${testId}-unknown`}
          reason="not-synced"
          introduction={props.introduction}
          icon={CloudOff}
          action={{ label: "Sync and sharing", run: setup.openSyncSettings }}
        >
          Sharing needs sync, and this workspace is not synced.
        </AboutNote>
      );
    case "signed-out":
      return (
        <AboutNote
          testId={`${testId}-unknown`}
          reason="signed-out"
          introduction={props.introduction}
          icon={LogIn}
          action={{ label: "Connect server", run: setup.connect }}
        >
          {setup.server ? (
            <>
              Connect to <span className="font-medium">{serverName(setup.server)}</span> to check
              who has access.
            </>
          ) : (
            props.signedOut
          )}
        </AboutNote>
      );
    // Settings' Sync and sharing says the same, and holds what resumes it.
    case "other-account":
      return (
        <AboutNote
          testId={`${testId}-unknown`}
          reason="other-account"
          icon={CloudOff}
          action={{ label: "Sync and sharing", run: setup.openSyncSettings }}
        >
          {SYNC_UNCONFIRMED_ACCOUNT} Resume sync to check who has access.
        </AboutNote>
      );
    case "unexplained":
      return (
        <>
          <div className="px-2 pb-1">
            <StateMark
              testId={`${testId}-freshness`}
              state={answer.freshness}
              shown="access-unknown"
              title={props.unexplained}
            />
          </div>
          <AboutNote
            testId={`${testId}-unknown`}
            reason="unexplained"
            action={{ label: "Try again", run: props.onRetry }}
          >
            {props.unexplained}
          </AboutNote>
        </>
      );
  }
}

// The Access section for an answer already in hand. The states page draws it.
export function AboutAccessView(props: {
  view: AccessView;
  expanded: boolean;
  onToggle: () => void;
  toggleRef?: RefObject<HTMLButtonElement | null>;
  onRetry: () => void;
  onMore: (answer: AccessAnswer) => void;
  setup: AccessSetup;
  noun?: AccessNoun;
  onShare?: () => void;
  onManageShare?: (row: ShareAccessRow) => void;
  // The workspace's people, in place of the answer's membership rows.
  people?: WorkspaceMembersView;
  // Your display name, for your own row's avatar.
  ownName?: string;
}) {
  const { people } = props;
  const view: AccessView =
    people && props.view.status === "ready"
      ? {
          ...props.view,
          answer: {
            ...props.view.answer,
            rows: props.view.answer.rows.filter((row) => !isMembershipRow(row)),
          },
        }
      : props.view;
  const noun = props.noun ?? "file";
  const empty = view.status === "ready" ? emptyWithin(view.answer, noun) : null;
  // A fresh answer with something to show says nothing about itself; its
  // head's tooltip holds when main checked it. A file only you can open says
  // so in its head. A listing that did not finish still shows its check.
  const answer = view.status === "ready" && empty !== null ? view.answer : null;
  const fresh = answer?.freshness === "fresh";
  const listedNone = answer !== null && answer.rows.length === 0 && empty?.only === true;
  const listedAll = answer !== null && answer.coverage.complete && answer.nextCursor === null;
  const quietCheck = fresh && !(listedNone && !listedAll);
  // The page strip's Access says Only you under the same rule.
  const onlyYou = answer !== null && listsOnlyOwner(answer) && !people;
  return (
    <AboutSection
      id="access"
      label="Access"
      count={
        view.status === "ready" && empty !== null
          ? grantedCount(view.answer, people ? activePeople(people) : 0)
          : undefined
      }
      empty={onlyYou}
      summary={onlyYou ? <OnlyYou /> : undefined}
      toggleRef={props.toggleRef}
      {...(quietCheck && answer !== null && answer.checkedAtMs !== null
        ? { title: `Checked ${formatChatTime(answer.checkedAtMs).label}` }
        : {})}
      expanded={props.expanded}
      onToggle={props.onToggle}
      actions={
        props.onShare ? (
          <SectionActionButton
            testId="about-access-share"
            label="Share file"
            onClick={props.onShare}
          >
            <Share2 size={13} aria-hidden />
          </SectionActionButton>
        ) : undefined
      }
    >
      {view.status === "loading" ? (
        <PendingState className="px-2 py-1" />
      ) : view.status === "failed" ? (
        <RetryRow testId="about-access-failed" onRetry={props.onRetry} />
      ) : (
        <div
          data-testid="about-access-answer"
          data-freshness={view.answer.freshness}
          data-coverage={view.answer.coverage.kind}
          data-visibility={view.answer.visibility}
        >
          {empty === null ? (
            <AccessUnknown
              testId="about-access"
              unexplained={unexplainedFor(noun)}
              signedOut={SIGNED_OUT_ACCESS}
              noun={noun}
              answer={view.answer}
              setup={props.setup}
              onRetry={props.onRetry}
            />
          ) : (
            <>
              {quietCheck ? null : (
                <AccessChecked testId="about-access-freshness" answer={view.answer} />
              )}
              {people ? <MemberPeopleList view={people} /> : null}
              {view.answer.rows.length > 0 || people ? null : !empty.only ? (
                <AboutNote testId="about-access-empty">{empty.words}</AboutNote>
              ) : !view.answer.coverage.complete || view.answer.nextCursor !== null ? null : view
                  .answer.freshness === "fresh" ? (
                <OnlyYouRow />
              ) : (
                // An old listing can't say nobody else has access now: someone may have joined since.
                // The time line above says when it was checked.
                <AboutNote testId="about-access-empty">No one else</AboutNote>
              )}
              {view.answer.rows.length === 0 ? null : (
                <>
                  <ul className="m-0 list-none p-0">
                    {view.answer.rows.map((row) => (
                      <li
                        key={
                          row.kind === "share"
                            ? `${row.shareId}\0${row.grantId}\0${row.via}`
                            : row.principal
                        }
                      >
                        <AccessRowView
                          row={row}
                          {...(props.ownName ? { ownName: props.ownName } : {})}
                          {...(props.onManageShare ? { onManageShare: props.onManageShare } : {})}
                        />
                      </li>
                    ))}
                  </ul>
                  {view.answer.nextCursor !== null ? (
                    <AboutMore
                      testId="about-access-more"
                      onMore={() => props.onMore(view.answer)}
                    />
                  ) : null}
                </>
              )}
            </>
          )}
        </div>
      )}
    </AboutSection>
  );
}
