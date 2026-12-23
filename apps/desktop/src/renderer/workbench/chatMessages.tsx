import { chatWords } from "@dohc/interface-words/notices";
import { EMOJI_DATA } from "../editor/emojiData";
import { AgentBadge } from "./AgentBadge";
import { AutomationBadge } from "./AutomationBadge";
import { LegendList, type LegendListRef, type OnViewableItemsChanged } from "@legendapp/list/react";
import {
  formatChatDay,
  formatChatTime,
  formatClock,
  formatClockDigits,
  sameChatDay,
} from "../time";
import { AgentName, ChatAvatar, isAgentAuthor, LinkHolderMark } from "./ChatAvatar";
import { AgentColorAvatar, AgentColorName, AgentColorScope } from "./AgentColorPicker";
import { ComposerSendButton } from "./ComposerSendButton";
import { Ref } from "../ui/Ref";
import { WorkRef } from "./workReferences";
import { ChatMarkdown } from "./ChatMarkdown";
import { retainChatParser } from "./chatMarkdownWorker";
import { PendingState } from "../ui/PendingState";
import { isComposingKey, isSendKey } from "../ui/keys";
import { Ban, Search, SmilePlus, X } from "lucide-react";
import { EmptyState } from "../ui/controls";
import {
  memo,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { useToastsAbove } from "./toastClearance";
import type {
  ChatAttachmentRecord,
  ChatMessageRecord,
  ChatReactionRecord,
} from "../../ipc/bridgeContract";
import {
  chatMentions,
  scanChatLinks,
  type MentionCandidate,
} from "@dohc/workspace-contracts/chat-mentions";
import {
  continuesRun as conversationRun,
  type RunMessage,
} from "@dohc/workspace-contracts/conversation";
import { fileReferenceKey, resolveFileMentionNavigationTargets } from "./chatFileMentions";
import { showMessage } from "./chatsOnScreen";
import {
  isPersonalAgentId,
  personalAgentName,
  personalAgentsVersion,
  personalRosterHolds,
  subscribeChosenColors,
} from "./chosenColors";

// Shared Chats rendering: a Room and a file's comments render authors and
// composers through these same pieces so they can never drift. Test ids are
// prefixed per surface because both can be on screen at once.

// Names are stored verbatim for both human and agent authors. A personal
// agent's name is the one your account's roster holds now, so a rename shows
// on its earlier messages too.
export function chatAuthorLabel(
  author: Pick<ChatMessageRecord, "authorKind" | "authorDisplayName"> &
    Partial<
      Pick<
        ChatMessageRecord,
        "authorAgentId" | "presentation" | "authorOwnerDisplayName" | "linkAgent"
      >
    >,
): string {
  const agentId = author.presentation?.agentId ?? author.authorAgentId;
  if (author.authorKind === "agent" && agentId !== undefined && isPersonalAgentId(agentId)) {
    return personalAgentName(agentId) ?? author.authorDisplayName;
  }
  // "Agent" is dohc's word for an agent that gave no name. Another person's
  // such agent goes by whose it is.
  if (
    author.authorKind === "agent" &&
    author.authorDisplayName === "Agent" &&
    author.authorOwnerDisplayName &&
    author.presentation?.self === false &&
    author.linkAgent !== true
  ) {
    return `${author.authorOwnerDisplayName}'s agent`;
  }
  return author.authorDisplayName;
}

// A personal agent can take any name, even its person's or someone else's, so
// its post names whose agent it is beside that name, as a member's browser
// does. The relay writes the person's name onto the post. Your own roster's
// agent is "Your agent", as the browser says to its own person.
export function AgentPerson(props: {
  author: Pick<ChatMessageRecord, "authorKind"> &
    Partial<Pick<ChatMessageRecord, "authorAgentId" | "presentation" | "authorOwnerDisplayName">>;
  testId: string;
}) {
  const { author } = props;
  usePersonalAgentNames();
  const agentId = author.presentation?.agentId ?? author.authorAgentId;
  if (
    author.authorKind !== "agent" ||
    agentId === undefined ||
    !isPersonalAgentId(agentId) ||
    !author.authorOwnerDisplayName
  )
    return null;
  return (
    <span data-testid={props.testId} className="min-w-0 truncate text-[12px] text-muted">
      {personalRosterHolds(agentId) === true
        ? "Your agent"
        : `${author.authorOwnerDisplayName}'s agent`}
    </span>
  );
}

// Renders again when a personal agent's name or color changes. Returns a
// number that changes with them, for a callback's dependencies.
export function usePersonalAgentNames(): number {
  return useSyncExternalStore(subscribeChosenColors, personalAgentsVersion);
}

export function hasChatLinks(body: string): boolean {
  const { files, works } = scanChatLinks(body);
  return files.length > 0 || works.length > 0;
}

export function MentionText(props: {
  body: string;
  candidates: readonly MentionCandidate[];
  attachments?: readonly ChatAttachmentRecord[];
  testId?: string;
  onOpenPath?: (path: string, headingAnchor?: string) => void;
}) {
  const { files: fileTokens, works } = scanChatLinks(props.body);
  const fileTargets = resolveFileMentionNavigationTargets(fileTokens, props.attachments ?? []);
  const mentions = chatMentions(props.body, props.candidates, fileTokens);
  const content: ReactNode[] = [];
  let cursor = 0;
  let mentionIndex = 0;
  let fileIndex = 0;
  let workIndex = 0;
  while (
    mentionIndex < mentions.length ||
    fileIndex < fileTokens.length ||
    workIndex < works.length
  ) {
    const mention = mentions[mentionIndex];
    const fileToken = fileTokens[fileIndex];
    const work = works[workIndex];
    if (
      work &&
      (!mention || work.start < mention.start) &&
      (!fileToken || work.start < fileToken.start)
    ) {
      if (work.start > cursor) content.push(props.body.slice(cursor, work.start));
      content.push(
        <WorkRef
          key={`work:${work.start}`}
          reference={work.reference}
          interactive={props.onOpenPath !== undefined}
          testId={props.testId}
        />,
      );
      cursor = work.end;
      workIndex += 1;
      continue;
    }
    if (fileToken && (!mention || fileToken.start < mention.start)) {
      if (fileToken.start > cursor) content.push(props.body.slice(cursor, fileToken.start));
      const navigationTarget = fileTargets.get(fileReferenceKey(fileToken)) ?? fileToken;
      const onOpenPath = props.onOpenPath;
      content.push(
        <Ref
          key={`file:${fileToken.start}`}
          path={fileToken.path}
          heading={fileToken.headingAnchor}
          testId={props.testId ? `${props.testId}-file-mention` : undefined}
          onOpen={
            onOpenPath
              ? () => onOpenPath(navigationTarget.path, navigationTarget.headingAnchor)
              : undefined
          }
        />,
      );
      cursor = fileToken.end;
      fileIndex += 1;
      continue;
    }
    if (!mention) break;
    if (mention.start > cursor) content.push(props.body.slice(cursor, mention.start));
    content.push(
      <span
        key={`mention:${mention.start}`}
        data-testid={props.testId ? `${props.testId}-mention` : undefined}
        data-mention-kind={mention.candidate.kind}
        className="rounded bg-accent/15 px-1 font-medium text-accent"
      >
        {props.body.slice(mention.start, mention.end)}
      </span>,
    );
    cursor = mention.end;
    mentionIndex += 1;
  }
  if (cursor < props.body.length) content.push(props.body.slice(cursor));
  return <>{content}</>;
}

// Common reactions lead the searchable Unicode catalog.
const DEFAULT_REACTION_EMOJIS = ["👍", "❤️", "🎉", "🙌", "😄", "👀", "✅", "🚀"] as const;
const QUICK_REACTION_EMOJIS = ["👍", "🙌"] as const;
// What a message the relay deleted shows under its author and time. Its
// replies stay; its reactions, attachments and actions do not.
export function DeletedMessageLine(props: { testId: string; className?: string }) {
  return (
    <p
      data-testid={props.testId}
      className={`m-0 flex items-center gap-1.5 text-[13px] leading-[22px] text-muted ${props.className ?? ""}`}
    >
      <Ban size={13} aria-hidden className="shrink-0 text-subtle" />
      {chatWords.messageDeleted}
    </p>
  );
}

export const TOOLBAR_BUTTON =
  "grid size-7 place-items-center rounded-md transition-colors duration-75 hover:bg-hover hover:text-ink disabled:opacity-50 disabled:cursor-default";

// A row's actions, floating over its top-right corner while the row is
// hovered or holds focus. Only opacity changes, so the row never moves, and
// the buttons stay in the Tab order. An open picker inside keeps it shown.
// Hidden, it takes no pointer, so a click there reaches the row beneath.
const ROW_TOOLBAR =
  "dohc-popover absolute z-10 flex items-center gap-0.5 rounded-md border border-line bg-panel p-0.5 text-muted pointer-events-none opacity-0 transition-opacity duration-75 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 has-[[popover]]:pointer-events-auto has-[[popover]]:opacity-100 [&>button]:size-7 [&>span>button]:size-7";

export function RowToolbar(props: { testId?: string; className?: string; children: ReactNode }) {
  return (
    <div
      data-testid={props.testId}
      className={`${ROW_TOOLBAR} ${props.className ?? "-top-1 right-0"}`}
    >
      {props.children}
    </div>
  );
}

const SINGLE_EMOJI = new RegExp("^(?:\\p{RGI_Emoji}|\\p{Extended_Pictographic})$", "v");

export interface ChatReactionControls {
  // Every active reaction in the open thread (all messages).
  reactions: ChatReactionRecord[];
  // The viewer's own reactor id, so pills can highlight "yours" and toggle.
  viewerAuthorId: string;
  onToggle: (input: { messageId: string; emoji: string; nextState: "added" | "removed" }) => void;
  emojiChoices?: readonly string[];
  readOnly?: boolean;
}

export function useLandedReaction() {
  const [landed, setLanded] = useState({ key: "", beat: 0 });
  const mark = useCallback(
    (key: string, nextState: "added" | "removed") =>
      setLanded((current) =>
        nextState === "added"
          ? { key, beat: current.beat + 1 }
          : current.key === key
            ? { key: "", beat: 0 }
            : current,
      ),
    [],
  );
  const done = useCallback(() => setLanded({ key: "", beat: 0 }), []);
  return { mark, done, beat: (key: string) => (landed.key === key ? landed.beat : 0) };
}

function reactionerNames(records: readonly ChatReactionRecord[]): string {
  return records.map((record) => chatAuthorLabel(record)).join(", ");
}

// One message's reaction row: existing pills (grouped by emoji) plus an
// add-reaction affordance. Kept obvious — pills show emoji + count, yours are
// highlighted, and the picker searches the Unicode emoji catalog.
export function MessageReactions(props: {
  testIdPrefix: string;
  messageId: string;
  records: readonly ChatReactionRecord[];
  controls: ChatReactionControls;
  flush?: boolean;
  // In a message list the add trigger sits with two quick reactions in a
  // toolbar over the row's top-right corner, shown on hover or focus, so a
  // run of short lines keeps its rhythm. Pills still flow under the body.
  hoverToolbar?: boolean;
  toolbarActions?: ReactNode;
  toolbarClassName?: string;
  actionTestId?: string;
  // Only the add trigger: the host draws its own pills, and its toolbar has
  // no quick reactions.
  pickerOnly?: boolean;
  // The add trigger's element, for a parent whose own pill is about to
  // unmount and needs somewhere in the same message to put focus.
  triggerRef?: (node: HTMLButtonElement | null) => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const emojiGridRef = useRef<HTMLDivElement | null>(null);
  const [pickerPosition, setPickerPosition] = useState({ left: 0, top: 0 });
  const pickerId = useId();
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(96);
  const [catalog, setCatalog] = useState<readonly { emoji: string; name: string }[]>([]);
  const emojiNames = useMemo(
    () =>
      new Map([
        ...catalog.map(({ emoji, name }) => [emoji, name] as const),
        ...EMOJI_DATA.map(({ emoji, shortcode }) => [emoji, shortcode] as const),
      ]),
    [catalog],
  );
  useEffect(() => {
    if (!props.controls.readOnly) return;
    if (pickerRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
    setPickerOpen(false);
  }, [props.controls.readOnly]);
  useEffect(() => {
    if (!pickerOpen) return;
    let current = true;
    // Unicode Emoji 16.0, fully-qualified sequences from unicode.org's emoji-test.txt.
    void import("./reactionEmojiData.json").then((data) => {
      if (current) setCatalog(data.default);
    });
    return () => {
      current = false;
    };
  }, [pickerOpen]);
  const searched = query.trim().toLowerCase().replaceAll(":", "");
  const customEmoji = query.trim();
  const isEmoji = SINGLE_EMOJI.test(customEmoji);
  const choices = pickerOpen
    ? [
        ...new Set([
          ...(isEmoji ? [customEmoji] : []),
          ...(!searched ? (props.controls.emojiChoices ?? DEFAULT_REACTION_EMOJIS) : []),
          ...EMOJI_DATA.filter(
            (entry) =>
              !searched ||
              entry.shortcode.includes(searched) ||
              entry.keywords.some((word) => word.includes(searched)) ||
              entry.emoji === customEmoji,
          ).map((entry) => entry.emoji),
          ...catalog
            .filter(
              (entry) =>
                !searched ||
                entry.name.toLowerCase().includes(searched) ||
                entry.emoji === customEmoji,
            )
            .map((entry) => entry.emoji),
        ]),
      ]
    : [];

  useEffect(() => {
    if (!pickerOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (
        !containerRef.current?.contains(event.target as Node) &&
        !pickerRef.current?.contains(event.target as Node)
      )
        setPickerOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [pickerOpen]);

  // Dismiss on Escape at the DOCUMENT level (not just on the popup): a keyboard
  // user can return to the trigger while the popup is open. Return focus to the trigger on close
  // so the tab order is preserved. Mirrors the outside-pointerdown dismissal.
  useEffect(() => {
    if (!pickerOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setPickerOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [pickerOpen]);

  useLayoutEffect(() => {
    if (!pickerOpen) return;
    let scrollViewport = triggerRef.current?.parentElement ?? null;
    while (scrollViewport && !/^(auto|scroll)$/.test(getComputedStyle(scrollViewport).overflowY)) {
      scrollViewport = scrollViewport.parentElement;
    }
    const position = () => {
      const trigger = triggerRef.current?.getBoundingClientRect();
      const picker = pickerRef.current?.getBoundingClientRect();
      if (!trigger || !picker) return false;
      const viewport = scrollViewport?.getBoundingClientRect();
      const top = Math.max(0, viewport?.top ?? 0);
      const bottom = Math.min(window.innerHeight, viewport?.bottom ?? window.innerHeight);
      if (trigger.bottom <= top || trigger.top >= bottom) {
        if (pickerRef.current?.contains(document.activeElement)) {
          triggerRef.current?.focus({ preventScroll: true });
        }
        setPickerOpen(false);
        return false;
      }
      setPickerPosition({
        left: Math.max(4, Math.min(trigger.left, window.innerWidth - picker.width - 4)),
        top: Math.max(
          4,
          Math.min(
            trigger.top >= picker.height + 4 ? trigger.top - picker.height - 4 : trigger.bottom + 4,
            window.innerHeight - picker.height - 4,
          ),
        ),
      });
      return true;
    };
    pickerRef.current?.showPopover?.();
    if (!position()) return;
    pickerRef.current?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
    };
  }, [pickerOpen]);

  const byEmoji: Array<{ emoji: string; records: ChatReactionRecord[]; mine: boolean }> = [];
  const index = new Map<string, number>();
  for (const record of props.records) {
    let at = index.get(record.emoji);
    if (at === undefined) {
      at = byEmoji.length;
      index.set(record.emoji, at);
      byEmoji.push({ emoji: record.emoji, records: [], mine: false });
    }
    const group = byEmoji[at];
    if (!group) continue;
    group.records.push(record);
    if (record.authorKind === "human" && record.authorId === props.controls.viewerAuthorId)
      group.mine = true;
  }

  const landed = useLandedReaction();
  const toggle = (emoji: string, mine: boolean) => {
    const nextState = mine ? "removed" : "added";
    landed.mark(emoji, nextState);
    props.controls.onToggle({ messageId: props.messageId, emoji, nextState });
  };

  const trigger = (
    <button
      ref={(node) => {
        triggerRef.current = node;
        props.triggerRef?.(node);
      }}
      type="button"
      data-testid={props.actionTestId ?? `${props.testIdPrefix}-add-reaction`}
      aria-label="Add reaction"
      disabled={props.controls.readOnly}
      aria-haspopup="true"
      aria-expanded={pickerOpen}
      aria-controls={pickerOpen ? pickerId : undefined}
      title="Add reaction"
      onClick={() => {
        setQuery("");
        setVisibleCount(96);
        setPickerOpen((open) => !open);
      }}
      className={`${
        props.hoverToolbar
          ? `${TOOLBAR_BUTTON} text-muted`
          : "grid size-8 place-items-center rounded-md border border-transparent text-muted hover:border-line hover:bg-hover hover:text-ink disabled:opacity-50 disabled:cursor-default"
      }`}
    >
      <SmilePlus size={16} aria-hidden />
    </button>
  );
  const picker =
    pickerOpen && !props.controls.readOnly ? (
      // A lightweight quick-pick, not an APG menu: role="group" with plain
      // toggle <button>s (each Tab-stoppable, aria-pressed reflecting the
      // viewer's state). We deliberately don't claim role="menu"/menuitem*,
      // which would promise arrow-key roving semantics we don't implement.
      // Escape (document-level) closes and returns focus to the trigger.
      <div
        ref={pickerRef}
        id={pickerId}
        popover="manual"
        data-chat-escape-local="true"
        style={{ margin: 0, inset: "auto", ...pickerPosition }}
        role="group"
        data-testid={`${props.testIdPrefix}-reaction-picker`}
        aria-label="Choose a reaction"
        className="dohc-popover dohc-pop-in fixed z-50 max-h-[calc(100vh-16px)] w-72 max-w-[calc(100vw-8px)] overflow-y-auto rounded-lg border border-line bg-panel p-2"
      >
        <div className="relative mb-2 flex items-center">
          <Search
            size={13}
            aria-hidden
            className="pointer-events-none absolute left-2.5 text-subtle"
          />
          <input
            ref={searchInputRef}
            aria-label="Search emoji or paste any emoji"
            placeholder="Search or paste an emoji"
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              setVisibleCount(96);
            }}
            className="w-full rounded-md border border-line bg-bg py-1.5 pl-7 pr-7 text-[13px] text-ink placeholder:text-subtle"
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" && !isComposingKey(event)) {
                const firstChoice = emojiGridRef.current?.querySelector<HTMLButtonElement>(
                  `[data-testid="${props.testIdPrefix}-reaction-choice"]`,
                );
                if (firstChoice) {
                  event.preventDefault();
                  firstChoice.focus();
                }
                return;
              }
              if (event.key === "Enter" && !isComposingKey(event)) {
                event.preventDefault();
                if (choices[0]) {
                  toggle(
                    choices[0],
                    byEmoji.some((group) => group.emoji === choices[0] && group.mine),
                  );
                  setPickerOpen(false);
                  triggerRef.current?.focus();
                }
              }
            }}
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              title="Clear search"
              onClick={() => {
                setQuery("");
                setVisibleCount(96);
                searchInputRef.current?.focus();
              }}
              className="absolute right-1.5 grid size-5 place-items-center rounded text-subtle hover:bg-hover hover:text-ink"
            >
              <X size={12} aria-hidden />
            </button>
          ) : null}
        </div>
        <div
          ref={emojiGridRef}
          className="grid h-56 content-start grid-cols-8 gap-0.5 overflow-y-auto"
          onKeyDown={(event) => {
            const buttons = [
              ...(emojiGridRef.current?.querySelectorAll<HTMLButtonElement>(
                `[data-testid="${props.testIdPrefix}-reaction-choice"]`,
              ) ?? []),
            ];
            if (buttons.length === 0) return;
            const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
            if (current < 0) return;
            const columns = 8;
            let next: number | null = null;
            if (event.key === "ArrowRight") next = Math.min(buttons.length - 1, current + 1);
            else if (event.key === "ArrowLeft") next = Math.max(0, current - 1);
            else if (event.key === "ArrowDown")
              next = Math.min(buttons.length - 1, current + columns);
            else if (event.key === "ArrowUp") {
              if (current < columns) {
                event.preventDefault();
                searchInputRef.current?.focus();
                return;
              }
              next = current - columns;
            } else if (event.key === "Home") next = 0;
            else if (event.key === "End") next = buttons.length - 1;
            if (next !== null) {
              event.preventDefault();
              buttons[next]?.focus();
            }
          }}
        >
          {choices.slice(0, visibleCount).map((emoji) => {
            const mine = index.has(emoji)
              ? (byEmoji[index.get(emoji) as number]?.mine ?? false)
              : false;
            return (
              <button
                key={emoji}
                type="button"
                aria-pressed={mine}
                data-testid={`${props.testIdPrefix}-reaction-choice`}
                data-emoji={emoji}
                aria-label={emoji}
                title={(emojiNames.get(emoji) ?? emoji)
                  .replaceAll("\u2019", "'")
                  .replaceAll("\u2018", "'")}
                onClick={() => {
                  toggle(emoji, mine);
                  setPickerOpen(false);
                  triggerRef.current?.focus();
                }}
                className={`grid size-7 place-items-center rounded text-[15px] hover:bg-accent/15 ${
                  mine ? "bg-accent/15" : ""
                }`}
              >
                <span aria-hidden>{emoji}</span>
              </button>
            );
          })}
          {choices.length > visibleCount ? (
            <button
              type="button"
              className="col-span-8 rounded-md p-2 text-[12px] text-muted hover:bg-hover"
              onClick={() => setVisibleCount((count) => count + 96)}
            >
              More emoji
            </button>
          ) : null}
        </div>
        {choices.length === 0 ? (
          <p className="m-0 p-2 text-[12px] text-muted">
            No matching emoji. Paste an emoji to use it.
          </p>
        ) : null}
      </div>
    ) : null;

  return (
    <div
      ref={containerRef}
      data-testid={`${props.testIdPrefix}-message-reactions`}
      data-chat-escape-local="true"
      // Channel feed cards are themselves clickable. Keep reaction gestures
      // local so a pill or quick-pick never also opens the post underneath it.
      onClick={(event) => event.stopPropagation()}
      className={
        props.hoverToolbar
          ? props.pickerOnly || byEmoji.length === 0
            ? "contents"
            : "mt-1 flex flex-wrap items-center gap-1"
          : `relative flex flex-wrap items-center gap-1 ${props.flush ? "" : "mt-1"}`
      }
    >
      {!props.pickerOnly &&
        byEmoji.map((group) => (
          <button
            key={group.emoji}
            type="button"
            data-testid={`${props.testIdPrefix}-reaction-pill`}
            data-emoji={group.emoji}
            data-mine={group.mine ? "true" : "false"}
            aria-pressed={group.mine}
            disabled={props.controls.readOnly}
            // The emoji glyph is aria-hidden, so without this the button announces
            // as just its count. Expose emoji + count + reactor names, e.g.
            // "👍 3 — Sam, Nova".
            aria-label={`${group.emoji} ${group.records.length}, ${reactionerNames(group.records)}`}
            title={`${reactionerNames(group.records)} reacted with ${group.emoji}`}
            onClick={() => toggle(group.emoji, group.mine)}
            className={`inline-flex h-6 items-center gap-1 rounded-full border px-1.5 text-[11px] leading-none transition-colors disabled:cursor-default ${
              group.mine
                ? "border-accent/60 bg-accent/15 text-ink"
                : "border-line bg-bg text-muted hover:border-ink/40 hover:text-ink"
            }`}
          >
            <span
              key={landed.beat(group.emoji)}
              onAnimationEnd={landed.done}
              className={`inline-flex items-center gap-1 ${group.mine && landed.beat(group.emoji) > 0 ? "dohc-landed" : ""}`}
            >
              <span aria-hidden>{group.emoji}</span>
              <span className="tabular-nums">{group.records.length}</span>
            </span>
          </button>
        ))}
      {props.hoverToolbar ? (
        <RowToolbar
          testId={`${props.testIdPrefix}-message-toolbar`}
          className={props.toolbarClassName}
        >
          {(props.pickerOnly ? [] : QUICK_REACTION_EMOJIS).map((emoji) => {
            const mine = byEmoji[index.get(emoji) ?? -1]?.mine ?? false;
            return (
              <button
                key={emoji}
                type="button"
                data-testid={`${props.testIdPrefix}-quick-reaction`}
                data-emoji={emoji}
                aria-pressed={mine}
                aria-label={`React with ${emoji}`}
                title={`React with ${emoji}`}
                disabled={props.controls.readOnly}
                onClick={() => toggle(emoji, mine)}
                className={`${TOOLBAR_BUTTON} text-[13px] leading-none ${mine ? "bg-accent/15" : ""}`}
              >
                <span aria-hidden>{emoji}</span>
              </button>
            );
          })}
          {trigger}
          {picker}
          {props.toolbarActions ? (
            <>
              <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-line" />
              {props.toolbarActions}
            </>
          ) : null}
        </RowToolbar>
      ) : (
        <>
          {trigger}
          {picker}
        </>
      )}
    </div>
  );
}

