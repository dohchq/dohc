import {
  chatWords,
  choiceReplyBody,
  noticesWords,
  relativeTime,
} from "@dohc/interface-words/notices";
import {
  extractChatFileReferences,
  extractChatWorkReferenceTokens,
} from "@dohc/workspace-contracts/chat-mentions";
import { answerPlace } from "@dohc/workspace-contracts/conversation";
import { decisionImages, decisionOn, type DecisionCard } from "@dohc/workspace-contracts/canvas";
import { ChevronDown, ExternalLink, Link2 } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { ChatDecisionRecord, ChatMessageRecord } from "../../../ipc/bridgeContract";
import { withErrorWords } from "../../../ipc/errorWords";
import { bridge } from "../../bridge";
import { watchRecords } from "../../lastRows";
import { GhostButton, PrimaryButton, RetryRow, SecondaryButton } from "../../ui/controls";
import { isComposingKey, isSendKey } from "../../ui/keys";
import { PendingState } from "../../ui/PendingState";
import {
  AgentThreadAnswerForm,
  type ThreadAnswerView,
} from "../../workbench/AgentThreadAnswerDialog";
import { AgentName } from "../../workbench/ChatAvatar";
import { ChatMarkdown } from "../../workbench/ChatMarkdown";
import { chatAuthorLabel } from "../../workbench/chatMessages";
import { showMessage } from "../../workbench/chatsOnScreen";
import { changeFileOf, DecisionStatus } from "../../workbench/ChatPosts";
import { roomPollAnswer, takeAnswers } from "../../workbench/MultiPollDock";
import type { TextDraft } from "../../workbench/textDraft";
import { PeekLoading } from "../../workbench/peekSummary";
import { WorkStatus } from "../../workbench/WorkCard";
import { WorkRefDisclosure, WorkRefPeekBody } from "../../workbench/workReferences";
import { useWorkspaceQuery } from "../../workspace/useWorkspaceQuery";
import { useRevisionChange } from "../../workspace/useRevisionChange";
import { useShownWorkspaceId, useWorkspaceSession } from "../../workspace/workspaceSession";
import { createActivityCoalescer } from "../../workspaceActivityCoalescer";
import type { NeedsYouHome, NeedsYouStore } from "./NeedsYou";
import { unsentChatAnswers, type ChatDraft } from "./needsYouDrafts";
import {
  chatQuestionId,
  type ChatQuestion,
  type ThreadQuestion,
  type WaitingQuestion,
} from "./needsYouStack";
import { QuestionAttachments } from "./QuestionAttachments";
import { Comparison } from "./Comparison";

/** Whether another list hides this one for now, so what a card shows can't be seen. */
export const CardBehind = createContext(false);

type CardProps<Question> = {
  scopeId?: string;
  inRoom?: boolean;
  question: Question;
  ended: boolean;
  home: NeedsYouHome;
  store: NeedsYouStore;
  /** Whether the list has the focus, or a control that went away had it. */
  holdsFocus: () => boolean;
};
const NOBODY = [] as const;
type Answer = {
  chosenOption?: string;
  files?: ReturnType<typeof extractChatFileReferences>;
  checkImages?: (replyId: string) => Promise<boolean>;
};

