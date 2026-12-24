import { useFocusReturn, useFocusSurface } from "../ui/focusReturn";
import { middleClick } from "../ui/middleClick";
import { modalReturnTarget } from "../modalFocus";
import { onOverlayOpen } from "../overlayStack";
import { createPortal, flushSync } from "react-dom";
import { onComposerRoomChange } from "./toastClearance";
import { resumeKeyboardMark } from "../keyboardNavigation";
import { automationReachCopy } from "../automationReachCopy";
import {
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  GitMerge,
  GitPullRequestArrow,
  Info,
  MessageSquare,
  User,
  X,
  Zap,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import type { KeptTyping, NoticeRow } from "../../ipc/bridgeContract";
import type { NoticeKind } from "@dohc/workspace-contracts/relay";
import { noticesWords } from "@dohc/interface-words/notices";
import {
  DangerButton,
  IconButton,
  ROW_PRESS,
  RetryRow,
  SecondaryButton,
  SectionLabel,
  rowSecondaryButtonClass,
} from "../ui/controls";
import { animate } from "../reducedMotion";
import { noticeKey } from "../shell/useSentNotices";
import { useAllOrphanedDrafts } from "../orphanedDrafts";
import { DismissDraftControls, RecoveryList } from "../RecoveryList";
import { errorDetails } from "../shell/copyDetails";
import { CopyButton } from "../ui/CopyButton";
import { PathLine } from "../ui/PathLine";
import { AgentGlyph } from "../ui/KindGlyph";
import type { AutomationHoldNotice, AutomationStopNotice } from "../shell/useAutomationHolds";
import { AUTOMATION_NOTICE_KINDS, type NoticeTarget } from "../../notices/noticeTarget";
import { opensNote } from "../../notices/refusalNoticeKind";
import { cornerTime } from "../relativeTime";
import {
  neutralPresentation,
  presentationClasses,
  subscribePresentation,
} from "./actorPresentation";
import { personalAgentName } from "./chosenColors";

export type NoticeAction = {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  // Why it is disabled, shown under the row's actions and read as the
  // button's description.
  reason?: string;
  busy?: boolean;
  // It runs where the row is: Notices stays open and focus stays on the row.
  stays?: boolean;
};

// What opening a row comes to: null once its target opened, or a sentence
// that takes the place of the row's text, such as why the target is gone.
export type RowOpen = Promise<string | null>;

export type Notice = {
  // Sync/update notices use a fixed id; agent notices carry their own
  // per-(workspace, run, kind) id.
  id: string;
  tone: "danger" | "warning" | "success" | "neutral";
  title: string;
  body: string;
  // A line after the body that no clamp hides, such as how many more
  // files a list leaves out.
  lastLine?: string;
  // Paths the body lists, one per line under it.
  paths?: readonly string[];
  // Facts that lead the text, one per line right under the title, such as
  // who reaches a folder at which level.
  rows?: readonly string[];
  // What just happened to the row, above its rows, read out when it appears.
  lead?: string;
  actions?: readonly NoticeAction[];
  // Explicit dismissal: rendered as a small X on the notice
  // row. Only notices whose underlying state has a real ack path expose it.
  onDismiss?: () => void;
  // Agent notices carry when they happened; system notices are stateful
  // ("cloud disconnected") and render no time.
  timeMs?: number;
  // A notice with no time names its version, so a new one opens closed.
  revision?: NoticeRevision;
  copy?: NoticeCopy;
  filePaths?: readonly string[];
  // A terminal command the body asks the person to run, shown with its copy.
  command?: string;
  // Closes the notice's toast once its row is read. The row stays. A read
  // dohc saves resolves false when it could not save it.
  onRead?: () => void | Promise<boolean>;
  read?: boolean;
  // Where a press on the row goes: the thing it is about. A row without it
  // goes nowhere.
  target?: NoticeTarget;
  Icon?: typeof Bell;
};

// A row about the workspace's sync status. With `toast`, its toast is still
// open: it offers the row's first action, and closing it reads the row.
export type StatusNotice = Notice & {
  toast?: { testId: string; actionTestId: string; closeLabel: string };
};
const NO_STATUS_NOTICES: readonly StatusNotice[] = [];

// What a message lets a person copy. A report says what happened, and its
// text decides how it shows (useDetails). A named copy is the person's own
// work to use elsewhere, so it keeps its own Copy and has no Details.
export type NoticeRevision = string | number;

export type NoticeCopy = { report: string } | { label: "Copy file paths"; text: string };

// A workspace error the shell reported. `seen` means its toast was closed and
// only the row in Notices remains. `read` means the row was read, not only its
// toast closed.
export interface WorkspaceErrorNotice {
  // Omitted for a failure. A warning needs the person, though nothing failed.
  tone?: "success" | "warning";
  // A success toast that stays until it is closed, rather than fading.
  stays?: boolean;
  id: string;
  title?: string;
  message: string;
  lastLine?: string;
  paths?: readonly string[];
  rows?: readonly string[];
  lead?: string;
  // A terminal command the message asks the person to run, shown with its copy.
  command?: string;
  copy?: NoticeCopy;
  filePaths?: readonly string[];
  atMs: number;
  canRetry: boolean;
  retryBusy?: boolean;
  // Try again can't run yet. It shows disabled, with this as its reason.
  retryBlocked?: string;
  // A step that fixes the cause, such as opening the file it names.
  actionLabel?: string;
  // The step comes after Try again, so F6 lands on Try again.
  actionAfterRetry?: boolean;
  additionalActionLabels?: string[];
  // The step that is running, 0 for the action and 1 on for each additional
  // one. It reads as working, and every step waits until it ends.
  actionBusy?: number;
  // Its steps run in place: Notices stays open while they work.
  actionStays?: boolean;
  // Try again runs where the row is, as a step that stays does.
  retryStays?: boolean;
  seen: boolean;
  read?: boolean;
  // The row has no Dismiss: it stays until its action runs.
  noDismiss?: boolean;
  target?: NoticeTarget;
}

// The crash report main keeps on this computer. `text` is the whole report,
// what Details shows. Send report asks main, which shows the text in
// its own dialog before anything leaves.
export interface CrashReportNotice {
  revision: number;
  // The person closed its toast or read its row. Main keeps this, so the
  // toast shows once for each problem.
  read: boolean;
  title: string;
  body: string;
  text: string;
  atMs: number;
}

// A notice sent to this person, as the shell resolved it on this computer.
export interface SentNotice {
  notice: NoticeRow;
  // The folder that names the notice's Collection, when it comes from
  // another workspace than this one.
  folder: string | null;
  // Open has somewhere to go, or something to say about why it cannot.
  openable: boolean;
  // Try again has a run to start again: a failed run on the owner's
  // self-hosted server in this workspace, or an agent run on this computer
  // that dohc's restart or quit stopped.
  retryable: boolean;
}

// A failed run's notice offers Try again on the computer that ran it, which
// holds the run. Anywhere else its text names that computer instead.
const retriesRun = (notice: NoticeRow): boolean =>
  notice.kind === "automation-failed" &&
  notice.postedHere &&
  Boolean(notice.target?.automation && notice.target.run);

// A failed automation run, or an agent run that says why it didn't reply. Its
// toast stays until closed, and Copy sits beside its text. A run's reply
// names its message, and its body is the reply's opening words.
const isFailure = (notice: NoticeRow): boolean =>
  opensNote(notice) ||
  notice.kind === "automation-failed" ||
  notice.kind === "share-move-failed" ||
  (notice.kind === "agent-run" && notice.body !== "" && notice.target?.message === undefined);

// A held change to a lossy note, or edits dohc kept but could not save, from
// another workspace. Nothing is lost, so it shows as a warning, not a failure.
const isHeld = opensNote;
// A wake from the server waits for one of this person's computers to run it;
// dismissing it would cancel it.
const sentDismissable = (notice: NoticeRow): boolean => notice.kind !== "automation-wake";

// What Copy details puts on the clipboard for a failed run's notice. The
// notice store already bounds the body, so the report keeps all of the text
// the person sees.
const failureDetails = (notice: NoticeRow): string =>
  errorDetails([
    ["Notice", notice.title],
    ["Details", notice.body, Number.POSITIVE_INFINITY],
    ["Automation", notice.target?.automation ?? ""],
    ["Run", notice.target?.run ?? ""],
    ["Time", new Date(notice.createdAtMs).toISOString()],
  ]);

export const SENT_NOTICE_PAGE = 50;

const FADING_TOAST_MS = 6000;

// The sender's shape: round for a person, a rounded square for an agent,
// and the bare lightning mark for an automation, as in chat. Shape is
// visual only; the screen reader hears who sent it.
const SENDER_NAME = {
  person: "From a person",
  agent: "From an agent",
  automation: "From an automation",
} as const;
const PERSONAL_AGENT_SIGNED_IN: NoticeKind = "personal-agent-signed-in";

// A toast sets the mark on its text's first line; a row passes its own place.
// A personal agent's sign-in takes the hue of the agent its target names
// while the roster holds it.
function SenderMark(props: {
  notice: Pick<NoticeRow, "kind" | "senderKind" | "target">;
  className?: string;
}) {
  const kind = props.notice.senderKind;
  const agentId =
    props.notice.kind === PERSONAL_AGENT_SIGNED_IN && kind === "agent"
      ? (props.notice.target?.agent ?? null)
      : null;
  const agentTint = useSyncExternalStore(subscribePresentation, () =>
    agentId === null || personalAgentName(agentId) === null
      ? null
      : presentationClasses({ ...neutralPresentation, agentId }, "agent"),
  );
  const place = props.className ?? "mt-0.5 shrink-0";
  // The relay drops a chat Notice's target once its chat is gone, so the
  // row is about the chat now, not who wrote in it.
  if (props.notice.kind === "chat-message" && props.notice.target === null) {
    return (
      <MessageSquare
        size={14}
        aria-hidden
        data-notice-mark="chat"
        className={`${place} text-muted`}
      />
    );
  }
  if (kind === null) {
    return <Info size={14} aria-hidden className={`${place} text-subtle`} />;
  }
  if (kind === "automation") {
    return (
      <span className={place}>
        <Zap size={14} aria-hidden data-sender-shape="zap" className="block text-muted" />
        <span className="sr-only">{SENDER_NAME.automation}</span>
      </span>
    );
  }
  const person = kind === "person";
  return (
    <span className={place}>
      <span
        aria-hidden
        data-sender-shape={person ? "round" : "square"}
        className={`grid size-4 place-items-center border ${
          person
            ? "rounded-full border-line bg-panel-2 text-muted"
            : `rounded-md ${agentTint ?? "border-agent/50 bg-bg text-agent"}`
        }`}
      >
        {person ? <User size={10} aria-hidden /> : <AgentGlyph size={10} aria-hidden />}
      </span>
      <span className="sr-only">{SENDER_NAME[kind]}</span>
    </span>
  );
}

// A sent notice as one account's list showed it. Another account's notice
// with the same id has another key.
const sentKey = (account: string | null, { store, noticeId }: NoticeRow): string =>
  JSON.stringify([account, store, noticeId]);

// Arrow keys move between rows; a row is any element marked with this.
const NOTICE_ROW = "[data-notice-row]";
const ROW_CLASS =
  "group/row flex gap-2 border-b border-line px-3 py-2 last:border-b-0 dohc-focus-row";
// A row's first line is as tall as its tallest control, so a title that
// wraps leaves its controls where they were. It holds only icon controls;
// worded actions get a line under the text, so they never squeeze the title.
const ROW_CONTROLS_CLASS = "ml-auto flex h-6 shrink-0 items-center gap-2";
const ROW_ACTIONS_CLASS = "mt-1 flex flex-wrap items-center gap-1";
// A worded action is a bordered button on a toast and on its row, so inside
// a row that opens it still reads as its own target.
const ACTION_CLASS = `${rowSecondaryButtonClass} shrink-0 whitespace-nowrap aria-busy:cursor-wait`;

// A row counts as read the moment the pointer or keyboard focus reaches it.
type ReachHandlers = Pick<HTMLAttributes<HTMLElement>, "onPointerEnter" | "onFocus">;

// A read row of this computer's is remembered by what it says, so one whose
// words or time change is unread again. Its lead, the answer to the person's
// own Try again, leaves it as it was.
const localReadKey = (workspaceId: string, notice: Notice): string =>
  JSON.stringify([workspaceId, notice.id, notice.timeMs ?? null, notice.title, notice.body]);

// Every row keeps this column at its left edge, so unread rows line up and a
// row that turns read does not move.
function UnreadMark(props: { unread: boolean; testId: string; className?: string }) {
  return (
    <span className={`-ml-1.5 flex w-1.5 shrink-0 items-center ${props.className ?? "h-6"}`}>
      {props.unread ? (
        <span data-testid={props.testId} className="block size-1.5 rounded-full bg-accent">
          <span className="sr-only">Unread</span>
        </span>
      ) : null}
    </span>
  );
}

// A row's title. On a row that goes somewhere it is the row's one focus
// stop: a button named by the title, whose ::after covers the row, so a
// press anywhere on the row, Enter and Space all open it.
const ROW_OPEN = "[data-notice-open]";
// A click that ends a drag selecting this text selects; it opens nothing.
function selecting(element: Element): boolean {
  const selection = window.getSelection();
  return (
    selection !== null &&
    !selection.isCollapsed &&
    selection.anchorNode !== null &&
    element.contains(selection.anchorNode)
  );
}
function RowTitle(props: {
  title: ReactNode;
  testId: string;
  onOpen?: () => void;
  busy?: boolean;
}) {
  if (!props.onOpen) return props.title;
  return (
    <button
      type="button"
      data-notice-open=""
      data-testid={`${props.testId}-open-row`}
      aria-busy={props.busy || undefined}
      {...middleClick((event: MouseEvent<HTMLButtonElement>) => {
        if (!selecting(event.currentTarget)) props.onOpen?.();
      })}
      onClick={(event) => {
        // Enter and Space click with no pointer, so a selection never stops them.
        if (event.detail === 0 || !selecting(event.currentTarget)) props.onOpen?.();
      }}
      className="dohc-row-open-target flex min-w-0 text-left"
    >
      {props.title}
    </button>
  );
}

// A row's top-right corner: when it happened, then its dismiss ×. The ×
// takes the time's place while the pointer or focus is on the row, so a list
// at rest shows only when. A row with no time shows its × at rest, and a row
// that is opening shows Opening… beside it.
function RowCorner(props: {
  timeMs?: number;
  busy?: boolean;
  testId: string;
  onDismiss?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const dismiss = props.onDismiss ? (
    <IconButton
      data-testid={`${props.testId}-dismiss`}
      aria-label="Dismiss notice"
      title="Dismiss notice"
      onClick={props.onDismiss}
      className="shrink-0"
    >
      <X size={11} aria-hidden />
    </IconButton>
  ) : null;
  const wordClass = "whitespace-nowrap text-[12px] tabular-nums text-subtle";
  if (props.busy) {
    return (
      <span className="flex h-6 items-center gap-1">
        <span data-testid={`${props.testId}-opening`} className={wordClass}>
          Opening…
        </span>
        {dismiss}
      </span>
    );
  }
  if (props.timeMs === undefined) return dismiss;
  return (
    <span className="relative flex h-6 items-center">
      <time
        dateTime={new Date(props.timeMs).toISOString()}
        className={`${wordClass}${dismiss ? " group-hover/row:invisible group-focus-within/row:invisible" : ""}`}
      >
        {cornerTime(props.timeMs)}
      </time>
      {dismiss ? (
        <span className="absolute inset-y-0 right-0 flex items-center opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100">
          {dismiss}
        </span>
      ) : null}
    </span>
  );
}

// A sentence in place of a row's text, such as why its target is gone.
function RowNote(props: { note: string }) {
  return (
    <p role="status" className="m-0 mt-0.5 text-[12px] leading-snug text-ink">
      {props.note}
    </p>
  );
}

// A message's copy control, from what it copies. A report the message shows
// whole is a Copy icon beside it. A report with anything more, even the time,
// is Details, so a person sees what they copy. A named copy keeps its name.
type CopyControls = {
  // The icon beside the text, or null.
  icon: ReactNode;
  // Details or Hide details, last on the actions line, or null.
  action: ReactNode;
  // The report, under the actions while Details is open, or null.
  block: ReactNode;
  open: boolean;
};
const NO_COPY: CopyControls = { icon: null, action: null, block: null, open: false };

function useDetails(props: {
  copy: NoticeCopy | undefined;
  // What the message shows, one part per line.
  shown: readonly (string | undefined)[];
  // Which notice this is, such as when it happened. Details stays open only
  // for the revision it opened on, so a repeat that replaces it opens closed.
  revision?: NoticeRevision;
  testId: string;
  onOpenChange?: (open: boolean) => void;
}): CopyControls {
  const id = useId();
  const [openFor, setOpenFor] = useState<{ revision: NoticeRevision | undefined } | null>(null);
  // A new revision forgets the open one, so an earlier revision that comes
  // back opens closed too.
  if (openFor !== null && openFor.revision !== props.revision) setOpenFor(null);
  const open = openFor !== null && openFor.revision === props.revision;
  const { copy, testId } = props;
  if (!copy) return NO_COPY;
  const copyIcon = (label: string, text: string) => (
    <CopyButton iconOnly pinName label={label} testId={`${testId}-copy`} getText={() => text} />
  );
  if (!("report" in copy)) return { ...NO_COPY, icon: copyIcon(copy.label, copy.text) };
  const { report } = copy;
  if (report === props.shown.filter(Boolean).join("\n"))
    return { ...NO_COPY, icon: copyIcon("Copy details", report) };
  const blockId = `${id}-details`;
  const toggle = () => {
    setOpenFor(open ? null : { revision: props.revision });
    props.onOpenChange?.(!open);
  };
  return {
    icon: null,
    action: (
      <button
        type="button"
        data-testid={`${testId}-details`}
        aria-expanded={open}
        aria-controls={blockId}
        onClick={toggle}
        className={ACTION_CLASS}
      >
        {open ? "Hide details" : "Details"}
        <ChevronDown
          size={12}
          strokeWidth={1.9}
          aria-hidden
          className={`transition-transform duration-(--dohc-duration-move)${open ? " rotate-180" : ""}`}
        />
      </button>
    ),
    // Copy comes first, so the Tab after Details reaches it.
    block: open ? (
      <div
        id={blockId}
        data-testid={`${testId}-details-text`}
        data-row-above=""
        className="relative mt-1.5 rounded-md border border-line bg-panel-2"
      >
        <span className="absolute right-1 top-1">
          <CopyButton
            iconOnly
            pinName
            label="Copy details"
            testId={`${testId}-details-copy`}
            getText={() => report}
          />
        </span>
        <pre
          tabIndex={0}
          className="m-0 max-h-[240px] overflow-y-auto overscroll-contain whitespace-pre-wrap wrap-anywhere select-text py-1.5 pl-2 pr-8 font-sans text-[12px] leading-snug text-muted"
        >
          {report}
        </pre>
      </div>
    ) : null,
    open,
  };
}

// A notice's title and text, in its row or its toast, clipped to fit. A
// click on clipped text, or Show more, shows all of it in place, wrapped
// and selectable. Open Details shows it whole too, so Show more never sits
// beside it. A body with one fact per line shows its first 3 facts whole, so
// none is cut in half; prose clamps at 3 lines. Rows are facts before the
// body and paths are facts after it, each path cut in the middle to fit its
// line until it opens.
function NoticeText(props: {
  title: string;
  // The title's weight and color.
  titleClass: string;
  body: string;
  // Shown whole above the rows; no clamp hides it.
  lead?: string;
  rows?: readonly string[];
  paths?: readonly string[];
  // Off for a body that is already shown whole.
  clamp?: boolean;
  // A last line shown with the whole body, such as how many more files a
  // list leaves out.
  after?: string;
  // Opens the row's target. A click on clipped text then opens the row
  // rather than the text, which Show more opens.
  onOpenRow?: () => void;
  // Told whenever Show more or Details opens or closes the whole text.
  onOpenChange?: (open: boolean) => void;
  copy?: NoticeCopy;
  revision?: NoticeRevision;
  testId: string;
  // The copy controls' test ids start with this. Default testId.
  copyTestId?: string;
  children: (text: { title: ReactNode; body: ReactNode; copy: CopyControls }) => ReactNode;
}) {
  const id = useId();
  const titleRef = useRef<HTMLSpanElement>(null);
  const bodyRef = useRef<HTMLParagraphElement>(null);
  const [more, setMore] = useState(false);
  const [clipped, setClipped] = useState(false);
  const clamp = props.clamp ?? true;
  const lines = props.body ? props.body.split("\n") : [];
  const rows = props.rows ?? [];
  const paths = props.paths ?? [];
  const facts = rows.length + lines.length + paths.length;
  const byFacts = clamp && facts > 1;
  const { onOpenChange } = props;
  const copy = useDetails({
    copy: props.copy,
    shown: [props.title, props.lead, ...rows, props.body, ...paths, props.after],
    revision: props.revision,
    testId: props.copyTestId ?? props.testId,
    onOpenChange: (details) => onOpenChange?.(details || more),
  });
  const open = more || copy.open;
  const show = (next: boolean) => {
    setMore(next);
    onOpenChange?.(next || copy.open);
  };
  useLayoutEffect(() => {
    if (open) return;
    const title = titleRef.current;
    const body = bodyRef.current;
    // A pixel of slack: rounding alone can make fitting text look a pixel over.
    // Hidden text has no height, so it keeps what it last showed.
    const measure = () => {
      if (title?.clientHeight === 0) return;
      setClipped(
        (title !== null && title.scrollHeight > title.clientHeight + 1) ||
          (clamp && !byFacts && body !== null && body.scrollHeight > body.clientHeight + 1),
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (title) observer.observe(title);
    if (body) observer.observe(body);
    return () => observer.disconnect();
  }, [open, clamp, byFacts, props.title, props.body]);
  const hidden = clipped || (byFacts && facts > 3);
  const closed = byFacts && !open;
  const shownRows = closed ? rows.slice(0, 3) : rows;
  const shownLines = closed ? lines.slice(0, 3 - shownRows.length) : lines;
  const shownPaths = closed
    ? paths.slice(0, Math.max(0, 3 - shownRows.length - shownLines.length))
    : paths;
  // A click that ends a selection, or the second of a double click, opens nothing.
  const { onOpenRow } = props;
  const openOnClick =
    hidden && !open && !onOpenRow
      ? (event: MouseEvent<HTMLElement>) => {
          if (event.detail > 1 || selecting(event.currentTarget)) return;
          show(true);
        }
      : undefined;
  // Opened text sits above the row's open control, so it can be selected;
  // a click that selects nothing still opens the row.
  const openRowOnClick =
    open && onOpenRow
      ? (event: MouseEvent<HTMLElement>) => {
          if (event.detail > 1 || selecting(event.currentTarget)) return;
          onOpenRow();
        }
      : undefined;
  const pointer = open ? " cursor-text" : openOnClick ? " cursor-pointer" : "";
  return props.children({
    title: (
      <span
        ref={titleRef}
        id={`${id}-title`}
        title={props.title}
        onClick={openOnClick}
        className={`min-w-0 my-1 whitespace-pre-line wrap-anywhere text-[12px] leading-4 ${props.titleClass}${open ? "" : " line-clamp-2"}${pointer}`}
      >
        {props.title}
      </span>
    ),
    body: (
      <>
        {props.lead ? (
          <p
            data-testid={`${props.testId}-lead`}
            className="m-0 mt-0.5 whitespace-pre-line wrap-anywhere text-[11px] leading-snug text-ink"
          >
            {props.lead}
          </p>
        ) : null}
        {shownRows.length > 0 ? (
          <ul
            data-testid={`${props.testId}-rows`}
            data-row-above={open ? "" : undefined}
            onClick={openRowOnClick}
            className="m-0 mt-0.5 list-none p-0 text-[11px] leading-snug text-ink"
          >
            {shownRows.map((row) => (
              <li key={row} className={`wrap-anywhere${open ? " select-text" : ""}`}>
                {row}
              </li>
            ))}
          </ul>
        ) : null}
        {props.body && shownLines.length > 0 ? (
          <p
            ref={bodyRef}
            id={`${id}-body`}
            data-row-above={open ? "" : undefined}
            onClick={openOnClick ?? openRowOnClick}
            className={`m-0 mt-0.5 whitespace-pre-line wrap-anywhere text-[12px] leading-snug text-muted${clamp && !byFacts && !open ? " line-clamp-3" : ""}${pointer}`}
          >
            {closed ? shownLines.join("\n") : props.body}
          </p>
        ) : null}
        {shownPaths.length > 0 ? (
          <ul
            data-testid={`${props.testId}-paths`}
            data-row-above={open ? "" : undefined}
            onClick={openRowOnClick}
            className="m-0 mt-0.5 list-none p-0 text-[12px] leading-snug text-muted"
          >
            {shownPaths.map((path) => (
              <li
                key={path}
                title={path}
                className={open ? "select-text wrap-anywhere" : "flex min-w-0"}
              >
                {open ? path : <PathLine path={path} />}
              </li>
            ))}
          </ul>
        ) : null}
        {props.after && (open || !hidden) ? (
          <p className="m-0 mt-0.5 whitespace-pre-line wrap-anywhere text-[12px] leading-snug text-muted">
            {props.after}
          </p>
        ) : null}
        {!copy.open && (hidden || more) ? (
          <button
            type="button"
            data-testid={`${props.testId}-more`}
            aria-expanded={more}
            aria-controls={props.body ? `${id}-title ${id}-body` : `${id}-title`}
            onClick={() => show(!more)}
            className={`-ml-1 mt-0.5 flex items-center gap-0.5 rounded-md px-1 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink ${ROW_PRESS}`}
          >
            {more ? "Show less" : "Show more"}
            <ChevronDown
              size={12}
              strokeWidth={1.9}
              aria-hidden
              className={`transition-transform duration-(--dohc-duration-move)${more ? " rotate-180" : ""}`}
            />
          </button>
        ) : null}
      </>
    ),
    copy,
  });
}

// A toast that is not a NoticeText takes its copy control from here.
function WithDetails(
  props: Parameters<typeof useDetails>[0] & { children: (copy: CopyControls) => ReactNode },
) {
  return props.children(useDetails(props));
}

// The one notice for every step a narrower share stopped. It names each
// automation it will dismiss, with its file, and who cannot reach what.
function automationStopsCopy(stops: readonly AutomationStopNotice[]): {
  title: string;
  body: string;
} {
  const automations = new Map<string, { name: string; file: string; reasons: Set<string> }>();
  for (const stop of stops) {
    const entry = automations.get(stop.automationId) ?? {
      name: stop.automationName,
      file: `${stop.collectionPath}/automations.yaml`,
      reasons: new Set<string>(),
    };
    const who = stop.stoppedFor;
    entry.reasons.add(
      who
        ? `Access for ${who} does not allow this step to ${automationReachCopy(stop, true)}.`
        : `Someone you shared with cannot ${automationReachCopy(stop, true)}.`,
    );
    automations.set(stop.automationId, entry);
  }
  const [only] = automations.values();
  if (automations.size === 1 && only) {
    return {
      title: `Automation "${only.name}" stopped`,
      body: `${[...only.reasons].join(" ")} Open ${only.file} to change the step.`,
    };
  }
  const named = [...automations.values()].map(
    (entry) => `"${entry.name}" in ${entry.file}: ${[...entry.reasons].join(" ")}`,
  );
  return {
    title: `${automations.size} automations stopped`,
    body: `${named.join(" ")} Open each file to change its steps.`,
  };
}

// The notice, and the ⚡ panel, when dohc cannot read which steps were allowed.
export const AUTOMATION_HOLDS_UNREADABLE =
  "dohc cannot read .dohc/local/automations/reach.json, which records the automation steps you allowed. Reset holds to allow each step again, or open the folder to fix the file.";

// Corner hosts need room above the bell; rail hosts use the bottom-right corner;
// top hosts put the bell in the top toolbar and drop toasts/panel cleanly below it.
export type NoticeHostPlacement = "rail" | "corner" | "top";

function inToastLayer(portal: boolean, stack: ReactElement): ReactNode {
  return portal ? createPortal(stack, document.body) : stack;
}

// Toasts sit above every dialog and its scrim (z-30, warning z-50), so a
// failure in a dialog is seen where it happens. A dialog keeps its actions
// clear of them with scroll room (Overlay), and F6 reaches them from the
// dialog's focus trap (modalFocus). Their rows stay in Notices, which opens
// on the same layer.
// A chat's message box raises them above it (toastClearance).
const TOAST_STACK_CLASS: Record<NoticeHostPlacement, string> = {
  rail: "fixed bottom-[calc(var(--dohc-composer-room,0px)+0.75rem)] right-3 z-60 flex flex-col items-end gap-2",
  // The corner toggle is 36px tall on an 8px inset; 56px clears it with a gap.
  corner:
    "fixed bottom-[max(3.5rem,calc(var(--dohc-composer-room,0px)+0.75rem))] right-3 z-60 flex flex-col items-end gap-2",
  // Clears the 61px bottom-right floating Add/zoom bar while staying clear of the top-right canvas menu.
  // In a narrow window the canvas tabs take a second row above that bar.
  top: "fixed bottom-[max(5rem,calc(var(--dohc-composer-room,0px)+5rem))] [@media(max-width:660px)]:bottom-[max(8.75rem,calc(var(--dohc-composer-room,0px)+0.75rem))] right-5 z-60 flex flex-col items-end gap-2",
};

const HEADER_ACTION_CLASS = `shrink-0 rounded-md px-1.5 py-0.5 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink ${ROW_PRESS}`;

const PANEL_POSITION_CLASS: Record<NoticeHostPlacement, string> = {
  rail: "bottom-14 left-3 w-[min(360px,calc(100vw-24px))]",
  corner: "bottom-14 right-3 w-[min(360px,calc(100vw-24px))]",
  top: "top-20 right-5 w-[min(360px,calc(100vw-24px))]",
};

// A toast's worded actions sit in a row under its text, as on its row in
// Notices, so the text keeps the toast's width. A toast that is one sentence
// keeps them beside it while both fit. Copy and close stay top right.
const TOAST_ACTIONS_CLASS = "mt-1.5 flex flex-wrap gap-1";
const TOAST_INLINE_ACTIONS_CLASS = "flex shrink-0 flex-wrap gap-1";

function toneClass(tone: Notice["tone"]): string {
  if (tone === "danger") return "text-danger";
  if (tone === "warning") return "text-warning";
  if (tone === "success") return "text-success";
  return "text-subtle";
}

const retryingNow = (error: WorkspaceErrorNotice): boolean =>
  Boolean(error.retryBusy && error.actionBusy === undefined);

// A success has nothing to report, so it has nothing to copy.
const shownCopy = (error: WorkspaceErrorNotice): NoticeCopy | undefined =>
  error.tone === "success" ? undefined : error.copy;
const fadesAway = (error: WorkspaceErrorNotice) => error.tone === "success" && !error.stays;

// Beside a Try again button, a message drops a closing "Try again." sentence,
// so the notice says it once. A longer ending, such as "Try again later.",
// or a sentence that ends in it, such as "then choose Try again.", stays.
// While Try again waits, its reason says when, so a closing "Try again in a
// moment." goes too, and a message that was only that sentence goes whole.
function besideTryAgain(message: string, blocked: boolean): string {
  const once = message.replace(/([.!?])\s+Try again\.\s*$/, "$1");
  return blocked ? once.replace(/(^|[.!?])\s*Try again in a moment\.\s*$/, "$1") : once;
}

export function NoticesAllClear(props: { onRetry?: (() => void) | undefined }) {
  return (
    <div className="flex h-20 items-center justify-center gap-2 px-3 text-subtle">
      {props.onRetry ? (
        <RetryRow testId="notice-center-read-failed" onRetry={props.onRetry}>
          {noticesWords.readFailed}
        </RetryRow>
      ) : (
        <>
          <Check size={14} aria-hidden />
          {noticesWords.allClear}
        </>
      )}
    </div>
  );
}

type ToastFrameProps = Omit<HTMLAttributes<HTMLDivElement>, "className"> & {
  hold?: boolean;
  onFaded?: () => void;
};

function ToastFrame({ hold = false, onFaded, ...rest }: ToastFrameProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pointer, setPointer] = useState(false);
  const [focus, setFocus] = useState(false);
  const hide = useEffectEvent(() => onFaded?.());
  const timed = onFaded !== undefined;
  const held = pointer || focus || hold;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!timed || held || !el) return;
    let live = true;
    let exit: Animation | null = null;
    const timer = setTimeout(() => {
      exit = animate(el, [{ opacity: 0 }], "exit");
      if (exit) exit.onfinish = () => live && hide();
      else hide();
    }, FADING_TOAST_MS);
    return () => {
      live = false;
      clearTimeout(timer);
      exit?.cancel();
    };
  }, [timed, held]);
  return (
    <div
      ref={ref}
      {...rest}
      onPointerEnter={() => setPointer(true)}
      onPointerLeave={() => setPointer(false)}
      onFocus={() => setFocus(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
      }}
      className="dohc-popover dohc-pop-in relative flex w-[min(420px,calc(100vw-24px))] items-start gap-2 rounded-lg border border-line bg-panel px-3 py-2 text-xs text-pretty text-ink"
    />
  );
}

