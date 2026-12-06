import {
  AtSign,
  ChevronLeft,
  LoaderCircle,
  MessageSquare,
  RotateCw,
  Settings,
  Square,
  TriangleAlert,
  X,
} from "lucide-react";
import { Children, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  nextStepSettingsAction,
  nextStepWords,
  type ActorPresentation,
  type ChatDispatchFailedRun,
  type ChatMessageRecord,
  type ChatRunRecord,
} from "../../ipc/bridgeContract";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import { formatClock, formatRunDuration, formatShortTime, sameChatDay } from "../time";
import { PRESS, SecondaryButton } from "../ui/controls";
import { ChatAvatar, useAgentInk } from "./ChatAvatar";
import { ChatMarkdown } from "./ChatMarkdown";
import {
  ChatMessageList,
  DeletedMessageLine,
  DENSITY,
  type ChatMessageListHandle,
  type ChatReactionControls,
} from "./chatMessages";

export interface ChatThreads {
  // The conversation as the stream shows it: every message that is not a reply.
  top: ChatMessageRecord[];
  // Each thread's replies, oldest first, by the message they hang from.
  replies: ReadonlyMap<string, ChatMessageRecord[]>;
}

// A conversation's messages, split into the stream and its threads. A reply
// to a reply joins its first message's thread. A reply whose parent isn't
// loaded stays in the stream, so nothing is hidden.
export function splitThreads(messages: readonly ChatMessageRecord[]): ChatThreads {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const top: ChatMessageRecord[] = [];
  const replies = new Map<string, ChatMessageRecord[]>();
  for (const message of messages) {
    let root = message;
    for (let depth = 0; root.parentMessageId && depth < messages.length; depth += 1) {
      const parent = byId.get(root.parentMessageId);
      if (!parent) break;
      root = parent;
    }
    if (root === message) {
      top.push(message);
      continue;
    }
    const thread = replies.get(root.id);
    if (thread) thread.push(message);
    else replies.set(root.id, [message]);
  }
  return { top, replies };
}

function repliesLabel(count: number): string {
  return `${count} ${count === 1 ? "reply" : "replies"}`;
}

// Under a message with replies: the agent's answer when it replied last, then
// who replied, how many, and when last. Either opens the thread.
export function ThreadSummary(props: {
  testIdPrefix: string;
  replies: readonly ChatMessageRecord[];
  mentionCandidates: readonly MentionCandidate[];
  onOpen: () => void;
}) {
  const last = props.replies[props.replies.length - 1];
  if (!last) return null;
  return (
    <>
      {last.authorKind === "agent" ? (
        <AgentReplyPeek
          testIdPrefix={props.testIdPrefix}
          reply={last}
          mentionCandidates={props.mentionCandidates}
          onOpen={props.onOpen}
        />
      ) : null}
      <RepliesLine {...props} last={last} />
    </>
  );
}

// The agent's latest reply, cut at two lines. A pointer opens the thread from
// it; the replies line under it is the keyboard's way in.
function AgentReplyPeek(props: {
  testIdPrefix: string;
  reply: ChatMessageRecord;
  mentionCandidates: readonly MentionCandidate[];
  onOpen: () => void;
}) {
  const { reply } = props;
  const ink = useAgentInk(reply.presentation);
  return (
    <div
      data-testid={`${props.testIdPrefix}-thread-peek`}
      onClick={props.onOpen}
      className={`mt-1.5 cursor-pointer rounded-r-md border-l-2 border-current/55 py-1 pl-3 pr-2 transition-colors duration-75 hover:bg-hover ${ink}`}
    >
      <span className="flex items-center gap-1.5 leading-5">
        <ChatAvatar
          presentation={reply.presentation}
          name={reply.authorDisplayName}
          kind="agent"
          size="strip"
        />
        <span className="truncate text-[13px] font-semibold">{reply.authorDisplayName}</span>
        <span className="shrink-0 text-[12px] tabular-nums text-subtle">
          {formatClock(reply.createdAtMs)}
        </span>
      </span>
      <div inert className="dohc-chat-peek text-[14px] text-ink">
        {reply.deletedAtMs !== undefined ? (
          <DeletedMessageLine testId="chats-reply-peek-deleted" />
        ) : (
          <ChatMarkdown
            body={reply.body}
            candidates={props.mentionCandidates}
            attachments={reply.attachments}
            suppressVisuals
          />
        )}
      </div>
    </div>
  );
}

