import { noticesWords } from "@dohc/interface-words/notices";
import type { Card } from "@dohc/workspace-contracts/canvas";
import { Check, CircleCheck, CircleHelp, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  type Ref,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { bridge } from "../../bridge";
import { RetryRow, SecondaryButton } from "../../ui/controls";
import { isComposingKey } from "../../ui/keys";
import { registerMenuCloser } from "../../ui/useDismiss";
import { useWorkspaceQuery } from "../../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../../workspace/workspaceSession";
import { useToastsAbove } from "../../workbench/toastClearance";
import { hasBlockingModal } from "../../modalFocus";
import { onOverlayClose, onOverlayOpen } from "../../overlayStack";
import type { Report } from "../types";
import { createActivityCoalescer } from "../../workspaceActivityCoalescer";
import { CardBehind, ChatQuestionCard, ThreadQuestionCard, focusAnswer } from "./NeedsYouCards";
import { createNeedsYouDrafts, type NeedsYouDrafts } from "./needsYouDrafts";
import { createNeedsYouSends, type NeedsYouSends } from "./needsYouSends";
import {
  chatQuestionId,
  createNeedsYouStack,
  threadQuestionId,
  type NeedsYouStack,
  type WaitingQuestion,
} from "./needsYouStack";
import "./needsYou.css";
import { announceQuestions, openFromBadge, returnAnswer } from "./questionMotion";

export type NeedsYouHome = {
  workspaceId: string;
  report: Report;
  notice: (message: string) => void;
  guide?: (questions: readonly WaitingQuestion[]) => boolean;
  onReview?: () => void;
  /** The canvas a chat belongs to, by its Room, or a thread's widget. Null when neither is on one. */
  canvasOf: (
    place: { channelId: string | null } | { canvasId: string },
  ) => { id: string; title: string; cards?: readonly Card[] } | null;
  openChat: (target: { channelId: string | null; threadId: string; messageId: string }) => void;
  openWidget: (target: { canvasId: string; linkId: string }) => void;
  openPath: (path: string) => void;
};

/** How long T3 Code may take to say what waits before the list mentions it. Each answer has dohc ask again. */
export const UNHEARD_MS = 5_000;

/** Each home's list. It outlives the desk, which starts afresh when a home reloads or the person switches homes. */
export type NeedsYouStores = Map<string, NeedsYouStore & { report: { current: Report } }>;
const windowStores: NeedsYouStores = new Map();

/** One home's questions, the answers begun for them and those on their way. */
export function useNeedsYouStore(
  workspaceId: string,
  report: Report,
  stores = windowStores,
): NeedsYouStore {
  const store = useMemo(() => {
    const known = stores.get(workspaceId);
    if (known) return known;
    const latest = { current: report };
    const drafts = createNeedsYouDrafts({
      storageKey: `dohc:needs-you:${workspaceId}`,
      storage: () => localStorage,
      roomOf(id) {
        const question = stack.view().pending.find((q) => q.id === id);
        if (question?.kind !== "chat" || question.post || !question.channelId) return;
        const { threadId, messageId, channelId, askedAtMs } = question;
        return { threadId, messageId, channelId, askedAtMs };
      },
      onUnsaved: (cause) =>
        latest.current(
          "Could not save your answer on this computer. Send it before you close dohc.",
          cause,
        ),
    });
    const stack: NeedsYouStack = createNeedsYouStack({
      begun: drafts.written,
      dropped: drafts.clear,
    });
    const made = {
      drafts,
      sends: createNeedsYouSends(),
      stack,
      report: latest,
    };
    stores.set(workspaceId, made);
    return made;
    // Only the first desk makes the store. Each one gives it its own way to report.
  }, [workspaceId, stores]);
  store.report.current = report;
  // The home may have been open in another window since this one last showed it.
  useLayoutEffect(() => store.drafts.refresh(), [store]);
  return store;
}
export type NeedsYouStore = {
  drafts: NeedsYouDrafts;
  sends: NeedsYouSends;
  stack: NeedsYouStack;
};

// Keeps the stack level with what waits in this home. The lists only name the questions.
function useSources(workspaceId: string, { stack, drafts }: NeedsYouStore) {
  const session = useWorkspaceSession();
  const chats = useWorkspaceQuery(session, {
    key: "needs-you-chats",
    load: async () => {
      const result = await bridge().listOpenQuestions({ workspaceId });
      if (result.questions.some((question) => question.workspaceId !== workspaceId))
        throw new Error("The questions belong to a different home.");
      return result;
    },
  });
  const threads = useWorkspaceQuery(session, {
    key: "needs-you-threads",
    load: () => bridge().readWaitingAgentQuestions({ workspaceId }),
  });
  const chatRead = chats.value;
  // A workspace change can also replace or revoke a linked record. Recheck only an expanded link.
  const [chatRevision, setChatRevision] = useState(0);
  const threadRead = threads.value;
  // The stack handles questions it has seen. Recover unsent Room answers it missed during a restart.
  const prune = useCallback(
    (kind: "chats" | "threads", questions: readonly { id: string }[]) => {
      const named = new Set(questions.map(({ id }) => id));
      return drafts.keepOnly(kind, (id) => named.has(id) || stack.holds(id));
    },
    [drafts, stack],
  );
  useLayoutEffect(() => {
    if (!chatRead) return;
    const questions = chatRead.questions.map((question) => ({
      kind: "chat" as const,
      id: chatQuestionId(question.threadId, question.messageId),
      threadId: question.threadId,
      messageId: question.messageId,
      channelId: question.channelId,
      post: question.lane === "posts",
      askedAtMs: question.askedAtMs,
    }));
    const whole = !chatRead.truncated;
    const recover = whole ? prune("chats", questions) : [];
    stack.readChats({ questions, whole }, recover);
    setChatRevision((revision) => revision + 1);
  }, [chatRead, stack, prune]);
  useLayoutEffect(() => {
    if (!threadRead) return;
    const questions = threadRead.waiting.map(({ id, source, title, requestId, sinceMs }) => ({
      kind: "thread" as const,
      // A Room can take over a wait its canvas told of first. The question stays the same.
      id: threadQuestionId(requestId ?? id),
      source,
      title,
      requestId,
      askedAtMs: sinceMs,
    }));
    // An approval hides which question its thread also waits on, so any draft may still be wanted.
    const named = questions.every(({ requestId }) => requestId !== null);
    if (threadRead.complete && named) prune("threads", questions);
    stack.readThreads({ questions, whole: threadRead.complete });
  }, [threadRead, stack, prune]);
  const { retry: readChats } = chats;
  const { retry: readThreads } = threads;
  useEffect(() => {
    const again = createActivityCoalescer(() => void readChats());
    const stop = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== workspaceId) return;
      // Any change may add or take away a question, as when a file with a chat moves.
      again.schedule();
    });
    const stopThreads = bridge().onWaitingAgentQuestions((event) => {
      if (event.workspaceId === workspaceId) void readThreads();
    });
    return () => {
      stop();
      stopThreads();
      again.cancel();
    };
  }, [workspaceId, readChats, readThreads]);
  const { recheckAt, card } = useSyncExternalStore(stack.subscribe, stack.view);
  useEffect(() => {
    if (recheckAt === null) return;
    const timer = setTimeout(() => void readThreads(), Math.max(0, recheckAt - Date.now()) + 100);
    return () => clearTimeout(timer);
  }, [recheckAt, readThreads]);
  // T3 Code is asked again after each answer, which is only worth a word when it takes long.
  const hearing = threadRead?.complete === false;
  const [unheard, setUnheard] = useState(false);
  useEffect(() => {
    if (!hearing) return;
    const timer = setTimeout(() => setUnheard(true), UNHEARD_MS);
    return () => {
      clearTimeout(timer);
      setUnheard(false);
    };
  }, [hearing]);
  // A new read forgets the last failure. It stays on show until that read has an answer.
  const failed = useRef({ chats: false, threads: false });
  if (!chats.pending) failed.current.chats = chats.error !== null;
  if (!threads.pending) failed.current.threads = threads.error !== null;
  return {
    chatRevision:
      !failed.current.chats &&
      card?.kind === "chat" &&
      chatRead?.questions.some(
        (q) =>
          q.threadId === card.threadId &&
          q.messageId === card.messageId &&
          q.channelId === card.channelId,
      )
        ? chatRevision
        : null,
    failed: failed.current.chats || failed.current.threads,
    checking: chatRead === undefined || threadRead === undefined,
    chatsRead: chatRead !== undefined,
    threadsRead: threadRead?.complete === true,
    // There may be more than the lists name.
    cut: chatRead?.truncated === true,
    hearing,
    unheard: hearing && unheard,
    retry: () => {
      void chats.retryIfFailed();
      void threads.retryIfFailed();
    },
  };
}

