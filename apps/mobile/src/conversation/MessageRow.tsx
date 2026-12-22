import { SymbolView } from "expo-symbols";
import { useRouter } from "expo-router";
import { Ban, Check, Copy, MessageSquare, Reply, SmilePlus, X } from "../icons";
import { memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewInstance,
  type StyleProp,
  type TextStyle,
  type ViewInstance,
} from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { chatWords } from "@dohc/interface-words/notices";
import { workspaceWords } from "@dohc/interface-words/workspace";
import type { PhoneChatWake } from "@dohc/workspace-contracts/chat-wakes";
import { AgentMark } from "../AgentMark";
import { useAccountStores } from "../account/AccountProvider";
import { rememberAgentCard } from "../chats/AgentCardSheet";
import { copyText, useCopiedMark } from "../copy";
import { haptics } from "../haptics";
import { ActionPill } from "../notices/ActionPill";
import { sampleBuild } from "../sampleBuild";
import { emojiKey } from "../server/outbox";
import { markColor, useTheme, type Theme } from "../theme";
import { ChatMarkdownView, segmentNode } from "./ChatMarkdownView";
import { DecisionCard } from "./DecisionCard";
import { FileButtons, FilePicture } from "./MessageFiles";
import { ReactionDetailSheet } from "./ReactionDetailSheet";
import { RevealAboveComposer } from "./revealAboveComposer";
import { Rise } from "./Rise";
import { KeepsDrags, SwipeToReply } from "./SwipeToReply";
import { bodyBlocks, segmentWords, timeOf } from "./serverMessages";
import { localOffers } from "./outboxMessages";
import { reactionWait } from "./reactions";
import type { Author, LocalMark, Message, Reaction, ReactionMark, Segment } from "./types";
import type { AnswerActions, JustSent, LocalActions, ReactActions } from "./useOutbox";
import type { WakeRetry } from "./chatWakeState";
import { WakeState } from "./WakeState";
import { symbolFallback } from "../symbolFallback";
import { useLineClamp } from "../textScale";
import { useBackCloses } from "../backCloses";
import { pressFill, pressOpacity, ripple, slopTo, TOUCH } from "../touch";
import { RipplePressable } from "../RipplePressable";
import { delayedPress, useRowPress } from "../useRowPress";
import { SpringPressable } from "../SpringPressable";

