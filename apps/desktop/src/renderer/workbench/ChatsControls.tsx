import { Archive, ArrowLeft, Eye, EyeOff, Lock, PowerOff, TriangleAlert, X } from "lucide-react";
import type * as React from "react";
import type { JoinedSharedChannelRow } from "../../ipc/bridgeContract";
import type { AgentPresenceActivity } from "../../collab/agentPresence";
import { PanelHeader } from "../ui/recipes";
import { WorkLinkText } from "./workReferences";

// Why a committed share read carried no rows. "unreachable" covers both a
// relay that did not answer and a listing the IPC rejected outright: dohc
// could not read it, and a retry is the honest next step. "over-limit" is the
// answer that did arrive and that dohc cannot list — retrying repeats it
// exactly, so the surface owes the count and the limit instead of a button.
export type ShareReadFailure =
  | { kind: "unreachable" }
  | {
      kind: "over-limit";
      lanes: ReadonlyArray<{ lane: "granted" | "received"; rows: number }>;
      limit: number;
    };

// The rail names the concrete action when it can: "Running codex" beats
// "working", and an idle agent owes no word at all, only the dot.
export function AgentPresenceHint(props: {
  activity: AgentPresenceActivity | null;
  testId: string;
  program?: string | null;
}) {
  if (props.activity === null) return null;
  const working = props.activity === "working";
  const text = working ? (props.program ? `Running ${props.program}` : "Working") : null;
  return (
    <span
      data-testid={props.testId}
      role="status"
      aria-label={`Agent is ${props.activity}`}
      title={`Agent is ${props.activity}`}
      className="inline-flex shrink-0 items-center gap-1 text-[12px] tabular-nums text-muted"
    >
      <span
        aria-hidden
        className={`size-1.5 rounded-full ${
          working ? "bg-agent" : "border border-agent/60 bg-transparent"
        }`}
      />
      {text}
    </span>
  );
}

// Ink means the user was addressed: a DM or their agent. A group's chat row
// shows no count, only its bold name. Quiet marks a post's unread replies.
export function UnreadPill(props: { count: number; testId: string; tone?: "ink" | "quiet" }) {
  if (props.count <= 0) return null;
  return (
    <span
      data-testid={props.testId}
      // ARIA names no span without a role, so it would read the bare number.
      role="img"
      aria-label={`${props.count} unread`}
      className={`min-w-4 shrink-0 rounded-full px-1 text-center text-[10px] font-semibold leading-4 tabular-nums ${
        props.tone === "quiet" ? "bg-line/70 text-ink" : "bg-ink text-bg"
      }`}
    >
      {props.count > 99 ? "99+" : props.count}
    </span>
  );
}

// One sentence per over-limit lane, counting what the lane actually holds.
//
// The unit is SHARES, not channels. A relay lane carries one row per grant and
// nothing deduplicates the channel — mapRelayShareListing keeps every row,
// because each carries its own recipient — so one channel shared with 4097
// people is 4097 rows. Saying "you share 4097 channels" names the wrong thing
// and sends the user to reduce channels when the excess is grants on a single
// channel they own. It is the same unit slip that made the deleted account
// fixture wrong, arriving at the surface.
//
// The joined lane counts the other unit — mergeJoinedChannel matches on
// channelWireId as well as shareId, so those rows really are one per channel —
// and it has no limit to report at all now that it is read per channel.
function overLimitSentences(failure: {
  lanes: ReadonlyArray<{ lane: "granted" | "received"; rows: number }>;
  limit: number;
}): string[] {
  return failure.lanes.map(({ lane, rows }) =>
    lane === "granted"
      ? `You have ${rows} shares of your Groups; the limit is ${failure.limit}.`
      : `You have ${rows} shares from other people; the limit is ${failure.limit}.`,
  );
}

// What the sharing surface says when a committed share read carried no rows.
// Without it the surface renders an empty list, which reads as "you have no
// shares".
//
// The two reasons owe different things. An outage owes a retry, because the
// next request can answer. A listing over dohc's own cap owes the count and
// the limit and NO retry: the same request answers the same way forever, and a
// button that cannot work is the defect this notice exists to remove.
export function ShareReadFailureNotice(props: {
  testId: string;
  failure: ShareReadFailure;
  // True when rows are still on screen from an earlier read: they are real,
  // they are just older than this failure.
  stale: boolean;
  onRetry: () => void;
  className?: string;
}) {
  const staleLine = props.stale ? " This list may be out of date." : "";
  return (
    <div
      data-testid={props.testId}
      data-failure={props.failure.kind}
      className={`flex items-start gap-1.5 ${props.className ?? "border-b border-line px-3 py-2"}`}
    >
      <span className="min-w-0 flex-1 text-[12px] leading-4 text-muted">
        {props.failure.kind === "unreachable"
          ? `dohc could not read your shares.${staleLine}`
          : `dohc cannot list this many shares. ${overLimitSentences(props.failure).join(
              " ",
            )}${staleLine}`}
      </span>
      {props.failure.kind === "unreachable" ? (
        <button
          type="button"
          data-testid={`${props.testId}-retry`}
          onClick={props.onRetry}
          className="h-5 shrink-0 cursor-pointer rounded border border-line px-1.5 text-[12px] text-muted hover:bg-hover hover:text-ink"
        >
          Try again
        </button>
      ) : null}
    </div>
  );
}