export type ChatDensity = "stream" | "thread" | "narrow";

// A day's line across the pane, with the day's name in the middle. The pinned
// copy at the top of a scrolled list uses the same classes, so the two match.
const DAY_DIVIDER =
  "mb-1.5 mt-2.5 flex items-center gap-3 text-[12px] font-medium text-subtle before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line";
// The divider's top margin. A divider becomes the pinned copy once it rises
// past this line, where the copy sits, so the swap moves nothing.
const DAY_DIVIDER_TOP = 10;
// A mark above each divider by the divider's height and bottom margin. It
// rises past the pinned copy's line as the divider reaches the copy's bottom
// edge, so the copy steps aside while the next day's divider passes under it.
const DAY_DIVIDER_MARK = "pointer-events-none absolute inset-x-0 top-[calc(-100%_-_6px)] h-0";

// A conversation keeps one column in the middle of a wide pane: the text's
// 720px, its face and the insets. Rows, day lines, the working row and the
// composer share it, so a row's actions and the composer stay beside the words.
export const STREAM_COLUMN = "mx-auto w-full max-w-[808px]";

// A row is a face column and the text, at the spacing each place gives it.
// The stream stops text at 720px; a thread's panel is narrower than that.
// A narrow row has no room beside its name, so its hover bar rises above it.
// A row's fill hangs outside its text: the margin and padding add up to the
// divider's inset, so faces and day lines keep one left edge.
export const DENSITY = {
  stream: {
    row: "grid-cols-[36px_minmax(0,1fr)] gap-x-3 mx-2 px-3",
    divider: "mx-5",
    avatar: "post",
    name: "text-[14px]",
    text: "max-w-[720px]",
    toolbar: "-top-3.5 right-3",
  },
  thread: {
    row: "grid-cols-[36px_minmax(0,1fr)] gap-x-3 mx-1 px-3",
    divider: "mx-4",
    avatar: "post",
    name: "text-[14px]",
    text: "",
    toolbar: "-top-3.5 right-3",
  },
  narrow: {
    row: "grid-cols-[28px_minmax(0,1fr)] gap-x-2.5 mx-1 px-2",
    divider: "mx-3",
    avatar: "comment",
    name: "text-[13px]",
    text: "",
    toolbar: "-top-[30px] right-2",
  },
} as const;