/** A comparison and the review list use the same send lock, drafts and partial-send recovery. */
function useChatAnswer(
  question: Pick<ChatQuestion, "id" | "threadId" | "messageId" | "post" | "channelId">,
  store: NeedsYouStore,
  home: NeedsYouHome,
  ended: boolean,
  room?: string,
) {
  const { workspaceId } = home;
  const { id, threadId, messageId } = question;
  const { drafts, sends, stack } = store;
  const session = useWorkspaceSession();
  const read = useWorkspaceQuery(session, {
    key: JSON.stringify(["needs-you-chat", threadId, messageId, room]),
    load: async (signal) => {
      // A layout can be edited outside dohc. Check where the question lives before
      // reading its contents, including when it has left the list of open questions.
      if (room !== undefined) {
        const listing = await bridge()
          .listChannelThreads({
            workspaceId,
            channelId: room,
            lane: "chat",
          })
          .catch(() => null);
        signal.throwIfAborted();
        // An unavailable membership check must retire the previous result too.
        if (!listing?.threads.some((t) => t.channelId === room && t.id === threadId)) return null;
      }
      const result = await Promise.all([
        bridge().listChatMessages({ workspaceId, threadId }),
        bridge().listChatThreadDecisions({ workspaceId, threadId }),
      ]).catch((error) => {
        // A retry clears the query error before checking access. Retire the old review now.
        if (room !== undefined) return null;
        throw error;
      });
      if (!result) return null;
      const [{ messages }, { decisions }] = result;
      const message = messages.find((each) => each.id === messageId && each.threadId === threadId);
      const decision = decisions.find(
        (each) => each.messageId === messageId && each.threadId === threadId,
      );
      if (!message || message.deletedAtMs !== undefined || !decision) {
        if (room !== undefined) return null;
        throw new Error("The question is no longer in its chat.");
      }
      const parents = new Map(messages.map((each) => [each.id, each.parentMessageId ?? null]));
      const reply =
        decision.resolvedByMessageId &&
        messages.find(
          (m) =>
            m.threadId === threadId &&
            m.id === decision.resolvedByMessageId &&
            m.deletedAtMs === undefined,
        )?.body;
      const attempt = drafts.chat(id).attempt;
      const saved =
        attempt &&
        messages.find(
          (m) =>
            m.threadId === threadId && m.id === attempt.messageId && m.deletedAtMs === undefined,
        );
      return { message, decision, parents, reply, saved };
    },
  });
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.chat(id));
  const selected = draft.option;
  // A control resetting after a partial send must not erase words kept for recovery.
  const setText = (text: string) =>
    drafts.setChat(id, (current) => (current.posted ? current : { ...current, text }));
  function setNote(note: string) {
    if (selected === undefined) return;
    drafts.setChat(id, (current) => {
      const notes = new Map(current.notes);
      if (note) notes.set(selected, note);
      else notes.delete(selected);
      return { ...current, notes: [...notes] };
    });
  }
  const { sending, failure } = useSyncExternalStore(sends.subscribe, () => sends.of(id));
  const asked = room !== undefined && read.error !== null ? undefined : (read.value ?? undefined);
  // The person's own answer, still on its way, also ends the question.
  const resolved = !sending && asked !== undefined && asked.decision.state !== "open";
  const answered = resolved || (ended && !sending);
  useEffect(() => {
    if (resolved) stack.ended(id, true);
    // A saved reply can arrive before the renderer sees the send receipt.
    // Compare IDs so an identical answer from another device can't erase ours.
    const saved = asked?.saved;
    if (sending || !saved || !draft.attempt || draft.posted || saved.id !== draft.attempt.messageId)
      return;
    drafts.setChat(id, (current) =>
      current.attempt?.messageId === saved.id
        ? { ...current, posted: { ...current.attempt, body: saved.body } }
        : current,
    );
    if (resolved && !drafts.written(id)) stack.leave(id);
  }, [resolved, sending, asked, draft, drafts, stack, id]);
  // The list let the question go, or asks it again: its card says how it stands.
  const { retry } = read;
  const wasEnded = useRef(ended);
  useEffect(() => {
    if (wasEnded.current === ended) return;
    wasEnded.current = ended;
    void retry();
  }, [ended, retry]);

  /** `work` gives what went wrong after the answer itself was sent. */
  async function hold(work: () => Promise<string | null>, words: string) {
    const end = sends.begin(id);
    if (!end) return false;
    let failed: string | null = null;
    try {
      failed = await work();
      return true;
    } catch (cause) {
      failed = withErrorWords(words, cause);
      return false;
    } finally {
      end(failed);
    }
  }
  // Marks the question answered with the reply that already saved.
  async function resolve(posted: NonNullable<ChatDraft["posted"]>, who: string) {
    await bridge().resolveChatDecision({
      workspaceId,
      threadId,
      messageId,
      resolvedByMessageId: posted.messageId,
      ...(posted.chosenOption !== undefined ? { chosenOption: posted.chosenOption } : {}),
    });
    // A retry can finish a Room reply while a different draft is still here.
    if (drafts.written(id)) stack.ended(id, true);
    else stack.answered(id, sentTo(who, posted.body));
    return null;
  }
  const NOT_MARKED = "Sent your answer. dohc could not mark the question answered.";
  function answer(body: string, { chosenOption, files = [], checkImages }: Answer = {}) {
    const current = drafts.chat(id);
    if (
      !asked ||
      current.posted ||
      (chosenOption !== undefined && current.comparison && !checkImages)
    )
      return Promise.resolve(false);
    const place = answerPlace(asked.message, (each) => asked.parents.get(each), {
      post: question.post,
      beside: (asked.decision.options?.length ?? 0) > 0,
    });
    const choice = chosenOption === undefined ? {} : { chosenOption };
    return hold(async () => {
      const attempt =
        question.channelId && !question.post
          ? { messageId: `message-${crypto.randomUUID()}`, ...choice }
          : undefined;
      if (checkImages && (!attempt || !(await checkImages(attempt.messageId)))) return null;
      if (attempt) drafts.setChat(id, (current) => ({ ...current, attempt }));
      const result = await bridge().sendChatMessage({
        workspaceId,
        threadId: place.threadId,
        ...(attempt && { messageId: attempt.messageId }),
        body,
        ...(place.parentMessageId ? { parentMessageId: place.parentMessageId } : {}),
        ...(files.length > 0 ? { fileReferences: files } : {}),
        resolves: [{ messageId, ...choice }],
      });
      const open = result.resolveFailures?.find((each) => each.messageId === messageId);
      const winner =
        "resolved" in result
          ? result.resolved?.find((each) => each.messageId === messageId)?.resolvedByMessageId
          : undefined;
      const second = winner !== undefined && winner !== result.message.id;
      if (open || "failure" in result || second) {
        const posted = { messageId: result.message.id, body, ...choice };
        drafts.setChat(id, (current) => ({ ...current, posted }));
        if (open) return withErrorWords(NOT_MARKED, open.failure);
        if ("failure" in result) {
          void retry();
          return withErrorWords(NOT_MARKED, result.failure);
        }
        home.notice("Someone answered this first. Your answer was sent too.");
        if (drafts.written(id)) {
          stack.ended(id, true);
          return null;
        }
      }
      stack.answered(
        id,
        sentTo(chatAuthorLabel(asked.message), body),
        winner === result.message.id ? undefined : "sent-only",
      );
      return null;
    }, "dohc could not send your answer.");
  }
  const answerOption = (option: string, note?: string, checkImages?: Answer["checkImages"]) =>
    answer(choiceReplyBody(option, note), {
      chosenOption: option,
      checkImages,
      files: extractChatFileReferences(note?.trim() ?? ""),
    });
  const markAgain = () => {
    const { posted } = draft;
    if (posted && asked)
      void hold(() => resolve(posted, chatAuthorLabel(asked.message)), NOT_MARKED);
  };
  return {
    read,
    draft,
    selected,
    setText,
    setNote,
    sending,
    unsure: failure !== null || (!!draft.attempt && !draft.posted),
    asked,
    answered,
    markAgain,
    answer,
    answerOption,
    error: failure ?? (draft.posted ? NOT_MARKED : null),
  };
}