// One message, as in Slack: an author line starts a group; follow-ups from the same author within a few minutes don't repeat it.
// Its words are selectable, and Copy under it copies them, unless its outbox footer offers Copy message.
// Where writes are on, a message the server has offers its reactions, Add reaction and Reply; one only this phone has
// offers Reply when a reply can wait for it. A message that asks a question or a poll shows its card, which takes
// answers where writes are on. A message the server has shows where each agent it woke stands, and, where writes are
// on, Try again on an agent that didn't start or wasn't confirmed. A swipe left is Reply, and a long press on the
// author's mark or byline is Add reaction.
export const MessageRow = memo(function MessageRow({
  message,
  continued,
  afterExtras,
  onOpenReplies,
  onPrefetchReplies,
  justSent,
  actions,
  react,
  onReply,
  answers,
  wakes,
  wakesFailed = false,
  onRetryWakes,
  wakeRetries,
  onRetryWake,
  footer,
}: {
  message: Message;
  continued: boolean;
  afterExtras: boolean;
  onOpenReplies?(message: Message): void;
  onPrefetchReplies?(message: Message): void;
  /** Where a message this phone sends rises into place as its row mounts. */
  justSent?: JustSent;
  /** What a message only this phone has offers, and a reaction it keeps. */
  actions?: LocalActions;
  /** Reactions, where writes are on. */
  react?: ReactActions;
  onReply?(message: Message): void;
  /** A question's or poll's answers, where writes are on. */
  answers?: AnswerActions;
  /** The wakes of a message the server has, from the latest read of its conversation's wakes. */
  wakes?: readonly PhoneChatWake[];
  /** That read failed, so the wakes are from the read before. */
  wakesFailed?: boolean;
  onRetryWakes?(): void;
  /** Its conversation's lines' Try again states, by wake ID. */
  wakeRetries?: ReadonlyMap<string, WakeRetry>;
  /** Try again on one of its lines, where writes are on and the read holds. */
  onRetryWake?(wake: PhoneChatWake): void;
  /** Optional attachments or extra content rendered under the message body. */
  footer?: ReactNode;
}) {
  const theme = useTheme();
  const paddingTop = continued ? (afterExtras ? 12 : 8) : 14;
  // An agent's mark and name open its card.
  const agent = !continued && message.author.kind === "agent";
  const [name, setName] = useState<Box | null>(null);
  // A deleted message keeps its author, time and replies; it offers nothing it held.
  const deleted = message.deleted === true;
  const reactions = deleted ? undefined : message.reactions;
  const { roster, named, showRoster, closeRoster } = useReactionRoster(reactions);
  const [picking, setPicking] = useState(false);
  const copies = !deleted && !(message.local && localOffers(message.local, quiet).copy);
  const copy = copies ? <CopyButton message={message} theme={theme} /> : null;
  const replies =
    !deleted &&
    onReply !== undefined &&
    Boolean(message.replyable || (message.local === undefined && message.threadId));
  const reacts =
    !deleted &&
    react !== undefined &&
    !actions?.blocked &&
    message.local === undefined &&
    Boolean(message.threadId);
  const pick = reacts
    ? () => {
        haptics.tick();
        setPicking(true);
      }
    : undefined;
  const [rises] = useState(() => message.local !== undefined && justSent?.has(message.id) === true);
  useEffect(() => {
    if (rises) justSent?.delete(message.id);
  }, [rises, justSent, message.id]);
  const row = (
    <View style={[styles.row, { paddingTop }]}>
      <Pressable style={styles.gutter} onLongPress={pick} disabled={!pick} accessible={false}>
        {continued ? null : <Avatar author={message.author} size={36} />}
      </Pressable>
      <View style={styles.main}>
        {continued ? null : (
          <Pressable style={styles.byline} onLongPress={pick} disabled={!pick} accessible={false}>
            <Text
              style={[styles.author, { color: theme.ink }]}
              accessibilityElementsHidden={agent}
              importantForAccessibility={agent ? "no-hide-descendants" : "auto"}
              onLayout={agent ? (event) => setName(event.nativeEvent.layout) : undefined}
            >
              {message.author.name}
            </Text>
            {message.local ? (
              <LocalStateText mark={message.local} theme={theme} />
            ) : (
              <Text style={[styles.time, { color: theme.subtle }]}>{message.at}</Text>
            )}
          </Pressable>
        )}
        {message.title ? (
          <Words segments={message.title} theme={theme} style={styles.postTitle} />
        ) : null}
        {deleted ? (
          <DeletedLine theme={theme} />
        ) : message.body.length > 0 ? (
          <Body segments={message.body} theme={theme} />
        ) : null}
        {deleted ? null : footer}
        {message.local && actions ? (
          <LocalFooter mark={message.local} actions={actions} theme={theme} />
        ) : null}
        {message.decision ? (
          <KeepsDrags>
            <DecisionCard
              message={message}
              decision={message.decision}
              {...(answers ? { answers } : {})}
            />
          </KeepsDrags>
        ) : null}
        {wakes && !deleted && message.local === undefined ? (
          <WakeState
            wakes={wakes}
            failed={wakesFailed}
            {...(onRetryWakes ? { onRetry: onRetryWakes } : {})}
            {...(wakeRetries ? { retries: wakeRetries } : {})}
            {...(onRetryWake ? { onRetryWake } : {})}
          />
        ) : null}
        {!deleted && message.local === undefined && message.threadId && react ? (
          <MessageActions
            message={message}
            react={react}
            blocked={actions?.blocked ?? false}
            {...(onReply ? { onReply } : {})}
            onRoster={showRoster}
            picking={picking}
            onPickingChange={setPicking}
            trailing={copy}
            theme={theme}
          />
        ) : reactions || copy || replies ? (
          <View style={styles.reactions}>
            {(reactions ?? []).map((reaction) => (
              <ReactionChip
                key={reaction.emoji}
                reaction={reaction}
                {...(reaction.authors?.length
                  ? {
                      onPress: () => showRoster(reaction.emoji),
                      onLongPress: () => showRoster(reaction.emoji),
                    }
                  : {})}
                theme={theme}
              />
            ))}
            {replies ? <ReplyButton onPress={() => onReply?.(message)} theme={theme} /> : null}
            {copy}
          </View>
        ) : null}
        {roster !== null && named.length > 0 ? (
          <ReactionDetailSheet reactions={named} emoji={roster} onClose={closeRoster} />
        ) : null}
        {!deleted && message.reactionMarks?.length && actions ? (
          <ReactionFooter marks={message.reactionMarks} actions={actions} theme={theme} />
        ) : null}
        {message.replies ? (
          <Pressable
            style={({ pressed }) => [styles.replies, pressOpacity(pressed)]}
            android_ripple={ripple(theme)}
            hitSlop={slopTo(22)}
            accessibilityRole="button"
            {...delayedPress(onPrefetchReplies ? () => onPrefetchReplies(message) : undefined)}
            onPress={onOpenReplies ? () => onOpenReplies(message) : undefined}
            accessibilityLabel={`${message.replies.count} replies, last at ${message.replies.last}`}
          >
            <View style={styles.pile}>
              {message.replies.people.map((person) => (
                <Avatar key={person.id} author={person} size={20} />
              ))}
            </View>
            <Text style={[styles.repliesText, { color: theme.accent }]}>
              {workspaceWords.replies(message.replies.count)}
            </Text>
            <Text style={[styles.time, { color: theme.subtle }]}>
              {workspaceWords.lastReply(message.replies.last)}
            </Text>
            <SymbolView
              name="chevron.right"
              size={11}
              weight="semibold"
              tintColor={theme.subtle}
              fallback={symbolFallback("chevron.right", 11, theme.subtle)}
            />
          </Pressable>
        ) : null}
      </View>
      {agent ? (
        <AgentTarget
          author={message.author}
          top={paddingTop}
          name={name}
          onLongPress={pick ?? ignored}
        />
      ) : null}
    </View>
  );
  // Kept while Reply comes and goes, as it does while a message sends, so the row doesn't mount again.
  const swipes =
    onReply && !deleted ? (
      <SwipeToReply
        enabled={replies}
        onReply={() => {
          setPicking(false);
          onReply(message);
        }}
      >
        {row}
      </SwipeToReply>
    ) : (
      row
    );
  return rises ? <Rise>{swipes}</Rise> : swipes;
});

