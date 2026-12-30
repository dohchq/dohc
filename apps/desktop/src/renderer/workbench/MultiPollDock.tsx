import { chatWords, choiceReplyBody } from "@dohc/interface-words/notices";
import { ChevronDown, ChevronLeft, ChevronRight, CircleHelp } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { z } from "zod";
import {
  CHAT_RESOLVES_MAX,
  type ChatDecisionRecord,
  type ChatMessageRecord,
  type ChatResolveTarget,
} from "../../ipc/bridgeContract";
import {
  FieldError,
  GhostButton,
  IconButton,
  PrimaryButton,
  SecondaryButton,
} from "../ui/controls";
import { isComposingKey } from "../ui/keys";
import { PollChoiceRow, PollOptions } from "./ChatPosts";
import type { TextDraft } from "./textDraft";
import { useToastsAbove } from "./toastClearance";

export interface BatchPollItem {
  message: ChatMessageRecord;
  decision: ChatDecisionRecord;
}

export interface BatchPollDraft {
  mode: "option" | "other";
  option?: string;
  text: string;
}

// Keep the person's words and option positions. Switching away from a
// choice hides its note, including from the send path, until it is picked again.
const ChoiceIndex = z.number().int().nonnegative();
const UnsentAnswer = z.object({
  choice: z.union([ChoiceIndex, z.literal("other")]).optional(),
  notes: z.record(z.string().regex(/^\d+$/), z.string()),
  other: z.string(),
  // The reply may reach disk before the decision or its acknowledgement.
  attempt: z
    .object({
      messageId: z.string(),
      chosenOption: z.string().optional(),
      replyRoot: z.string().optional(),
    })
    .optional(),
});
type UnsentAnswer = z.infer<typeof UnsentAnswer>;

// Older Rooms kept just the active answer in one text field.
const LegacyAnswer = z
  .object({ text: z.string(), choice: ChoiceIndex.optional() })
  .transform(({ text, choice }): UnsentAnswer => ({
    choice: choice ?? "other",
    notes: choice !== undefined && text ? { [choice]: text } : {},
    other: choice === undefined ? text : "",
  }));
const UnsentAnswers = z.record(z.string(), z.union([UnsentAnswer, LegacyAnswer]));
function readAnswers(saved: string): z.infer<typeof UnsentAnswers> {
  try {
    return UnsentAnswers.parse(JSON.parse(saved));
  } catch {
    return {};
  }
}
const saveAnswers = (answers: TextDraft, next: z.infer<typeof UnsentAnswers>) =>
  answers.set(Object.keys(next).length > 0 ? JSON.stringify(next) : "");

// A phone can resolve the poll while this Room is closed. Keep the words
// attached to their options, even those hidden by a later selection.
export function writtenPollAnswers(
  draft: UnsentAnswer | undefined,
  options: readonly string[] = [],
) {
  if (!draft) return [];
  const words: string[] = [];
  for (const [index, note] of Object.entries(draft.notes)) {
    if (!note.trim()) continue;
    const label = options[Number(index)];
    words.push(label ? choiceReplyBody(label, note) : note);
  }
  if (draft.other.trim()) words.push(draft.other);
  return words;
}

// Once a poll has a comparison, both views use the same answer. Preserve
// notes on the other options without ever adding them to the selected reply.
export function roomPollAnswer(saved: string, messageId: string, options: readonly string[]) {
  if (!saved) return;
  const answer = readAnswers(saved)[messageId];
  if (!answer) return;
  const { choice, notes, other } = answer;
  const entries: [string, string][] = [];
  options.forEach((option, i) => {
    const note = notes[i];
    if (note) entries.push([option, note]);
  });
  if (typeof choice !== "number" && !other && !entries.length) return;
  return {
    option: typeof choice === "number" ? options[choice] : undefined,
    text: other,
    notes: entries,
  };
}