/** Only the Room's own question can be answered here. A saved placement
 * remains useful after resolution, when there is no longer a waiting card. */
export function DecisionWidget({
  answers,
  decision,
  channelId,
  store,
  home,
  revision,
  focus,
}: {
  answers: TextDraft;
  decision: DecisionCard["decision"];
  channelId: string;
  store: NeedsYouStore;
  home: NeedsYouHome;
  revision: number;
  focus?: WaitingQuestion;
}) {
  const shown = useShownWorkspaceId();
  const { threadId, messageId } = decision;
  const id = chatQuestionId(threadId, messageId);
  const { stack, drafts } = store;
  const waiting = useSyncExternalStore(stack.subscribe, () =>
    stack
      .view()
      .pending.some(
        (q) => q.kind === "chat" && q.id === id && q.channelId === channelId && !q.post,
      ),
  );
  const { read, asked, draft, setNote, sending, error, unsure, markAgain, answerOption } =
    useChatAnswer(
      { id, threadId, messageId, post: false, channelId },
      store,
      home,
      !waiting,
      channelId,
    );
  useRevisionChange(revision, read.retry);
  const frames = asked && decisionImages(decision, asked.message, asked.decision);
  const movable =
    waiting &&
    !sending &&
    shown === home.workspaceId &&
    frames &&
    asked?.decision.state === "open" &&
    changeFileOf(asked.message) === undefined;
  const saved = useSyncExternalStore(answers.subscribe, answers.get);
  const roomDraft = useMemo(
    () =>
      movable && asked?.decision.options
        ? roomPollAnswer(saved, messageId, asked.decision.options)
        : undefined,
    [movable, asked, messageId, saved],
  );
  useLayoutEffect(() => {
    if (!roomDraft || answers.get() !== saved || drafts.hasChatDraft(id)) return;
    const release = takeAnswers(answers, [messageId]);
    if (drafts.adoptChat(id, roomDraft)) release();
  }, [answers, saved, drafts, id, messageId, roomDraft]);
  if (shown !== home.workspaceId) return null;
  if (read.error !== null || read.value === null)
    return (
      <RetryRow testId="comparison-unread" onRetry={() => void read.retry()}>
        {noticesWords.questionReadFailed}
      </RetryRow>
    );
  if (!asked) return <Loading />;
  const open = () => home.openChat({ channelId, threadId, messageId });
  if (!frames || changeFileOf(asked.message) !== undefined)
    return (
      <div className="cv-empty">
        <p>These images are no longer available together.</p>
        <SecondaryButton onClick={open}>Open in Room</SecondaryButton>
      </div>
    );
  const resolved = asked.decision.state === "resolved";
  const selected = resolved
    ? asked.decision.chosenOption
    : (draft.posted?.chosenOption ?? draft.option);
  const note = draft.notes?.find(([option]) => option === selected)?.[1] ?? "";
  const recovery = resolved && !sending ? unsentChatAnswers(draft) : [];
  return (
    <Comparison
      key={JSON.stringify([home.workspaceId, channelId, id, frames])}
      workspaceId={home.workspaceId}
      questionId={id}
      revision={revision}
      reviewed={draft.comparison}
      resolved={resolved}
      replyId={resolved ? asked.decision.resolvedByMessageId : draft.posted?.messageId}
      frames={frames}
      details={asked.decision.optionDetails}
      question={
        <ChatMarkdown
          body={asked.message.body}
          candidates={NOBODY}
          attachments={asked.message.attachments}
          onOpenPath={home.openPath}
        />
      }
      focus={focus?.id === id ? focus : undefined}
      selected={selected}
      note={note}
      setNote={setNote}
      select={(option, comparison) =>
        drafts.setChat(id, (current) => ({ ...current, option, comparison }))
      }
      open={open}
      sending={sending}
      send={
        waiting && !resolved && !draft.posted && !roomDraft
          ? (option, checkImages) => void answerOption(option, note, checkImages)
          : undefined
      }
    >
      {resolved ? (
        <>
          <p role="status" className="cv-compare-reply" data-testid="comparison-reply">
            {asked.reply ?? endedWords(asked.decision)}
          </p>
          {recovery.length > 0 && (
            <Ended
              label="Close"
              written={recovery}
              unsure={unsure}
              next={() => (stack.holds(id) ? stack.leave(id) : drafts.clear(id))}
            >
              {endedWords(asked.decision)}
            </Ended>
          )}
        </>
      ) : (
        <>
          {!waiting && !sending && <p>Answer this question in Room.</p>}
          {roomDraft && !draft.posted && <p>Finish your draft in Room.</p>}
          {error && (
            <p role="alert" className="cv-needs-failure">
              {error}
            </p>
          )}
          {draft.posted && waiting && (
            <SecondaryButton disabled={sending} onClick={markAgain}>
              {noticesWords.tryAgain}
            </SecondaryButton>
          )}
        </>
      )}
    </Comparison>
  );
}

