import { chatWords } from "@dohc/interface-words/notices";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import type { LegendListRef } from "@legendapp/list/react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { SymbolView } from "expo-symbols";
import { documentWords } from "@dohc/interface-words/documents";
import type { PhoneChatWake } from "@dohc/workspace-contracts/chat-wakes";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { FileText } from "lucide-react-native";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Composer, dockOffset } from "./Composer";
import {
  blockedBy,
  chatWrite,
  replyWrite,
  type Lanes,
  type ReplyTarget,
  type SubmitOutcome,
} from "./conversationWrites";
import {
  answerPlace,
  answerRecords,
  answerTarget,
  answerWrite,
  decisionOf,
} from "./decisionAnswers";
import { JumpToLatest } from "./JumpToLatest";
import { MessageRow, PostRow } from "./MessageRow";
import { ComposerBar, RevealAboveComposer, useRevealAboveComposer } from "./revealAboveComposer";
import { createPollDraftStore, PollDrafts } from "./pollDrafts";
import { laneRows, streamRows, threadRows } from "./outboxMessages";
import { LaneComposers, LaneSwitch, type Lane } from "./LaneSwitch";
import { reactionRecords, withReactions } from "./reactions";
import { UNSHOWN_QUESTION, type ReplyTo } from "./ReplyContext";
import {
  createSampleOutbox,
  createSampleWakes,
  sampleAsks,
  sampleConversation,
  sampleBoth,
  sampleFeed,
  sampleLanes,
  sampleMessagesFor,
  sampleScope,
  sampleThreadFor,
  sampleYou,
} from "./sample";
import { confirmTryElsewhere } from "./wakeRetryAlert";
import { asPost, feedItems, localMessage, segmentWords } from "./serverMessages";
import type { Message } from "./types";
import { useShowing, useVisible } from "./useVisible";
import {
  useChoose,
  useConversationWrites,
  useLocalActions,
  useOutboxState,
  useReact,
  type AnswerActions,
} from "./useOutbox";
import { HeaderButton } from "../AndroidHeader";
import { chatSubtitle, chatTitle } from "../chats/chatLabels";
import { sampleChat } from "../chats/sample";
import { demoMode } from "../demo";
import { pagePathForFile } from "../pages/sample";
import { useTheme } from "../theme";

type Item =
  | { type: "day"; key: string; label: string }
  | { type: "message"; key: string; message: Message; continued: boolean; afterExtras: boolean };

/** #announcements only takes posts. */
const FEED_LANES: Lanes = { post: true, send: false };
const CHAT_LANES: Lanes = { post: false, send: true };

const always = () => true;
/** A thread takes replies, and never a post. */
const REPLY_LANES: Lanes = { post: false, send: true };

/** The message a reply answers: in its thread, or an outbox post or send whose thread isn't known yet. */
interface Chosen {
  readonly target: ReplyTarget;
  readonly to: ReplyTo;
}

const excerptOf = (message: Message) =>
  message.local?.body ?? message.body.map(segmentWords).join("");

/** A reply under `message`, which the sample's thread `threadId` shows. */
const replyingTo = (message: Message, threadId: string): Chosen => ({
  target: { kind: "thread", threadId, parentMessageId: message.id },
  to: { name: message.author.name, excerpt: excerptOf(message) },
});