function RepliesLine(props: {
  testIdPrefix: string;
  replies: readonly ChatMessageRecord[];
  last: ChatMessageRecord;
  onOpen: () => void;
}) {
  const { last } = props;
  const faces = new Map<string, ChatMessageRecord>();
  for (const reply of props.replies) {
    const key = `${reply.authorKind}:${reply.presentation.group}:${reply.authorDisplayName}`;
    if (!faces.has(key) && faces.size < 3) faces.set(key, reply);
  }
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const when = sameChatDay(last.createdAtMs, yesterday.getTime())
    ? "Yesterday"
    : formatShortTime(last.createdAtMs);
  return (
    <button
      type="button"
      data-testid={`${props.testIdPrefix}-thread-summary`}
      onClick={props.onOpen}
      className="-ml-1 mt-1 flex h-7 max-w-full items-center gap-2 rounded-md border border-transparent px-1 text-[13px] hover:border-line hover:bg-bg"
    >
      <span className="flex shrink-0 gap-[3px]">
        {[...faces.values()].map((reply) => (
          <ChatAvatar
            key={`${reply.authorKind}:${reply.presentation.group}:${reply.authorDisplayName}`}
            presentation={reply.presentation}
            name={reply.authorDisplayName}
            kind={reply.authorKind}
            size="strip"
          />
        ))}
      </span>
      <span className="shrink-0 font-semibold text-ink">{repliesLabel(props.replies.length)}</span>
      <span className="truncate text-[12px] text-subtle">Last reply {when}</span>
    </button>
  );
}

function useShowing(node: RefObject<Element | null>): boolean {
  const [showing, setShowing] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    let onScreen = true;
    const update = () => setShowing(onScreen && document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver((entries) => {
            const seen = entries.at(-1)?.isIntersecting;
            if (seen === undefined) return;
            onScreen = seen;
            update();
          });
    if (node.current) observer?.observe(node.current);
    return () => {
      document.removeEventListener("visibilitychange", update);
      observer?.disconnect();
    };
  }, [node]);
  return showing;
}

export function WorkingDots(props: { presentation: ActorPresentation }) {
  const ink = useAgentInk(props.presentation);
  const node = useRef<HTMLSpanElement | null>(null);
  const showing = useShowing(node);
  return (
    <span
      ref={node}
      aria-hidden
      data-paused={showing ? undefined : ""}
      className={`dohc-working-dots ${ink}`}
    >
      <i />
      <i />
      <i />
    </span>
  );
}

const HOUR_MS = 3_600_000;

// How long a state has lasted. Only this repaints as the time passes, once
// for each change of its words: each second in the first hour, then each
// minute. It keeps no timer while it is off screen or the window is hidden.
export function Elapsed(props: { sinceMs: number; testId: string }) {
  const { sinceMs } = props;
  const node = useRef<HTMLSpanElement | null>(null);
  const showing = useShowing(node);
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    if (!showing) return;
    let timer = 0;
    const tick = () => {
      setNowMs(Date.now());
      const lasted = Math.max(0, Date.now() - sinceMs);
      const step = lasted < HOUR_MS ? 1_000 : 60_000;
      // The words round to the second, so they change half a second before each step.
      timer = window.setTimeout(tick, step - ((lasted + 500) % step));
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [showing, sinceMs]);
  return (
    <span
      ref={node}
      data-testid={props.testId}
      className="shrink-0 text-[12px] tabular-nums text-subtle"
    >
      {formatRunDuration(Math.max(0, nowMs - sinceMs))}
    </span>
  );
}

function StopButton(props: { testIdPrefix: string; stopping: boolean; onStop: () => void }) {
  return (
    <SecondaryButton
      size="row"
      data-testid={`${props.testIdPrefix}-stop-agent-run`}
      aria-label="Stop agent run"
      disabled={props.stopping}
      onClick={props.onStop}
      className="shrink-0"
    >
      <Square size={12} strokeWidth={2} aria-hidden />
      Stop
    </SecondaryButton>
  );
}

export interface ChatWorking {
  agentName: string;
  presentation: ActorPresentation;
  stopping: boolean;
  startedAtMs?: number;
  // Absent when the reader can't stop the run.
  onStop?: () => void;
}