/** A message that asked for a decision, answered where the Room would answer it. */
export function ChatQuestionCard({
  question,
  inRoom,
  scopeId,
  chatRevision,
  ended,
  home,
  store,
  holdsFocus,
}: CardProps<ChatQuestion> & { chatRevision: number | null }) {
  const { id, threadId, messageId } = question;
  const { drafts, stack } = store;
  const canvas = home.canvasOf({ channelId: question.channelId });
  const placed =
    !question.post && question.channelId && canvas?.cards
      ? decisionOn(canvas.cards, question)
      : undefined;
  const shown = useShownWorkspaceId();
  const behind = useContext(CardBehind);
  const {
    read,
    draft,
    selected,
    setText,
    setNote,
    sending,
    unsure,
    asked,
    answered,
    markAgain,
    answer,
    answerOption,
    error,
  } = useChatAnswer(
    question,
    store,
    home,
    ended,
    placed ? (question.channelId ?? undefined) : undefined,
  );
  useRevisionChange(chatRevision ?? 0, () => {
    if (placed) void read.retry();
  });
  const answerWritten = (body: string) => answer(body, { files: extractChatFileReferences(body) });

  // A placed question has exactly one way to choose an image, whether the
  // person is on its canvas, in another canvas's review list or in the Room.
  const frames = placed && asked && decisionImages(placed.decision, asked.message, asked.decision);
  const note = draft.notes?.find(([option]) => option === selected)?.[1] ?? "";
  const openInRoom =
    canvas &&
    question.channelId &&
    !ended &&
    !draft.posted &&
    asked?.decision.state === "open" &&
    read.error === null &&
    // Refresh a placed question in place so unrelated activity doesn't close an open preview.
    (!!placed || !read.pending);
  const options = asked?.decision.options?.length ?? 0;
  // A Room applies the change and answers with it. Words alone would mark it answered and change nothing.
  const change = !answered && asked !== undefined && changeFileOf(asked.message) !== undefined;
  const showImages = placed && !change && !behind && shown === home.workspaceId;
  const stage = (option?: string, comparison?: string) =>
    drafts.setChat(id, (current) => ({ ...current, option, comparison }));
  const withChoices = (controls: ReactNode) =>
    frames && asked ? (
      <Comparison
        key={JSON.stringify([home.workspaceId, id, frames])}
        workspaceId={home.workspaceId}
        questionId={id}
        revision={chatRevision ?? 0}
        reviewed={draft.comparison}
        resolved={false}
        frames={frames}
        details={asked.decision.optionDetails}
        selected={selected}
        note={note}
        setNote={setNote}
        select={stage}
        cancel={() => stage()}
        sending={sending}
        send={
          !ended && asked.decision.state === "open"
            ? (option, checkImages) => void answerOption(option, note, checkImages)
            : undefined
        }
      >
        {controls}
      </Comparison>
    ) : (
      <>
        <p role="alert">These images are no longer available together.</p>
        {controls}
      </>
    );
  const chat = {
    label: canvas ? "Open in Room" : "Open chat",
    onOpen: () => home.openChat({ channelId: question.channelId, threadId, messageId }),
  };
  return (
    <Card
      shows={
        asked === undefined && !(ended && (read.error !== null || read.value === null))
          ? "loading"
          : answered
            ? "ended"
            : draft.posted
              ? "posted"
              : "question"
      }
      holdsFocus={holdsFocus}
      from={canvas?.id === scopeId ? undefined : canvas?.title}
      askedAtMs={question.askedAtMs}
      who={asked && <Author message={asked.message} />}
      open={change || inRoom ? undefined : chat}
      skip={answered || inRoom ? undefined : () => stack.skip(id)}
      busy={sending}
      messageId={messageId}
    >
      {asked ? (
        <>
          <QuestionText
            message={asked.message}
            home={home}
            revision={openInRoom ? chatRevision : null}
            comparison={showImages && frames ? placed.decision : undefined}
          />
          {asked.message.work && <WorkStatus testIdPrefix="needs-you" work={asked.message.work} />}
          {answered ? (
            <Ended written={unsentChatAnswers(draft)} unsure={unsure} next={() => stack.leave(id)}>
              {endedWords(asked.decision)}
            </Ended>
          ) : draft.posted ? (
            <SecondaryButton
              size="compact"
              disabled={sending}
              data-first-focus
              data-testid="needs-you-mark-again"
              onClick={markAgain}
            >
              {noticesWords.tryAgain}
            </SecondaryButton>
          ) : change ? (
            <div className="cv-needs-line">
              <p>This change can only be applied in its chat.</p>
              <SecondaryButton size="compact" data-testid="needs-you-change" onClick={chat.onOpen}>
                {chat.label}
              </SecondaryButton>
            </div>
          ) : options > 0 ? (
            <DecisionStatus
              decision={asked.decision}
              testIdPrefix="needs-you"
              unlabelled
              sending={sending}
              selectedOption={selected}
              requireChoice={!!draft.comparison}
              onSelectOption={stage}
              withChoices={showImages ? withChoices : undefined}
              otherDraft={draft.text}
              // Cancelling a selected choice must leave the hidden custom reply alone.
              onOtherDraftChange={selected === undefined ? setText : undefined}
              note={{
                text: note,
                onChange: setNote,
              }}
              onAnswerOption={placed ? undefined : answerOption}
              onFreeForm={answerWritten}
              onDecline={() => answer(chatWords.declineBody)}
            />
          ) : (
            <WrittenAnswer
              text={draft.text}
              sending={sending}
              onChange={setText}
              onSend={(body) => void answerWritten(body)}
            />
          )}
          {!answered && error && (
            <p role="alert" data-testid="needs-you-failure" className="cv-needs-failure">
              {error}
            </p>
          )}
        </>
      ) : read.error !== null || read.value === null ? (
        ended ? (
          <Ended written={unsentChatAnswers(draft)} unsure={unsure} next={() => stack.leave(id)}>
            This question no longer needs an answer.
          </Ended>
        ) : (
          <RetryRow testId="needs-you-unread" onRetry={() => void read.retry()}>
            {noticesWords.questionReadFailed}
          </RetryRow>
        )
      ) : (
        <Loading />
      )}
    </Card>
  );
}