// Whether a message continues the run before it, by the rule every client
// draws runs by. A person's group is their presentation group.
export function continuesRun(
  previous: ChatMessageRecord | undefined,
  message: ChatMessageRecord,
): boolean {
  return previous !== undefined && conversationRun(runOf(previous), runOf(message));
}

const runOf = (message: ChatMessageRecord): RunMessage => ({
  createdAtMs: message.createdAtMs,
  authorKind: message.authorKind,
  authorDisplayName: message.authorDisplayName,
  authorGroup: message.presentation.group,
  authorUserId: message.authorUserId,
});

// The day pinned at the top of the list for its topmost visible row, or null.
// A row that starts its day carries that day's divider; any other row's
// divider is further up, out of view. The day is pinned only once its divider
// has risen to the pinned copy's place, so the two never show at once. While
// another day's divider is passing under the copy's place, nothing is pinned,
// so the copy never hides that day.
export function pinnedChatDay(
  topRow: { day: string; startsDay: boolean; dividerFullyVisible: boolean } | null,
  dividerUnderPin = false,
): string | null {
  if (!topRow || dividerUnderPin || (topRow.startsDay && topRow.dividerFullyVisible)) return null;
  return topRow.day;
}

const EMPTY_MENTION_CANDIDATES: readonly MentionCandidate[] = [];
const messageKeyExtractor = (message: ChatMessageRecord) => message.id;