const onDialogs = (listener: () => void) => {
  const stops = [onOverlayOpen(listener), onOverlayClose(listener)];
  return () => stops.forEach((stop) => stop());
};

type Canvas = { id: string; title: string };
export type QuestionControls = {
  badge: (canvas?: Canvas) => ReactNode;
  panel: ReactNode;
};

function questionCanvas(question: WaitingQuestion, lookup: NeedsYouHome["canvasOf"]) {
  if (question.kind === "chat")
    return question.channelId ? lookup({ channelId: question.channelId }) : null;
  const source = question.source;
  if (source.from === "widget") return lookup({ canvasId: source.canvasId });
  return source.channelId ? lookup({ channelId: source.channelId }) : null;
}

/** The home reviews all questions. A canvas goes to the work, with the list as a fallback for an unplaced Room. */
export function NeedsYou({
  home,
  store,
  behind,
  children,
  dismiss,
}: {
  dismiss?: Ref<() => void>;
  children?: (controls: QuestionControls) => ReactNode;
  home: NeedsYouHome;
  store: NeedsYouStore;
  /** The list of canvases is open where this one shows, so this one waits out of sight until it closes. */
  behind: boolean;
}) {
  const { stack } = store;
  const view = useSyncExternalStore(stack.subscribe, stack.view);
  const { waiting } = view;
  // Undefined is closed, null is the whole home.
  const [scope, setScope] = useState<Canvas | null>();
  const open = scope !== undefined;
  const lookup = useRef(home.canvasOf);
  useLayoutEffect(() => {
    lookup.current = home.canvasOf;
    stack.canvasesChanged();
  }, [home.canvasOf, stack]);
  // A read in this same commit needs the new mapping, too.
  const sources = useSources(home.workspaceId, store);
  const counts = useMemo(() => {
    const result = new Map<string, number>();
    for (const question of view.pending) {
      const canvas = questionCanvas(question, home.canvasOf);
      if (canvas) result.set(canvas.id, (result.get(canvas.id) ?? 0) + 1);
    }
    return result;
  }, [view.pending, home.canvasOf]);
  const button = useRef<HTMLButtonElement>(null);
  const total = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  // Toasts take up to 440px at the bottom right. Only a list in the bottom bar can reach them.
  const [crowded, setCrowded] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const list = panel.current;
      if (!list?.closest(".cv-footer")) return setCrowded(false);
      setCrowded(list.getBoundingClientRect().right > window.innerWidth - 440);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open]);
  // A dialog covers the list and keeps clear of the toasts, so raised ones would only squeeze it.
  const covered = useSyncExternalStore(onDialogs, hasBlockingModal);
  const previous = useRef({ ids: new Set<string>(), chat: false, thread: false });
  useLayoutEffect(() => {
    // The source reads above can publish a newer list in this same commit.
    if (stack.view() !== view) return;
    // The first T3 reads can be partial. Learn what was already waiting without
    // announcing it, independently of new questions arriving in Rooms.
    const known = previous.current;
    previous.current = {
      ids: new Set(view.pending.map((q) => q.id)),
      chat: known.chat || sources.chatsRead,
      thread: known.thread || sources.threadsRead,
    };
    if (!total.current || behind || covered) return;
    const added = view.pending.filter((q) => known[q.kind] && !known.ids.has(q.id));
    if (added.length)
      announceQuestions(
        total.current,
        added.map((q) => questionCanvas(q, lookup.current)?.id),
      );
  }, [view, stack, sources.chatsRead, sources.threadsRead, behind, covered]);
  const sent = view.sent;
  const last = useRef(sent);
  useLayoutEffect(() => {
    const fresh = sent !== last.current;
    last.current = sent;
    if (!fresh || !sent?.question || !panel.current || behind || covered) return;
    return returnAnswer(panel.current, questionCanvas(sent.question, lookup.current)?.id);
  }, [sent, behind, covered]);
  useToastsAbove(panel, open && crowded && !covered);
  // A second click of a double-click is meant for what it started on, never the question or Next that took its place.
  const pressed = useRef<string>(undefined);
  // Words that weren't sent and a failed check need the person too, though neither is a question to count.
  const nothing = waiting === 0 && view.unsent === 0 && !sources.failed;
  const close = () => {
    const inside = !!panel.current?.contains(document.activeElement);
    const footer = panel.current?.closest(".cv-footer");
    stack.close();
    setScope(undefined);
    setFocused(false);
    if (!inside) return;
    // An answered question can take its badge with it.
    const fallback =
      footer?.querySelector<HTMLElement>("[aria-current]") ??
      footer?.querySelector<HTMLElement>(".cv-all");
    (button.current?.isConnected && !nothing ? button.current : fallback)?.focus();
  };
  useImperativeHandle(dismiss, () => () => {
    if (open) close();
  });
  const latestClose = useRef(close);
  latestClose.current = close;
  // The list stays while the person looks at the canvas, so ⌘W closes it only from inside.
  useEffect(() => {
    if (!open || !focused) return;
    return registerMenuCloser(() => latestClose.current());
  }, [open, focused]);
  // With nothing left to answer, the list covers the canvas for no reason, so a click elsewhere closes it. Words that
  // couldn't be sent stay until the person closes the list or goes on. Leave focus where the click put it.
  const done =
    open && (!view.card || (view.ended && view.after === 0 && !store.drafts.written(view.card.id)));
  useEffect(() => {
    if (!done) return;
    const onClick = ({ target }: MouseEvent) => {
      if (!(target instanceof Node)) return;
      if (panel.current?.contains(target) || button.current?.contains(target)) return;
      stack.close();
      setScope(undefined);
      setFocused(false);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [done, stack]);
  // The store outlives this: a list that goes with its canvas is closed.
  useEffect(() => () => stack.close(), [stack]);
  // The first card takes focus with the list, and the next one when the last had it. A press or key meant for the
  // canvas is never taken.
  const cardId = view.card?.id;
  const onShow = `${cardId} ${view.ended}`;
  const hadFocus = useRef(false);
  const holdsFocus = useCallback(() => {
    const active = document.activeElement;
    return active === panel.current || (hadFocus.current && (!active || active === document.body));
  }, []);
  useLayoutEffect(() => {
    if (open && holdsFocus()) panel.current?.focus();
  }, [open, cardId, holdsFocus]);
  useLayoutEffect(() => {
    if (!open || !panel.current) return;
    panel.current.focus();
    focusAnswer(panel.current);
  }, [scope]);
  useLayoutEffect(() => {
    if (open && panel.current && button.current)
      return openFromBadge(panel.current, button.current);
  }, [open]);
  const words = noticesWords.questionsNeedYou(waiting, sources.cut || sources.unheard);
  const label = waiting
    ? words
    : sources.failed
      ? noticesWords.questionsReadFailed
      : noticesWords.needsYou;
  const badge = (canvas?: Canvas) => {
    const count = canvas ? (counts.get(canvas.id) ?? 0) : waiting;
    const expanded = open && scope?.id === canvas?.id;
    if (canvas ? !count : nothing && (children || !open)) return null;
    const name = canvas
      ? canvas.title + " · " + noticesWords.questionsNeedYou(count, sources.cut || sources.unheard)
      : label;
    return (
      <button
        ref={canvas ? undefined : total}
        type="button"
        className={children ? "cv-needs-badge" : "cv-btn cv-needs-count"}
        data-testid={canvas ? "canvas-needs-you" : "needs-you-count"}
        aria-expanded={canvas && home.guide && !expanded ? undefined : expanded}
        aria-label={name}
        aria-description={
          canvas && home.guide
            ? "Go to the next question"
            : children && !canvas
              ? "All canvases"
              : undefined
        }
        title={children && !canvas ? "All canvases · " + name : name}
        onClick={(event) => {
          if (expanded) return close();
          if (
            canvas &&
            home.guide?.(
              view.pending.filter((q) => questionCanvas(q, home.canvasOf)?.id === canvas.id),
            )
          ) {
            if (open) close();
            return;
          }
          home.onReview?.();
          button.current = event.currentTarget;
          stack.open(
            canvas
              ? (question) => questionCanvas(question, lookup.current)?.id === canvas.id
              : undefined,
          );
          setScope(canvas ?? null);
        }}
      >
        {children ? (
          <b>{count ? (count > 99 ? "99+" : count) : "!"}</b>
        ) : (
          <>
            <CircleHelp size={15} aria-hidden />
            <span>{noticesWords.needsYou}</span>
            <b>{count > 0 ? count : null}</b>
          </>
        )}
      </button>
    );
  };
  const remaining = scope ? (counts.get(scope.id) ?? 0) : waiting;
  // Keep the card still across a handoff, but never label a new destination with the old canvas.
  const moved = scope && view.card && questionCanvas(view.card, home.canvasOf)?.id !== scope.id;
  const title = moved
    ? view.card?.kind === "thread" && view.card.source.from === "room"
      ? "Now in a Room"
      : null
    : scope
      ? (home.canvasOf({ canvasId: scope.id })?.title ?? scope.title)
      : null;
  const list = open && (
    <div
      ref={panel}
      role="group"
      aria-label={title ? title + " · " + noticesWords.needsYou : noticesWords.needsYou}
      data-testid="needs-you"
      tabIndex={-1}
      className="cv-pop cv-needs"
      data-behind={behind || undefined}
      onClickCapture={(event) => {
        if (event.detail <= 1) pressed.current = onShow;
        else if (pressed.current !== onShow) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onFocus={() => {
        hadFocus.current = true;
        setFocused(true);
      }}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        // Send turns off while an answer is on its way. The list keeps the focus it had.
        if (!next && document.hasFocus() && event.target.matches(":disabled"))
          return panel.current?.focus({ preventScroll: true });
        setFocused(false);
        // A press elsewhere, not another window. A control that goes away takes focus with it, and says nothing.
        if (next || document.hasFocus()) hadFocus.current = false;
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || isComposingKey(event)) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <header>
        <strong title={title ?? undefined}>{title ?? noticesWords.needsYou}</strong>
        <span role="status" className="sr-only">
          {[
            sent?.words,
            remaining > 0 &&
              noticesWords.questionsNeedYou(remaining, sources.cut || sources.unheard),
          ]
            .filter(Boolean)
            .join(". ")}
        </span>
        <button type="button" className="cv-icon" aria-label="Close" onClick={close}>
          <X size={15} />
        </button>
      </header>
      {sent && (
        <p aria-hidden title={sent.words} className="cv-needs-sent" data-testid="needs-you-sent">
          <Check size={13} />
          <span>{sent.words}</span>
        </p>
      )}
      <CardBehind.Provider value={behind}>
        {view.card ? (
          view.card.kind === "chat" ? (
            <ChatQuestionCard
              key={view.card.id}
              scopeId={scope?.id}
              question={view.card}
              chatRevision={sources.chatRevision}
              ended={view.ended}
              home={home}
              store={store}
              holdsFocus={holdsFocus}
            />
          ) : (
            <ThreadQuestionCard
              key={view.card.id}
              scopeId={scope?.id}
              question={view.card}
              ended={view.ended}
              home={home}
              store={store}
              holdsFocus={holdsFocus}
            />
          )
        ) : (
          <Rest
            skipped={view.skipped}
            unsure={view.unsure}
            sources={sources}
            unskip={stack.unskip}
          />
        )}
      </CardBehind.Provider>
      {view.card && sources.failed && (
        <RetryRow testId="needs-you-sources-failed" onRetry={sources.retry}>
          {noticesWords.questionsReadFailed}
        </RetryRow>
      )}
    </div>
  );
  return children ? (
    children({ badge, panel: list })
  ) : (
    <>
      {badge()}
      {list}
    </>
  );
}

/** What's left once no question shows. It's all clear only when nothing is skipped, unread or cut short. */
function Rest({
  skipped,
  unsure,
  sources,
  unskip,
}: {
  skipped: number;
  unsure: boolean;
  sources: ReturnType<typeof useSources>;
  unskip: () => void;
}) {
  const lines: ReactNode[] = [];
  if (skipped > 0)
    lines.push(
      <div key="skipped" className="cv-needs-line">
        <p>{noticesWords.skippedQuestions(skipped)}</p>
        <SecondaryButton size="compact" data-testid="needs-you-unskip" onClick={unskip}>
          {noticesWords.showSkipped}
        </SecondaryButton>
      </div>,
    );
  if (sources.failed)
    lines.push(
      <RetryRow key="failed" testId="needs-you-sources-failed" onRetry={sources.retry}>
        {noticesWords.questionsReadFailed}
      </RetryRow>,
    );
  if (sources.cut)
    lines.push(
      <p key="cut" className="cv-needs-line">
        {noticesWords.moreQuestions}
      </p>,
    );
  if (sources.unheard)
    lines.push(
      <p key="unheard" className="cv-needs-line">
        dohc hasn’t heard from T3 Code yet, so more questions may be waiting there.
      </p>,
    );
  if (lines.length === 0 && (unsure || sources.hearing))
    lines.push(
      <p key="unsure" className="cv-needs-clear">
        Checking T3 Code…
      </p>,
    );
  if (lines.length === 0 && sources.checking) return <div className="cv-needs-rest" />;
  return (
    <div className="cv-needs-rest" role="status" data-testid="needs-you-rest">
      {lines.length > 0 ? (
        lines
      ) : (
        <p className="cv-needs-clear">
          <CircleCheck size={16} aria-hidden />
          {noticesWords.allClear}
        </p>
      )}
    </div>
  );
}