/** The question's own work chips disclose one source here. Only the open chip reads anything. */
function QuestionText({
  message,
  home,
  revision,
  comparison,
}: {
  message: ChatMessageRecord;
  home: NeedsYouHome;
  revision: number | null;
  comparison?: DecisionCard["decision"];
}) {
  const workspaceId = useShownWorkspaceId();
  const behind = useContext(CardBehind);
  const text = (
    <ChatMarkdown
      body={message.body}
      candidates={NOBODY}
      attachments={message.attachments}
      testId="needs-you-question"
      onOpenPath={home.openPath}
    />
  );
  if (behind || revision === null || workspaceId !== home.workspaceId) return text;
  return (
    <>
      {message.body.includes("@[work:") ? (
        <QuestionLinks workspaceId={workspaceId} body={message.body} revision={revision}>
          {text}
        </QuestionLinks>
      ) : (
        text
      )}
      <QuestionAttachments
        message={
          comparison
            ? {
                ...message,
                attachments: message.attachments?.filter(
                  (file) =>
                    !comparison.images.some((image) => image.attachmentId === file.attachmentId),
                ),
              }
            : message
        }
        workspaceId={workspaceId}
        onOpenPath={home.openPath}
      />
    </>
  );
}

function QuestionLinks({
  workspaceId,
  body,
  revision,
  children,
}: {
  workspaceId: string;
  body: string;
  revision: number;
  children: ReactNode;
}) {
  const id = useId();
  const [selected, select] = useState<string | null>(null);
  const references = useMemo(
    () => [...new Set(extractChatWorkReferenceTokens(body).map((token) => token.reference))],
    [body],
  );
  function disclose(reference: string) {
    const expanded = reference === selected;
    const number = references.indexOf(reference) + 1;
    return (
      <button
        type="button"
        className="cv-needs-link"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={() => select(expanded ? null : reference)}
      >
        <Link2 size={13} aria-hidden />
        {references.length > 1 ? `Details ${number}` : "Details"}
        <ChevronDown size={12} aria-hidden />
      </button>
    );
  }
  return (
    <>
      <WorkRefDisclosure.Provider value={disclose}>{children}</WorkRefDisclosure.Provider>
      {selected && references.includes(selected) && (
        <div
          key={selected}
          id={id}
          className="cv-needs-details"
          role="region"
          aria-label="Linked work"
          aria-live="polite"
        >
          <ExpandedWork workspaceId={workspaceId} reference={selected} revision={revision} />
        </div>
      )}
    </>
  );
}