// The chat lane. Messages from one author within five minutes read as one
// run: the avatar and name once, then bare lines. A divider names each day.
// The time sits in the gutter and shows on hover. Memoized because each body
// re-runs the file-token and mention scans on every render: the hosts keep
// composer drafts in the same component that renders this list, so without
// the boundary every keystroke re-scanned the whole conversation. Callers
// keep every prop referentially stable across unrelated renders (drafts,
// typing indicators) for the memo to hold.
export interface ChatMessageListHandle {
  scrollToEnd: () => void;
  scrollToMessage: (messageId: string) => boolean;
  // The scrolling element while the list is mounted, for hosts that follow
  // the reader's position.
  getScrollableNode: () => HTMLElement | null;
}

export function MessageGoneLine(props: { testId: string; className?: string }) {
  return (
    <p
      role="status"
      data-testid={props.testId}
      className={`m-0 text-[12px] text-muted ${props.className ?? ""}`}
    >
      That message is no longer in this chat.
    </p>
  );
}

export const ChatMessageList = memo(function ChatMessageList(props: {
  testIdPrefix: string;
  messages: readonly ChatMessageRecord[];
  loading: boolean;
  emptyLabel: string | undefined;
  // A chat that fills its own panel shows this picture over the label; without
  // it the label is one muted line, for a chat inside a surface with more in it.
  emptyPicture?: ReactNode;
  emptyAction?: ReactNode;
  failed?: ReactNode;
  listRef?: RefObject<ChatMessageListHandle | null>;
  // When provided, message bodies render @-mention chips for these handles.
  mentionCandidates?: readonly MentionCandidate[];
  // File-reference tokens become navigation buttons when the host can open
  // workspace paths; embedded/read-only hosts keep the same non-interactive chip.
  onOpenPath?: (path: string, headingAnchor?: string) => void;
  // When provided, each message gets a reaction row (pills + quick-pick).
  reactionControls?: ChatReactionControls;
  renderMessageFooter?: (message: ChatMessageRecord) => ReactNode;
  flashMessageId?: string | null;
  settledMessageId?: string | null;
  // A "New" hairline sits before this message, the first the reader has not seen.
  firstUnreadMessageId?: string | null;
  // More buttons on a row's hover bar, after the reactions.
  rowActions?: (message: ChatMessageRecord) => ReactNode;
  // The message whose thread is open beside the list.
  openMessageId?: string | null;
  // A thread's parent comes first; this line divides it from the replies.
  dividerAfterFirst?: string;
  // A row before the first message, such as Show earlier messages. It scrolls with the messages.
  header?: ReactElement | null;
  // A row after the last message, such as an agent at work.
  footer?: ReactElement | null;
  // A stream sits at the bottom, above its composer, with a line for each day.
  // A thread reads from the top, without day lines.
  anchor?: "end" | "start";
  // A stream at full width, a thread in its side panel, or a narrow pane.
  density?: ChatDensity;
  // The pane's background, which the pinned day covers messages with.
  surface?: "bg" | "panel";
  // Keeps the rows in the middle column of a wide pane. The host puts its
  // composer in the same column.
  column?: boolean;
}) {
  const density = props.density ?? "stream";
  const anchor = props.anchor ?? "end";
  const candidates = props.mentionCandidates ?? EMPTY_MENTION_CANDIDATES;
  const personalNames = usePersonalAgentNames();
  // Long messages parse in the chat's worker; start it before they need it.
  useEffect(retainChatParser, []);
  const reactionsByMessage = useMemo(() => {
    const grouped = new Map<string, ChatReactionRecord[]>();
    for (const reaction of props.reactionControls?.reactions ?? []) {
      const records = grouped.get(reaction.messageId);
      if (records) records.push(reaction);
      else grouped.set(reaction.messageId, [reaction]);
    }
    return grouped;
  }, [props.reactionControls?.reactions]);
  const list = useRef<LegendListRef | null>(null);
  const [viewportHeight, setViewportHeight] = useState(700);
  const [focusedMessage, setFocusedMessage] = useState<string | null>(null);
  const [selectedMessages, setSelectedMessages] = useState<string[]>([]);
  const indexes = useMemo(
    () => new Map(props.messages.map((message, index) => [message.id, index])),
    [props.messages],
  );
  useImperativeHandle(
    props.listRef,
    () => ({
      scrollToEnd: () => {
        void list.current?.scrollToEnd({ animated: false });
      },
      scrollToMessage(messageId) {
        const index = indexes.get(messageId);
        if (index === undefined) return false;
        void list.current?.scrollToIndex({ index, animated: false, viewPosition: 0.5 });
        return true;
      },
      getScrollableNode: () => list.current?.getScrollableNode() ?? null,
    }),
    [indexes],
  );
  // The day of the topmost visible message, pinned at the top of the list
  // once its day's divider has risen there. Legend reports the visible set,
  // and an IntersectionObserver on the mounted day dividers reports each
  // divider that crosses the pinned copy's line. Nothing reads layout while
  // scrolling, and state changes only with the day.
  const [topDay, setTopDay] = useState<string | null>(null);
  const messagesRef = useRef(props.messages);
  messagesRef.current = props.messages;
  const indexesRef = useRef(indexes);
  indexesRef.current = indexes;
  const topMessageId = useRef<string | null>(null);
  const clippedDividers = useRef(new Set<string>());
  // Dividers whose mark has risen past the line: under the pinned copy or above.
  const risenMarks = useRef(new Set<string>());
  const dividers = useRef(new Map<string, HTMLElement>());
  const marks = useRef(new Map<string, HTMLElement>());
  const dividerObserver = useRef<IntersectionObserver | null>(null);
  const updateTopDay = useCallback(() => {
    const messages = messagesRef.current;
    const at =
      topMessageId.current === null ? undefined : indexesRef.current.get(topMessageId.current);
    const message = at === undefined ? undefined : messages[at];
    const underPin = [...risenMarks.current].some((id) => !clippedDividers.current.has(id));
    const label =
      at === undefined || !message
        ? null
        : pinnedChatDay(
            {
              day: formatChatDay(message.createdAtMs),
              startsDay:
                at === 0 || !sameChatDay(messages[at - 1]!.createdAtMs, message.createdAtMs),
              dividerFullyVisible: !clippedDividers.current.has(message.id),
            },
            underPin,
          );
    setTopDay((current) => (current === label ? current : label));
  }, []);
  const onViewableItemsChanged = useCallback<
    NonNullable<OnViewableItemsChanged<ChatMessageRecord>>
  >(
    (info) => {
      const id = info.viewableItems[0]?.item.id ?? null;
      if (id === topMessageId.current) return;
      topMessageId.current = id;
      // A jump can carry a divider or its mark past the line with no threshold
      // crossed, so the visible rows' dividers and marks are observed afresh, and
      // so is every risen mark, wherever its row now is. Each first entry says
      // which side of the line it is on.
      const observer = dividerObserver.current;
      if (observer) {
        for (const viewable of info.viewableItems) {
          for (const edge of [
            dividers.current.get(viewable.item.id),
            marks.current.get(viewable.item.id),
          ]) {
            if (!edge) continue;
            observer.unobserve(edge);
            observer.observe(edge);
          }
        }
        for (const risen of risenMarks.current) {
          const mark = marks.current.get(risen);
          if (!mark) continue;
          observer.unobserve(mark);
          observer.observe(mark);
        }
      }
      updateTopDay();
    },
    [updateTopDay],
  );
  // Rows mount and unmount as Legend virtualizes, so each divider and its
  // mark join and leave the observer through their refs.
  const observeDayEdge = useCallback((edge: HTMLElement | null) => {
    if (!edge) return;
    const mark = edge.dataset.dayMark;
    const id = mark ?? edge.dataset.dayDivider!;
    const edges = mark === undefined ? dividers.current : marks.current;
    edges.set(id, edge);
    dividerObserver.current?.observe(edge);
    return () => {
      if (edges.get(id) === edge) edges.delete(id);
      dividerObserver.current?.unobserve(edge);
      (mark === undefined ? clippedDividers : risenMarks).current.delete(id);
    };
  }, []);
  const listShown = !props.loading && props.messages.length > 0;
  useEffect(() => {
    const scroller = listShown ? list.current?.getScrollableNode() : null;
    if (!scroller || typeof IntersectionObserver === "undefined") return;
    // Thresholds 0 and 1 report a divider leaving full view or leaving the pane.
    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const mark = target.dataset.dayMark;
          const id = mark ?? target.dataset.dayDivider!;
          // An entry queued before its row unmounted describes a detached edge.
          if ((mark === undefined ? dividers : marks).current.get(id) !== target) continue;
          const above = (mark === undefined ? clippedDividers : risenMarks).current;
          // Crossing or above the pinned copy's line.
          const risen =
            entry.rootBounds !== null && entry.boundingClientRect.top < entry.rootBounds.top;
          if (risen === above.has(id)) continue;
          changed = true;
          if (risen) above.add(id);
          else above.delete(id);
        }
        if (changed) updateTopDay();
      },
      { root: scroller, rootMargin: `-${DAY_DIVIDER_TOP}px 0px 0px 0px`, threshold: [0, 1] },
    );
    dividerObserver.current = observer;
    for (const edge of [...dividers.current.values(), ...marks.current.values()])
      observer.observe(edge);
    return () => {
      observer.disconnect();
      dividerObserver.current = null;
      clippedDividers.current.clear();
      risenMarks.current.clear();
      // A list shown again reports its top row afresh.
      topMessageId.current = null;
      setTopDay(null);
    };
  }, [listShown, updateTopDay]);
  useEffect(updateTopDay, [props.messages, updateTopDay]);
  const [scrollbarWidth, setScrollbarWidth] = useState(0);
  useLayoutEffect(() => {
    const scroller = topDay ? list.current?.getScrollableNode() : null;
    if (scroller) setScrollbarWidth(scroller.offsetWidth - scroller.clientWidth);
  }, [topDay]);

  const messageKey = useCallback(
    (node: Node | null) => {
      const element = node instanceof Element ? node : node?.parentElement;
      const id = element?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
      return id && indexes.has(id) ? id : null;
    },
    [indexes],
  );
  useEffect(() => {
    const selectionChanged = () => {
      const selection = document.getSelection();
      const start = messageKey(selection?.anchorNode ?? null);
      const end = messageKey(selection?.focusNode ?? null);
      if (selection?.isCollapsed || !start || !end) {
        setSelectedMessages((current) => (current.length ? [] : current));
        return;
      }
      const first = indexes.get(start)!;
      const last = indexes.get(end)!;
      const keys = props.messages
        .slice(Math.min(first, last), Math.max(first, last) + 1)
        .map((message) => message.id);
      setSelectedMessages((current) =>
        current.length === keys.length && current.every((key, i) => key === keys[i])
          ? current
          : keys,
      );
    };
    document.addEventListener("selectionchange", selectionChanged);
    return () => document.removeEventListener("selectionchange", selectionChanged);
  }, [indexes, props.messages, messageKey]);
  const hasReactionButtons = Boolean(props.reactionControls && !props.reactionControls.readOnly);
  const canOpenPath = props.onOpenPath !== undefined;
  // A work link opens without a file opener, so its row is actionable either way.
  const actionableIndexes = useMemo(() => {
    if (hasReactionButtons) return [];
    return props.messages.flatMap((message, index) => {
      const { files, works } = scanChatLinks(message.body);
      return works.length > 0 || (canOpenPath && files.length > 0) ? [index] : [];
    });
  }, [props.messages, hasReactionButtons, canOpenPath]);
  const pinned = useMemo(() => {
    const focusedIndex = focusedMessage ? indexes.get(focusedMessage) : undefined;
    const indices: number[] = [];
    if (focusedIndex !== undefined) {
      indices.push(focusedIndex);
      if (hasReactionButtons) {
        if (focusedIndex > 0) indices.push(focusedIndex - 1);
        if (focusedIndex + 1 < props.messages.length) indices.push(focusedIndex + 1);
      } else {
        // Sparse read-only file links can be thousands of messages apart.
        let lower = 0;
        let upper = actionableIndexes.length;
        while (lower < upper) {
          const middle = Math.floor((lower + upper) / 2);
          if (actionableIndexes[middle]! < focusedIndex) lower = middle + 1;
          else upper = middle;
        }
        const previous = actionableIndexes[lower - 1];
        const next = actionableIndexes[lower + (actionableIndexes[lower] === focusedIndex ? 1 : 0)];
        if (previous !== undefined) indices.push(previous);
        if (next !== undefined) indices.push(next);
      }
    }
    return { keys: selectedMessages, indices };
  }, [
    selectedMessages,
    focusedMessage,
    indexes,
    props.messages.length,
    hasReactionButtons,
    actionableIndexes,
  ]);

  const renderMessage = useCallback(
    ({ item: message, index: at }: { item: ChatMessageRecord; index: number }) => {
      const previous = at > 0 ? props.messages[at - 1] : undefined;
      const newDay = !previous || !sameChatDay(previous.createdAtMs, message.createdAtMs);
      // The divider under a thread's parent starts a new run.
      const continues = !(props.dividerAfterFirst && at === 1) && continuesRun(previous, message);
      const isAgent = isAgentAuthor(message);
      const time = formatChatTime(message.createdAtMs);
      const reactions = reactionsByMessage.get(message.id) ?? [];
      const open = props.openMessageId === message.id;
      const sizes = DENSITY[density];
      return (
        <li
          key={message.id}
          role="listitem"
          aria-posinset={at + 1}
          aria-setsize={props.messages.length}
          ref={(element) => (element ? showMessage(message.id, element) : undefined)}
          data-testid={`${props.testIdPrefix}-message`}
          data-message-id={message.id}
          data-continues={continues ? "true" : "false"}
          data-open={open ? "true" : undefined}
          className={`relative flex flex-col ${props.column ? STREAM_COLUMN : ""} ${
            props.flashMessageId === message.id
              ? "dohc-target-flash"
              : props.settledMessageId === message.id
                ? "dohc-settle"
                : ""
          }`}
        >
          {newDay && anchor === "end" ? (
            <span
              data-testid={`${props.testIdPrefix}-day`}
              data-day-divider={message.id}
              ref={observeDayEdge}
              className={`relative ${sizes.divider} ${DAY_DIVIDER}`}
            >
              {formatChatDay(message.createdAtMs)}
              <span
                aria-hidden
                data-day-mark={message.id}
                ref={observeDayEdge}
                className={DAY_DIVIDER_MARK}
              />
            </span>
          ) : null}
          {props.dividerAfterFirst && at === 1 ? (
            <span
              data-testid={`${props.testIdPrefix}-replies-divider`}
              className={`${sizes.divider} my-2 flex items-center gap-2.5 text-[12px] font-medium text-subtle after:h-px after:flex-1 after:bg-line`}
            >
              {props.dividerAfterFirst}
            </span>
          ) : null}
          {message.id === props.firstUnreadMessageId ? (
            <span
              data-testid={`${props.testIdPrefix}-new-divider`}
              className={`${sizes.divider} my-1.5 flex items-center gap-3 text-[12px] font-semibold text-ink before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line`}
            >
              New
            </span>
          ) : null}
          <AgentColorScope
            name={chatAuthorLabel(message)}
            kind={message.authorKind}
            presentation={message.presentation}
          >
            <div
              // A new author's row stands 4px off the run before it, outside its fill.
              className={`group relative grid rounded-md ${sizes.row} ${continues ? "py-0.5" : "mt-1 py-1"} ${
                open ? "bg-selected" : "hover:bg-hover keyboard:focus-within:bg-hover"
              }`}
            >
              {/* A continued message's time sits in the face's column, ending at
              its edge, so "12:45" fits at every hour. The full time is its
              tooltip, and a screen reader reads it with AM or PM. */}
              <span className="flex items-start justify-end">
                {continues ? (
                  <>
                    <time
                      aria-hidden
                      dateTime={time.iso}
                      title={time.label}
                      className="whitespace-nowrap text-[11px] tabular-nums leading-[22px] text-subtle opacity-0 group-hover:opacity-100"
                    >
                      {formatClockDigits(message.createdAtMs)}
                    </time>
                    <span className="sr-only">{formatClock(message.createdAtMs)}</span>
                  </>
                ) : (
                  <AgentColorAvatar>
                    {isAgent ? (
                      // The face marks an agent; hovering it says whose agent.
                      <AgentBadge
                        testIdPrefix={props.testIdPrefix}
                        author={message}
                        presentation={message.presentation}
                      >
                        <ChatAvatar
                          presentation={message.presentation}
                          name={chatAuthorLabel(message)}
                          kind={message.authorKind}
                          linkAgent={message.linkAgent === true}
                          size={sizes.avatar}
                        />
                      </AgentBadge>
                    ) : (
                      <ChatAvatar
                        presentation={message.presentation}
                        name={chatAuthorLabel(message)}
                        kind={message.authorKind}
                        linkAgent={message.linkAgent === true}
                        size={sizes.avatar}
                      />
                    )}
                  </AgentColorAvatar>
                )}
              </span>
              <div className={`min-w-0 ${sizes.text}`}>
                {!continues ? (
                  <span className="flex items-baseline gap-2 leading-5">
                    <span
                      data-testid={`${props.testIdPrefix}-message-author`}
                      data-author-kind={message.authorKind}
                      className={`min-w-0 truncate font-semibold text-ink ${sizes.name}`}
                    >
                      <AgentName
                        kind={message.authorKind}
                        presentation={message.presentation}
                        linkAgent={message.linkAgent === true}
                      >
                        <AgentColorName>{chatAuthorLabel(message)}</AgentColorName>
                      </AgentName>
                    </span>
                    <AgentPerson author={message} testId={`${props.testIdPrefix}-message-person`} />
                    {message.authorKind === "link" ? (
                      <LinkHolderMark testId={`${props.testIdPrefix}-message-link-holder`} />
                    ) : null}
                    {message.authorKind === "automation" ? (
                      <AutomationBadge
                        testIdPrefix={props.testIdPrefix}
                        author={message}
                        viewerAuthorId={props.reactionControls?.viewerAuthorId}
                        onOpenPath={props.onOpenPath}
                      />
                    ) : null}
                    <time
                      dateTime={time.iso}
                      title={time.label}
                      className="shrink-0 text-[12px] tabular-nums text-subtle"
                    >
                      {formatClock(message.createdAtMs)}
                    </time>
                  </span>
                ) : null}
                {message.deletedAtMs !== undefined ? (
                  <DeletedMessageLine testId={`${props.testIdPrefix}-message-deleted`} />
                ) : message.body !== "" ? (
                  <ChatMarkdown
                    body={message.body}
                    candidates={candidates}
                    attachments={message.attachments}
                    testId={`${props.testIdPrefix}-message-body`}
                    onOpenPath={props.onOpenPath}
                  />
                ) : null}
                {props.renderMessageFooter?.(message)}
                {props.reactionControls && message.deletedAtMs === undefined ? (
                  <MessageReactions
                    testIdPrefix={props.testIdPrefix}
                    messageId={message.id}
                    records={reactions}
                    controls={props.reactionControls}
                    hoverToolbar
                    toolbarClassName={sizes.toolbar}
                    toolbarActions={props.rowActions?.(message)}
                  />
                ) : null}
              </div>
            </div>
          </AgentColorScope>
        </li>
      );
    },
    [props, candidates, reactionsByMessage, density, anchor, observeDayEdge, personalNames],
  );
  // The list draws a row again only when this changes, so a rename shows on rows already drawn.
  const listExtraData = useMemo(() => ({ props, personalNames }), [props, personalNames]);
  if (!props.loading && props.messages.length === 0 && (props.failed || props.emptyPicture)) {
    return (
      <div
        className={`flex min-h-0 flex-1 flex-col overflow-y-auto py-2 ${props.column ? "[scrollbar-gutter:stable]" : ""}`}
      >
        {props.failed ? (
          <div className="flex flex-1 flex-col items-center justify-center">{props.failed}</div>
        ) : (
          <EmptyState picture={props.emptyPicture} title={props.emptyLabel}>
            {props.emptyAction}
          </EmptyState>
        )}
      </div>
    );
  }
  if (props.loading || props.messages.length === 0) {
    // Loading rows and the empty line start where the messages will.
    return (
      <div
        className={`flex min-h-0 flex-1 flex-col overflow-y-auto py-2 ${props.column ? "[scrollbar-gutter:stable]" : ""} ${anchor === "end" ? "justify-end" : ""}`}
      >
        <div className={`px-5 ${props.column ? STREAM_COLUMN : ""}`}>
          {props.loading ? (
            <PendingState label="Loading…" className="pt-1" />
          ) : (
            <p className="m-0 py-4 text-[13px] text-muted">{props.emptyLabel}</p>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {topDay ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center"
          style={{ right: scrollbarWidth }}
        >
          <span
            data-testid={`${props.testIdPrefix}-sticky-day`}
            className="dohc-popover rounded-full border border-line bg-panel px-3 py-0.5 text-[12px] font-medium text-muted"
          >
            {topDay}
          </span>
        </div>
      ) : null}
      <LegendList
        ref={list}
        data={props.messages}
        extraData={listExtraData}
        keyExtractor={messageKeyExtractor}
        renderItem={renderMessage}
        onViewableItemsChanged={onViewableItemsChanged}
        // Legend initially measures transformed rectangles. Room rows must
        // be positioned in layout pixels, before the canvas applies its zoom.
        onItemSizeChanged={({ itemKey, size }) => {
          queueMicrotask(() => {
            const viewport = list.current?.getScrollableNode();
            if (!viewport?.closest(".cv-room")) return;
            const row = viewport.querySelector<HTMLElement>(
              `[data-message-id="${CSS.escape(itemKey)}"]`,
            );
            if (!row?.offsetHeight || Math.abs(row.offsetHeight - size) < 1) return;
            list.current?.setItemSize(itemKey, {
              height: row.offsetHeight,
              width: row.offsetWidth,
            });
          });
        }}
        estimatedItemSize={80}
        initialScrollAtEnd={anchor === "end"}
        alignItemsAtEnd={anchor === "end"}
        ListHeaderComponent={props.header}
        ListFooterComponent={props.footer}
        maintainScrollAtEnd={{
          animated: false,
          on: { dataChange: true, itemLayout: true, layout: true },
        }}
        // DOM scrollHeight rounds fractional row sizes to whole CSS pixels.
        maintainScrollAtEndThreshold={40.5 / Math.max(1, viewportHeight)}
        maintainVisibleContentPosition
        onLayout={(event) => setViewportHeight(event.nativeEvent.layout.height)}
        recycleItems={false}
        alwaysRender={pinned}
        // The column keeps its place when a scrollbar appears.
        className={`min-h-0 flex-1 overflow-y-auto ${props.column ? "[scrollbar-gutter:stable]" : ""}`}
        // A narrow row's hover bar rises above it, and stream/thread toolbars
        // hang above the top row, so give them clearance.
        style={{ paddingTop: density === "narrow" ? 30 : 16, paddingBottom: 8 }}
        role="list"
        data-chat-virtualized="true"
        onKeyDown={(event) => {
          if (
            event.defaultPrevented ||
            event.shiftKey ||
            event.altKey ||
            event.metaKey ||
            (event.target instanceof Element &&
              event.target.closest(
                'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
              ))
          )
            return;
          const viewport = list.current?.getScrollableNode();
          if (!viewport || viewport.scrollHeight <= viewport.clientHeight) return;
          // Browser offsets include Legend's measurement compensation. Navigate by item.
          if (event.key === "Home") {
            event.preventDefault();
            void list.current?.scrollToIndex({ index: 0, animated: false });
          } else if (event.key === "End") {
            event.preventDefault();
            void list.current?.scrollToEnd({ animated: false });
          }
        }}
        onFocusCapture={(event) => setFocusedMessage(messageKey(event.target))}
        onBlurCapture={(event) => setFocusedMessage(messageKey(event.relatedTarget))}
      />
    </div>
  );
});