/** Holding an agent's mark where no reaction can be added does nothing, rather than open its card. */
const ignored = () => {};

/**
 * A post in a posts Group's feed, as the desktop's card draws it: its author and time, its heading and the start of its
 * text, which together open its thread at the post. Under them, each its own control: its question or poll, its wakes,
 * its outbox state, its reactions and the count of its replies, which opens the thread too. One only this phone has
 * offers Reply while a reply can wait for it.
 */
export const PostRow = memo(function PostRow({
  message,
  onOpen,
  onOpenReplies,
  onPrefetch,
  actions,
  react,
  onReply,
  answers,
  wakes,
  wakeRetries,
  onRetryWake,
}: {
  message: Message;
  /** Opens its thread at the post. */
  onOpen?(message: Message): void;
  /** Opens its thread at its latest reply. */
  onOpenReplies?(message: Message): void;
  onPrefetch?(message: Message): void;
  actions?: LocalActions;
  react?: ReactActions;
  onReply?(message: Message): void;
  answers?: AnswerActions;
  wakes?: readonly PhoneChatWake[];
  wakeRetries?: ReadonlyMap<string, WakeRetry>;
  onRetryWake?(wake: PhoneChatWake): void;
}) {
  const theme = useTheme();
  const headingLines = useLineClamp(3);
  const excerptLines = useLineClamp(4);
  const deleted = message.deleted === true;
  const reactions = deleted ? undefined : message.reactions;
  const { roster, named, showRoster, closeRoster } = useReactionRoster(reactions);
  const open =
    message.local === undefined && message.threadId && onOpen ? () => onOpen(message) : undefined;
  const openReplies =
    message.local === undefined && message.threadId && onOpenReplies
      ? () => onOpenReplies(message)
      : undefined;
  const prefetch = open && onPrefetch ? () => onPrefetch(message) : undefined;
  const press = useRowPress({ onPressIn: () => prefetch?.(), onPress: () => open?.() });
  const shows = (segments: readonly Segment[] | undefined) =>
    segments?.some((segment) => !("text" in segment) || segment.text.trim() !== "") === true;
  const heading = shows(message.title);
  const excerpt = shows(message.body);
  const count = message.replies?.count ?? 0;
  const replies =
    count > 0 ? (
      <Pressable
        hitSlop={{ ...slopTo(26), left: 4, right: 4 }}
        android_ripple={ripple(theme)}
        disabled={!openReplies}
        {...delayedPress(openReplies ? prefetch : undefined)}
        onPress={openReplies}
        accessibilityRole="button"
        accessibilityLabel={workspaceWords.replies(count)}
        style={({ pressed }) => [styles.replyCount, pressFill(theme, pressed)]}
      >
        <MessageSquare size={14} color={theme.muted} strokeWidth={2} />
        <Text style={[styles.replyCountText, { color: theme.muted }]}>{count}</Text>
      </Pressable>
    ) : null;
  const replyable = onReply && message.local && message.replyable;
  return (
    <View style={[styles.post, { borderBottomColor: theme.line }]}>
      <Pressable
        disabled={!open}
        {...press.handlers}
        android_ripple={open ? ripple(theme) : undefined}
        accessibilityRole={open ? "button" : undefined}
        style={[styles.postHead, pressOpacity(press.pressed)]}
      >
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Avatar author={message.author} size={36} />
        </View>
        <View style={styles.main}>
          <View style={styles.byline}>
            <Text style={[styles.author, styles.shrink, { color: theme.ink }]} numberOfLines={1}>
              {message.author.name}
            </Text>
            {message.local ? (
              <LocalStateText mark={message.local} theme={theme} />
            ) : (
              <Text style={[styles.time, { color: theme.subtle }]}>{message.at}</Text>
            )}
          </View>
          {deleted ? <DeletedLine theme={theme} /> : null}
          {heading && message.title ? (
            <Words
              segments={message.title}
              theme={theme}
              style={excerpt ? styles.postTitle : null}
              numberOfLines={open ? headingLines : undefined}
              interactive={false}
            />
          ) : null}
          {excerpt ? (
            <Words
              segments={message.body}
              theme={theme}
              style={[styles.excerpt, { color: theme.muted }]}
              numberOfLines={open ? excerptLines : undefined}
              interactive={false}
            />
          ) : null}
        </View>
      </Pressable>
      <View style={styles.postFoot}>
        {message.local && actions ? (
          <LocalFooter mark={message.local} actions={actions} theme={theme} />
        ) : null}
        {message.decision ? (
          <DecisionCard
            message={message}
            decision={message.decision}
            {...(answers ? { answers } : {})}
          />
        ) : null}
        {wakes && !deleted && message.local === undefined ? (
          <WakeState
            wakes={wakes}
            failed={false}
            {...(wakeRetries ? { retries: wakeRetries } : {})}
            {...(onRetryWake ? { onRetryWake } : {})}
          />
        ) : null}
        {!deleted && message.local === undefined && message.threadId && react ? (
          <MessageActions
            message={message}
            react={react}
            blocked={actions?.blocked ?? false}
            onRoster={showRoster}
            trailing={replies}
            theme={theme}
          />
        ) : reactions?.length || replies || replyable ? (
          <View style={styles.reactions}>
            {(reactions ?? []).map((reaction) => (
              <ReactionChip
                key={reaction.emoji}
                reaction={reaction}
                {...(reaction.authors?.length
                  ? {
                      onPress: () => showRoster(reaction.emoji),
                      onLongPress: () => showRoster(reaction.emoji),
                    }
                  : {})}
                theme={theme}
              />
            ))}
            {replies}
            {replyable ? <ReplyButton onPress={() => onReply(message)} theme={theme} /> : null}
          </View>
        ) : null}
        {roster !== null && named.length > 0 ? (
          <ReactionDetailSheet reactions={named} emoji={roster} onClose={closeRoster} />
        ) : null}
        {!deleted && message.reactionMarks?.length && actions ? (
          <ReactionFooter marks={message.reactionMarks} actions={actions} theme={theme} />
        ) : null}
      </View>
    </View>
  );
});