function openDrafts(
  saved: z.infer<typeof UnsentAnswers>,
  decisionsByMessage: ReadonlyMap<string, ChatDecisionRecord>,
): Map<string, BatchPollDraft> {
  const open = new Map<string, BatchPollDraft>();
  for (const [messageId, { choice, notes, other }] of Object.entries(saved)) {
    const decision = decisionsByMessage.get(messageId);
    if (decision?.state !== "open" || choice === undefined) continue;
    if (choice === "other") {
      open.set(messageId, { mode: "other", text: other });
    } else {
      const option = decision.options?.[choice];
      if (option !== undefined)
        open.set(messageId, { mode: "option", option, text: notes[choice] ?? "" });
    }
  }
  return open;
}

// One reply can answer several questions. Record its ID before leaving the
// renderer so a restart can match each question to the same saved reply.
export function beginPollSend(
  answers: TextDraft,
  targets: readonly ChatResolveTarget[],
  replyId: string,
  replyRoot?: string,
) {
  const next = readAnswers(answers.get());
  for (const { messageId, chosenOption } of targets) {
    const draft = next[messageId] ?? { notes: {}, other: "" };
    next[messageId] = { ...draft, attempt: { messageId: replyId, chosenOption, replyRoot } };
  }
  saveAnswers(answers, next);
}

// Clears the answers a send took, once it saved. The Room may have closed and
// opened again by then, so one written since stays.
export function takeAnswers(answers: TextDraft, messageIds: readonly string[]): () => void {
  const sent = readAnswers(answers.get());
  return () => {
    const next = readAnswers(answers.get());
    for (const id of messageIds)
      if (JSON.stringify(next[id]) === JSON.stringify(sent[id])) delete next[id];
    saveAnswers(answers, next);
  };
}

export interface FormattedBatchPollReply {
  body: string;
  resolves: ChatResolveTarget[];
  userNotesText: string;
}

export const DECLINE_POLL_BODY = chatWords.declineBody;

const DOCK_INSET = {
  stream: "mx-5 mb-2 mt-1",
  narrow: "mx-3 mb-2 mt-1",
} as const;

export const isBatchDraftAnswered = (draft: BatchPollDraft | undefined): boolean =>
  draft !== undefined &&
  (draft.mode === "option" ? draft.option !== undefined : draft.text.trim().length > 0);

export const isBatchDraftIncompleteOther = (draft: BatchPollDraft | undefined): boolean =>
  draft?.mode === "other" && draft.text.trim().length === 0;

export interface StickyBatchAnchor {
  threadId: string;
  anchorId: string;
  fromCreatedAtMs: number;
}

function openTopLevelPolls(
  messages: readonly ChatMessageRecord[],
  decisionsByMessage: ReadonlyMap<string, ChatDecisionRecord>,
  isExcluded: (message: ChatMessageRecord) => boolean = () => false,
): Array<{ index: number; item: BatchPollItem }> {
  const open: Array<{ index: number; item: BatchPollItem }> = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.parentMessageId || message.deletedAtMs !== undefined || isExcluded(message))
      continue;
    const decision = decisionsByMessage.get(message.id);
    if (!decision || decision.state !== "open" || (decision.options?.length ?? 0) === 0) continue;
    open.push({ index, item: { message, decision } });
  }
  return open;
}

function isHumanPost(message: ChatMessageRecord, threadId: string): boolean {
  return (
    message.threadId === threadId &&
    !message.parentMessageId &&
    message.deletedAtMs === undefined &&
    message.authorKind === "human"
  );
}

function stickyBatchPolls(
  messages: readonly ChatMessageRecord[],
  open: readonly { index: number; item: BatchPollItem }[],
  sticky: StickyBatchAnchor,
): BatchPollItem[] {
  const anchorIndex = messages.findIndex((message) => message.id === sticky.anchorId);
  const nextHuman = messages.findIndex(
    (message, index) =>
      isHumanPost(message, sticky.threadId) &&
      (anchorIndex >= 0 ? index > anchorIndex : message.createdAtMs >= sticky.fromCreatedAtMs),
  );
  return open
    .filter(
      ({ index, item }) =>
        item.message.threadId === sticky.threadId &&
        (anchorIndex >= 0
          ? index >= anchorIndex
          : item.message.createdAtMs >= sticky.fromCreatedAtMs) &&
        (nextHuman === -1 || index < nextHuman),
    )
    .map(({ item }) => item)
    .slice(0, CHAT_RESOLVES_MAX);
}