export function ChatHeader(props: {
  label: string;
  testId: string;
  onBack?: () => void;
  backLabel?: string;
  icon?: React.ReactNode;
  afterTitle?: React.ReactNode;
  description?: React.ReactNode;
  trailing?: React.ReactNode;
  action?: React.ReactNode;
  // Right after the title, such as a Group's access mark.
  titleMark?: React.ReactNode;
}) {
  const backTitle = props.backLabel ? `Back to ${props.backLabel}` : "Back";
  return (
    <PanelHeader
      leading={
        props.onBack || props.icon ? (
          <>
            {props.onBack ? (
              <button
                type="button"
                data-testid={`${props.testId}-back`}
                aria-label={backTitle}
                title={backTitle}
                onClick={props.onBack}
                className={`-ml-1 shrink-0 cursor-pointer rounded-md text-muted hover:bg-hover hover:text-ink ${
                  props.backLabel
                    ? "-mr-1.5 inline-flex h-6 max-w-36 items-center gap-1 px-1.5 text-[12px] font-medium"
                    : "grid size-6 place-items-center"
                }`}
              >
                <ArrowLeft size={14} aria-hidden className="shrink-0" />
                {props.backLabel ? (
                  <span className="min-w-0 truncate">{props.backLabel}</span>
                ) : null}
              </button>
            ) : null}
            {props.onBack && props.backLabel ? (
              <span aria-hidden className="shrink-0 text-[12px] text-subtle">
                /
              </span>
            ) : null}
            {props.icon}
          </>
        ) : undefined
      }
      title={
        <span className="flex min-w-0 items-baseline gap-2">
          <span data-testid={`${props.testId}-title`} className="min-w-0 truncate">
            <WorkLinkText text={props.label} interactive testId={`${props.testId}-title`} />
          </span>
          {props.titleMark}
        </span>
      }
      afterTitle={
        props.afterTitle || props.description ? (
          <>
            {props.afterTitle}
            {props.description ? (
              <span className="min-w-0 flex-1 truncate text-[12px] font-normal text-muted">
                {props.description}
              </span>
            ) : null}
          </>
        ) : undefined
      }
      actions={
        props.action || props.trailing ? (
          <>
            {props.action}
            {props.trailing}
          </>
        ) : undefined
      }
    />
  );
}

// One line describing who a joined channel came from — calm, not a banner.
// `ownerRemoved` is the relay's confirmed removal; without it an ended row
// says only that the share is gone.
export function joinedChannelLabel(joined: JoinedSharedChannelRow, ownerRemoved = false): string {
  const from = joined.granterEmail ?? "someone else";
  const suffix = joined.ended
    ? ownerRemoved
      ? " · The owner removed your access"
      : " · No longer shared"
    : joined.access === "read-only"
      ? " · Read-only"
      : "";
  return `Shared by ${from}${suffix}`;
}

// A bar on a comment box's top edge that says what the comment answers, such
// as Replying to, with × to stop.
export function ComposerModeBar(props: {
  testId: string;
  cancelTestId: string;
  cancelLabel: string;
  onCancel: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      data-testid={props.testId}
      className="flex items-center gap-1.5 border-b border-line bg-panel-2 px-3 py-1.5 text-[12px] tabular-nums text-muted"
    >
      <span className="min-w-0 flex-1 truncate">{props.children}</span>
      <button
        type="button"
        data-testid={props.cancelTestId}
        aria-label={props.cancelLabel}
        title={props.cancelLabel}
        onClick={props.onCancel}
        className="grid size-5 shrink-0 place-items-center rounded text-subtle transition-colors hover:bg-hover hover:text-ink"
      >
        <X size={13} aria-hidden />
      </button>
    </div>
  );
}

// A screen reader hears the dispatch strip through a status region that stays
// mounted, so a run that starts without a new message is still announced. A
// comma reads better aloud than the strip's middle dot.
export function DispatchAnnouncement(props: { testId: string; text: string }) {
  return (
    <span data-testid={props.testId} role="status" aria-live="polite" className="sr-only">
      {props.text}
    </span>
  );
}