type Box = { x: number; y: number; width: number; height: number };

function useReactionRoster(reactions: readonly Reaction[] | undefined) {
  const [roster, setRoster] = useState<string | null>(null);
  const named = reactions?.filter((reaction) => reaction.authors?.length) ?? [];
  useEffect(() => {
    if (roster !== null && named.length === 0) setRoster(null);
  }, [roster, named.length]);
  const showRoster = (emoji: string) => {
    haptics.tick();
    setRoster(emoji);
  };
  const closeRoster = () => setRoster(null);
  return { roster, named, showRoster, closeRoster };
}

/** Where a message only this phone has stands, in the time's place. A saved one shows when the server saved it. */
function LocalStateText({ mark, theme }: { mark: LocalMark; theme: Theme }) {
  const text =
    mark.state.kind === "waiting" || mark.state.kind === "held"
      ? chatWords.waitingToSend
      : mark.state.kind === "sending"
        ? chatWords.sending
        : mark.state.kind === "stalled"
          ? chatWords.stillSending
          : mark.state.kind === "saved" && mark.state.atMs !== undefined && timeOf(mark.state.atMs);
  return text ? <Text style={[styles.time, { color: theme.subtle }]}>{text}</Text> : null;
}

/** Under a message only this phone has: why it wasn't sent, and what can be done (`localOffers`). */
export function LocalFooter({
  mark,
  actions,
  theme,
  sendable = true,
  discardsPending = false,
}: {
  mark: LocalMark;
  actions: LocalActions;
  theme: Theme;
  sendable?: boolean;
  discardsPending?: boolean;
}) {
  const { state } = mark;
  const problem = actions.problems.get(mark.operationId);
  const reason =
    state.kind === "withheld"
      ? mark.attempted
        ? chatWords[mark.maySendOnReopen ? "stoppedMaySendOnReopen" : "stoppedMaySend"]
        : mark.maySendOnReopen
          ? chatWords.notSentMaySendOnReopen
          : chatWords.notSent
      : state.kind === "refused"
        ? chatWords.refused(state.reason)
        : state.kind === "missing"
          ? chatWords.missing
          : null;
  const offers = localOffers(mark, { sendable, discardsPending });
  if (!offers.discard && problem === undefined) return null;
  return (
    <View style={styles.local}>
      {reason ? <Text style={[styles.localText, { color: theme.danger }]}>{reason}</Text> : null}
      {problem ? (
        <Text style={[styles.localText, { color: theme.danger }]} accessibilityRole="alert">
          {problem}
        </Text>
      ) : null}
      <View style={styles.localActions}>
        {offers.send ? (
          <ActionPill
            label={chatWords.send}
            disabled={actions.blocked}
            onPress={() => actions.send(mark)}
          />
        ) : null}
        {offers.copy ? (
          <ActionPill label={chatWords.copyMessage} onPress={() => actions.copy(mark)} />
        ) : null}
        {offers.discard ? (
          <ActionPill
            label={chatWords.discard}
            disabled={actions.blocked}
            onPress={() => actions.discard(mark)}
          />
        ) : null}
      </View>
    </View>
  );
}

/** The desktop's reaction choices (apps/desktop/src/renderer/workbench/chatMessages.tsx). */
const REACTION_CHOICES = ["👍", "❤️", "🎉", "🙌", "😄", "👀", "✅", "🚀"] as const;

const POP_MS = 260;

/** A reaction this phone just added, popping on its chip. */
const POP = {
  animationName: {
    "0%": { transform: [{ scale: 1 }] },
    "40%": { transform: [{ scale: 1.22 }] },
    "100%": { transform: [{ scale: 1 }] },
  },
  animationDuration: POP_MS,
  animationTimingFunction: "ease-out",
} as const;