function ExpandedWork({
  workspaceId,
  reference,
  revision,
}: {
  workspaceId: string;
  reference: string;
  revision: number;
}) {
  const [stale, setStale] = useState(false);
  useLayoutEffect(() => {
    // A Collection can change without workspace activity. Retire the old read immediately,
    // including any fields the person can no longer see, and read once after a burst of saves.
    const refresh = createActivityCoalescer(() => setStale(false));
    const stop = watchRecords(workspaceId, () => {
      setStale(true);
      refresh.schedule();
    });
    return () => {
      stop();
      refresh.cancel();
    };
  }, [workspaceId]);
  return stale ? (
    <PeekLoading />
  ) : (
    <WorkRefPeekBody key={revision} inline workspaceId={workspaceId} reference={reference} />
  );
}

const sentTo = (who: string, answer: string) =>
  `Sent to ${who}${answer.trim() ? `: ${answer.trim()}` : ""}`;

const endedWords = (decision: ChatDecisionRecord) =>
  decision.chosenOption
    ? `Already answered: ${decision.chosenOption}`
    : decision.state === "resolved"
      ? "This question was already answered."
      : "This question no longer needs an answer.";

/** A question box in T3 Code, answered there from here. dohc keeps no copy of it. */
export function ThreadQuestionCard({
  question,
  inRoom,
  scopeId,
  ended,
  home,
  store,
  holdsFocus,
}: CardProps<ThreadQuestion>) {
  const { workspaceId } = home;
  const { id, source, title, requestId } = question;
  const { drafts, sends, stack } = store;
  const { sending, failure: unsent } = useSyncExternalStore(sends.subscribe, () => sends.of(id));
  const answers = useSyncExternalStore(drafts.subscribe, () => drafts.thread(id));
  const [view, setView] = useState<ThreadAnswerView>("loading");
  // Its list let it go and T3 Code can't be asked about it, as when its widget was unlinked.
  const gone = ended && (requestId === null || view === "unread");
  const over = gone || view === "already-answered" || view === "closed";
  // A send that failed goes back to its button from anywhere in the list, and from nowhere else.
  const inList = useCallback(
    () => holdsFocus() || !!document.activeElement?.closest('[data-testid="needs-you-card"]'),
    [holdsFocus],
  );
  const settled = requestId !== null && over;
  const surely = view === "already-answered";
  useEffect(() => {
    if (settled) stack.ended(id, surely);
  }, [settled, surely, stack, id]);
  const shows = over ? "ended" : view === "form" ? "question" : "loading";
  const [failure, setFailure] = useState<string | null>(null);
  const canvas = source.from === "widget" ? home.canvasOf({ canvasId: source.canvasId }) : null;
  async function openInTool() {
    setFailure(null);
    try {
      if (source.from === "widget") {
        const { canvasId, linkId, childId } = source;
        await bridge().openCanvasThread({
          workspaceId,
          canvasId,
          linkId,
          ...(childId ? { childId } : {}),
        });
      } else await bridge().openAgentThread({ workspaceId, agentId: source.agentId });
    } catch (cause) {
      setFailure(withErrorWords("Could not open T3 Code.", cause));
    }
  }
  const target =
    source.from === "widget"
      ? {
          canvasTarget: {
            canvasId: source.canvasId,
            linkId: source.linkId,
            ...(source.childId ? { childId: source.childId } : {}),
          },
        }
      : { agentId: source.agentId };
  return (
    <Card
      shows={shows}
      holdsFocus={holdsFocus}
      from={canvas?.id === scopeId ? undefined : canvas?.title}
      askedAtMs={question.askedAtMs}
      who={title}
      open={
        source.from === "widget" && canvas
          ? { label: "Open canvas", onOpen: () => home.openWidget(source) }
          : undefined
      }
      tool={requestId === null && !ended ? undefined : () => void openInTool()}
      skip={over || inRoom ? undefined : () => stack.skip(id)}
      busy={sending}
    >
      {!over && source.from === "widget" && (
        <JustBefore workspaceId={workspaceId} source={source} />
      )}
      {gone ? (
        <Ended
          written={[...answers.values()].map(({ text }) => text.trim()).filter(Boolean)}
          unsure={unsent !== null}
          next={() => stack.leave(id)}
        >
          This no longer waits for you.
        </Ended>
      ) : requestId === null ? (
        <div className="cv-needs-line">
          <p>This one can only be answered in T3 Code.</p>
          <SecondaryButton
            size="compact"
            data-testid="needs-you-tool"
            onClick={() => void openInTool()}
          >
            <ExternalLink size={12} aria-hidden />
            Open in T3 Code
          </SecondaryButton>
        </div>
      ) : (
        <AgentThreadAnswerForm
          {...target}
          workspaceId={workspaceId}
          agentName={title}
          tool="T3 Code"
          requestId={requestId}
          asked={!ended}
          drafts={answers}
          onDraftsChange={(change) => drafts.setThread(id, change)}
          onOpenInTool={() => void openInTool()}
          sending={sending}
          failure={unsent}
          holdsFocus={inList}
          // Told also when the list closed before T3 Code took the answer.
          onAnswering={(words) => {
            const end = sends.begin(id);
            return (taken, wrong) => {
              if (taken) stack.answered(id, sentTo(title, words));
              end?.(wrong);
            };
          }}
          onLeave={() => {
            stack.ended(id, surely);
            stack.leave(id);
          }}
          onView={setView}
        />
      )}
      {failure && (
        <p role="alert" data-testid="needs-you-failure" className="cv-needs-failure">
          {failure}
        </p>
      )}
    </Card>
  );
}