// The toast for the newest workspace error, or the notice that something
// finished. The states page renders it too, so it is its own piece.
export function WorkspaceErrorToast(props: {
  error: WorkspaceErrorNotice;
  onAction?: (id: string, index?: number) => void;
  onRetry?: (id: string) => void;
  onHide?: (id: string) => void;
}) {
  const { error, onHide } = props;
  const reasonId = useId();
  // A success or a warning is a notice: nothing failed.
  const notice = error.tone !== undefined;
  // A toast for something finished fades, but not while the person reads it.
  const [open, setOpen] = useState(false);
  const retry =
    error.canRetry && props.onRetry ? (
      <button
        type="button"
        data-testid="workspace-shell-error-retry"
        disabled={error.retryBusy || error.retryBlocked !== undefined}
        aria-describedby={error.retryBlocked === undefined ? undefined : reasonId}
        aria-busy={retryingNow(error) || undefined}
        onClick={() => props.onRetry?.(error.id)}
        className={ACTION_CLASS}
      >
        {retryingNow(error) ? "Trying again…" : "Try again"}
      </button>
    ) : null;
  const message = retry
    ? besideTryAgain(error.message, error.retryBlocked !== undefined)
    : error.message;
  const steps =
    Boolean(props.onAction && (error.actionLabel || error.additionalActionLabels?.length)) ||
    retry !== null;
  const sentence =
    !error.title &&
    !error.lead &&
    !error.rows?.length &&
    !error.paths?.length &&
    !error.lastLine &&
    !error.command;
  return (
    <ToastFrame
      data-testid={notice ? "workspace-shell-notice" : "workspace-shell-error"}
      role={notice ? "status" : "alert"}
      hold={open}
      onFaded={fadesAway(error) && onHide ? () => onHide(error.id) : undefined}
    >
      <span className="flex h-6 shrink-0 items-center">
        {error.tone === "success" ? (
          <CheckCircle2 size={14} aria-hidden className="text-success" />
        ) : (
          <AlertTriangle
            size={14}
            aria-hidden
            className={error.tone === "warning" ? "text-warning" : "text-danger"}
          />
        )}
      </span>
      <NoticeText
        title={error.title ?? message}
        titleClass={error.title ? "font-medium text-ink" : "text-ink"}
        body={error.title ? message : ""}
        lead={error.lead}
        rows={error.rows}
        paths={error.paths}
        after={error.lastLine}
        onOpenChange={setOpen}
        copy={shownCopy(error)}
        revision={error.atMs}
        testId="workspace-shell-toast"
        copyTestId="workspace-shell-error"
      >
        {(text) => (
          <>
            <div className={`min-w-0 flex-1${sentence ? " flex flex-wrap gap-x-2" : ""}`}>
              <div className={`min-w-0 select-text${sentence ? " flex-auto" : ""}`}>
                <div className="flex min-w-0">{text.title}</div>
                {text.body}
                {error.command ? (
                  <div className="mt-1 flex min-w-0 items-start gap-1">
                    <code
                      data-testid="workspace-shell-toast-command"
                      className="min-w-0 flex-1 select-text break-all font-mono text-[11px] text-muted"
                    >
                      {error.command}
                    </code>
                    <CopyButton
                      iconOnly
                      pinName
                      label="Copy command"
                      testId="workspace-shell-toast-command-copy"
                      getText={() => error.command ?? ""}
                    />
                  </div>
                ) : null}
              </div>
              {steps || text.copy.action ? (
                <div
                  data-toast-actions=""
                  className={sentence ? TOAST_INLINE_ACTIONS_CLASS : TOAST_ACTIONS_CLASS}
                >
                  {error.actionAfterRetry ? retry : null}
                  {error.actionLabel && props.onAction ? (
                    <button
                      type="button"
                      data-testid="workspace-shell-error-action"
                      disabled={error.actionBusy !== undefined}
                      aria-busy={error.actionBusy === 0 || undefined}
                      onClick={() => props.onAction?.(error.id)}
                      className={ACTION_CLASS}
                    >
                      {error.actionLabel}
                    </button>
                  ) : null}
                  {props.onAction
                    ? error.additionalActionLabels?.map((label, index) => (
                        <button
                          type="button"
                          key={label}
                          data-testid="workspace-shell-error-additional-action"
                          disabled={error.actionBusy !== undefined}
                          aria-busy={error.actionBusy === index + 1 || undefined}
                          onClick={() => props.onAction?.(error.id, index + 1)}
                          className={ACTION_CLASS}
                        >
                          {label}
                        </button>
                      ))
                    : null}
                  {error.actionAfterRetry ? null : retry}
                  {text.copy.action}
                </div>
              ) : null}
              <div className="basis-full">
                {/* A disabled control says why, where the keyboard can't miss it. */}
                {retry && error.retryBlocked !== undefined ? (
                  <p
                    id={reasonId}
                    data-testid="workspace-shell-error-retry-reason"
                    className="m-0 mt-0.5 select-text text-[12px] leading-snug text-muted"
                  >
                    {error.retryBlocked}
                  </p>
                ) : null}
                {text.copy.block}
              </div>
            </div>
            {text.copy.icon}
          </>
        )}
      </NoticeText>
      {props.onHide ? (
        <IconButton
          aria-label={notice ? "Dismiss workspace notice" : "Dismiss workspace error"}
          title={notice ? "Dismiss workspace notice" : "Dismiss workspace error"}
          onClick={() => props.onHide?.(error.id)}
          className="shrink-0"
        >
          <X size={12} aria-hidden />
        </IconButton>
      ) : null}
    </ToastFrame>
  );
}