function WorkingStatus(props: { testIdPrefix: string; working: ChatWorking }) {
  const { working } = props;
  return (
    <>
      <span className="shrink-0">Working</span>
      <WorkingDots presentation={working.presentation} />
      {working.startedAtMs === undefined ? null : (
        <Elapsed
          key={working.startedAtMs}
          sinceMs={working.startedAtMs}
          testId={`${props.testIdPrefix}-working-elapsed`}
        />
      )}
      {working.onStop ? (
        <StopButton
          testIdPrefix={props.testIdPrefix}
          stopping={working.stopping}
          onStop={working.onStop}
        />
      ) : null}
    </>
  );
}

export function WorkingLine(props: {
  testIdPrefix: string;
  working: ChatWorking;
  className?: string;
}) {
  const { working } = props;
  const ink = useAgentInk(working.presentation);
  return (
    <div
      data-testid={`${props.testIdPrefix}-working`}
      className={`flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted ${props.className ?? ""}`}
    >
      <ChatAvatar
        presentation={working.presentation}
        name={working.agentName}
        kind="agent"
        size="strip"
      />
      <span className={`min-w-0 truncate font-semibold ${ink}`}>{working.agentName}</span>
      <WorkingStatus testIdPrefix={props.testIdPrefix} working={working} />
    </div>
  );
}

// Under a message that waits for its agent to end another run: the agent's
// mark and that it will reply. It goes once the agent starts on the message.
export function WaitingLine(props: {
  testIdPrefix: string;
  agentName: string;
  presentation: ActorPresentation;
  className?: string;
}) {
  return (
    <div
      data-testid={`${props.testIdPrefix}-waiting`}
      className={`flex h-7 items-center gap-2 text-[13px] text-muted ${props.className ?? ""}`}
    >
      <ChatAvatar
        presentation={props.presentation}
        name={props.agentName}
        kind="agent"
        size="strip"
      />
      <span className="min-w-0 truncate">{`Waiting for ${props.agentName} to finish its current run.`}</span>
    </div>
  );
}

export function FailedRunLine(props: {
  testIdPrefix: string;
  failed: ChatDispatchFailedRun;
  busy: boolean;
  onRetry?: () => void;
  onOpenAgentSettings?: () => void;
  // The agent whose own chat this is, where any message asks it.
  chatAgentId?: string;
  // Readies the composer to ask again: @handle added and focused, or, in the
  // agent's own chat, focused only.
  onAskAgain?: (agentId: string, mention: boolean) => void;
  className?: string;
  children?: ReactNode;
}) {
  const step = props.failed.nextStep;
  const ownChat = step?.kind === "message" && step.agentId === props.chatAgentId;
  const askAgain =
    step?.kind === "message" && props.onAskAgain && (ownChat || step.handle) ? step : null;
  const inSettings = step && step.kind !== "message" && props.onOpenAgentSettings ? step : null;
  const sentence = step && !askAgain && !inSettings ? step : null;
  const actions =
    props.onRetry || askAgain || inSettings || Children.toArray(props.children).length > 0;
  return (
    <div
      data-testid={`${props.testIdPrefix}-run-failed`}
      className={`flex flex-col gap-1.5 rounded-lg border border-line bg-panel px-3 py-2 text-[13px] text-muted ${props.className ?? ""}`}
    >
      <span className="flex min-h-7 items-center">
        <span className="flex min-w-0 items-start gap-x-2">
          <span aria-hidden className="flex h-[1lh] shrink-0 items-center">
            <TriangleAlert size={14} className="text-danger" />
          </span>
          <span role="status" className="min-w-0">
            {props.failed.words}
          </span>
        </span>
      </span>
      {sentence ? (
        <span
          data-testid={`${props.testIdPrefix}-run-next-step`}
          role="status"
          className="min-w-0 pl-[22px] wrap-anywhere"
        >
          {nextStepWords(sentence, props.chatAgentId)}
        </span>
      ) : null}
      {actions ? (
        <span
          data-testid={`${props.testIdPrefix}-run-actions`}
          className="flex flex-wrap items-center gap-2 pl-[22px]"
        >
          {props.onRetry ? (
            <SecondaryButton
              size="row"
              data-testid={`${props.testIdPrefix}-run-try-again`}
              aria-disabled={props.busy || undefined}
              aria-busy={props.busy || undefined}
              onClick={props.busy ? undefined : props.onRetry}
            >
              {props.busy ? (
                <LoaderCircle size={12} aria-hidden className="animate-spin" />
              ) : (
                <RotateCw size={12} aria-hidden />
              )}
              Try again
            </SecondaryButton>
          ) : null}
          {askAgain ? (
            <SecondaryButton
              size="row"
              data-testid={`${props.testIdPrefix}-run-ask-again`}
              onClick={() => props.onAskAgain?.(askAgain.agentId, !ownChat)}
            >
              {ownChat ? <MessageSquare size={12} aria-hidden /> : <AtSign size={12} aria-hidden />}
              {ownChat ? `Message ${askAgain.name}` : `Mention @${askAgain.handle}`}
            </SecondaryButton>
          ) : null}
          {inSettings ? (
            <SecondaryButton
              size="row"
              data-testid={`${props.testIdPrefix}-run-open-settings`}
              onClick={props.onOpenAgentSettings}
            >
              <Settings size={12} aria-hidden />
              {`${nextStepSettingsAction(inSettings)} in Settings`}
            </SecondaryButton>
          ) : null}
          {props.children}
        </span>
      ) : null}
    </div>
  );
}