/** A message's title and words as text, as Copy copies them. */
const messageText = (message: Message) =>
  [message.title, message.body]
    .map((segments) => segments?.map(segmentWords).join("") ?? "")
    .filter((part) => part.trim() !== "")
    .join("\n");

/**
 * One emoji's reactions. A button where it can change; dashed while this phone's reaction with it isn't settled. A
 * long press, or VoiceOver's action, shows who reacted.
 */
function ReactionChip({
  reaction,
  onPress,
  onLongPress,
  disabled = false,
  theme,
}: {
  reaction: Reaction;
  onPress?(): void;
  onLongPress?(): void;
  disabled?: boolean;
  theme: Theme;
}) {
  const mine = reaction.mine === true;
  const pending = reaction.pending === true;
  const style = [
    styles.reaction,
    {
      backgroundColor: mine ? theme.mine : theme.reaction,
      borderColor: mine ? theme.accent : theme.reactionLine,
    },
    pending && styles.pending,
  ];
  const content = (
    <>
      <Text style={styles.emoji}>{reaction.emoji}</Text>
      <Text style={[styles.reactionCount, { color: mine ? theme.accent : theme.ink }]}>
        {reaction.count}
      </Text>
    </>
  );
  const label = chatWords.reaction(reaction.emoji, reaction.count, mine);
  if (!onPress && !onLongPress)
    return (
      <View style={style} accessible accessibilityLabel={label}>
        {content}
      </View>
    );
  return (
    <RipplePressable
      radius={13}
      hitSlop={{ ...slopTo(26), left: 2, right: 2 }}
      android_ripple={ripple(theme)}
      // A locked chip still shows who reacted.
      disabled={disabled && !onLongPress}
      onPress={disabled ? undefined : onPress}
      onLongPress={onLongPress}
      {...(onLongPress
        ? {
            accessibilityActions: [{ name: "longpress", label: chatWords.whoReacted }],
            onAccessibilityAction: (event) => {
              if (event.nativeEvent.actionName === "longpress") onLongPress();
            },
          }
        : {})}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: mine, busy: pending, disabled }}
      style={({ pressed }) => [style, pressOpacity(pressed)]}
    >
      {content}
    </RipplePressable>
  );
}

function ReplyButton({ onPress, theme }: { onPress(): void; theme: Theme }) {
  return (
    <RipplePressable
      radius={13}
      hitSlop={{ ...slopTo(26), left: 4, right: 4 }}
      android_ripple={ripple(theme)}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={chatWords.reply}
      style={({ pressed }) => [
        styles.reaction,
        styles.tool,
        { borderColor: theme.reactionLine },
        pressFill(theme, pressed),
      ]}
    >
      <SymbolView
        name="arrowshape.turn.up.left"
        size={14}
        weight="medium"
        tintColor={theme.muted}
        fallback={<Reply size={15} color={theme.muted} strokeWidth={2} />}
      />
    </RipplePressable>
  );
}

const quiet = { sendable: true, discardsPending: false };

function CopyButton({ message, theme }: { message: Message; theme: Theme }) {
  const [copied, markCopied] = useCopiedMark();
  return (
    <RipplePressable
      radius={13}
      hitSlop={{ ...slopTo(26), left: 4, right: 4 }}
      android_ripple={ripple(theme)}
      onPress={() => {
        copyText(messageText(message));
        markCopied();
      }}
      accessibilityRole="button"
      accessibilityLabel={copied ? documentWords.copied : chatWords.copyText}
      style={({ pressed }) => [
        styles.reaction,
        styles.tool,
        { borderColor: theme.reactionLine },
        pressFill(theme, pressed),
      ]}
    >
      {copied ? (
        <SymbolView
          name="checkmark"
          size={13}
          weight="semibold"
          tintColor={theme.muted}
          fallback={<Check size={15} color={theme.muted} strokeWidth={2} />}
        />
      ) : (
        <SymbolView
          name="doc.on.doc"
          size={14}
          weight="medium"
          tintColor={theme.muted}
          fallback={<Copy size={15} color={theme.muted} strokeWidth={2} />}
        />
      )}
    </RipplePressable>
  );
}

/**
 * Under a message the server has: its reactions, Add reaction and Reply. Add reaction opens the choices under it, and
 * a choice or Cancel closes them and puts focus back on Add reaction. While a reaction of this phone's to the message
 * isn't settled, its emoji takes only the tap that cancels it, if no request has carried it; while writes wait, no
 * reaction takes a tap.
 */