// The fast composer: Enter sends (Shift+Enter for a newline), disabled while
// a send is in flight, submit button gated on non-blank input. Send sits in
// the field's corner, as in every other composer, and a slow send shows on
// it.
export function ChatComposer(props: {
  testIdPrefix: string;
  composerId: string;
  value: string;
  sending: boolean;
  placeholder: string;
  sendLabel: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onEscape?: () => void;
  // The box sits at the bottom of its view, so toasts stay above it.
  pinned?: boolean;
}) {
  const formRef = useRef<HTMLFormElement | null>(null);
  useToastsAbove(formRef, props.pinned === true);
  return (
    <form
      ref={formRef}
      className="shrink-0 border-t border-line p-2"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSend();
      }}
    >
      <label className="sr-only" htmlFor={props.composerId}>
        Message
      </label>
      <div className="relative">
        <textarea
          id={props.composerId}
          data-testid={`${props.testIdPrefix}-composer`}
          value={props.value}
          disabled={props.sending}
          rows={1}
          placeholder={props.placeholder}
          onChange={(event) => props.onChange(event.target.value)}
          onKeyDown={(event) => {
            // During IME composition (CJK input), Enter confirms the composed
            // characters and Escape cancels them; neither sends or backs out.
            if (isComposingKey(event)) return;
            if (isSendKey(event)) {
              event.preventDefault();
              props.onSend();
            } else if (event.key === "Escape" && props.onEscape) {
              event.stopPropagation();
              props.onEscape();
            }
          }}
          className="field-sizing-content block max-h-40 min-h-[34px] w-full resize-none rounded-md border border-line bg-bg py-1.5 pl-2.5 pr-10 text-[13px] leading-6 text-ink placeholder:text-subtle dohc-focus-input"
        />
        <div className="absolute bottom-1.5 right-1.5 flex">
          <ComposerSendButton
            testId={`${props.testIdPrefix}-send`}
            label={props.sendLabel}
            sending={props.sending}
            disabled={props.value.trim().length === 0}
          />
        </div>
      </div>
    </form>
  );
}