/** What the agent said last, so a question such as "Delete the old ones?" makes sense here. dohc keeps no copy. */
function JustBefore({
  workspaceId,
  source: { canvasId, linkId, childId },
}: {
  workspaceId: string;
  source: Extract<ThreadQuestion["source"], { from: "widget" }>;
}) {
  const target = { workspaceId, canvasId, linkId, ...(childId ? { childId } : {}) };
  const { value } = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify(["needs-you-before", target]),
    load: () => bridge().readCanvasThread(target),
  });
  const last = value && "messages" in value ? value.messages.at(-1) : undefined;
  const text = last?.author === "agent" ? last.text.trim() : "";
  const box = useRef<HTMLDivElement>(null);
  // The end of a long message is what leads to the question.
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  if (!text) return null;
  return (
    <div
      ref={box}
      role="group"
      aria-label="What the agent said before asking"
      data-testid="needs-you-before"
      className="cv-needs-before"
    >
      {text}
      {last?.truncated && "…"}
    </div>
  );
}

/** A Room already answers its own messages. Only a private agent request or
 * an answer begun in quick review needs that same form inside the widget. */
export function RoomAnswer({
  question,
  store,
  home,
  close,
  revision,
}: {
  revision: number;
  question: ChatQuestion | ThreadQuestion;
  store: NeedsYouStore;
  home: NeedsYouHome;
  close: () => void;
}) {
  const { stack } = store;
  const root = useRef<HTMLDivElement>(null);
  const waiting = useSyncExternalStore(stack.subscribe, () =>
    stack.view().pending.some((q) => q.id === question.id),
  );
  const { id } = question;
  const { sending, failure } = useSyncExternalStore(store.sends.subscribe, () =>
    store.sends.of(id),
  );
  const finished = !waiting && !sending;
  const recovering = finished && stack.holds(id) && store.drafts.written(id);
  const holdsFocus = useCallback(() => document.activeElement === root.current, []);
  const back = () => {
    const panel = root.current;
    if (
      panel?.contains(document.activeElement) ||
      (panel && document.activeElement === document.body)
    )
      panel
        .closest(".cv-card")
        ?.querySelector<HTMLElement>(".cv-grip")
        ?.focus({ preventScroll: true });
    close();
  };
  useLayoutEffect(() => {
    if (finished && !recovering) return back();
    if (
      !waiting &&
      document.activeElement !== document.body &&
      !root.current?.contains(document.activeElement)
    )
      return;
    root.current?.focus({ preventScroll: true });
    if (root.current) focusAnswer(root.current);
  }, [finished, recovering, question]);
  useLayoutEffect(() => {
    if (sending && root.current?.contains(document.activeElement))
      root.current.focus({ preventScroll: true });
  }, [sending]);
  const props = {
    home,
    store,
    holdsFocus,
    ended: false,
    inRoom: true,
    scopeId:
      question.kind === "chat" ? home.canvasOf({ channelId: question.channelId })?.id : undefined,
  };
  return (
    <div
      ref={root}
      tabIndex={-1}
      className="cv-room-answer"
      onBlur={(event) => {
        if (!event.relatedTarget && event.target.matches(":disabled") && document.hasFocus())
          root.current?.focus({ preventScroll: true });
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !isComposingKey(event)) {
          event.preventDefault();
          event.stopPropagation();
          back();
        }
      }}
    >
      <GhostButton className="self-start" onClick={back}>
        Back to Room
      </GhostButton>
      {recovering ? (
        <Ended
          written={
            question.kind === "chat"
              ? unsentChatAnswers(store.drafts.chat(id))
              : [...store.drafts.thread(id).values()].map((a) => a.text.trim()).filter(Boolean)
          }
          unsure={
            failure !== null ||
            (question.kind === "chat" &&
              !!store.drafts.chat(id).attempt &&
              !store.drafts.chat(id).posted)
          }
          next={() => {
            stack.leave(id);
            back();
          }}
          label="Close"
        >
          This no longer waits for you.
        </Ended>
      ) : question.kind === "chat" ? (
        <ChatQuestionCard {...props} question={question} chatRevision={revision} />
      ) : (
        <ThreadQuestionCard {...props} question={question} />
      )}
    </div>
  );
}

/** Also used when a badge changes the scope but leaves the same question mounted. */
export function focusAnswer(root: HTMLElement) {
  const first = (selector: string) => root.querySelector<HTMLElement>(selector);
  const answer =
    first("[data-first-focus]") ??
    first("[data-testid$=poll-other-input], [data-testid$=poll-note]") ??
    first("[data-testid$=poll-option], .cv-compare-choice, textarea, input");
  if (!answer) return;
  answer.focus({ preventScroll: true });
  // Pictures can put the first choice below a short Room. Reveal just
  // that choice in the answer body, leaving the canvas where it was.
  if (answer === document.activeElement && answer.closest(".cv-room-answer")) {
    const nearest = { block: "nearest", container: "nearest" } as const;
    answer.scrollIntoView?.(nearest);
  }
}