function MessageActions({
  message,
  react,
  blocked,
  onReply,
  onRoster,
  picking: controlledPicking,
  onPickingChange,
  trailing,
  theme,
}: {
  message: Message;
  react: ReactActions;
  blocked: boolean;
  onReply?(message: Message): void;
  /** Shows who reacted with an emoji. */
  onRoster?(emoji: string): void;
  picking?: boolean;
  onPickingChange?(next: boolean): void;
  /** Drawn at the end of its row. */
  trailing?: ReactNode;
  theme: Theme;
}) {
  const [ownPicking, setOwnPicking] = useState(false);
  const picking = controlledPicking ?? ownPicking;
  const setPicking = (next: boolean) => {
    if (onPickingChange) onPickingChange(next);
    else setOwnPicking(next);
  };
  const opener = useRef<ViewInstance>(null);
  const reveal = useContext(RevealAboveComposer);
  const picker = useRef<ScrollViewInstance>(null);
  // The emoji this phone just added, while its chip pops.
  const [popping, setPopping] = useState<string | null>(null);
  const reduced = useReducedMotion();
  useEffect(() => {
    if (popping === null) return;
    const done = setTimeout(() => setPopping(null), POP_MS);
    return () => clearTimeout(done);
  }, [popping]);
  const give = (emoji: string) => {
    void react.react(message, emoji).then((added) => {
      if (added && !reduced) setPopping(emojiKey(emoji));
    });
  };
  const locked = (emoji: string) => blocked || reactionWait(message, emoji) === null;
  const problem = react.problems.get(message.id);
  const close = () => {
    setPicking(false);
    requestAnimationFrame(() => {
      if (opener.current) AccessibilityInfo.sendAccessibilityEvent(opener.current, "focus");
    });
  };
  useBackCloses(picking, close);
  return (
    <>
      <View style={styles.reactions}>
        {(message.reactions ?? []).map((reaction) => {
          const showWho =
            onRoster && reaction.authors?.length ? () => onRoster(reaction.emoji) : undefined;
          // While writes wait, Add reaction can't open the choices that hold Who reacted, so a tap shows it.
          const shows = blocked ? showWho : undefined;
          return (
            <Animated.View
              key={reaction.emoji}
              style={popping === emojiKey(reaction.emoji) ? POP : undefined}
            >
              <ReactionChip
                reaction={reaction}
                disabled={!shows && locked(reaction.emoji)}
                onPress={shows ?? (() => give(reaction.emoji))}
                {...(showWho ? { onLongPress: showWho } : {})}
                theme={theme}
              />
            </Animated.View>
          );
        })}
        <RipplePressable
          radius={13}
          ref={opener}
          hitSlop={{ ...slopTo(26), left: 4, right: 4 }}
          android_ripple={ripple(theme)}
          disabled={blocked}
          onPress={() => setPicking(!picking)}
          accessibilityRole="button"
          accessibilityLabel={chatWords.addReaction}
          accessibilityState={{ disabled: blocked, expanded: picking }}
          style={({ pressed }) => [
            styles.reaction,
            styles.tool,
            { borderColor: theme.reactionLine },
            pressFill(theme, pressed),
          ]}
        >
          <SymbolView
            name="face.smiling"
            size={15}
            weight="medium"
            tintColor={blocked ? theme.subtle : theme.muted}
            fallback={
              <SmilePlus size={15} color={blocked ? theme.subtle : theme.muted} strokeWidth={2} />
            }
          />
        </RipplePressable>
        {onReply ? (
          <ReplyButton
            onPress={() => {
              setPicking(false);
              onReply(message);
            }}
            theme={theme}
          />
        ) : null}
        {trailing}
      </View>
      {picking ? (
        <KeepsDrags>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.pickerScroll}
            contentContainerStyle={styles.picker}
            ref={picker}
            onLayout={() => {
              if (picker.current) reveal?.(picker.current);
            }}
          >
            <SpringPressable
              onPress={close}
              accessibilityRole="button"
              accessibilityLabel={confirmWords.cancel}
              android_ripple={ripple(theme, true)}
              style={({ pressed }) => [styles.choice, pressOpacity(pressed)]}
            >
              <SymbolView
                name="xmark"
                size={14}
                weight="semibold"
                tintColor={theme.muted}
                fallback={<X size={16} color={theme.muted} strokeWidth={2.5} />}
              />
            </SpringPressable>
            {REACTION_CHOICES.map((emoji) => (
              <SpringPressable
                key={emoji}
                disabled={locked(emoji)}
                onPress={() => {
                  give(emoji);
                  close();
                }}
                accessibilityRole="button"
                accessibilityLabel={emoji}
                accessibilityState={{
                  disabled: locked(emoji),
                  selected: message.reactions?.some((each) => each.emoji === emoji && each.mine),
                }}
                android_ripple={ripple(theme, true)}
                style={({ pressed }) => [styles.choice, pressFill(theme, pressed)]}
              >
                <Text style={styles.choiceEmoji}>{emoji}</Text>
              </SpringPressable>
            ))}
            {onRoster && message.reactions?.some((reaction) => reaction.authors?.length) ? (
              <SpringPressable
                onPress={() => {
                  const first = message.reactions?.find((reaction) => reaction.authors?.length);
                  close();
                  if (first) onRoster(first.emoji);
                }}
                accessibilityRole="button"
                accessibilityLabel={chatWords.whoReacted}
                android_ripple={ripple(theme, true)}
                style={({ pressed }) => [styles.rosterTouch, pressOpacity(pressed)]}
              >
                <View style={[styles.rosterPill, { borderColor: theme.reactionLine }]}>
                  <Text style={[styles.rosterText, { color: theme.muted }]}>
                    {chatWords.whoReacted}
                  </Text>
                </View>
              </SpringPressable>
            ) : null}
          </ScrollView>
        </KeepsDrags>
      ) : null}
      {problem ? (
        <Text style={[styles.localText, { color: theme.danger }]} accessibilityRole="alert">
          {problem}
        </Text>
      ) : null}
    </>
  );
}

