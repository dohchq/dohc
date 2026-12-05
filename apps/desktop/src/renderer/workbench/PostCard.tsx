import { AgentBadge } from "./AgentBadge";
import { AutomationBadge } from "./AutomationBadge";
import { Bookmark, CircleHelp, FileText, MessageSquare } from "lucide-react";
import { extractChatWorkReferenceTokens } from "@dohc/workspace-contracts/chat-mentions";
import type { ReactNode } from "react";
import type {
  ChannelThreadRecord,
  ChatBookmarkRecord,
  ChatReactionRecord,
} from "../../ipc/bridgeContract";
import { stripMarkdown } from "../markdown/stripMarkdown";
import { formatChatTime, formatShortTime } from "../time";
import { AgentName, ChatAvatar, isAgentAuthor, LinkHolderMark } from "./ChatAvatar";
import { neutralPresentation } from "./actorPresentation";
import {
  AgentPerson,
  chatAuthorLabel,
  DeletedMessageLine,
  MessageReactions,
  RowToolbar,
  TOOLBAR_BUTTON,
  useLandedReaction,
  type ChatReactionControls,
} from "./chatMessages";
import { UnreadPill } from "./ChatsControls";
import { WorkLinkText } from "./workReferences";
import { WorkStatus } from "./WorkCard";
import { showMessage } from "./chatsOnScreen";
import { postText } from "@dohc/workspace-contracts/post-text";

export type PostOpeningMessage = Omit<
  NonNullable<ChannelThreadRecord["openingMessage"]>,
  "reactions"
>;

export interface PostData {
  openingMessage: PostOpeningMessage | null;
  reactions: ChatReactionRecord[];
  viewerAuthorId: string;
}

export function stripPostMarkdown(text: string): string {
  if (!text) return "";
  const atoms = extractChatWorkReferenceTokens(text);
  return stripMarkdown(text, atoms).text.trim();
}

function plainPostLabel(text: string): string {
  const tokens = extractChatWorkReferenceTokens(text);
  let plain = "";
  let at = 0;
  for (const token of tokens) {
    plain += text.slice(at, token.start);
    at = token.end;
  }
  plain = (plain + text.slice(at)).replace(/\s+/gu, " ").trim();
  return /^[\p{P}\p{S}\s]*$/u.test(plain) ? "" : plain;
}

function selecting(element: Element): boolean {
  const selection = window.getSelection();
  return (
    selection !== null &&
    !selection.isCollapsed &&
    selection.anchorNode !== null &&
    element.contains(selection.anchorNode)
  );
}

// A feed row: an inset hairline under each row except the last, hidden on
// hover so the rounded hover fill never collides with adjacent hairlines.
export const FEED_ROW =
  "group relative px-2 py-3 transition-colors duration-75 hover:rounded-lg hover:bg-hover after:pointer-events-none after:absolute after:inset-x-2 after:bottom-0 after:h-px after:bg-line after:transition-opacity after:duration-75 hover:after:opacity-0 has-[+:hover]:after:opacity-0 in-data-[feed-last]:after:hidden";
// Where a feed row's toolbar floats: level with the name line and clear of
// the unread count. The list paints each row in its own box, so the
// toolbar stays inside the row rather than over its top edge.
export const FEED_TOOLBAR = "top-1 right-9";
// Home's rows have no unread count, so their toolbar sits at the row's edge.
export const HOME_TOOLBAR = "top-1 right-2";
export const FEED_META =
  "mt-1.5 flex flex-wrap items-center gap-3 text-[12px] tabular-nums text-subtle";

export function ActionButton(props: {
  testId?: string;
  label: string;
  icon: React.ReactNode;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={props.testId}
      aria-pressed={props.active}
      disabled={props.disabled}
      onClick={(event) => {
        event.stopPropagation();
        props.onClick();
      }}
      title={props.label}
      aria-label={props.label}
      className={`${TOOLBAR_BUTTON} ${props.active ? "text-accent" : "text-muted"}`}
    >
      {props.icon}
      <span className="sr-only">{props.label}</span>
    </button>
  );
}