function Card(props: {
  shows: "loading" | "question" | "posted" | "ended";
  holdsFocus: () => boolean;
  who: ReactNode;
  from?: string;
  askedAtMs: number;
  open?: { label: string; onOpen: () => void };
  tool?: () => void;
  skip?: () => void;
  busy?: boolean;
  /** The chat message on show, so its Notice counts as read. */
  messageId?: string;
  children: ReactNode;
}) {
  const card = useRef<HTMLElement>(null);
  const { shows, busy, holdsFocus, messageId } = props;
  const read = shows !== "loading";
  const behind = useContext(CardBehind);
  useEffect(() => {
    if (messageId && read && !behind && card.current) return showMessage(messageId, card.current);
  }, [messageId, read, behind]);
  // Focus goes on to the next question's first control when the list has it, so answering needs no mouse. Those
  // controls only mark a choice or move on. None sends.
  useLayoutEffect(() => {
    // Its controls are off while an answer is on its way, so focus comes back when that fails.
    if (shows === "loading" || busy || !holdsFocus()) return;
    if (card.current) focusAnswer(card.current);
  }, [shows, busy, holdsFocus]);
  return (
    <article ref={card} data-testid="needs-you-card">
      <div className="cv-needs-from">
        <strong>{props.who}</strong>
        {props.from && <span title={props.from}>{props.from}</span>}
        <time dateTime={new Date(props.askedAtMs).toISOString()}>
          {relativeTime(props.askedAtMs)}
        </time>
      </div>
      <div className="cv-needs-body">{props.children}</div>
      {(props.open || props.tool || props.skip) && (
        <footer>
          {props.open && (
            <GhostButton data-testid="needs-you-open" onClick={props.open.onOpen}>
              {props.open.label}
            </GhostButton>
          )}
          {props.tool && (
            <GhostButton data-testid="needs-you-open-tool" onClick={props.tool}>
              Open in T3 Code
            </GhostButton>
          )}
          {props.skip && (
            <GhostButton
              className="ml-auto"
              data-testid="needs-you-skip"
              disabled={props.busy}
              onClick={props.skip}
            >
              {noticesWords.skip}
            </GhostButton>
          )}
        </footer>
      )}
    </article>
  );
}

function Author({ message }: { message: ChatMessageRecord }) {
  return (
    <AgentName
      kind={message.authorKind}
      presentation={message.presentation}
      linkAgent={message.linkAgent === true}
    >
      {chatAuthorLabel(message)}
    </AgentName>
  );
}

const Loading = () => (
  <div className="cv-needs-loading">
    <PendingState testId="needs-you-loading" label="Loading the question…" />
  </div>
);

/** A question that stopped waiting. It stays until the person moves on, with anything they had written. */
export function Ended(props: {
  label?: string;
  written: string[];
  unsure: boolean;
  next: () => void;
  children: ReactNode;
}) {
  return (
    <div className="cv-needs-ended" data-testid="needs-you-ended">
      <p role="status">{props.children}</p>
      {props.written.length > 0 && (
        <>
          <p>{props.unsure ? noticesWords.answerMaybeNotSent : noticesWords.answerNotSent}</p>
          {props.written.map((answer, index) => (
            <blockquote key={index}>{answer}</blockquote>
          ))}
        </>
      )}
      <SecondaryButton
        size="compact"
        data-first-focus
        data-testid="needs-you-next"
        onClick={props.next}
      >
        {props.label ?? "Next"}
      </SecondaryButton>
    </div>
  );
}

function WrittenAnswer(props: {
  text: string;
  sending: boolean;
  onChange: (text: string) => void;
  onSend: (body: string) => void;
}) {
  const [missing, setMissing] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  function send() {
    if (props.sending) return;
    const body = props.text.trim();
    if (body) return props.onSend(body);
    setMissing(true);
    field.current?.focus();
  }
  return (
    <form
      className="cv-needs-written"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <textarea
        ref={field}
        rows={2}
        data-testid="needs-you-answer"
        aria-label={chatWords.yourOwnAnswer}
        aria-invalid={missing || undefined}
        aria-describedby={missing ? id : undefined}
        placeholder={chatWords.writeYourOwnAnswer}
        value={props.text}
        disabled={props.sending}
        onChange={(event) => {
          setMissing(false);
          props.onChange(event.target.value);
        }}
        onKeyDown={(event) => {
          if (isComposingKey(event) || !isSendKey(event) || event.repeat) return;
          event.preventDefault();
          send();
        }}
      />
      {missing && (
        <p id={id} role="alert" className="cv-needs-failure">
          {chatWords.writeAnswerFirst}
        </p>
      )}
      <PrimaryButton
        size="compact"
        type="submit"
        data-testid="needs-you-send"
        disabled={props.sending}
      >
        {props.sending ? "Sending…" : chatWords.sendAnswer}
      </PrimaryButton>
    </form>
  );
}