function latestBatchPolls(
  messages: readonly ChatMessageRecord[],
  open: readonly { index: number; item: BatchPollItem }[],
): BatchPollItem[] {
  const threadId = open.at(-1)?.item.message.threadId;
  if (!threadId) return [];
  const lastHuman = messages.findLastIndex((message) => isHumanPost(message, threadId));
  return open
    .filter(({ index, item }) => item.message.threadId === threadId && index > lastHuman)
    .map(({ item }) => item)
    .slice(0, CHAT_RESOLVES_MAX);
}

export function nextUnansweredPollId(
  polls: readonly BatchPollItem[],
  drafts: ReadonlyMap<string, BatchPollDraft>,
  currentId: string,
): string | null {
  const start = polls.findIndex((poll) => poll.message.id === currentId);
  if (start === -1) return null;
  for (let offset = 1; offset < polls.length; offset += 1) {
    const candidate = polls[(start + offset) % polls.length]!;
    if (!isBatchDraftAnswered(drafts.get(candidate.message.id))) return candidate.message.id;
  }
  return null;
}

const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/;
const SCANNER_FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

const indentLines = (text: string, width: number) => {
  const pad = " ".repeat(width);
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? `${pad}${line}` : ""))
    .join("\n");
};

function openingFence(line: string): { char: string; len: number } | null {
  const match = OPEN_FENCE_RE.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  if (marker[0] === "`" && match[2]!.includes("`")) return null;
  return { char: marker[0]!, len: marker.length };
}

function closeUnmatchedFence(text: string): string {
  let markdownOpen: { char: string; len: number } | null = null;
  let scannerOpen: { char: string; len: number } | null = null;
  for (const line of text.split("\n")) {
    if (!markdownOpen) {
      markdownOpen = openingFence(line);
    } else {
      const close = CLOSE_FENCE_RE.exec(line)?.[1];
      if (close && close[0] === markdownOpen.char && close.length >= markdownOpen.len) {
        markdownOpen = null;
      }
    }
    const marker = SCANNER_FENCE_RE.exec(line)?.[1];
    if (!scannerOpen) {
      if (marker) scannerOpen = { char: marker[0]!, len: marker.length };
    } else if (
      marker &&
      marker[0] === scannerOpen.char &&
      marker.length >= scannerOpen.len &&
      line.trim() === marker
    ) {
      scannerOpen = null;
    }
  }
  if (!markdownOpen || !scannerOpen || markdownOpen.char !== scannerOpen.char) return text;
  return `${text}\n${markdownOpen.char.repeat(Math.max(markdownOpen.len, scannerOpen.len))}`;
}

export function formatBatchPollReply(
  polls: readonly BatchPollItem[],
  drafts: ReadonlyMap<string, BatchPollDraft>,
): FormattedBatchPollReply | null {
  const entries: string[] = [];
  const resolves: ChatResolveTarget[] = [];
  const userNotes: string[] = [];
  let hasMultiLine = false;
  const single = polls.length === 1;

  for (let index = 0; index < polls.length; index += 1) {
    const poll = polls[index]!;
    const draft = drafts.get(poll.message.id);
    if (!isBatchDraftAnswered(draft) || !draft) continue;
    const note = draft.text.trim();
    const prefix = single ? "" : `${index + 1}. `;
    const formattedNote = single ? note : closeUnmatchedFence(note);
    if (draft.mode === "option" && draft.option) {
      resolves.push({ messageId: poll.message.id, chosenOption: draft.option });
      if (note) {
        userNotes.push(note);
        hasMultiLine = true;
        entries.push(
          single
            ? choiceReplyBody(draft.option, note)
            : `${prefix}${draft.option}\n${indentLines(formattedNote, prefix.length)}`,
        );
      } else {
        entries.push(`${prefix}${draft.option}`);
      }
    } else if (note) {
      resolves.push({ messageId: poll.message.id });
      userNotes.push(note);
      const [first, ...rest] = formattedNote.split("\n");
      const startsWithFence = openingFence(first!) !== null;
      if (formattedNote.includes("\n") || startsWithFence) hasMultiLine = true;
      entries.push(
        single
          ? note
          : startsWithFence
            ? `${index + 1}.\n${indentLines(formattedNote, prefix.length)}`
            : rest.length > 0
              ? `${prefix}${first}\n${indentLines(rest.join("\n"), prefix.length)}`
              : `${prefix}${first}`,
      );
    }
  }
  if (resolves.length === 0) return null;
  return {
    body: entries.join(hasMultiLine ? "\n\n" : "\n"),
    resolves,
    userNotesText: userNotes.join("\n"),
  };
}