// A conversation, as in Slack: newest at the bottom, the composer riding the keyboard. The composer writes to an
// outbox in memory, which never reaches a server, so the composer and its message states can be seen without one.
// A thread (`thread=1`) replies in its composer. Reply on a message in a chat opens its thread; on a post or send
// still in the outbox, the composer replies to it in place. A poll's choice answers it at once; Answer on a question
// opens its thread with the composer answering it.
export function SampleConversation() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { id, name, thread, reply, answer } = useLocalSearchParams<{
    id: string;
    name?: string;
    thread?: string;
    reply?: string;
    answer?: string;
  }>();
  const inThread = thread === "1";
  const both = !inThread && id === sampleBoth;
  const [lane, setLane] = useState<Lane>("posts");
  const feed = !inThread && (id === sampleFeed || (both && lane === "posts"));
  const title = name ?? sampleConversation.name;
  // "#" only for a chat known to be a group; one this sample doesn't know goes by its name.
  const chat = sampleChat(id) ?? { kind: "comment" as const };
  const shown = inThread ? workspaceWords.thread : chatTitle(chat.kind, title);
  const subtitle = inThread ? null : chatSubtitle(chat, sampleConversation.members);
  // A file's chat opens its page from the header; the page's header comes back here.
  const pagePath = name && !inThread ? pagePathForFile[name] : undefined;
  const [composerHeight, setComposerHeight] = useState(90);
  const list = useRef<LegendListRef>(null);
  const { bar, reveal } = useRevealAboveComposer(list);
  const [pollDrafts] = useState(() => createPollDraftStore());
  const [outbox] = useState(() => createSampleOutbox(demoMode));
  const state = useOutboxState(outbox);
  const writes = useConversationWrites(outbox, true, always);
  const blocked = state ? blockedBy(state, true) : "loading";
  const actions = useLocalActions(writes, blocked !== null);
  const react = useReact(writes, sampleScope);
  const chooser = useChoose(writes, sampleScope.workspaceId);
  // `talk-wakes`'s wakes, shown as a server read's would be, with Try again where the sample's writes aren't blocked.
  const [sampleWakes] = useState(() => createSampleWakes(demoMode));
  useEffect(() => () => sampleWakes.stop(), [sampleWakes]);
  const wakes = useSyncExternalStore(sampleWakes.subscribe, sampleWakes.byMessage);
  const wakeRetries = useSyncExternalStore(sampleWakes.subscribe, sampleWakes.retries);
  const writable = blocked === null;
  // As a server conversation's: the screen still shows the chat it was pressed in, and the outbox, read when called,
  // isn't blocked.
  const showing = useShowing(useVisible());
  const retryWake = useCallback(
    (wake: PhoneChatWake) => {
      const shown = showing();
      sampleWakes.retry(wake, {
        allowed: () => shown() && blockedBy(outbox.state(), true) === null,
        confirm: confirmTryElsewhere,
      });
    },
    [sampleWakes, showing, outbox],
  );
  const wakesFor = (message: Message) => {
    const own = message.local === undefined ? wakes?.get(message.id) : undefined;
    return own ? { wakes: own, wakeRetries, ...(writable ? { onRetryWake: retryWake } : {}) } : {};
  };
  const wakeData = useMemo(
    () => ({ wakes, wakeRetries, writable }),
    [wakes, wakeRetries, writable],
  );
  const read = useMemo(
    () => (inThread ? sampleThreadFor(id, demoMode) : sampleMessagesFor(id, demoMode)),
    [inThread, id],
  );
  const messages = useMemo(
    () => (both ? read.filter((message) => (message.post === true) === (lane === "posts")) : read),
    [both, read, lane],
  );
  // A thread opened to reply to one of its messages, or answer its question, starts with it chosen.
  const [chosen, setChosen] = useState<Chosen | null>(() => {
    const message = inThread && reply ? messages.find((each) => each.id === reply) : undefined;
    return message ? replyingTo(message, id) : null;
  });
  const [answering, setAnswering] = useState<string | null>(inThread ? (answer ?? null) : null);
  const answersByQuestion = useMemo(
    () => (state ? answerRecords(state, sampleScope) : null),
    [state],
  );
  // The sample's messages have no parents, and every one is in #planning's chat or the Porto thread.
  const parentOf = useCallback(
    (messageId: string) => (messages.some((each) => each.id === messageId) ? null : undefined),
    [messages],
  );
  const decisionFor = useCallback(
    (message: Message) => {
      const ask = sampleAsks.get(message.id);
      if (!ask) return null;
      return decisionOf(ask, answersByQuestion?.get(ask.id), (shownId) => {
        const entry = messages.find((each) => each.id === shownId);
        return entry ? { authorName: entry.author.name, body: excerptOf(entry) } : undefined;
      });
    },
    [answersByQuestion, messages],
  );
  // While Answer names a question, the text only ever answers it, as in a live thread: once the question no longer takes
  // an answer, Send stays off until the person cancels Answer or chooses another message.
  const question = useMemo(() => {
    if (answering === null) return null;
    const message = messages.find((each) => each.id === answering);
    const ask = message && sampleAsks.get(message.id);
    const to: ReplyTo = message
      ? { name: message.author.name, excerpt: excerptOf(message), answers: true }
      : UNSHOWN_QUESTION;
    return {
      id: answering,
      target: answerTarget(ask, answersByQuestion?.get(answering), parentOf, false),
      to,
    };
  }, [answering, messages, answersByQuestion, parentOf]);

  const items = useMemo<Item[]>(() => {
    const byMessage = state ? reactionRecords(state, sampleScope) : null;
    const shownMessages = messages.map((message) => {
      const made = withReactions(message, message.reactions ?? [], byMessage?.get(message.id));
      const decision = decisionFor(message);
      return decision ? { ...made, decision } : made;
    });
    const questions = new Set(
      messages.filter((each) => sampleAsks.has(each.id)).map((each) => each.id),
    );
    const rows = state
      ? inThread
        ? threadRows(state, sampleScope, id, new Set())
        : streamRows(state, sampleScope, id, new Set(), questions)
      : [];
    const lanes = new Map(
      read.map((message) => [message.id, message.post ? ("posts" as const) : ("chat" as const)]),
    );
    const local = (both ? laneRows(rows, lane, lanes) : rows).map((row) =>
      localMessage(row, sampleYou),
    );
    if (feed) {
      const now = Date.now();
      const posted = (message: Message) =>
        message.post ? asPost(message, message.title?.map(segmentWords).join(""), now) : message;
      return feedItems(shownMessages.map(posted), local.map(posted));
    }
    return [
      { type: "day", key: "today", label: "Today" },
      ...shownMessages.map((message, index) => {
        const previous = shownMessages[index - 1];
        const continued =
          previous !== undefined &&
          previous.author.id === message.author.id &&
          message.minute - previous.minute <= 5;
        // A follow-up after reactions or a thread link sits a little further away, so it doesn't read as part of them.
        const afterExtras =
          (previous?.reactions?.length ?? 0) > 0 || previous?.replies !== undefined;
        return { type: "message" as const, key: message.id, message, continued, afterExtras };
      }),
      ...local.map((message) => ({
        type: "message" as const,
        key: message.id,
        message,
        continued: false,
        afterExtras: false,
      })),
    ];
  }, [id, inThread, feed, messages, state, decisionFor, both, lane, read]);
  // A post this phone adds goes at the feed's top, so the feed shows it there.
  const localCount = items.filter((item) => item.type === "message" && item.message.local).length;
  const shownLocal = useRef(localCount);
  useEffect(() => {
    if (feed && localCount > shownLocal.current)
      void list.current?.scrollToOffset({ offset: 0, animated: true });
    shownLocal.current = localCount;
  }, [feed, localCount]);

  const answers = useMemo<AnswerActions>(
    () => ({
      blocked: actions.blocked,
      problems: chooser.problems,
      choose: (message, option) => {
        const ask = sampleAsks.get(message.id);
        return ask
          ? chooser.choose(answerPlace(ask, parentOf, { post: false, poll: true }), ask.id, option)
          : Promise.resolve(false);
      },
      answerFreeForm: (message, body) => {
        const ask = sampleAsks.get(message.id);
        return ask
          ? chooser.answerFreeForm(
              answerPlace(ask, parentOf, { post: false, poll: true }),
              ask.id,
              body,
            )
          : Promise.resolve(false);
      },
      decline: (message) => {
        const ask = sampleAsks.get(message.id);
        return ask
          ? chooser.decline(answerPlace(ask, parentOf, { post: false, poll: true }), ask.id)
          : Promise.resolve(false);
      },
      answer: (message) => {
        const ask = sampleAsks.get(message.id);
        if (!ask) return;
        if (inThread) {
          setAnswering(ask.id);
          setChosen(null);
          return;
        }
        router.push({
          pathname: "/chat/[id]",
          params: { id: ask.threadId, thread: "1", answer: ask.id },
        });
      },
    }),
    [actions.blocked, chooser, parentOf, inThread, router],
  );

  const onReply = useCallback(
    (message: Message) => {
      if (inThread) {
        if (!message.local) {
          setChosen(replyingTo(message, id));
          setAnswering(null);
        }
        return;
      }
      const parent = message.replyable;
      if (message.local) {
        if (!parent) return;
        if (parent.threadId !== null)
          router.push({
            pathname: "/chat/[id]",
            params: { id: parent.threadId, thread: "1", reply: parent.messageId },
          });
        else
          setChosen({
            target: {
              kind: "outbox",
              operationId: parent.operationId,
              messageId: parent.messageId,
            },
            to: { name: message.author.name, excerpt: excerptOf(message) },
          });
        return;
      }
      if (message.threadId)
        router.push({
          pathname: "/chat/[id]",
          params: { id: message.threadId, thread: "1", reply: message.id },
        });
    },
    [inThread, id, router],
  );
  const onOpenPost = useCallback(
    (message: Message) => {
      if (message.threadId)
        router.push({
          pathname: "/chat/[id]",
          params: { id: message.threadId, thread: "1", message: message.id },
        });
    },
    [router],
  );
  const onOpenReplies = useCallback(
    (message: Message) => {
      if (message.threadId)
        router.push({ pathname: "/chat/[id]", params: { id: message.threadId, thread: "1" } });
    },
    [router],
  );

  const submit = async (
    kind: "send" | "post" | "reply",
    body: string,
    postTitle: string,
  ): Promise<SubmitOutcome> => {
    if (kind === "reply" && question) {
      const { target } = question;
      const write = target.kind === "answer" ? answerWrite(target.place, question.id, body) : null;
      if (!write) return { kind: "blocked" };
      const outcome = await writes.submit(sampleScope.workspaceId, write);
      if (outcome.kind === "kept" || outcome.kind === "withheld")
        setAnswering((current) => (current === question.id ? null : current));
      return outcome;
    }
    if (kind === "reply") {
      // In a thread with none chosen, the reply goes at the top of the thread.
      const target: ReplyTarget | null =
        chosen?.target ??
        (inThread ? { kind: "thread", threadId: id, parentMessageId: null } : null);
      const next = target && replyWrite(target, body);
      if (!next) return { kind: "blocked" };
      const answered = chosen;
      const outcome = await writes.submit(sampleScope.workspaceId, next.write, next.dependsOn);
      // One whose post or send can't take it stays chosen, with Send off, until the person cancels Reply.
      if (outcome.kind === "kept" || outcome.kind === "withheld")
        setChosen((current) => (current === answered ? null : current));
      return outcome;
    }
    const write = chatWrite(
      kind === "send" ? { kind, streamId: id } : { kind, groupId: id },
      body,
      postTitle,
    );
    return write ? writes.submit(sampleScope.workspaceId, write) : { kind: "blocked" };
  };

  return (
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      <Stack.Screen
        options={{
          title: shown,
          headerTitle: () => (
            <View style={styles.title}>
              <Text style={[styles.name, { color: theme.ink }]} numberOfLines={1}>
                {shown}
              </Text>
              {subtitle ? (
                <Text style={[styles.members, { color: theme.muted }]}>{subtitle}</Text>
              ) : null}
            </View>
          ),
          headerStyle: { backgroundColor: theme.bg },
          headerShadowVisible: true,
          headerTintColor: theme.ink,
          // A file's chat opens its page from the header. It has no "Members and details", which did nothing.
          headerRight: pagePath
            ? () => {
                const openPage = () =>
                  router.push({
                    pathname: "/page",
                    params: { path: pagePath, t0: String(Date.now()) },
                  });
                return Platform.OS === "ios" ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={documentWords.openPage(title)}
                    hitSlop={8}
                    onPress={openPage}
                  >
                    <SymbolView
                      name="doc.text"
                      size={20}
                      weight="medium"
                      tintColor={theme.ink}
                      fallback={null}
                    />
                  </Pressable>
                ) : (
                  <HeaderButton
                    icon={FileText}
                    label={documentWords.openPage(title)}
                    onPress={openPage}
                  />
                );
              }
            : undefined,
        }}
      />
      {both ? (
        <LaneSwitch
          lane={lane}
          onChoose={(next) => {
            setLane(next);
            setChosen(null);
            setAnswering(null);
          }}
        />
      ) : null}
      <PollDrafts value={pollDrafts}>
        <ComposerBar.Provider value={bar}>
          <RevealAboveComposer.Provider value={reveal}>
            <KeyboardAwareLegendList
              key={feed ? "feed" : "chat"}
              ref={list}
              data={items}
              // Wakes and their Try again states change apart from the messages: their rows draw again.
              extraData={wakeData}
              keyExtractor={(item) => item.key}
              getItemType={(item) =>
                feed && item.type === "message" && item.message.post ? "post" : item.type
              }
              estimatedItemSize={64}
              {...(feed
                ? {}
                : { alignItemsAtEnd: true, initialScrollAtEnd: true, maintainScrollAtEnd: true })}
              keyboardOffset={Math.max(0, dockOffset(insets.bottom).opened)}
              keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
              onScrollBeginDrag={
                Platform.OS === "android" ? () => void KeyboardController.dismiss() : undefined
              }
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ paddingBottom: composerHeight + 16 }}
              renderItem={({ item }) =>
                feed && item.type === "message" && item.message.post ? (
                  <PostRow
                    message={item.message}
                    onOpen={onOpenPost}
                    onOpenReplies={onOpenReplies}
                    actions={actions}
                    react={react}
                    onReply={onReply}
                    answers={answers}
                    {...wakesFor(item.message)}
                  />
                ) : item.type === "day" ? (
                  <View style={styles.dayRow}>
                    <Text
                      style={[styles.day, { color: theme.muted, backgroundColor: theme.panel2 }]}
                    >
                      {item.label}
                    </Text>
                  </View>
                ) : (
                  <MessageRow
                    message={item.message}
                    continued={item.continued}
                    afterExtras={item.afterExtras}
                    actions={actions}
                    react={react}
                    onReply={onReply}
                    onOpenReplies={onOpenReplies}
                    answers={answers}
                    {...wakesFor(item.message)}
                  />
                )
              }
            />
            {feed ? null : <JumpToLatest list={list} above={composerHeight} />}
            {both ? (
              <LaneComposers
                lane={lane}
                onLayoutHeight={setComposerHeight}
                render={(which, height) => (
                  <Composer
                    placeholder={chatWords.messageTo(shown)}
                    lanes={which === "posts" ? FEED_LANES : CHAT_LANES}
                    blocked={blocked}
                    problem={null}
                    replies={which === lane && chosen !== null}
                    replyTo={which === lane ? (chosen?.to ?? null) : null}
                    onCancelReply={() => setChosen(null)}
                    onSubmit={submit}
                    onLayoutHeight={height}
                  />
                )}
              />
            ) : (
              <Composer
                placeholder={inThread ? chatWords.reply : chatWords.messageTo(shown)}
                lanes={inThread ? REPLY_LANES : feed ? FEED_LANES : sampleLanes(chat.kind)}
                blocked={blocked}
                problem={null}
                replies={inThread || chosen !== null}
                replyTo={question?.to ?? chosen?.to ?? null}
                closed={question?.target.kind === "closed" ? chatWords.answerClosed : null}
                onCancelReply={() => {
                  setChosen(null);
                  setAnswering(null);
                }}
                onSubmit={submit}
                onLayoutHeight={setComposerHeight}
              />
            )}
          </RevealAboveComposer.Provider>
        </ComposerBar.Provider>
      </PollDrafts>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  // Centred under iOS's bar; Material's top app bar starts its title beside the back arrow.
  title: { alignItems: Platform.OS === "android" ? "flex-start" : "center" },
  name: { fontSize: 17, fontWeight: "600" },
  members: { fontSize: 12 },
  dayRow: { alignItems: "center", paddingTop: 12, paddingBottom: 6 },
  day: {
    fontSize: 12,
    fontWeight: "600",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 11,
    overflow: "hidden",
  },
});