// Where a failed run's line goes: under its last post, by when it was
// posted, or under the message that asked when it posted nothing. Of two
// posted at once, the later in the conversation wins.
export function failedRunEnd(
  failed: ChatDispatchFailedRun,
  runRecords: Readonly<Record<string, ChatRunRecord>>,
  messages: readonly ChatMessageRecord[],
): string {
  let last: ChatMessageRecord | undefined;
  for (const message of messages) {
    if (
      runRecords[message.id]?.runId === failed.runId &&
      (!last || message.createdAtMs >= last.createdAtMs)
    )
      last = message;
  }
  return last?.id ?? failed.triggerMessageId;
}

// At the end of a stream or thread: the agent's row before its reply lands.
// The reply takes its place.
export function WorkingRow(props: {
  testIdPrefix: string;
  working: ChatWorking;
  density: keyof typeof DENSITY;
}) {
  const { working } = props;
  const sizes = DENSITY[props.density];
  const ink = useAgentInk(working.presentation);
  return (
    <div data-testid={`${props.testIdPrefix}-working`} className={`grid ${sizes.row} pb-2 pt-1.5`}>
      <span className="flex justify-end">
        <ChatAvatar
          presentation={working.presentation}
          name={working.agentName}
          kind="agent"
          size={sizes.avatar}
        />
      </span>
      <div className="min-w-0">
        <span className={`block truncate font-semibold leading-5 ${sizes.name} ${ink}`}>
          {working.agentName}
        </span>
        <span className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 text-[14px] text-muted">
          <WorkingStatus testIdPrefix={props.testIdPrefix} working={working} />
        </span>
      </div>
    </div>
  );
}

// One thread beside its conversation: the message it hangs from, its
// replies, and a composer. Narrow, it takes the conversation's place and
// leads with a way back. Everything it shows comes in through its props.
const THREAD_PANEL_DEFAULT_WIDTH = 400;
const THREAD_PANEL_MIN_WIDTH = 320;
const THREAD_PANEL_MAX_WIDTH = 560;
const clampThreadWidth = (width: number) =>
  Math.min(THREAD_PANEL_MAX_WIDTH, Math.max(THREAD_PANEL_MIN_WIDTH, width));