/**
 * The reactions this phone keeps for a message that need the person. A withheld one has Send and Discard; one still
 * sending, or saved but shown otherwise by a read since, has Discard, and its reaction stays pending; one the server
 * refused, or whose message it can't find, has Discard, and its reaction shows as the server has it.
 */
function ReactionFooter({
  marks,
  actions,
  theme,
}: {
  marks: readonly ReactionMark[];
  actions: LocalActions;
  theme: Theme;
}) {
  return (
    <View style={styles.local}>
      {marks.map(({ emoji, state, mark }) => {
        const problem = actions.problems.get(mark.operationId);
        const settling = ["stalled", "saved", "held"].includes(mark.state.kind);
        return (
          <View key={mark.operationId} style={styles.local}>
            <Text style={[styles.localText, { color: settling ? theme.muted : theme.danger }]}>
              {mark.state.kind === "withheld"
                ? mark.maySendOnReopen
                  ? chatWords.reactionNotSentMaySendOnReopen(emoji)
                  : chatWords.reactionNotSent(emoji)
                : mark.state.kind === "stalled"
                  ? chatWords.reactionStillSending(emoji)
                  : mark.state.kind === "saved"
                    ? chatWords.reactionUnconfirmed(emoji, state)
                    : chatWords[
                        mark.state.kind === "held" ? "reactionWaitingToSend" : "reactionRefused"
                      ](emoji)}
            </Text>
            {problem ? (
              <Text style={[styles.localText, { color: theme.danger }]} accessibilityRole="alert">
                {problem}
              </Text>
            ) : null}
            <View style={styles.localActions}>
              {mark.state.kind === "withheld" ? (
                <ActionPill
                  label={chatWords.send}
                  disabled={actions.blocked}
                  onPress={() => actions.send(mark)}
                />
              ) : null}
              <ActionPill
                label={chatWords.discard}
                disabled={actions.blocked}
                onPress={() => actions.discardReaction(mark)}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}

// An agent's mark and name are one tap target, as the desktop's badge is: a tap opens the agent's card. One button lies
// over both, taking touches only on the mark and the name, so a tap on the message's words beside the mark doesn't open
// it. VoiceOver hears it once, framed around both, as the name and "connected agent" or "agent".
function AgentTarget({
  author,
  top,
  name,
  onLongPress,
}: {
  author: Author;
  top: number;
  name: Box | null;
  onLongPress?(): void;
}) {
  return sampleBuild ? (
    <SampleAgentTarget
      author={author}
      top={top}
      name={name}
      {...(onLongPress ? { onLongPress } : {})}
    />
  ) : (
    <ServerAgentTarget
      author={author}
      top={top}
      name={name}
      {...(onLongPress ? { onLongPress } : {})}
    />
  );
}

function SampleAgentTarget({
  author,
  top,
  name,
  onLongPress,
}: {
  author: Author;
  top: number;
  name: Box | null;
  onLongPress?(): void;
}) {
  const router = useRouter();
  return (
    <AgentTargetButton
      author={author}
      top={top}
      name={name}
      onPress={() => router.push({ pathname: "/agent-card", params: { id: author.id } })}
      {...(onLongPress ? { onLongPress } : {})}
    />
  );
}

function ServerAgentTarget({
  author,
  top,
  name,
  onLongPress,
}: {
  author: Author;
  top: number;
  name: Box | null;
  onLongPress?(): void;
}) {
  const router = useRouter();
  const { data } = useAccountStores();
  return (
    <AgentTargetButton
      author={author}
      top={top}
      name={name}
      onPress={() => {
        if (!data) return;
        router.push({
          pathname: "/agent-card",
          params: { card: rememberAgentCard(author, data.instance) },
        });
      }}
      {...(onLongPress ? { onLongPress } : {})}
    />
  );
}

function AgentTargetButton({
  author,
  top,
  name,
  onPress,
  onLongPress,
}: {
  author: Author;
  top: number;
  name: Box | null;
  onPress(): void;
  onLongPress?(): void;
}) {
  // The byline starts after the 36 pt mark and the row's 10 pt gap.
  const nameLeft = name ? 46 + name.x : 36;
  const width = name ? nameLeft + name.width : 36;
  // At large text sizes the name is taller than the mark; the frame VoiceOver draws must hold all of it.
  const height = name ? Math.max(36, name.y + name.height) : 36;
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      pointerEvents="box-none"
      accessibilityRole="button"
      accessibilityLabel={`${author.name}, ${author.connected ? "connected agent" : "agent"}`}
      style={[styles.target, { top, width, height }]}
    >
      {/* Empty views are flattened away unless kept, and then nothing under the button would take the touch. */}
      {/* With a name, the mark's area reaches it, so no dead strip lies between them. */}
      <View collapsable={false} style={[styles.targetMark, name ? { width: nameLeft } : null]} />
      {name ? (
        <View
          collapsable={false}
          style={{
            position: "absolute",
            left: nameLeft - 4,
            top: name.y - 4,
            width: name.width + 8,
            height: name.height + 8,
          }}
        />
      ) : null}
    </Pressable>
  );
}

function Body({ segments, theme }: { segments: readonly Segment[]; theme: Theme }) {
  const blocks = useMemo(
    () => (segments.some((segment) => "file" in segment) ? bodyBlocks(segments) : null),
    [segments],
  );
  if (!blocks) return <ChatMarkdownView segments={segments} theme={theme} />;
  return (
    <>
      {blocks.map((block, index) =>
        block.kind === "picture" ? (
          <FilePicture key={index} path={block.path} objectId={block.objectId} theme={theme} />
        ) : block.kind === "files" ? (
          <FileButtons key={index} files={block.files} theme={theme} />
        ) : (
          <ChatMarkdownView key={index} segments={block.segments} theme={theme} />
        ),
      )}
    </>
  );
}

function Words({
  segments,
  theme,
  style,
  numberOfLines,
  interactive,
}: {
  segments: readonly Segment[];
  theme: Theme;
  style?: StyleProp<TextStyle>;
  numberOfLines?: number | undefined;
  interactive?: boolean;
}) {
  return (
    <Text
      style={[styles.body, { color: theme.ink }, style]}
      numberOfLines={numberOfLines}
      selectable={interactive !== false}
    >
      {segments.map((segment, index) => segmentNode(segment, index, theme, interactive !== false))}
    </Text>
  );
}

/** What a deleted message shows in place of its words, as the desktop's chat does. */
function DeletedLine({ theme }: { theme: Theme }) {
  return (
    <View style={styles.deleted}>
      <Ban size={14} color={theme.subtle} strokeWidth={2} />
      <Text style={[styles.deletedText, { color: theme.muted }]}>{chatWords.messageDeleted}</Text>
    </View>
  );
}

export function Avatar({ author, size }: { author: Author; size: number }) {
  if (author.kind === "agent")
    return <AgentMark hue={author.agentHue} connected={author.connected} size={size} />;
  return (
    <View
      style={[
        styles.fill,
        {
          width: size,
          height: size,
          flex: 0,
          borderRadius: size / 2,
          backgroundColor: author.hue ?? markColor(author.id),
        },
      ]}
    >
      <Text style={[styles.initials, { fontSize: size * 0.36 }]} allowFontScaling={false}>
        {author.initials}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", paddingHorizontal: 16, gap: 10 },
  gutter: { width: 36 },
  target: { position: "absolute", left: 16 },
  targetMark: { position: "absolute", left: 0, top: 0, width: 36, height: 36 },
  main: { flex: 1, gap: 2 },
  byline: { flexDirection: "row", alignItems: "baseline", gap: 8 },
  author: { fontSize: 15, fontWeight: "600" },
  time: { fontSize: 12, fontVariant: ["tabular-nums"] },
  body: { fontSize: 16, lineHeight: 22 },
  deleted: { flexDirection: "row", alignItems: "center", gap: 6 },
  deletedText: { fontSize: 15, lineHeight: 22 },
  postTitle: { fontSize: 16, lineHeight: 22, fontWeight: "600" },
  post: { paddingHorizontal: 16, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth },
  postHead: { flexDirection: "row", gap: 10 },
  postFoot: { marginLeft: 46 },
  shrink: { flexShrink: 1 },
  excerpt: { fontSize: 15, lineHeight: 21, marginTop: 2 },
  replyCount: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    minHeight: 26,
    minWidth: 36,
    paddingHorizontal: 4,
  },
  replyCountText: { fontSize: 13, fontVariant: ["tabular-nums"] },
  local: { gap: 6, marginTop: 6 },
  localText: { fontSize: 15, lineHeight: 20 },
  localActions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  reactions: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 },
  reaction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    minHeight: 26,
    borderRadius: 13,
    borderWidth: 1,
  },
  emoji: { fontSize: 14 },
  reactionCount: { fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] },
  /** Not settled: the border dashes, beside the button's busy state. */
  pending: { borderStyle: "dashed" },
  /** Add reaction and Reply: as wide as the touch needs, with no count. */
  tool: { minWidth: 36, justifyContent: "center" },
  pickerScroll: { marginTop: 4 },
  picker: { flexDirection: "row", gap: 2 },
  choice: {
    width: TOUCH,
    height: TOUCH,
    borderRadius: TOUCH / 2,
    alignItems: "center",
    justifyContent: "center",
  },
  choiceEmoji: { fontSize: 22 },
  rosterTouch: {
    minHeight: TOUCH,
    marginLeft: 4,
    justifyContent: "center",
  },
  rosterPill: {
    minHeight: 32,
    paddingHorizontal: 10,
    borderRadius: 16,
    borderWidth: 1,
    justifyContent: "center",
  },
  rosterText: { fontSize: 13, fontWeight: "500" },
  replies: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 6,
    alignSelf: "flex-start",
    minHeight: 22,
  },
  pile: { flexDirection: "row", gap: 3, marginRight: 2 },
  repliesText: { fontSize: 14, fontWeight: "600" },
  fill: { flex: 1, alignItems: "center", justifyContent: "center" },
  initials: { color: "#fff", fontWeight: "700" },
});