export function pausedDispatchWords(computer: boolean): string {
  return computer ? "Agent replies paused on this computer" : "Agent replies paused";
}

export function PausedDispatchLine(props: {
  testIdPrefix: string;
  computer?: boolean;
  locked: boolean;
  resuming?: boolean;
  inline?: boolean;
  onResume: () => void;
}) {
  const computer = props.computer === true;
  return (
    <div
      data-testid={`${props.testIdPrefix}-${props.inline ? "post-paused" : "dispatch-status"}`}
      className={
        props.inline
          ? "mt-1 flex items-center gap-1.5 text-[12px] text-muted"
          : "flex h-7 shrink-0 items-center justify-center gap-1 border-b border-line bg-panel-2/35 px-3 text-[12px] text-muted"
      }
    >
      <span>{pausedDispatchWords(computer)}</span>
      {props.locked ? (
        <span className="text-muted">Read-only</span>
      ) : (
        <button
          type="button"
          data-testid={
            props.inline
              ? `${props.testIdPrefix}-resume-post`
              : `${props.testIdPrefix}-resume-${computer ? "computer-" : ""}dispatch`
          }
          disabled={props.resuming}
          onClick={props.onResume}
          className="rounded px-1 text-muted underline decoration-line underline-offset-2 hover:text-ink disabled:cursor-default disabled:opacity-50"
        >
          Resume
        </button>
      )}
    </div>
  );
}

export function dispatchAnnouncement(working: boolean, pendingCount: number): string {
  const queued = pendingCount > 0 ? `${pendingCount} queued` : "";
  if (!working) return queued;
  return queued ? `Agent working, ${queued}` : "Agent working";
}

// Where a composer would be when this person can't post: the lock, and why.
// No border, so it never reads as an empty field. `className` places it in
// the composer's own column.
export function ComposerNotice(props: {
  testId: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <p
      data-testid={props.testId}
      className={`m-0 flex shrink-0 items-start gap-2 text-[12px] text-muted ${props.className ?? ""}`}
    >
      <Lock size={12} aria-hidden className="mt-0.5 shrink-0" />
      <span>{props.children}</span>
    </p>
  );
}

// After a Group's name, for the owner and admins: a Group hidden from members,
// or one they can only read. A Group at the member level has none.
export function GroupAccessMark(props: { level: "view" | "none"; size?: number }) {
  const words = props.level === "none" ? "Hidden from members" : "Members can read only";
  const Icon = props.level === "none" ? EyeOff : Eye;
  return (
    <span
      data-testid="chats-group-access-mark"
      data-level={props.level}
      title={words}
      className="grid shrink-0 place-items-center self-center text-muted"
    >
      <Icon size={props.size ?? 12} aria-hidden />
      <span className="sr-only">{words}</span>
    </span>
  );
}

// Over an agent DM's composer, only when the agent can't answer: what's
// wrong, and the one action that fixes it. An agent that's off is a state,
// not a fault, so it reads without the warning.
// Under an archived chat's header: it stays out of the sidebar's lists until
// you unarchive it.
export function ArchivedLine(props: { onUnarchive: () => void }) {
  return (
    <div
      data-testid="chats-archived-line"
      className="flex shrink-0 items-center gap-1.5 border-b border-line bg-panel-2/40 px-3 py-1.5"
    >
      <Archive size={12} aria-hidden className="shrink-0 text-subtle" />
      <span className="min-w-0 flex-1 truncate text-[12px] text-muted">Archived</span>
      <button
        type="button"
        data-testid="chats-unarchive"
        onClick={props.onUnarchive}
        className="h-5 shrink-0 cursor-pointer rounded border border-line px-1.5 text-[12px] text-muted hover:bg-hover hover:text-ink"
      >
        Unarchive
      </button>
    </div>
  );
}

export function AgentProblemLine(props: {
  words: string;
  action: string;
  off?: boolean;
  onAction?: (() => void) | undefined;
}) {
  return (
    <div
      data-testid="chats-agent-problem"
      className="mx-5 mb-1 mt-2 flex min-h-7 items-center gap-2 text-[13px] text-muted"
    >
      {props.off ? (
        <PowerOff size={14} strokeWidth={1.9} aria-hidden className="shrink-0 text-subtle" />
      ) : (
        <TriangleAlert size={14} strokeWidth={1.9} aria-hidden className="shrink-0 text-warning" />
      )}
      <span className="min-w-0 truncate">{props.words}</span>
      {props.onAction ? (
        <button
          type="button"
          data-testid="chats-agent-problem-action"
          onClick={props.onAction}
          className="inline-flex h-6 shrink-0 items-center rounded-[5px] border border-line bg-bg px-2 text-[12px] font-medium text-ink hover:bg-hover"
        >
          {props.action}
        </button>
      ) : null}
    </div>
  );
}