// One row under "On this computer". The states page renders it too.
export function LocalNoticeRow(props: {
  notice: Notice;
  unread: boolean;
  reach?: ReachHandlers;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onAction: (action: NoticeAction, from: HTMLElement) => void;
  onDismiss: (event: MouseEvent<HTMLButtonElement>) => void;
  // Opens the row's target. Absent while a note says why it cannot.
  onOpen?: () => void;
  opening?: boolean;
  note?: string;
}) {
  const { notice } = props;
  const reasonId = useId();
  return (
    <li
      data-testid={`notice-${notice.id}`}
      data-notice-row=""
      // A row that goes somewhere is reached through its open control.
      tabIndex={props.onOpen ? undefined : -1}
      onKeyDown={props.onKeyDown}
      {...props.reach}
      className={`${ROW_CLASS}${props.onOpen ? " dohc-row-open" : ""}`}
    >
      <UnreadMark unread={props.unread} testId={`notice-${notice.id}-unread`} />
      <span className="flex h-6 w-4 shrink-0 items-center justify-center">
        {notice.Icon ? (
          <notice.Icon size={14} aria-hidden className={toneClass(notice.tone)} />
        ) : null}
      </span>
      <NoticeText
        title={notice.title}
        titleClass={props.unread ? "font-medium text-ink" : "text-muted"}
        body={props.note === undefined ? notice.body : ""}
        lead={props.note === undefined ? notice.lead : undefined}
        rows={props.note === undefined ? notice.rows : undefined}
        paths={props.note === undefined ? notice.paths : undefined}
        clamp={notice.filePaths === undefined}
        after={props.note === undefined ? notice.lastLine : undefined}
        onOpenRow={props.onOpen}
        copy={notice.copy}
        revision={notice.revision ?? notice.timeMs}
        testId={`notice-${notice.id}`}
      >
        {(text) => (
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-start gap-2">
              <RowTitle
                title={text.title}
                testId={`notice-${notice.id}`}
                onOpen={props.onOpen}
                busy={props.opening}
              />
              <span className={ROW_CONTROLS_CLASS}>
                {notice.filePaths?.length ? null : text.copy.icon}
                <RowCorner
                  timeMs={notice.timeMs}
                  busy={props.opening}
                  testId={`notice-${notice.id}`}
                  onDismiss={notice.onDismiss ? props.onDismiss : undefined}
                />
              </span>
            </div>
            {props.note === undefined ? text.body : <RowNote note={props.note} />}
            {notice.command ? (
              <div className="mt-1 flex items-start gap-2">
                <code
                  data-testid={`notice-${notice.id}-command`}
                  className="min-w-0 flex-1 select-text break-all font-mono text-[12px] text-muted"
                >
                  {notice.command}
                </code>
                <CopyButton
                  iconOnly
                  pinName
                  label="Copy command"
                  testId={`notice-${notice.id}-command-copy`}
                  getText={() => notice.command ?? ""}
                />
              </div>
            ) : null}
            {notice.filePaths?.length ? (
              <div className="mt-1 flex items-start gap-2">
                <ul className="m-0 min-w-0 flex-1 list-none p-0 text-[12px] text-muted">
                  {notice.filePaths.slice(0, 5).map((path) => (
                    <li key={path} className="select-text break-all">
                      {path}
                    </li>
                  ))}
                  {notice.filePaths.length > 5 ? <li>{notice.filePaths.length - 5} more</li> : null}
                </ul>
                {text.copy.icon}
              </div>
            ) : null}
            {notice.actions?.length || text.copy.action ? (
              <>
                <div className={ROW_ACTIONS_CLASS}>
                  {notice.actions?.map((action, index) => (
                    <button
                      // By place: a step that reads as working keeps its button.
                      key={index}
                      type="button"
                      disabled={action.disabled}
                      aria-describedby={
                        action.reason === undefined ? undefined : `${reasonId}-${index}`
                      }
                      aria-busy={action.busy || undefined}
                      onClick={(event) => props.onAction(action, event.currentTarget)}
                      className={ACTION_CLASS}
                    >
                      {action.label}
                    </button>
                  ))}
                  {text.copy.action}
                </div>
                {/* A step that runs in place, such as Restoring…, is read out as it starts. */}
                <span role="status" data-testid={`notice-${notice.id}-running`} className="sr-only">
                  {notice.actions?.find((action) => action.busy)?.label ?? ""}
                </span>
                {notice.actions?.map((action, index) =>
                  action.reason === undefined ? null : (
                    <p
                      key={action.label}
                      id={`${reasonId}-${index}`}
                      className="m-0 mt-0.5 text-[12px] leading-snug text-muted"
                    >
                      {action.reason}
                    </p>
                  ),
                )}
              </>
            ) : null}
            {text.copy.block}
          </div>
        )}
      </NoticeText>
    </li>
  );
}