export function ChatThreadPanel(props: {
  testIdPrefix: string;
  // Where the thread is: "# general" or the agent's name.
  place: ReactNode;
  parent: ChatMessageRecord | null;
  replies: readonly ChatMessageRecord[];
  loading: boolean;
  narrow: boolean;
  onClose: () => void;
  mentionCandidates?: readonly MentionCandidate[];
  onOpenPath?: (path: string, headingAnchor?: string) => void;
  reactionControls?: ChatReactionControls;
  renderMessageFooter?: (message: ChatMessageRecord) => ReactNode;
  rowActions?: (message: ChatMessageRecord) => ReactNode;
  listRef?: RefObject<ChatMessageListHandle | null>;
  flashMessageId?: string | null;
  working?: ChatWorking | null;
  banner?: ReactNode;
  composer: ReactNode;
}) {
  const root = useRef<HTMLElement | null>(null);
  const [panelWidth, setPanelWidth] = useState(THREAD_PANEL_DEFAULT_WIDTH);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);
  const parentId = props.parent?.id ?? null;
  // Opening a thread puts the cursor in its composer.
  useEffect(() => {
    root.current?.querySelector<HTMLTextAreaElement>("[data-thread-composer] textarea")?.focus();
  }, [parentId]);
  const messages = props.parent ? [props.parent, ...props.replies] : [];
  const density = props.narrow ? "narrow" : "thread";
  return (
    <aside
      ref={root}
      role="complementary"
      aria-label="Thread"
      data-testid={`${props.testIdPrefix}-thread-panel`}
      data-chat-escape-local="true"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        props.onClose();
      }}
      style={props.narrow ? undefined : { width: panelWidth }}
      className={`relative flex min-h-0 min-w-0 flex-col bg-bg ${props.narrow ? "flex-1" : "shrink-0 border-l border-line"}`}
    >
      {props.narrow ? null : (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize thread panel"
          aria-valuenow={panelWidth}
          aria-valuemin={THREAD_PANEL_MIN_WIDTH}
          aria-valuemax={THREAD_PANEL_MAX_WIDTH}
          tabIndex={0}
          data-testid={`${props.testIdPrefix}-thread-resize`}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            resizeCleanupRef.current?.();
            const startX = event.clientX;
            const startWidth = panelWidth;
            const onMove = (move: PointerEvent) => {
              setPanelWidth(clampThreadWidth(startWidth + (startX - move.clientX)));
            };
            const stop = () => {
              window.removeEventListener("pointermove", onMove);
              window.removeEventListener("pointerup", stop);
              window.removeEventListener("pointercancel", stop);
              resizeCleanupRef.current = null;
            };
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", stop);
            window.addEventListener("pointercancel", stop);
            resizeCleanupRef.current = stop;
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              setPanelWidth((width) => clampThreadWidth(width + 16));
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              setPanelWidth((width) => clampThreadWidth(width - 16));
            }
          }}
          className={`absolute inset-y-0 -left-0.5 z-10 w-1 cursor-col-resize transition-colors hover:bg-accent/50 active:bg-accent ${PRESS}`}
        />
      )}
      <header
        className={`flex shrink-0 items-center gap-2 border-b border-line ${props.narrow ? "h-11 px-2" : "h-12 pl-4 pr-3"}`}
      >
        {props.narrow ? (
          <button
            type="button"
            data-testid={`${props.testIdPrefix}-thread-back`}
            aria-label="Back to the conversation"
            onClick={props.onClose}
            className="grid size-7 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink"
          >
            <ChevronLeft size={16} aria-hidden />
          </button>
        ) : null}
        <h2 className="m-0 shrink-0 text-[14px] font-semibold text-ink">Thread</h2>
        <span className="min-w-0 truncate text-[12px] text-subtle">{props.place}</span>
        {props.narrow ? null : (
          <button
            type="button"
            data-testid={`${props.testIdPrefix}-thread-close`}
            aria-label="Close thread"
            onClick={props.onClose}
            className="ml-auto grid size-7 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink"
          >
            <X size={16} aria-hidden />
          </button>
        )}
      </header>
      {props.banner}
      <ChatMessageList
        testIdPrefix={`${props.testIdPrefix}-thread`}
        messages={messages}
        loading={props.loading && !props.parent}
        emptyLabel="This message is no longer here."
        key={parentId ?? "none"}
        listRef={props.listRef}
        flashMessageId={props.flashMessageId}
        mentionCandidates={props.mentionCandidates}
        onOpenPath={props.onOpenPath}
        reactionControls={props.reactionControls}
        renderMessageFooter={props.renderMessageFooter}
        rowActions={props.rowActions}
        dividerAfterFirst={
          props.replies.length > 0 ? repliesLabel(props.replies.length) : undefined
        }
        footer={
          props.working ? (
            <WorkingRow
              testIdPrefix={`${props.testIdPrefix}-thread`}
              working={props.working}
              density={density}
            />
          ) : null
        }
        anchor="start"
        density={density}
      />
      <div data-thread-composer className="contents">
        {props.composer}
      </div>
    </aside>
  );
}