// A reaction pill on a feed row: the emoji and its count. Who reacted is
// its tooltip.
export function FeedReactionPill(props: {
  testId: string;
  emoji: string;
  count: number;
  title?: string;
  mine?: boolean;
  beat: number;
  onLanded: () => void;
  disabled?: boolean;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      data-testid={props.testId}
      data-emoji={props.emoji}
      data-mine={props.mine}
      aria-label={`${props.emoji} ${props.count}`}
      aria-pressed={props.mine}
      title={props.title}
      disabled={props.disabled}
      onClick={(event) => {
        event.stopPropagation();
        props.onClick(event);
      }}
      className={`inline-flex h-6 items-center gap-1 rounded-full border px-1.5 font-sans text-[11px] leading-none transition-colors disabled:cursor-default ${
        props.mine
          ? "border-accent/60 bg-accent/15 text-ink"
          : "border-line bg-bg text-muted hover:border-accent/60 hover:text-ink"
      }`}
    >
      <span
        key={props.beat}
        onAnimationEnd={props.onLanded}
        className={`inline-flex items-center gap-1 ${props.mine && props.beat > 0 ? "dohc-landed" : ""}`}
      >
        <span aria-hidden>{props.emoji}</span>
        <span className="tabular-nums">{props.count}</span>
      </span>
    </button>
  );
}

export function SaveAsFileActions(props: {
  testIdPrefix: string;
  bookmark?: ChatBookmarkRecord;
  busy?: boolean;
  onToggle?: (mode: "live" | "snapshot") => void;
  onOpen?: () => void;
}) {
  if (!props.onToggle && !(props.bookmark && props.onOpen)) return null;
  return (
    <>
      {props.onToggle ? (
        <ActionButton
          testId={props.testIdPrefix}
          label={props.bookmark ? "Saved" : "Save as file"}
          icon={
            <Bookmark
              size={14}
              strokeWidth={1.9}
              fill={props.bookmark ? "currentColor" : "none"}
              aria-hidden
            />
          }
          active={Boolean(props.bookmark)}
          disabled={props.busy}
          onClick={() => props.onToggle?.("live")}
        />
      ) : null}
      {props.bookmark && props.onOpen ? (
        <ActionButton
          testId={`${props.testIdPrefix}-open`}
          label="Open file"
          icon={<FileText size={14} strokeWidth={1.9} aria-hidden />}
          onClick={props.onOpen}
        />
      ) : null}
    </>
  );
}