export interface ActiveAgentRunNotice {
  agentId?: string;
  agentName?: string | null;
  agentRunId?: string;
  threadId?: string;
}

export function NoticeCenter(props: {
  // Scopes the set-aside section: only the active workspace's drafts show
  // here — another workspace's paths must not leak across
  // a switch. The app-level close guard deliberately stays global.
  workspaceId: string;
  // Where the surface above mounts this center. Defaults to the workbench's
  // activity bar.
  host?: NoticeHostPlacement;
  // Marks an agent run in progress on the bell.
  agentRunning?: boolean;
  activeAgentRun: ActiveAgentRunNotice | null;
  onOpenHistory: () => void;
  // The rows for the workspace's sync status (useStatusNotices), after the
  // automation rows. A row with a toast shows it beside the others.
  statusNotices?: readonly StatusNotice[];
  // Workspace errors the shell reported. Newest first in the list; the
  // newest unseen one is also a toast, so an error is noticed without
  // pushing the workspace around.
  workspaceErrors?: readonly WorkspaceErrorNotice[];
  onRetryWorkspaceError?: (id: string) => void;
  onWorkspaceErrorAction?: (id: string, index?: number) => void;
  onHideWorkspaceError?: (id: string) => void;
  // Told when an error's row is read. Closing its toast doesn't read it. A
  // read dohc saves resolves false when it could not save it.
  onReadWorkspaceError?: (id: string) => Promise<boolean> | undefined;
  onDismissWorkspaceError?: (id: string) => void;
  // Opens what a row is about. Resolves to null once it opened, or to a
  // sentence for the row, such as why the target is gone. Nothing opens
  // once `signal` aborts.
  onOpenTarget?: (target: NoticeTarget, signal: AbortSignal) => RowOpen;
  // Told each time an error's toast comes on screen.
  onWorkspaceErrorShown?: (id: string) => void;
  // Changes a share recipient sent to this workspace, awaiting the granter.
  // One notice per submission, because each names its sender and
  // opens its own review — collapsing two senders into one row would have to
  // invent a title neither of them wrote.
  shareChangeNotices?: readonly { proposalId: string; sender: string }[];
  onReviewShareChanges?: (proposalId: string) => void;
  // Merges of private copies that wait for this person's answer.
  privateCopyReviews?: readonly { reviewId: string; name: string; files: number }[];
  onReviewPrivateCopy?: (reviewId: string) => void;
  // A crash report waiting on this computer. Send report is absent when this
  // build has no report server; main owns the dialog it opens.
  crashReport?: CrashReportNotice | null;
  onSendCrashReport?: () => void;
  onDismissCrashReport?: () => void;
  onReadCrashReport?: () => void;
  // Automation steps that reach more now only because an editor left. Each
  // waits for someone who can edit the Collection to allow it.
  automationHolds?: readonly AutomationHoldNotice[];
  onAllowAutomationHold?: (hold: AutomationHoldNotice) => void;
  // dohc could not read which steps were allowed, so every automation waits.
  automationHoldsUnreadable?: boolean;
  onResetAutomationHolds?: () => void;
  onRevealAutomationHolds?: () => void;
  // Typing kept for workspaces no longer in the list, such as one whose join
  // failed. It stays until the person dismisses each file.
  keptTyping?: readonly KeptTyping[];
  onDismissKeptTyping?: (kept: KeptTyping) => Promise<void>;
  // Notices sent to this person, newest first. They follow this computer's
  // own rows under their own heading.
  sentNotices?: readonly SentNotice[];
  // The newest sent notice that arrived while dohc was open. Its toast
  // fades; the row stays.
  sentNoticeToast?: SentNotice | null;
  onHideSentNoticeToast?: (notice: NoticeRow) => void;
  // A list the panel shows has not answered yet: it shows no "All clear".
  listsLoading?: boolean;
  // A list Notices shows failed its last read: the empty panel offers Try again, not "All clear".
  onRetryLists?: (() => void) | undefined;
  // The signed-in account the sent notices belong to.
  sentNoticesAccount?: string | null;
  // Marks the notice read and opens it. Resolves to null once it opened, or
  // to a sentence that says why it could not. Opens nothing once `signal`
  // aborts.
  onOpenSentNotice?: (notice: NoticeRow, signal: AbortSignal) => Promise<string | null>;
  onDismissSentNotices?: (notices: readonly NoticeRow[]) => void;
  // Run now on a skipped schedule's notice. Resolves to null once the run
  // started here, or to a sentence that says why it did not.
  onRunSentNoticeNow?: (notice: NoticeRow) => Promise<string | null>;
  // Try again on a failed run's notice. The shell asks first when the run
  // would start over, and reports why it did not run.
  onRetrySentNotice?: (notice: NoticeRow) => void;
  // Marks one notice read: the pointer or keyboard focus reached its row.
  onReadSentNotice?: (notice: NoticeRow) => void;
  onReadAllSentNotices?: () => void;
  // Automation steps a narrower share stopped, shown as one notice until
  // someone dismisses it.
  automationStops?: readonly AutomationStopNotice[];
  onDismissAutomationStops?: (stops: readonly AutomationStopNotice[]) => void;
  openRequest?: number;
}) {
  const host: NoticeHostPlacement = props.host ?? "rail";
  const portal = host !== "rail";
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (props.openRequest) setOpen(true);
  }, [props.openRequest]);
  const centerRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const toastsRef = useRef<HTMLDivElement>(null);
  // The panel or a toast removed under focus hands it back to the open dialog,
  // if there is one, at the control F6 left from: the toggle sits behind the
  // dialog, outside its focus trap.
  const returnTarget = () => modalReturnTarget() ?? toggleRef.current;
  useFocusReturn(open, centerRef, returnTarget);
  useFocusSurface(toastsRef, returnTarget);
  // How far the toasts reach up from the window's bottom edge: the room an
  // open dialog leaves below its content (Overlay). None while none show.
  useLayoutEffect(() => {
    const stack = toastsRef.current;
    if (!stack) return;
    const root = document.documentElement;
    const measure = () => {
      const room =
        stack.offsetHeight > 0
          ? Math.ceil(window.innerHeight - stack.getBoundingClientRect().top)
          : 0;
      root.style.setProperty("--dohc-toast-room", `${room}px`);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(stack);
    // A chat's message box moves the stack without resizing it.
    const stopRoom = onComposerRoomChange(measure);
    return () => {
      observer?.disconnect();
      stopRoom();
      root.style.removeProperty("--dohc-toast-room");
    };
  }, [open]);
  useFocusSurface(centerRef, () => centerRef.current);
  useEffect(() => {
    if (open) centerRef.current?.focus({ preventScroll: true });
  }, [open]);
  // Relative-time labels ("3m ago") are computed at render; tick every 30s
  // while the panel is open so they can't sit stale between state updates.
  const [, forceTick] = useState(0);
  useEffect(() => {
    if (!open) return;
    const interval = setInterval(() => forceTick((n) => n + 1), 30_000);
    return () => clearInterval(interval);
  }, [open]);

  const sentNotices = props.sentNotices ?? [];
  const unreadSent = sentNotices.filter(({ notice }) => notice.readAtMs === null).length;
  // Each opening starts at the newest page.
  const [sentShown, setSentShown] = useState(SENT_NOTICE_PAGE);
  // Why a row could not open, shown in place of its text. Keyed by row,
  // and cleared when the panel closes.
  const [rowNotes, setRowNotes] = useState<ReadonlyMap<string, string>>(new Map());
  // Why Run now did not start a skipped schedule, shown under its row.
  const [sentNotes, setSentNotes] = useState<ReadonlyMap<string, string>>(new Map());
  // The Open on its way, if any. Closing the panel, dismissing that notice,
  // or a newer Open cancels it, so a late answer opens nothing.
  const opening = useRef<{ key: string; controller: AbortController } | null>(null);
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const cancelOpen = useCallback((key?: string) => {
    if (!opening.current || (key !== undefined && opening.current.key !== key)) return;
    opening.current.controller.abort();
    opening.current = null;
    setOpeningKey(null);
  }, []);
  useEffect(() => {
    if (open) return;
    cancelOpen();
    setSentShown(SENT_NOTICE_PAGE);
    setSentNotes(new Map());
    setRowNotes(new Map());
  }, [cancelOpen, open]);
  // Another account's list: its Open and its row sentences go with it.
  const sentAccount = props.sentNoticesAccount ?? null;
  useEffect(() => {
    cancelOpen();
    setSentNotes(new Map());
    setRowNotes(new Map());
  }, [cancelOpen, sentAccount]);
  // The Run now on its way, by row key: another waits until it answers.
  const [runningKey, setRunningKey] = useState<string | null>(null);
  const { onRunSentNoticeNow } = props;
  const runSentNoticeNow = useCallback(
    async (notice: NoticeRow) => {
      if (!onRunSentNoticeNow) return;
      const key = sentKey(sentAccount, notice);
      setRunningKey(key);
      let note: string | null;
      try {
        note = await onRunSentNoticeNow(notice);
      } catch (error) {
        note = error instanceof Error ? error.message : "dohc could not start the automation.";
      } finally {
        setRunningKey((current) => (current === key ? null : current));
      }
      if (note !== null) setSentNotes((current) => new Map(current).set(key, note));
    },
    [onRunSentNoticeNow, sentAccount],
  );
  // Opens a row's target, keyed by row. A second open of the same row waits
  // for the first. Once it opened, Notices closes and focus goes back where
  // it came from, for the target to take; a sentence instead takes the place
  // of the row's text. An open that aborts opens nothing and says nothing.
  const openRow = useCallback(
    (key: string, run: (signal: AbortSignal) => RowOpen) => {
      if (opening.current?.key === key) return;
      cancelOpen();
      const controller = new AbortController();
      setRowNotes((current) => {
        if (!current.has(key)) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
      const settle = (note: string | null) => {
        if (controller.signal.aborted) return;
        if (note === null) {
          (modalReturnTarget() ?? toggleRef.current)?.focus({ preventScroll: true });
          setOpen(false);
          return;
        }
        setOpen(true);
        setRowNotes((current) => new Map(current).set(key, note));
      };
      const result = run(controller.signal);
      opening.current = { key, controller };
      setOpeningKey(key);
      const done = () => {
        if (opening.current?.controller !== controller) return;
        opening.current = null;
        setOpeningKey(null);
      };
      // A lookup that throws reports itself; the row opens nothing.
      void result.then((note) => {
        done();
        settle(note);
      }, done);
    },
    [cancelOpen],
  );
  const { onOpenSentNotice } = props;
  const openSentNotice = useCallback(
    (notice: NoticeRow) => {
      if (!onOpenSentNotice) return;
      openRow(sentKey(sentAccount, notice), (signal) => onOpenSentNotice(notice, signal));
    },
    [onOpenSentNotice, openRow, sentAccount],
  );

  // Closing the toast keeps the row. A newer problem is unread, so its toast
  // shows again.
  const crashReport = props.crashReport ?? null;
  const crashToastVisible = crashReport !== null && !crashReport.read;
  const statusNotices = props.statusNotices ?? NO_STATUS_NOTICES;

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      const path = event.composedPath();
      if (centerRef.current && path.includes(centerRef.current)) return;
      if (toggleRef.current && path.includes(toggleRef.current)) return;
      setOpen(false);
    };

    document.addEventListener("pointerdown", onPointerDown);
    // Opening a dialog closes Notices: the person chose the dialog.
    const stopOnOverlayOpen = onOverlayOpen(() => setOpen(false));
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      stopOnOverlayOpen();
    };
  }, [open]);

  const notices = useMemo<Notice[]>(() => {
    const next: Notice[] = [];

    // Above the sync notices: someone is waiting on the granter's decision,
    // and until it comes their work sits where nobody can use it.
    for (const sent of props.shareChangeNotices ?? []) {
      next.push({
        id: `share-changes-${sent.proposalId}`,
        tone: "neutral",
        title: `Changes from ${sent.sender}`,
        body: "Review them to choose what to keep.",
        ...(props.onReviewShareChanges
          ? {
              actions: [
                {
                  label: "Review",
                  onClick: () => props.onReviewShareChanges?.(sent.proposalId),
                },
              ],
              target: { to: "share-changes", proposalId: sent.proposalId },
            }
          : {}),
        Icon: GitPullRequestArrow,
      });
    }

    for (const { reviewId, name, files } of props.privateCopyReviews ?? []) {
      next.push({
        id: `private-copy-${reviewId}`,
        tone: "neutral",
        title: `Merge “${name}”?`,
        body:
          files === 1 ? "1 file waits for your answer." : `${files} files wait for your answer.`,
        ...(props.onReviewPrivateCopy
          ? {
              actions: [{ label: "Review", onClick: () => props.onReviewPrivateCopy?.(reviewId) }],
            }
          : {}),
        Icon: GitMerge,
      });
    }

    if (crashReport) {
      next.push({
        id: "crash-report",
        tone: "danger",
        title: crashReport.title,
        body: crashReport.body,
        ...(props.onSendCrashReport
          ? { actions: [{ label: "Send report", onClick: props.onSendCrashReport }] }
          : {}),
        ...(props.onDismissCrashReport ? { onDismiss: props.onDismissCrashReport } : {}),
        read: crashReport.read,
        ...(props.onReadCrashReport ? { onRead: props.onReadCrashReport } : {}),
        timeMs: crashReport.atMs,
        copy: { report: crashReport.text },
        Icon: AlertTriangle,
      });
    }

    // Automation failures: durable until dismissed, like the share-refusal
    // banner. Dismissing acknowledges the generation on screen; a failure
    // recorded after this render has a higher generation and comes back.
    for (const error of [...(props.workspaceErrors ?? [])]
      .reverse()
      .sort((a, b) => b.atMs - a.atMs)) {
      const steps: NoticeAction[] = [
        ...(error.actionLabel && props.onWorkspaceErrorAction
          ? [
              {
                label: error.actionLabel,
                onClick: () => props.onWorkspaceErrorAction?.(error.id),
                ...(error.actionBusy !== undefined
                  ? { disabled: true, busy: error.actionBusy === 0 }
                  : {}),
                ...(error.actionStays ? { stays: true } : {}),
              },
            ]
          : []),
        ...(props.onWorkspaceErrorAction
          ? (error.additionalActionLabels ?? []).map((label, index) => ({
              label,
              onClick: () => props.onWorkspaceErrorAction?.(error.id, index + 1),
              ...(error.actionBusy !== undefined
                ? { disabled: true, busy: error.actionBusy === index + 1 }
                : {}),
              ...(error.actionStays ? { stays: true } : {}),
            }))
          : []),
      ];
      const retrying = retryingNow(error);
      const retry: NoticeAction[] =
        error.canRetry && props.onRetryWorkspaceError
          ? [
              {
                label: retrying ? "Trying again…" : "Try again",
                onClick: () => props.onRetryWorkspaceError?.(error.id),
                disabled: error.retryBusy || error.retryBlocked !== undefined,
                busy: retrying,
                ...(error.retryBlocked ? { reason: error.retryBlocked } : {}),
                ...(error.retryStays ? { stays: true } : {}),
              },
            ]
          : [];
      const message = retry.length
        ? besideTryAgain(error.message, error.retryBlocked !== undefined)
        : error.message;
      next.push({
        id: error.id,
        tone: error.tone ?? "danger",
        title: error.title ?? message,
        body: error.title ? message : "",
        ...(error.lastLine ? { lastLine: error.lastLine } : {}),
        ...(error.command ? { command: error.command } : {}),
        actions: error.actionAfterRetry ? [...retry, ...steps] : [...steps, ...retry],
        ...(props.onDismissWorkspaceError && !error.noDismiss
          ? { onDismiss: () => props.onDismissWorkspaceError?.(error.id) }
          : {}),
        ...((!error.seen && props.onHideWorkspaceError) ||
        (!error.read && props.onReadWorkspaceError)
          ? {
              onRead: () => {
                if (!error.seen) props.onHideWorkspaceError?.(error.id);
                return error.read ? undefined : props.onReadWorkspaceError?.(error.id);
              },
            }
          : {}),
        read: error.read === true,
        ...(error.target ? { target: error.target } : {}),
        timeMs: error.atMs,
        copy: shownCopy(error),
        filePaths: error.filePaths,
        ...(error.paths?.length ? { paths: error.paths } : {}),
        ...(error.rows?.length ? { rows: error.rows } : {}),
        ...(error.lead ? { lead: error.lead } : {}),
        ...(error.tone === "success" ? {} : { Icon: AlertTriangle }),
      });
    }
    if (props.automationHoldsUnreadable) {
      next.push({
        id: "automation-holds-unreadable",
        tone: "warning",
        title: "Automations are waiting",
        body: AUTOMATION_HOLDS_UNREADABLE,
        Icon: AlertTriangle,
        actions: [
          ...(props.onResetAutomationHolds
            ? [{ label: "Reset holds", onClick: props.onResetAutomationHolds }]
            : []),
          ...(props.onRevealAutomationHolds
            ? [{ label: "Open folder", onClick: props.onRevealAutomationHolds }]
            : []),
        ],
      });
    }
    for (const hold of props.automationHolds ?? []) {
      const reach = automationReachCopy(hold);
      const sendsHttp = hold.action === "send-http";
      const httpBody = (() => {
        if (!hold.httpDetails) {
          return `A step in ${hold.collection} can ${reach}. Allow it here, or open ${hold.collection} to inspect the automation.`;
        }
        const { method, secretNames, readsResponse } = hold.httpDetails;
        const secretCopy =
          secretNames.length === 0
            ? ""
            : ` using ${secretNames.length === 1 ? `secret ${secretNames[0]}` : `secrets ${secretNames.join(", ")}`}`;
        const readCopy = readsResponse ? " and saves the JSON response for later steps" : "";
        return `A step in ${hold.collection} sends ${method} to ${hold.target}${secretCopy}${readCopy}. Allow it to run?`;
      })();
      next.push({
        id: `automation-hold-${hold.onServer ? "server-" : ""}${hold.automationId}-${hold.step}${hold.recipient ? `-${hold.recipient}` : ""}`,
        tone: "warning",
        title: `Automation "${hold.automationName}" is waiting${hold.onServer ? " on your server" : ""}`,
        body: sendsHttp
          ? httpBody
          : hold.stoppedFor
            ? `A step in ${hold.collection} can now ${reach}. It stopped before because ${hold.stoppedFor} could not. Allow it to run?`
            : hold.fileUnread
              ? `A step in ${hold.collection} can ${reach}. dohc cannot read ${hold.collection}'s automations file in one version of the workspace. New steps there wait for you. Allow it to run?`
              : `A step in ${hold.collection} can ${reach}. Allow it to run?`,
        Icon: AlertTriangle,
        ...(props.onAllowAutomationHold
          ? { actions: [{ label: "Allow", onClick: () => props.onAllowAutomationHold?.(hold) }] }
          : {}),
        target: {
          to: "automation",
          automation: hold.automationId,
          ...(hold.collectionPath ? { collectionPath: hold.collectionPath } : {}),
        },
      });
    }
    const stops = props.automationStops ?? [];
    if (stops.length > 0) {
      next.push({
        id: "automation-stops",
        tone: "warning",
        ...automationStopsCopy(stops),
        Icon: AlertTriangle,
        ...(props.onDismissAutomationStops
          ? { onDismiss: () => props.onDismissAutomationStops?.(stops) }
          : {}),
      });
    }
    // The sync status rows, in their own order, after the automation rows.
    next.push(...statusNotices);

    if (props.activeAgentRun) {
      const run = props.activeAgentRun;
      const agentName = run.agentName?.trim() || null;
      const title = agentName ? `${agentName} is running` : "Agent running";
      const chatTarget: NoticeTarget | null = run.threadId
        ? {
            to: "chat",
            thread: run.threadId,
            ...(run.agentRunId ? { run: run.agentRunId } : {}),
          }
        : null;
      const openTarget = props.onOpenTarget;
      next.push({
        id: "agent-active",
        tone: "success",
        title,
        body: chatTarget
          ? "Changes from this run are recorded in History."
          : "Workspace changes from this run are recorded in History.",
        actions: [
          ...(chatTarget && openTarget
            ? [
                {
                  label: "Open chat",
                  stays: true,
                  onClick: () =>
                    openRow("local:agent-active", (signal) => openTarget(chatTarget, signal)),
                },
              ]
            : []),
          { label: "Open History", onClick: props.onOpenHistory },
        ],
        target: chatTarget ?? { to: "history" },
        Icon: AgentGlyph,
      });
    }

    return next;
  }, [
    crashReport,
    props.onSendCrashReport,
    props.onDismissCrashReport,
    props.onReadCrashReport,
    props.activeAgentRun,
    props.onOpenTarget,
    openRow,
    props.automationHolds,
    props.onAllowAutomationHold,
    props.automationHoldsUnreadable,
    props.onResetAutomationHolds,
    props.onRevealAutomationHolds,
    props.automationStops,
    props.onDismissAutomationStops,
    props.workspaceErrors,
    props.onRetryWorkspaceError,
    props.onWorkspaceErrorAction,
    props.onDismissWorkspaceError,
    props.onHideWorkspaceError,
    props.onReadWorkspaceError,
    props.onOpenHistory,
    props.onReviewShareChanges,
    props.shareChangeNotices,
    statusNotices,
  ]);

  // Set-aside drafts count as one notice: they may belong to paths
  // that no longer exist (a deleted file's tab is gone), so this panel is
  // their always-reachable surface — the list below offers
  // the same Copy/Dismiss the in-document notice does. Scoped to the active
  // workspace.
  const allRecoveryRows = useAllOrphanedDrafts();
  const recoveryRows = useMemo(
    () => allRecoveryRows.filter((row) => row.workspaceId === props.workspaceId),
    [allRecoveryRows, props.workspaceId],
  );
  // A row's lead that appears while Notices is open is read out once: no
  // toast shows then, and a row's own text changes silently.
  const [said, setSaid] = useState("");
  const leads = useRef(new Map<string, string>());
  useEffect(() => {
    const next = new Map<string, string>();
    let fresh: string | undefined;
    for (const notice of notices) {
      if (!notice.lead) continue;
      next.set(notice.id, notice.lead);
      if (leads.current.get(notice.id) !== notice.lead) fresh = notice.lead;
    }
    leads.current = next;
    setSaid(
      open && fresh !== undefined
        ? fresh
        : (current) => (open && [...next.values()].includes(current) ? current : ""),
    );
  }, [notices, open]);

  const keptTyping = props.keptTyping ?? [];
  const localCount =
    notices.length + (recoveryRows.length > 0 ? 1 : 0) + (keptTyping.length > 0 ? 1 : 0);
  // This computer's rows read in this window. A row that goes and comes back
  // is unread again.
  const [localRead, setLocalRead] = useState<ReadonlySet<string>>(new Set());
  const setAsideKey =
    recoveryRows.length > 0
      ? JSON.stringify([
          props.workspaceId,
          "set-aside",
          recoveryRows.map((row) => [row.path, row.draft.id]),
        ])
      : null;
  const keptTypingKey =
    keptTyping.length > 0
      ? JSON.stringify(["kept-typing", keptTyping.map((row) => row.recordId)])
      : null;
  useEffect(() => {
    const present = new Set(notices.map((notice) => localReadKey(props.workspaceId, notice)));
    if (setAsideKey !== null) present.add(setAsideKey);
    if (keptTypingKey !== null) present.add(keptTypingKey);
    setLocalRead((current) => {
      const kept = [...current].filter((key) => present.has(key));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [notices, props.workspaceId, setAsideKey, keptTypingKey]);
  // Main saves whether the crash report is read, so its row follows main. A
  // read main could not save shows unread again, and reading it saves again.
  const savedRead = (notice: Notice) => notice.id === "crash-report" && notice.onRead !== undefined;
  const unreadNotices = notices.filter(
    (notice) =>
      !notice.read &&
      (savedRead(notice) || !localRead.has(localReadKey(props.workspaceId, notice))),
  );
  const setAsideUnread = setAsideKey !== null && !localRead.has(setAsideKey);
  const keptTypingUnread = keptTypingKey !== null && !localRead.has(keptTypingKey);
  const unreadLocal = unreadNotices.length + (setAsideUnread ? 1 : 0) + (keptTypingUnread ? 1 : 0);
  const count = unreadLocal + unreadSent;
  const canReadAll =
    unreadLocal > 0 || (unreadSent > 0 && props.onReadAllSentNotices !== undefined);
  const clearableLocal = notices.filter((notice) => notice.onDismiss !== undefined);
  const clearableSent = props.onDismissSentNotices
    ? sentNotices.map(({ notice }) => notice).filter(sentDismissable)
    : [];
  const clearCount = clearableLocal.length + clearableSent.length;
  const [confirmingClear, setConfirmingClear] = useState(false);
  const clearRef = useRef<HTMLButtonElement | null>(null);
  const clearCancelRef = useRef<HTMLButtonElement | null>(null);
  if (confirmingClear && (!open || clearCount === 0)) setConfirmingClear(false);
  const confirmClear = (confirming: boolean) => {
    centerRef.current?.focus();
    flushSync(() => setConfirmingClear(confirming));
    (confirming ? clearCancelRef : clearRef).current?.focus();
  };
  const clearAll = () => {
    setConfirmingClear(false);
    centerRef.current?.focus();
    cancelOpen();
    for (const notice of clearableLocal) notice.onDismiss?.();
    if (clearableSent.length > 0) props.onDismissSentNotices?.(clearableSent);
  };
  // Reading a row of this computer's keeps the row and closes its toast. A
  // read dohc could not save shows the row unread again.
  // `sections` are the keys of the list rows read with them.
  const readLocal = (rows: readonly Notice[], sections: readonly (string | null)[]) => {
    setLocalRead((current) => {
      const next = new Set(current);
      for (const row of rows) next.add(localReadKey(props.workspaceId, row));
      for (const key of sections) if (key !== null) next.add(key);
      return next;
    });
    for (const row of rows) {
      const saving = row.onRead?.();
      if (!(saving instanceof Promise)) continue;
      const key = localReadKey(props.workspaceId, row);
      void saving.then((saved) => {
        if (!saved)
          setLocalRead((current) =>
            current.has(key) ? new Set([...current].filter((read) => read !== key)) : current,
          );
      });
    }
  };
  // How to read each unread row as it is now, by a name that stays with the
  // row while its words change.
  const readable = [
    ...unreadNotices,
    ...notices.filter((notice) => notice.read && notice.onRead && !savedRead(notice)),
  ];
  const readers = new Map<string, () => void>();
  for (const notice of readable) readers.set(`local:${notice.id}`, () => readLocal([notice], []));
  if (setAsideUnread) readers.set("set-aside", () => readLocal([], [setAsideKey]));
  if (keptTypingUnread) readers.set("kept-typing", () => readLocal([], [keptTypingKey]));
  for (const { notice } of sentNotices) {
    if (notice.readAtMs === null && props.onReadSentNotice) {
      readers.set(`sent:${sentKey(sentAccount, notice)}`, () => props.onReadSentNotice?.(notice));
    }
  }
  // A row reads the moment the pointer or keyboard focus reaches it, and its
  // mark clears before the frame paints. The pointer and focus can both reach
  // a row before it shows read; it reads once.
  const readOnReach = (row: string): ReachHandlers => {
    const read = () => {
      const reader = readers.get(row);
      readers.delete(row);
      if (reader) flushSync(reader);
    };
    return { onPointerEnter: read, onFocus: read };
  };
  // The newest error whose toast is still open. One at a time: the rest
  // wait in Notices with the count. The list is in arrival order, so two
  // messages in the same millisecond show the later one.
  const errorToast = useMemo(
    () =>
      [...(props.workspaceErrors ?? [])]
        .filter((error) => !error.seen)
        .reverse()
        .sort((a, b) => b.atMs - a.atMs)[0] ?? null,
    [props.workspaceErrors],
  );
  const { workspaceErrors, onHideWorkspaceError } = props;
  const lastToast = useRef(errorToast);
  useEffect(() => {
    const replaced = lastToast.current;
    lastToast.current = errorToast;
    if (
      replaced &&
      replaced.id !== errorToast?.id &&
      replaced.tone === "success" &&
      !replaced.stays &&
      workspaceErrors?.some((error) => error.id === replaced.id && !error.seen)
    )
      onHideWorkspaceError?.(replaced.id);
  }, [errorToast, workspaceErrors, onHideWorkspaceError]);
  const shownErrorToastId = open ? null : (errorToast?.id ?? null);
  const { onWorkspaceErrorShown } = props;
  useEffect(() => {
    if (shownErrorToastId !== null) onWorkspaceErrorShown?.(shownErrorToastId);
  }, [shownErrorToastId, onWorkspaceErrorShown]);
  const sentToast = props.sentNoticeToast ?? null;
  const sentToastKey = sentToast ? noticeKey(sentAccount, sentToast.notice) : null;
  const { onHideSentNoticeToast } = props;
  const sentToastFails = sentToast !== null && isFailure(sentToast.notice);
  const sentToastFades = sentToast !== null && !sentToastFails;
  const sentToastRetries =
    sentToast !== null &&
    (retriesRun(sentToast.notice) || sentToast.retryable) &&
    Boolean(props.onRetrySentNotice);
  const sentToastOpens =
    sentToast !== null && sentToast.openable && Boolean(props.onOpenSentNotice);
  const hideSentToast =
    sentToast && onHideSentNoticeToast ? () => onHideSentNoticeToast(sentToast.notice) : undefined;
  const endFadingToasts = useEffectEvent(() => {
    for (const error of props.workspaceErrors ?? [])
      if (!error.seen && fadesAway(error)) props.onHideWorkspaceError?.(error.id);
    if (sentToastFades) hideSentToast?.();
  });
  useLayoutEffect(() => {
    if (open) endFadingToasts();
  }, [open]);

  const rowsNow = () => [...(centerRef.current?.querySelectorAll<HTMLElement>(NOTICE_ROW) ?? [])];
  // A step that runs in place keeps focus on its row while the row reads as
  // working. When the row goes, focus moves to the row that came since, its
  // outcome, waiting on the panel until it comes. `row` is null while it waits.
  const keptFocus = useRef<{ row: HTMLElement | null; before: Set<HTMLElement> } | null>(null);
  useLayoutEffect(() => {
    const kept = keptFocus.current;
    const center = centerRef.current;
    if (!kept) return;
    if (!open || !center) {
      keptFocus.current = null;
      return;
    }
    const active = document.activeElement;
    const { row } = kept;
    if (row?.isConnected) {
      // A step that failed puts the row back as it was; focus stays there.
      if (!row.querySelector("[aria-busy='true']")) keptFocus.current = null;
      else if (active === null || active === document.body) rowStop(row)?.focus();
      return;
    }
    // Focus the person moved stays where they put it.
    if (active !== null && active !== document.body && active !== center) {
      keptFocus.current = null;
      return;
    }
    const outcome = rowsNow().find((next) => !kept.before.has(next));
    if (outcome) {
      rowStop(outcome)?.focus();
      keptFocus.current = null;
    } else if (row) {
      center.focus();
      keptFocus.current = { row: null, before: kept.before };
    }
  });

  // A row about to go takes focus to the next row, or the one before, or
  // the panel, so the keyboard keeps its place in the list.
  const focusPastRow = (element: Element) => {
    const row = element.closest<HTMLElement>(NOTICE_ROW);
    const rows = [...(centerRef.current?.querySelectorAll<HTMLElement>(NOTICE_ROW) ?? [])];
    const index = row ? rows.indexOf(row) : -1;
    (rowStop(rows[index + 1] ?? rows[index - 1]) ?? centerRef.current)?.focus();
  };
  // A row answers Delete while it, or its open control, holds focus, not
  // another control inside it. Enter and Space open a row through its open
  // control, as a press does; a row with nowhere to go does nothing.
  const rowKeys = (dismiss?: () => void) => (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (target !== event.currentTarget && !target.matches(ROW_OPEN)) return;
    if ((event.key === "Delete" || event.key === "Backspace") && dismiss) {
      event.preventDefault();
      focusPastRow(event.currentTarget);
      dismiss();
    }
  };
  // Each row's focus stop: its open control, or the row itself.
  const rowStop = (row: Element | undefined) =>
    row?.querySelector<HTMLElement>(ROW_OPEN) ?? (row as HTMLElement | undefined);
  const moveBetweenRows = (event: KeyboardEvent<HTMLElement>) => {
    const rows = [...(centerRef.current?.querySelectorAll<HTMLElement>(NOTICE_ROW) ?? [])];
    if (rows.length === 0) return;
    const current = document.activeElement?.closest<HTMLElement>(NOTICE_ROW) ?? null;
    const index = current ? rows.indexOf(current) : -1;
    const next =
      event.key === "ArrowDown"
        ? rows[Math.min(index + 1, rows.length - 1)]
        : rows[index < 0 ? rows.length - 1 : Math.max(index - 1, 0)];
    event.preventDefault();
    rowStop(next)?.focus();
  };
  const runLocalAction = (action: NoticeAction, from: HTMLElement) => {
    if (action.stays) {
      // The pressed step goes disabled while it works, which drops its focus,
      // so the row's own stop takes it, and then the outcome. A step pressed
      // from the keyboard keeps the keyboard mark, so both show where focus is.
      const row = from.closest<HTMLElement>(NOTICE_ROW);
      rowStop(row ?? undefined)?.focus();
      resumeKeyboardMark();
      keptFocus.current = row ? { row, before: new Set(rowsNow()) } : null;
      action.onClick();
      return;
    }
    returnTarget()?.focus({ preventScroll: true });
    action.onClick();
    setOpen(false);
  };
  const openLocal = (notice: Notice) => {
    const { target } = notice;
    const { onOpenTarget } = props;
    if (!target || !onOpenTarget) return undefined;
    return () => {
      readers.get(`local:${notice.id}`)?.();
      readers.delete(`local:${notice.id}`);
      openRow(`local:${notice.id}`, (signal) => onOpenTarget(target, signal));
    };
  };
  const openSentToast = () => {
    hideSentToast?.();
    if (sentToast) openSentNotice(sentToast.notice);
  };
  const sentShownRows = sentNotices.slice(0, sentShown);
  const sentHidden = sentNotices.length - sentShownRows.length;

  return (
    <>
      {open
        ? null
        : inToastLayer(
            portal,
            <div
              ref={toastsRef}
              data-testid="notice-toasts"
              data-dohc-toasts
              className={TOAST_STACK_CLASS[host]}
            >
              {errorToast ? (
                <WorkspaceErrorToast
                  key={errorToast.id}
                  error={errorToast}
                  onAction={props.onWorkspaceErrorAction}
                  onRetry={props.onRetryWorkspaceError}
                  onHide={props.onHideWorkspaceError}
                />
              ) : null}
              {sentToast ? (
                <WithDetails
                  key={sentToastKey}
                  copy={sentToastFails ? { report: failureDetails(sentToast.notice) } : undefined}
                  shown={[sentToast.notice.title, sentToast.notice.body]}
                  testId="sent-notice-toast"
                >
                  {(details) => (
                    <ToastFrame
                      data-testid="sent-notice-toast"
                      role={sentToastFades || isHeld(sentToast.notice) ? "status" : "alert"}
                      onFaded={sentToastFades ? hideSentToast : undefined}
                    >
                      {isHeld(sentToast.notice) ? (
                        <AlertTriangle
                          size={14}
                          aria-hidden
                          className="mt-0.5 shrink-0 text-warning"
                        />
                      ) : (
                        <SenderMark notice={sentToast.notice} />
                      )}
                      <div className="min-w-0 flex-1">
                        <span className="block break-words leading-snug">
                          {sentToast.notice.title}
                          {/* A failure's reason shows about four lines, then scrolls, so
                      it never pushes the title and controls out of a short
                      window. Anything else shows two lines, as a reply's words. */}
                          {sentToast.notice.body ? (
                            <span
                              data-testid="sent-notice-toast-body"
                              className={`mt-0.5 block text-[12px] text-muted ${sentToastFails ? "max-h-[5.5em] overflow-y-auto overscroll-contain" : "line-clamp-2"}`}
                            >
                              {sentToast.notice.body}
                            </span>
                          ) : null}
                        </span>
                        {sentToastRetries || sentToastOpens || details.action ? (
                          <div data-toast-actions="" className={TOAST_ACTIONS_CLASS}>
                            {sentToastRetries ? (
                              <button
                                type="button"
                                data-testid="sent-notice-toast-retry"
                                onClick={() => {
                                  hideSentToast?.();
                                  props.onRetrySentNotice?.(sentToast.notice);
                                }}
                                className={ACTION_CLASS}
                              >
                                Try again
                              </button>
                            ) : null}
                            {sentToastOpens ? (
                              <button
                                type="button"
                                data-testid="sent-notice-toast-open"
                                onClick={openSentToast}
                                {...middleClick(openSentToast)}
                                className={ACTION_CLASS}
                              >
                                {isHeld(sentToast.notice) ? "Open note" : "Open"}
                              </button>
                            ) : null}
                            {details.action}
                          </div>
                        ) : null}
                        {details.block}
                      </div>
                      {details.icon}
                      {onHideSentNoticeToast ? (
                        <IconButton
                          aria-label="Close"
                          title="Close"
                          onClick={hideSentToast}
                          className="shrink-0"
                        >
                          <X size={12} aria-hidden />
                        </IconButton>
                      ) : null}
                    </ToastFrame>
                  )}
                </WithDetails>
              ) : null}
              {statusNotices.map(({ toast, ...notice }) => {
                if (!toast) return null;
                const [action] = notice.actions ?? [];
                return (
                  <WithDetails
                    key={notice.revision}
                    copy={notice.copy}
                    shown={[`${notice.title}. ${notice.body}`]}
                    testId={toast.testId}
                  >
                    {(details) => (
                      <ToastFrame data-testid={toast.testId} role="status" aria-live="polite">
                        {notice.Icon ? (
                          <notice.Icon
                            size={14}
                            aria-hidden
                            className="mt-0.5 shrink-0 text-warning"
                          />
                        ) : null}
                        <div className="min-w-0 flex-1">
                          <span className="block select-text cursor-text break-words leading-snug">
                            {notice.title}. {notice.body}
                          </span>
                          <div data-toast-actions="" className={TOAST_ACTIONS_CLASS}>
                            {action ? (
                              <button
                                type="button"
                                data-testid={toast.actionTestId}
                                disabled={action.disabled}
                                aria-busy={action.busy || undefined}
                                onClick={action.onClick}
                                className={ACTION_CLASS}
                              >
                                {action.label}
                              </button>
                            ) : null}
                            {details.action}
                          </div>
                          {details.block}
                        </div>
                        {details.icon}
                        <IconButton
                          aria-label={toast.closeLabel}
                          title={toast.closeLabel}
                          onClick={() => void notice.onRead?.()}
                          className="shrink-0"
                        >
                          <X size={12} aria-hidden />
                        </IconButton>
                      </ToastFrame>
                    )}
                  </WithDetails>
                );
              })}
              {crashToastVisible && crashReport ? (
                <WithDetails
                  key={crashReport.revision}
                  copy={{ report: crashReport.text }}
                  shown={[crashReport.title]}
                  testId="crash-report-toast"
                >
                  {(details) => (
                    <ToastFrame data-testid="crash-report-toast" role="alert">
                      <AlertTriangle
                        size={14}
                        aria-hidden
                        className="mt-0.5 shrink-0 text-danger"
                      />
                      <div className="min-w-0 flex-1">
                        <span className="block select-text cursor-text break-words leading-snug">
                          {crashReport.title}
                        </span>
                        <div data-toast-actions="" className={TOAST_ACTIONS_CLASS}>
                          {props.onSendCrashReport ? (
                            <button
                              type="button"
                              data-testid="crash-report-toast-send"
                              onClick={props.onSendCrashReport}
                              className={ACTION_CLASS}
                            >
                              Send report
                            </button>
                          ) : null}
                          {details.action}
                        </div>
                        {details.block}
                      </div>
                      {details.icon}
                      {/* Closing ends the announcement; the row stays in Notices. */}
                      <IconButton
                        aria-label="Close crash report notice"
                        title="Close crash report notice"
                        onClick={props.onReadCrashReport}
                        className="shrink-0"
                      >
                        <X size={12} aria-hidden />
                      </IconButton>
                    </ToastFrame>
                  )}
                </WithDetails>
              ) : null}
            </div>,
          )}

      {open
        ? inToastLayer(
            portal,
            <div
              ref={centerRef}
              data-focus-surface="notices"
              data-testid="notice-center"
              role="dialog"
              aria-label="Notices"
              tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  moveBetweenRows(event);
                  return;
                }
                if (event.key !== "Escape" || event.defaultPrevented) return;
                event.preventDefault();
                event.stopPropagation();
                if (confirmingClear) confirmClear(false);
                else setOpen(false);
              }}
              onBlur={(event) => {
                // Focus moved out by Tab, F6 or a dialog's trap closes Notices, as
                // a press outside does. Focus leaving the window keeps it open.
                const next = event.relatedTarget;
                if (
                  !(next instanceof Element) ||
                  event.currentTarget.contains(next) ||
                  toggleRef.current?.contains(next)
                )
                  return;
                setOpen(false);
              }}
              className={`dohc-popover dohc-pop-in fixed ${PANEL_POSITION_CLASS[host]} z-60 flex max-h-[calc(100vh-100px)] flex-col rounded-xl border border-line bg-bg text-[13px] text-ink`}
            >
              <header className="flex h-10 shrink-0 items-center gap-2 rounded-t-xl border-b border-line bg-panel px-3">
                <Bell size={13} aria-hidden className="text-subtle" />
                <span className="text-sm font-semibold text-ink">Notices</span>
                {confirmingClear ? (
                  <span className="ml-auto flex shrink-0 items-center gap-2">
                    <SecondaryButton
                      ref={clearCancelRef}
                      size="row"
                      data-testid="notice-center-clear-cancel"
                      onClick={() => confirmClear(false)}
                    >
                      Cancel
                    </SecondaryButton>
                    <DangerButton
                      size="row"
                      data-testid="notice-center-clear-confirm"
                      onClick={clearAll}
                    >
                      {clearCount === 1 ? "Clear 1 Notice" : `Clear ${clearCount} Notices`}
                    </DangerButton>
                  </span>
                ) : null}
                {confirmingClear ? null : (
                  <span className="ml-auto flex shrink-0 items-center gap-1">
                    {canReadAll ? (
                      <button
                        type="button"
                        data-testid="notice-center-read-all"
                        onClick={() => {
                          centerRef.current?.focus();
                          readLocal(readable, [setAsideKey, keptTypingKey]);
                          if (unreadSent > 0) props.onReadAllSentNotices?.();
                        }}
                        className={HEADER_ACTION_CLASS}
                      >
                        Mark all read
                      </button>
                    ) : null}
                    {clearCount > 0 ? (
                      <button
                        ref={clearRef}
                        type="button"
                        data-testid="notice-center-clear-all"
                        onClick={() => confirmClear(true)}
                        className={HEADER_ACTION_CLASS}
                      >
                        Clear all
                      </button>
                    ) : null}
                    {count > 0 ? (
                      <span
                        data-testid="notice-center-count"
                        className="ml-1 rounded-full border border-line bg-panel-2 px-1.5 text-[10px] font-medium leading-4 text-muted"
                      >
                        {count}
                      </span>
                    ) : null}
                  </span>
                )}
              </header>
              <p role="status" data-testid="notice-center-said" className="sr-only">
                {said}
              </p>
              {localCount === 0 && sentNotices.length === 0 ? (
                props.listsLoading ? null : (
                  <NoticesAllClear onRetry={props.onRetryLists} />
                )
              ) : (
                <div className="min-h-0 max-h-[28rem] overflow-y-auto">
                  {localCount > 0 ? (
                    <section data-testid="notice-group-local">
                      <SectionLabel as="h3" className="m-0 px-3 pb-1 pt-2">
                        On this computer
                      </SectionLabel>
                      {recoveryRows.length > 0 ? (
                        <section
                          data-testid="notice-set-aside-edits"
                          {...readOnReach("set-aside")}
                          className="flex gap-2 border-b border-line px-3 py-2"
                        >
                          <UnreadMark
                            unread={setAsideUnread}
                            testId="notice-set-aside-edits-unread"
                            className="h-4"
                          />
                          <div className="min-w-0 flex-1">
                            <p
                              className={`m-0 text-[12px] ${setAsideUnread ? "font-medium text-ink" : "text-muted"}`}
                            >
                              {recoveryRows.length === 1
                                ? "1 set-aside edit is waiting"
                                : `${recoveryRows.length} set-aside edits are waiting`}
                            </p>
                            <p className="m-0 mt-0.5 text-[12px] leading-snug text-muted">
                              Copy an edit to keep its text. Dismiss deletes it permanently.
                            </p>
                            <RecoveryList rows={recoveryRows} />
                          </div>
                        </section>
                      ) : null}
                      {keptTyping.length > 0 ? (
                        <section
                          data-testid="notice-kept-typing"
                          {...readOnReach("kept-typing")}
                          className="flex gap-2 border-b border-line px-3 py-2"
                        >
                          <UnreadMark
                            unread={keptTypingUnread}
                            testId="notice-kept-typing-unread"
                            className="h-4"
                          />
                          <div className="min-w-0 flex-1">
                            <p
                              className={`m-0 text-[12px] ${keptTypingUnread ? "font-medium text-ink" : "text-muted"}`}
                            >
                              Typing kept from a workspace no longer in your list
                            </p>
                            <p className="m-0 mt-0.5 text-[12px] leading-snug text-muted">
                              Copy the typing to keep it. Dismiss deletes it permanently.
                            </p>
                            <ul className="m-0 list-none p-0">
                              {keptTyping.map((kept) => (
                                <li
                                  key={kept.recordId}
                                  className="flex items-center justify-between gap-2 border-b border-line py-1.5 text-[12px] last:border-b-0"
                                >
                                  <span className="min-w-0 flex-1 truncate text-muted">
                                    {kept.path}
                                  </span>
                                  <div className="flex shrink-0 items-center gap-2">
                                    <CopyButton
                                      testId="kept-typing-copy"
                                      label="Copy typing"
                                      getText={() => kept.text}
                                    />
                                    <DismissDraftControls
                                      onDismiss={() => props.onDismissKeptTyping?.(kept)}
                                    />
                                  </div>
                                </li>
                              ))}
                            </ul>
                          </div>
                        </section>
                      ) : null}
                      <ul className="m-0 list-none p-0">
                        {notices.map((notice) => {
                          const key = `local:${notice.id}`;
                          const note = rowNotes.get(key);
                          return (
                            <LocalNoticeRow
                              key={notice.id}
                              notice={notice}
                              unread={unreadNotices.includes(notice)}
                              reach={readOnReach(key)}
                              onKeyDown={rowKeys(notice.onDismiss)}
                              // A row that says why it cannot open goes nowhere.
                              onOpen={note === undefined ? openLocal(notice) : undefined}
                              note={note}
                              opening={openingKey === key}
                              onAction={runLocalAction}
                              onDismiss={(event) => {
                                focusPastRow(event.currentTarget);
                                notice.onDismiss?.();
                              }}
                            />
                          );
                        })}
                      </ul>
                    </section>
                  ) : null}
                  {sentNotices.length > 0 ? (
                    <section
                      data-testid="notice-group-sent"
                      className={localCount > 0 ? "border-t border-line" : undefined}
                    >
                      <SectionLabel as="h3" className="m-0 px-3 pb-1 pt-2">
                        Sent to you
                      </SectionLabel>
                      <ul className="m-0 list-none p-0">
                        {sentShownRows.map(({ notice, folder, openable, retryable }) => {
                          const key = sentKey(sentAccount, notice);
                          const unread = notice.readAtMs === null;
                          const note = sentNotes.get(key);
                          // Why Open could not go there, in place of the text.
                          const openNote = rowNotes.get(key);
                          const busy = openingKey === key;
                          const openNotice =
                            openable && props.onOpenSentNotice
                              ? () => openSentNotice(notice)
                              : undefined;
                          // A row that says why it cannot open goes nowhere; its
                          // Open stays, to try again once the person has acted.
                          const openRowNotice = openNote === undefined ? openNotice : undefined;
                          // A row that opens is its own Open, so the button shows
                          // only while the row cannot.
                          const openButton = openRowNotice ? undefined : openNotice;
                          const runNow =
                            notice.kind === "schedule-skipped" && props.onRunSentNoticeNow
                              ? () => void runSentNoticeNow(notice)
                              : undefined;
                          const retry =
                            (retriesRun(notice) || retryable) && props.onRetrySentNotice
                              ? () => props.onRetrySentNotice?.(notice)
                              : undefined;
                          const copies = isFailure(notice);
                          const running = runningKey === key;
                          const dismissNotice =
                            props.onDismissSentNotices && sentDismissable(notice)
                              ? () => {
                                  cancelOpen(key);
                                  props.onDismissSentNotices?.([notice]);
                                }
                              : undefined;
                          return (
                            <li
                              key={key}
                              data-testid={`sent-notice-${notice.noticeId}`}
                              data-notice-row=""
                              tabIndex={openRowNotice ? undefined : -1}
                              onKeyDown={rowKeys(dismissNotice)}
                              {...readOnReach(`sent:${key}`)}
                              className={`${ROW_CLASS}${openRowNotice ? " dohc-row-open" : ""}`}
                            >
                              <UnreadMark
                                unread={unread}
                                testId={`sent-notice-${notice.noticeId}-unread`}
                              />
                              <span className="flex h-6 w-4 shrink-0 items-center justify-center">
                                {isHeld(notice) ? (
                                  <AlertTriangle
                                    size={14}
                                    aria-hidden
                                    className="shrink-0 text-warning"
                                  />
                                ) : (
                                  <SenderMark notice={notice} className="shrink-0" />
                                )}
                              </span>
                              <NoticeText
                                title={notice.title}
                                titleClass={unread ? "font-medium text-ink" : "text-muted"}
                                body={openNote === undefined ? notice.body : ""}
                                onOpenRow={openRowNotice}
                                copy={copies ? { report: failureDetails(notice) } : undefined}
                                revision={notice.createdAtMs}
                                testId={`sent-notice-${notice.noticeId}`}
                              >
                                {(text) => (
                                  <div className="min-w-0 flex-1">
                                    <div className="flex min-w-0 items-start gap-2">
                                      <RowTitle
                                        title={text.title}
                                        testId={`sent-notice-${notice.noticeId}`}
                                        onOpen={openRowNotice}
                                        busy={busy}
                                      />
                                      <span className={ROW_CONTROLS_CLASS}>
                                        {text.copy.icon}
                                        <RowCorner
                                          timeMs={notice.createdAtMs}
                                          busy={busy && openRowNotice !== undefined}
                                          testId={`sent-notice-${notice.noticeId}`}
                                          onDismiss={
                                            dismissNotice
                                              ? (event) => {
                                                  focusPastRow(event.currentTarget);
                                                  dismissNotice();
                                                }
                                              : undefined
                                          }
                                        />
                                      </span>
                                    </div>
                                    {openNote === undefined ? (
                                      text.body
                                    ) : (
                                      <RowNote note={openNote} />
                                    )}
                                    {folder ? (
                                      <p className="m-0 mt-0.5 truncate text-[12px] text-subtle">
                                        {folder}
                                      </p>
                                    ) : null}
                                    {runNow || retry || openButton || text.copy.action ? (
                                      <div className={ROW_ACTIONS_CLASS}>
                                        {runNow ? (
                                          <button
                                            type="button"
                                            data-testid={`sent-notice-${notice.noticeId}-run-now`}
                                            aria-busy={running || undefined}
                                            disabled={runningKey !== null}
                                            onClick={runNow}
                                            className={ACTION_CLASS}
                                          >
                                            {running ? "Starting…" : "Run now"}
                                          </button>
                                        ) : null}
                                        {retry ? (
                                          <button
                                            type="button"
                                            data-testid={`sent-notice-${notice.noticeId}-retry`}
                                            onClick={retry}
                                            className={ACTION_CLASS}
                                          >
                                            Try again
                                          </button>
                                        ) : null}
                                        {openButton ? (
                                          <button
                                            type="button"
                                            data-testid={`sent-notice-${notice.noticeId}-open`}
                                            aria-busy={busy || undefined}
                                            onClick={openNotice}
                                            {...middleClick(openButton)}
                                            className={ACTION_CLASS}
                                          >
                                            {busy
                                              ? "Opening…"
                                              : isHeld(notice)
                                                ? "Open note"
                                                : AUTOMATION_NOTICE_KINDS.has(notice.kind)
                                                  ? "Open automation"
                                                  : "Open"}
                                          </button>
                                        ) : null}
                                        {text.copy.action}
                                      </div>
                                    ) : null}
                                    {text.copy.block}
                                    {note ? (
                                      <p
                                        role="status"
                                        className="m-0 mt-1 text-[12px] leading-snug text-ink"
                                      >
                                        {note}
                                      </p>
                                    ) : null}
                                  </div>
                                )}
                              </NoticeText>
                            </li>
                          );
                        })}
                      </ul>
                      {sentHidden > 0 ? (
                        <button
                          type="button"
                          data-testid="sent-notices-more"
                          onClick={() => setSentShown((shown) => shown + SENT_NOTICE_PAGE)}
                          className={`dohc-focus-row w-full border-t border-line px-3 py-2 text-left text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink ${ROW_PRESS}`}
                        >
                          Show {Math.min(SENT_NOTICE_PAGE, sentHidden)} more
                        </button>
                      ) : null}
                    </section>
                  ) : null}
                </div>
              )}
            </div>,
          )
        : null}

      <button
        ref={toggleRef}
        type="button"
        data-testid="notice-center-toggle"
        aria-label={count > 0 ? `Notices, ${count} unread` : "Notices"}
        title="Notices"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
        className={`relative grid size-9 shrink-0 place-items-center rounded-lg transition-colors ${ROW_PRESS} ${
          open ? "bg-selected text-ink" : "text-subtle hover:bg-hover hover:text-ink"
        }`}
      >
        <Bell size={18} strokeWidth={1.9} aria-hidden />
        {count > 0 ? (
          <span
            aria-hidden
            className="pointer-events-none absolute right-px top-px inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-ink px-1 text-[10px] font-semibold leading-none tabular-nums text-bg"
          >
            {count > 9 ? "9+" : count}
          </span>
        ) : null}
        {props.agentRunning ? (
          <span
            data-testid="agent-run-indicator"
            role="status"
            aria-label="Agent running"
            title="Agent running"
            className="pointer-events-none absolute bottom-0.5 right-0.5 size-2 rounded-full bg-agent ring-2 ring-bg"
          />
        ) : null}
      </button>
    </>
  );
}