export function useBatchPolls(input: {
  resetKey: string;
  // Holds the unsent answers, so they outlast the view.
  answers: TextDraft;
  replyDraft?: (messageId: string) => TextDraft;
  inlineNotes?: boolean;
  locked?: boolean;
  messages: readonly ChatMessageRecord[];
  decisionsByMessage: ReadonlyMap<string, ChatDecisionRecord>;
  isExcluded?: (message: ChatMessageRecord) => boolean;
}) {
  const {
    resetKey,
    answers,
    replyDraft,
    inlineNotes,
    locked,
    messages,
    decisionsByMessage,
    isExcluded,
  } = input;
  const [sticky, setSticky] = useState<StickyBatchAnchor | null>(null);
  const saved = useSyncExternalStore(answers.subscribe, answers.get, answers.get);
  const stored = useMemo(() => readAnswers(saved), [saved]);
  const posted = useMemo(() => {
    const found = new Map<
      string,
      NonNullable<UnsentAnswer["attempt"]> & { reply: ChatMessageRecord }
    >();
    const attempts = Object.entries(stored).filter(([, draft]) => draft.attempt);
    if (!attempts.length) return found;
    const replies = new Map(messages.map((m) => [m.id, m]));
    for (const [id, { attempt }] of attempts) {
      if (!attempt) continue;
      const reply = replies.get(attempt.messageId);
      if (
        reply &&
        reply.deletedAtMs === undefined &&
        reply.threadId === decisionsByMessage.get(id)?.threadId &&
        (!attempt.replyRoot || reply.parentMessageId === attempt.replyRoot)
      )
        found.set(id, { ...attempt, reply });
    }
    return found;
  }, [stored, messages, decisionsByMessage]);
  const drafts = useMemo(
    () => openDrafts(stored, decisionsByMessage),
    [decisionsByMessage, stored],
  );
  // Two changes can come before the next render.
  const latestDrafts = useCallback(
    () => openDrafts(readAnswers(answers.get()), decisionsByMessage),
    [answers, decisionsByMessage],
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const prevIdsRef = useRef<readonly string[]>([]);

  const { open, polls, stickyMatched } = useMemo(() => {
    if (locked) return { open: [], polls: [] as BatchPollItem[], stickyMatched: false };
    const open = openTopLevelPolls(
      messages,
      decisionsByMessage,
      (m) => posted.has(m.id) || !!isExcluded?.(m),
    );
    if (sticky) {
      const kept = stickyBatchPolls(messages, open, sticky);
      if (kept.length > 0) return { open, polls: kept, stickyMatched: true };
    }
    return { open, polls: latestBatchPolls(messages, open), stickyMatched: false };
  }, [decisionsByMessage, isExcluded, locked, messages, posted, sticky]);
  const active = polls.length >= 2 || stickyMatched;
  const pollIds = useMemo(
    () => new Set(active ? polls.map((poll) => poll.message.id) : []),
    [active, polls],
  );

  // A closed view's late write would undo what the next one saved.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  const editDraft = useCallback(
    (messageId: string, edit: (draft: UnsentAnswer) => void) => {
      if (closed.current) return;
      const next = readAnswers(answers.get());
      const draft: UnsentAnswer = next[messageId] ?? { notes: {}, other: "" };
      delete draft.attempt;
      edit(draft);
      if (draft.choice === undefined && !draft.other && !Object.keys(draft.notes).length)
        delete next[messageId];
      else next[messageId] = draft;
      saveAnswers(answers, next);
    },
    [answers],
  );
  useEffect(() => {
    if (answers.get() !== saved) return;
    const next = { ...stored };
    let changed = false;
    for (const [id, draft] of Object.entries(stored)) {
      const decision = decisionsByMessage.get(id);
      const sent = posted.get(id);
      // Written answers live in the thread composer. Reconcile it once,
      // without erasing a follow-up typed while the answer was saving.
      if (replyDraft && sent?.replyRoot && !decision?.options?.length) {
        const text = replyDraft(sent.replyRoot);
        if (text.get().trim() === sent.reply.body) text.set("");
        next[id] = { ...draft, attempt: { messageId: sent.messageId } };
        changed = true;
      }
      if (decision?.state === "resolved" && (sent || !writtenPollAnswers(draft).length)) {
        delete next[id];
        changed = true;
      }
    }
    if (changed) saveAnswers(answers, next);
  }, [answers, replyDraft, decisionsByMessage, saved, stored, posted]);

  useEffect(() => {
    setSticky(null);
    setActiveId(null);
    setCollapsed(false);
    prevIdsRef.current = [];
  }, [resetKey]);

  useEffect(() => {
    const ids = polls.map((poll) => poll.message.id);
    if (!stickyMatched) {
      // Where a single question can't show a note inline, restore it in the dock.
      const noted =
        !inlineNotes &&
        open.find(({ item }) => {
          const draft = drafts.get(item.message.id);
          return draft?.mode === "option" && draft.text;
        })?.item.message;
      const first =
        noted && !ids.includes(noted.id) ? noted : ids.length >= 2 ? polls[0]?.message : noted;
      if (first) {
        setSticky({
          threadId: first.threadId,
          anchorId: first.id,
          fromCreatedAtMs: first.createdAtMs,
        });
      } else if (sticky !== null) {
        setSticky(null);
      }
    }
    if (ids.length === 0) {
      setActiveId(null);
      setCollapsed(false);
      prevIdsRef.current = [];
      return;
    }
    const idSet = new Set(ids);
    const prevIds = prevIdsRef.current;
    setActiveId((current) => {
      if (current && idSet.has(current)) return current;
      const previousIndex = current ? prevIds.indexOf(current) : -1;
      return previousIndex >= 0
        ? (ids[Math.min(previousIndex, ids.length - 1)] ?? ids[0] ?? null)
        : (ids[0] ?? null);
    });
    prevIdsRef.current = ids;
  }, [drafts, inlineNotes, open, polls, sticky, stickyMatched]);

  const selectSingleOption = useCallback(
    (messageId: string, option: string | undefined) => {
      const index =
        option === undefined
          ? -1
          : (decisionsByMessage.get(messageId)?.options?.indexOf(option) ?? -1);
      editDraft(messageId, (draft) => {
        draft.choice = index >= 0 ? index : undefined;
      });
    },
    [decisionsByMessage, editDraft],
  );

  const pickOption = useCallback(
    (messageId: string, option: string) => {
      const drafts = latestDrafts();
      const wasAnswered = isBatchDraftAnswered(drafts.get(messageId));
      selectSingleOption(messageId, option);
      setCollapsed(false);
      setActiveId(
        !wasAnswered ? (nextUnansweredPollId(polls, drafts, messageId) ?? messageId) : messageId,
      );
    },
    [latestDrafts, polls, selectSingleOption],
  );

  const selectSingleOther = useCallback(
    (messageId: string) => {
      editDraft(messageId, (draft) => {
        draft.choice = draft.choice === "other" && !draft.other.trim() ? undefined : "other";
      });
    },
    [editDraft],
  );

  const selectOther = useCallback(
    (messageId: string) => {
      selectSingleOther(messageId);
      setCollapsed(false);
      setActiveId(messageId);
    },
    [selectSingleOther],
  );

  const changeText = useCallback(
    (messageId: string, text: string) => {
      editDraft(messageId, (draft) => {
        if (
          typeof draft.choice === "number" &&
          decisionsByMessage.get(messageId)?.options?.[draft.choice] !== undefined
        ) {
          if (text) draft.notes[draft.choice] = text;
          else delete draft.notes[draft.choice];
        } else {
          if (text) draft.choice = "other";
          draft.other = text;
        }
      });
    },
    [decisionsByMessage, editDraft],
  );

  const clear = useCallback(() => {
    setSticky(null);
    setCollapsed(false);
    setActiveId(null);
  }, []);

  const format = useCallback(
    () => formatBatchPollReply(polls, latestDrafts()),
    [latestDrafts, polls],
  );

  return {
    polls,
    active,
    pollIds,
    stored,
    posted,
    drafts,
    activeId: activeId ?? polls[0]?.message.id ?? "",
    collapsed,
    setActiveId,
    setCollapsed,
    pickOption,
    selectOther,
    changeText,
    selectSingleOption,
    selectSingleOther,
    clear,
    format,
  };
}