export function PostCard(props: {
  thread: ChannelThreadRecord;
  data: PostData;
  reactionControls: ChatReactionControls;
  onOpen: () => void;
  // Where the post lives, shown under the author when the list spans groups.
  groupLabel?: string;
  bookmark?: ChatBookmarkRecord;
  bookmarkBusy?: boolean;
  onToggleBookmark?: (mode: "live" | "snapshot") => void;
  onOpenBookmark?: () => void;
  onOpenPath?: (path: string) => void;
  // The post's poll choices, under its words.
  poll?: ReactNode;
}) {
  const message = props.data.openingMessage;
  const isAgent = message ? isAgentAuthor(message) : false;
  const createdAtMs = message?.createdAtMs ?? props.thread.createdAtMs;
  const time = formatChatTime(createdAtMs);
  const commentCount = Math.max(0, props.thread.messageCount - 1);
  // A deleted post keeps its author and time, and shows nothing it held. A
  // live post has no heading of its own, so neither does a deleted one.
  const deleted = message?.deletedAtMs !== undefined;
  const rawText =
    message && !deleted
      ? postText(props.thread.title, message.bodySnippet)
      : { heading: props.thread.title, excerpt: "" };
  const heading = stripPostMarkdown(rawText.heading) || rawText.heading;
  const excerpt = stripPostMarkdown(rawText.excerpt);
  const plain = message !== null && !deleted && excerpt === "";
  const openDecision = (props.thread.openDecisionCount ?? 0) > 0 && !props.poll;
  const work = props.thread.work;

  const reactions =
    message && !deleted
      ? props.data.reactions.filter((reaction) => reaction.messageId === message.id)
      : [];
  const byEmoji = new Map<string, ChatReactionRecord[]>();
  for (const reaction of reactions) {
    const list = byEmoji.get(reaction.emoji);
    if (list) list.push(reaction);
    else byEmoji.set(reaction.emoji, [reaction]);
  }
  const readOnly = props.reactionControls.readOnly === true || message === null || deleted;
  const landed = useLandedReaction();
  const onToggle: ChatReactionControls["onToggle"] = (input) => {
    landed.mark(input.emoji, input.nextState);
    props.reactionControls.onToggle(input);
  };
  const actions = (
    <>
      <ActionButton
        testId="chats-post-comment"
        label="Comment"
        icon={<MessageSquare size={14} strokeWidth={1.9} aria-hidden />}
        onClick={props.onOpen}
      />
      <SaveAsFileActions
        testIdPrefix="chats-post-bookmark"
        bookmark={props.bookmark}
        busy={props.bookmarkBusy}
        onToggle={props.onToggleBookmark}
        onOpen={props.onOpenBookmark}
      />
    </>
  );

  const plainTitle = deleted ? "" : plainPostLabel(heading);
  const openLabel = deleted
    ? "Open deleted post"
    : plainTitle
      ? `Open post: ${plainTitle}`
      : "Open post";

  return (
    <div
      // The card shows the post's own message, not its comments.
      ref={(element) => (element && message ? showMessage(message.id, element) : undefined)}
      data-testid="chats-post-card"
      data-thread-id={props.thread.id}
      data-author-kind={message?.authorKind ?? "unknown"}
      onClick={(event) => {
        const target = event.target;
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target) ||
          target.closest('button, a, [role="button"], [role="link"]') !== null ||
          (event.detail !== 0 && selecting(event.currentTarget))
        ) {
          return;
        }
        props.onOpen();
      }}
      className={`${FEED_ROW} dohc-row-open cursor-pointer text-left has-[.dohc-row-open-target:focus-visible]:rounded-lg`}
    >
      <div
        data-testid="chats-thread"
        data-thread-id={props.thread.id}
        className="flex items-start gap-3"
      >
        <button
          type="button"
          data-testid="chats-post-open"
          aria-label={openLabel}
          onClick={(event) => {
            event.stopPropagation();
            const card = event.currentTarget.closest('[data-testid="chats-post-card"]');
            if (event.detail === 0 || !selecting(card ?? event.currentTarget)) props.onOpen();
          }}
          className="dohc-row-open-target absolute inset-0 border-0 bg-transparent p-0"
        />
        <ChatAvatar
          presentation={message?.presentation ?? neutralPresentation}
          name={message?.authorDisplayName ?? "?"}
          kind={message?.authorKind ?? "human"}
          linkAgent={message?.linkAgent === true}
          size="row"
        />
        <div className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1.5 leading-[18px]">
            <span
              data-testid="chats-post-author"
              className="truncate text-[13px] font-semibold text-ink"
            >
              {message ? (
                <AgentName
                  kind={message.authorKind}
                  presentation={message.presentation}
                  linkAgent={message.linkAgent === true}
                >
                  {chatAuthorLabel(message)}
                </AgentName>
              ) : (
                "Unknown author"
              )}
            </span>
            {message ? <AgentPerson author={message} testId="chats-post-person" /> : null}
            {isAgent ? (
              <span data-row-above="" className="inline-flex">
                <AgentBadge
                  testIdPrefix="chats-post"
                  author={message!}
                  presentation={message!.presentation}
                />
              </span>
            ) : null}
            {message?.authorKind === "link" ? (
              <LinkHolderMark testId="chats-post-link-holder" />
            ) : null}
            {message?.authorKind === "automation" ? (
              <span data-row-above="" className="inline-flex">
                <AutomationBadge
                  testIdPrefix="chats-post"
                  author={message}
                  viewerAuthorId={props.data.viewerAuthorId}
                  onOpenPath={props.onOpenPath}
                />
              </span>
            ) : null}
            {props.groupLabel ? (
              <span className="truncate text-[12px] tabular-nums text-subtle">
                {props.groupLabel}
              </span>
            ) : null}
            <time
              data-testid="chats-post-time"
              dateTime={time.iso}
              title={time.label}
              className="shrink-0 text-[12px] tabular-nums text-subtle"
            >
              {formatShortTime(createdAtMs)}
            </time>
          </span>
          {deleted ? (
            <DeletedMessageLine testId="chats-post-deleted" className="mt-0.5" />
          ) : (
            <>
              <span
                data-testid="chats-post-title"
                data-row-above=""
                className={`mt-0.5 line-clamp-3 whitespace-pre-wrap break-words text-ink ${
                  plain ? "text-[14px] leading-[21px]" : "text-[14px] font-semibold leading-5"
                }`}
              >
                <WorkLinkText text={heading} interactive testId="chats-post-title" />
              </span>
              {excerpt ? (
                <span
                  data-testid="chats-post-excerpt"
                  data-row-above=""
                  className="mt-px line-clamp-3 whitespace-pre-wrap break-words text-[13px] leading-5 text-muted"
                >
                  <WorkLinkText text={excerpt} interactive testId="chats-post-excerpt" />
                </span>
              ) : null}
              {props.poll ? (
                <div
                  data-testid="chats-post-poll"
                  data-row-above=""
                  className="mt-2 max-w-md"
                  onClick={(event) => event.stopPropagation()}
                >
                  {props.poll}
                </div>
              ) : null}
            </>
          )}
          {work || byEmoji.size > 0 || openDecision || commentCount > 0 ? (
            <div data-testid="chats-post-footer" className={FEED_META}>
              {work ? (
                <WorkStatus
                  testIdPrefix="chats-post"
                  work={work}
                  className="mt-0"
                  reportedBy={{
                    name: work.authorDisplayName,
                    owner: work.authorOwnerDisplayName,
                    atMs: work.reportedAtMs,
                  }}
                  // The row names the post's author. A report on a later
                  // message names its own.
                  showReporter={work.messageId !== message?.id}
                />
              ) : null}
              {[...byEmoji.entries()].map(([emoji, records]) => {
                const mine = records.some(
                  (r) => r.authorKind === "human" && r.authorId === props.data.viewerAuthorId,
                );
                return (
                  <FeedReactionPill
                    key={emoji}
                    testId="chats-post-reaction-pill"
                    emoji={emoji}
                    count={records.length}
                    mine={mine}
                    beat={landed.beat(emoji)}
                    onLanded={landed.done}
                    title={records.map((record) => chatAuthorLabel(record)).join(", ")}
                    disabled={readOnly}
                    onClick={() => {
                      if (!message) return;
                      onToggle({
                        messageId: message.id,
                        emoji,
                        nextState: mine ? "removed" : "added",
                      });
                    }}
                  />
                );
              })}
              {openDecision ? (
                <span
                  data-testid="chats-post-decision-open"
                  role="img"
                  aria-label="Unanswered"
                  title="Unanswered"
                  className="inline-flex text-muted"
                >
                  <CircleHelp size={13} strokeWidth={1.9} aria-hidden />
                </span>
              ) : null}
              {commentCount > 0 ? (
                <span
                  data-testid="chats-post-comment-count"
                  role="img"
                  aria-label={`${commentCount} ${commentCount === 1 ? "comment" : "comments"}`}
                  className="inline-flex items-center gap-1 tabular-nums"
                >
                  <MessageSquare size={13} strokeWidth={1.9} aria-hidden />
                  {commentCount}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        <UnreadPill count={props.thread.unreadCount} testId="chats-thread-unread" tone="quiet" />
      </div>
      {/* Add reaction, Comment, and Save as file, in that order, so Save as
          file stays the row's last stop before the next row. */}
      {message ? (
        <MessageReactions
          testIdPrefix="chats-post"
          actionTestId="chats-post-like"
          pickerOnly
          hoverToolbar
          toolbarClassName={FEED_TOOLBAR}
          toolbarActions={actions}
          messageId={message.id}
          records={reactions}
          controls={{ ...props.reactionControls, onToggle, readOnly }}
        />
      ) : (
        <RowToolbar className={FEED_TOOLBAR}>{actions}</RowToolbar>
      )}
    </div>
  );
}