export function MultiPollDock(props: {
  testIdPrefix: string;
  inset: "stream" | "narrow";
  polls: readonly BatchPollItem[];
  drafts: ReadonlyMap<string, BatchPollDraft>;
  activeMessageId: string;
  collapsed: boolean;
  sending: boolean;
  onSelectPage: (messageId: string) => void;
  onCollapsedChange: (collapsed: boolean) => void;
  onPickOption: (messageId: string, option: string) => void;
  onSelectOther: (messageId: string) => void;
  onTextChange: (messageId: string, text: string) => void;
  onSubmit: () => void;
  onDecline: () => void;
}) {
  const { testIdPrefix: prefix, polls, drafts, collapsed, sending } = props;
  const [error, setError] = useState<{
    id: string;
    kind: "blank-other" | "empty-submit";
  } | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const focusNoteOnPage = useRef<string | null>(null);
  const focusChoiceFromPage = useRef<string | null>(null);
  const errorId = useId();
  useToastsAbove(dockRef, polls.length > 0);

  const rawIndex = polls.findIndex((poll) => poll.message.id === props.activeMessageId);
  const activeIndex = rawIndex >= 0 ? rawIndex : 0;
  const current = polls[activeIndex];
  const currentId = current?.message.id ?? "";
  const currentDraft = current ? drafts.get(currentId) : undefined;
  const otherSelected = currentDraft?.mode === "other";

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [currentId]);

  useEffect(() => {
    if (focusNoteOnPage.current === currentId) {
      focusNoteOnPage.current = null;
      focusChoiceFromPage.current = null;
      noteRef.current?.focus();
      return;
    }
    if (
      !collapsed &&
      focusChoiceFromPage.current !== null &&
      focusChoiceFromPage.current !== currentId
    ) {
      focusChoiceFromPage.current = null;
      const firstChoice = dockRef.current?.querySelector<HTMLButtonElement>(
        `[data-testid="${prefix}-multi-poll-option"]`,
      );
      (firstChoice ?? dockRef.current)?.focus();
    }
  }, [collapsed, currentId, prefix]);

  useEffect(() => {
    if (!error) return;
    if (error.kind === "blank-other" && !isBatchDraftIncompleteOther(drafts.get(error.id))) {
      setError(null);
    } else if (
      error.kind === "empty-submit" &&
      polls.some((poll) => isBatchDraftAnswered(drafts.get(poll.message.id)))
    ) {
      setError(null);
    }
  }, [drafts, error, polls]);

  if (!current) return null;

  const answeredCount = polls.filter((poll) =>
    isBatchDraftAnswered(drafts.get(poll.message.id)),
  ).length;
  const incompleteOther = polls.find((poll) =>
    isBatchDraftIncompleteOther(drafts.get(poll.message.id)),
  );
  const options = current.decision.options ?? [];
  const otherKey = !sending && options.length < 9 ? String(options.length + 1) : undefined;
  const showNext = polls
    .slice(activeIndex + 1)
    .some((poll) => !isBatchDraftAnswered(drafts.get(poll.message.id)));
  const currentError =
    error?.id === currentId
      ? error.kind === "blank-other"
        ? "Write an answer or pick a choice."
        : "Pick a choice or write an answer."
      : null;
  const insetClass = DOCK_INSET[props.inset];

  const rememberChoiceFocus = () => {
    if (dockRef.current?.contains(document.activeElement)) focusChoiceFromPage.current = currentId;
  };
  const pickChoice = (option: string) => {
    rememberChoiceFocus();
    props.onPickOption(currentId, option);
  };
  const selectOther = () => {
    const togglingOff = otherSelected && currentDraft.text.trim().length === 0;
    props.onSelectOther(currentId);
    if (!togglingOff) noteRef.current?.focus();
  };

  const handleSubmit = () => {
    if (sending) return;
    if (incompleteOther) {
      const targetId = incompleteOther.message.id;
      setError({ id: targetId, kind: "blank-other" });
      if (targetId !== currentId) {
        focusNoteOnPage.current = targetId;
        props.onSelectPage(targetId);
      } else {
        noteRef.current?.focus();
      }
      return;
    }
    if (answeredCount === 0) {
      setError({ id: currentId, kind: "empty-submit" });
      noteRef.current?.focus();
      return;
    }
    setError(null);
    props.onSubmit();
  };

  if (collapsed) {
    return (
      <div
        ref={dockRef}
        data-testid={`${prefix}-multi-poll-collapsed`}
        data-chat-escape-local="true"
        role="region"
        aria-label="Unanswered questions"
        className={`flex shrink-0 items-center gap-2 rounded-[10px] border border-line bg-bg px-3 py-2 ${insetClass}`}
      >
        <CircleHelp size={14} strokeWidth={2} aria-hidden className="shrink-0 text-warning" />
        <span className="min-w-0 flex-1 truncate text-[13px] tabular-nums text-ink">
          {answeredCount > 0
            ? `${answeredCount} of ${polls.length} answered`
            : `${polls.length} unanswered ${polls.length === 1 ? "question" : "questions"}`}
        </span>
        <GhostButton
          data-testid={`${prefix}-multi-poll-decline`}
          disabled={sending}
          onClick={props.onDecline}
        >
          Decline
        </GhostButton>
        <SecondaryButton
          size="row"
          data-testid={`${prefix}-multi-poll-expand`}
          disabled={sending}
          onClick={() => props.onCollapsedChange(false)}
        >
          {answeredCount > 0 ? "Continue" : "Answer"}
        </SecondaryButton>
      </div>
    );
  }

  return (
    <div
      ref={dockRef}
      tabIndex={-1}
      data-testid={`${prefix}-multi-poll`}
      data-chat-escape-local="true"
      role="region"
      aria-label="Questions"
      className={`flex shrink-0 flex-col overflow-hidden rounded-[10px] border border-line bg-bg focus:outline-none ${insetClass}`}
      onKeyDown={(event) => {
        if (event.defaultPrevented || isComposingKey(event)) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          props.onCollapsedChange(true);
          return;
        }
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.repeat) {
          event.preventDefault();
          handleSubmit();
          return;
        }
        const tag = (event.target as HTMLElement | null)?.tagName;
        if (tag === "TEXTAREA" || tag === "INPUT" || event.metaKey || event.ctrlKey || event.altKey)
          return;
        if (event.key === "ArrowLeft" && activeIndex > 0) {
          event.preventDefault();
          rememberChoiceFocus();
          props.onSelectPage(polls[activeIndex - 1]!.message.id);
        } else if (event.key === "ArrowRight" && activeIndex < polls.length - 1) {
          event.preventDefault();
          rememberChoiceFocus();
          props.onSelectPage(polls[activeIndex + 1]!.message.id);
        } else if (!sending && /^[1-9]$/.test(event.key)) {
          const picked = Number(event.key) - 1;
          if (picked < options.length) {
            event.preventDefault();
            pickChoice(options[picked]!);
          } else if (picked === options.length) {
            event.preventDefault();
            selectOther();
          }
        }
      }}
    >
      <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
        {polls.length > 1 ? (
          <>
            <IconButton
              data-testid={`${prefix}-multi-poll-prev`}
              aria-label="Previous question"
              title="Previous question"
              disabled={sending || activeIndex <= 0}
              onClick={() => props.onSelectPage(polls[activeIndex - 1]!.message.id)}
            >
              <ChevronLeft size={14} aria-hidden />
            </IconButton>
            <span
              data-testid={`${prefix}-multi-poll-step`}
              className="px-1 text-[12px] font-medium tabular-nums text-ink"
            >
              {activeIndex + 1} of {polls.length}
            </span>
            <IconButton
              data-testid={`${prefix}-multi-poll-next-page`}
              aria-label="Next question"
              title="Next question"
              disabled={sending || activeIndex >= polls.length - 1}
              onClick={() => props.onSelectPage(polls[activeIndex + 1]!.message.id)}
            >
              <ChevronRight size={14} aria-hidden />
            </IconButton>
          </>
        ) : (
          <span className="px-1 text-[12px] font-medium text-ink">Question</span>
        )}
        <span
          data-testid={`${prefix}-multi-poll-progress`}
          className="min-w-0 flex-1 truncate px-1 text-[12px] tabular-nums text-subtle"
        >
          {answeredCount} of {polls.length} answered
        </span>
        <IconButton
          data-testid={`${prefix}-multi-poll-collapse`}
          aria-label="Collapse questions"
          title="Collapse questions"
          disabled={sending}
          onClick={() => props.onCollapsedChange(true)}
        >
          <ChevronDown size={14} aria-hidden />
        </IconButton>
      </div>
      <div
        ref={bodyRef}
        data-testid={`${prefix}-multi-poll-body`}
        className="flex max-h-[38vh] flex-col gap-2 overflow-y-auto px-3 py-2"
      >
        <div
          data-testid={`${prefix}-multi-poll-prompt`}
          className="shrink-0 whitespace-pre-wrap wrap-anywhere text-[13px] leading-5 text-ink"
        >
          {current.message.body}
        </div>
        <div key={currentId} className="flex shrink-0 flex-col">
          <PollOptions
            decision={current.decision}
            selectedOption={currentDraft?.mode === "option" ? currentDraft.option : undefined}
            onChoose={sending ? undefined : pickChoice}
            testIdPrefix={`${prefix}-multi`}
          />
          <div className="-mx-2">
            <PollChoiceRow
              label="Your own answer"
              selected={otherSelected}
              disabled={sending}
              muted
              shortcut={otherKey}
              testId={`${prefix}-multi-poll-other`}
              onClick={selectOther}
            />
          </div>
        </div>
        <textarea
          ref={noteRef}
          rows={1}
          data-testid={`${prefix}-multi-poll-note`}
          disabled={sending}
          aria-label={currentDraft?.mode === "option" ? "Add a note (optional)" : "Your own answer"}
          aria-invalid={currentError !== null || undefined}
          aria-describedby={currentError ? errorId : undefined}
          placeholder={
            currentDraft?.mode === "option" ? "Add a note (optional)" : "Write your own answer"
          }
          value={currentDraft?.text ?? ""}
          onChange={(event) => props.onTextChange(currentId, event.target.value)}
          className="field-sizing-content max-h-24 min-h-8 w-full shrink-0 resize-none rounded-md border border-line bg-bg px-2.5 py-1.5 text-[13px] leading-5 text-ink placeholder:text-subtle"
        />
        {currentError ? (
          <FieldError id={errorId} testId={`${prefix}-multi-poll-error`}>
            {currentError}
          </FieldError>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-2">
        <GhostButton
          data-testid={`${prefix}-multi-poll-decline`}
          disabled={sending}
          onClick={props.onDecline}
        >
          Decline
        </GhostButton>
        <div className="flex items-center gap-2">
          {activeIndex > 0 ? (
            <SecondaryButton
              size="compact"
              data-testid={`${prefix}-multi-poll-back`}
              disabled={sending}
              onClick={() => props.onSelectPage(polls[activeIndex - 1]!.message.id)}
            >
              Back
            </SecondaryButton>
          ) : null}
          {showNext ? (
            <PrimaryButton
              size="compact"
              data-testid={`${prefix}-multi-poll-next`}
              disabled={sending}
              onClick={() => props.onSelectPage(polls[activeIndex + 1]!.message.id)}
            >
              Next
            </PrimaryButton>
          ) : (
            <PrimaryButton
              size="compact"
              data-testid={`${prefix}-multi-poll-submit`}
              disabled={sending}
              onClick={handleSubmit}
            >
              {sending
                ? "Sending…"
                : answeredCount === 1
                  ? "Send answer"
                  : answeredCount > 1
                    ? `Send ${answeredCount} answers`
                    : "Send answers"}
            </PrimaryButton>
          )}
        </div>
      </div>
    </div>
  );
}
