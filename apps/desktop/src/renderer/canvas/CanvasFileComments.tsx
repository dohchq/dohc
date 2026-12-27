import { COMMENT_RESOLVED_EMOJI } from "@dohc/workspace-contracts/engine";
import { Check, Lock, MessageSquare, MessageSquarePlus, X } from "lucide-react";
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type {
  ChatMessageRecord,
  ChatThreadRecord,
  CommentBlockedBy,
} from "../../ipc/bridgeContract";
import { isUnanswered } from "../../ipc/errorWords";
import { joinedByAnother } from "../../ipc/joinedAccountWords";
import { bridge } from "../bridge";
import { nextLinkNavigation, type HeadingTarget } from "../MarkdownView";
import { quotedCommentBody, withoutMarkdownMarks } from "../editor/commentAnchors";
import { refuse } from "../reducedMotion";
import { relativeTime } from "../relativeTime";
import { useWindowShown } from "../ui/useWindowShown";
import { AgentName, ChatAvatar } from "../workbench/ChatAvatar";
import {
  chatAuthorLabel,
  ChatComposer,
  DeletedMessageLine,
  MentionText,
} from "../workbench/chatMessages";
import {
  anchorsOf,
  clearFileComments,
  publishFileComments,
  revealFileComment,
  takeFileCommentRequest,
  useCommentPlaces,
  useFileCommentRequest,
} from "../workbench/fileComments";
import { sessionAtPress, sessionMovedSince } from "../workbench/pendingSends";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import type { Report } from "./types";

// A file's comments, read the way the agent's `fileChats` and `chat` read them:
// each Comment is a chat linked to the file, its first message the comment and
// the rest replies. A ✅ on the latest message resolves it.

// Take the same session stamp as a Room message, before creating a comment's thread.
async function commentSession() {
  const pressed = sessionAtPress();
  const key = await pressed.stamp;
  if (sessionMovedSince(pressed.epoch))
    throw new Error("Your account changed while the comment waited.");
  if (key === undefined) throw new Error("dohc could not check who is signed in.");
  return key;
}

const RESOLVED = COMMENT_RESOLVED_EMOJI;
type Comment = {
  thread: ChatThreadRecord;
  messages: ChatMessageRecord[];
  resolvedBy: string[];
  resolvedByMe: boolean;
  // A ✅ only its author takes back keeps the comment resolved.
  resolvedByOthers: boolean;
};
// `canComment`: main admits this viewer's comments on the file, so they may
// start, reply and resolve. `hasId`: the file can have comments at all.
// `blockedBy`: the share takes comments, and only the account stops them.
type Read =
  | {
      kind: "ready";
      canComment: boolean;
      blockedBy?: CommentBlockedBy;
      hasId: boolean;
      comments: Comment[];
    }
  | { kind: "updating" };

const NO_CANDIDATES: never[] = [];
const BLOCKED_WORDS: Record<CommentBlockedBy, string> = {
  "signed-out": "Sign in to the account that received this share to comment.",
  "another-account": `${joinedByAnother(null)} Sign in to that account to comment.`,
};
// The engine is still reading the workspace's files in; it ends ready, so ask again.
const UPDATING_RETRY_MS = 1_000;

export function useFileCommentThreads(props: {
  workspaceId: string;
  path: string;
  // False where this workspace keeps no records for the file.
  enabled: boolean;
}) {
  const { workspaceId, path, enabled } = props;
  const read = useWorkspaceQuery<Read | null>(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, path, enabled]),
    load: async () => {
      if (!enabled) return null;
      const listed = await bridge().listFileComments({ workspaceId, path });
      if ("status" in listed) return { kind: "updating" };
      const comments = listed.comments.map(
        ({ thread, messages, resolvedMarks, viewerAuthorId }) => {
          // Your agent's ✅ is its own reaction, so you take it back by replying.
          const mine = (each: (typeof resolvedMarks)[number]) =>
            each.authorId === viewerAuthorId && each.authorKind === "human";
          return {
            thread,
            messages,
            resolvedBy: resolvedMarks.map((each) => each.authorDisplayName),
            resolvedByMe: resolvedMarks.some(mine),
            resolvedByOthers: resolvedMarks.some((each) => !mine(each)),
          };
        },
      );
      // A comment whose first message never posted has nothing to show.
      return {
        kind: "ready",
        canComment: listed.canComment,
        ...(listed.commentBlockedBy ? { blockedBy: listed.commentBlockedBy } : {}),
        hasId: listed.fileObjectId !== null,
        comments: comments.filter((each) => each.messages.length > 0),
      };
    },
  });
  const { retry } = read;
  // A window without comments, such as a Collection's, never repaints for them.
  useEffect(() => {
    if (!enabled) return;
    return bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
      // A chat changed, the file did, or the batch was too broad to name its paths.
      if (event.chatChanged || !event.paths || event.paths.includes(path)) void retry();
    });
  }, [enabled, path, retry, workspaceId]);
  // Main decides who may comment by the account signed in, and a sign-in
  // changes no file or chat.
  useEffect(() => {
    if (!enabled) return;
    return bridge().onCloudSessionChanged(({ phase }) => {
      if (phase === "ready") void retry();
    });
  }, [enabled, retry]);
  const updating = read.value?.kind === "updating";
  useEffect(() => {
    if (!updating) return;
    const timer = window.setTimeout(() => void retry(), UPDATING_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [retry, updating, read.value]);
  const ready = read.value?.kind === "ready" ? read.value : null;
  useEffect(() => {
    if (!ready) return;
    publishFileComments(workspaceId, path, {
      anchors: anchorsOf(unresolvedOf(ready.comments).map((each) => each.thread)),
      canComment: ready.canComment,
    });
  }, [path, ready, workspaceId]);
  useEffect(() => () => clearFileComments(workspaceId, path), [path, workspaceId]);
  return { ready, error: read.error, retry };
}

// The comments that nobody but this owner reads. After a change, `sure` is false until the server
// answers, and the last answer only keeps each label's place. No event tells of another device's share.
function useOwnerOnlyComments(workspaceId: string, path: string, ask: boolean) {
  const [change, changed] = useReducer((count: number) => count + 1, 0);
  const { value, retry } = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, path, ask, change]),
    load: async () => {
      const asked = ask && bridge().listOwnerOnlyComments({ workspaceId, path });
      return asked ? asked.catch(() => null) : null;
    },
  });
  useEffect(() => {
    if (!ask) return;
    const timer = window.setInterval(() => void retry(), 30_000);
    const stops = [
      bridge().onCloudSessionChanged(changed),
      bridge().onWorkspaceActivity((event) => {
        if (event.workspaceId === undefined || event.workspaceId === workspaceId) changed();
      }),
      () => window.clearInterval(timer),
      () => window.removeEventListener("focus", changed),
    ];
    window.addEventListener("focus", changed);
    return () => stops.forEach((stop) => stop());
  }, [ask, retry, workspaceId]);
  const last = useRef<readonly string[]>([]);
  last.current = value?.threadIds ?? last.current;
  return { ids: last.current, sure: !!value?.threadIds };
}

export type FileCommentThreads = ReturnType<typeof useFileCommentThreads>;

export function unresolvedOf(comments: Comment[]): Comment[] {
  return comments.filter((each) => each.resolvedBy.length === 0);
}

// Whether a file's comments column shows. It opens by itself when the file
// has open comments, and counts open comments only. Mount it per file.
export function useFileCommentsPanel(threads: FileCommentThreads, enabled: boolean) {
  const count = threads.ready ? unresolvedOf(threads.ready.comments).length : 0;
  const [open, setOpen] = useState<boolean | null>(null);
  useEffect(() => {
    if (threads.ready && open === null) setOpen(count > 0);
  }, [count, open, threads.ready]);
  const shown = enabled && open === true;
  const show = useCallback(() => setOpen(true), []);
  const hide = useCallback(() => setOpen(false), []);
  return { count, shown, show, hide, toggle: () => setOpen(!shown) };
}

type FileCommentsPanel = ReturnType<typeof useFileCommentsPanel>;

export function FileCommentsToggle(props: { panel: FileCommentsPanel }) {
  const { panel } = props;
  return (
    <button
      type="button"
      data-testid="file-comments-toggle"
      aria-pressed={panel.shown}
      onClick={panel.toggle}
      className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-line px-2 text-[12px] transition-colors hover:bg-hover hover:text-ink ${panel.shown ? "bg-selected text-ink" : "text-muted"}`}
    >
      <MessageSquare size={13} aria-hidden />
      Comments
      {panel.count > 0 ? <span className="tabular-nums">{panel.count}</span> : null}
    </button>
  );
}

// A file beside its comments, for a pane with no header of its own. Key it by
// the file's path.
export function FileWithComments(props: {
  workspaceId: string;
  path: string;
  report: Report;
  onOpenPath: (path: string, heading?: HeadingTarget) => void;
  children: ReactNode;
}) {
  const threads = useFileCommentThreads({
    workspaceId: props.workspaceId,
    path: props.path,
    enabled: true,
  });
  const panel = useFileCommentsPanel(threads, true);
  return (
    <>
      <div className="flex shrink-0 justify-end border-b border-line px-3 py-1">
        <FileCommentsToggle panel={panel} />
      </div>
      <div className="relative flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">{props.children}</div>
        <FileCommentsBeside
          workspaceId={props.workspaceId}
          path={props.path}
          threads={threads}
          panel={panel}
          report={props.report}
          onOpenPath={props.onOpenPath}
        />
      </div>
    </>
  );
}

// Stays mounted while closed, so a highlight in the page can open it.
export function FileCommentsBeside(props: {
  workspaceId: string;
  path: string;
  threads: FileCommentThreads;
  panel: FileCommentsPanel;
  own?: boolean;
  report: Report;
  onOpenPath: (path: string, heading?: HeadingTarget) => void;
}) {
  const { panel } = props;
  const seen = useWindowShown() && panel.shown && !!props.threads.ready?.comments.length;
  const ownerOnly = useOwnerOnlyComments(props.workspaceId, props.path, !!props.own && seen);
  return (
    <div hidden={!panel.shown} className={panel.shown ? "contents" : "hidden"}>
      <FileCommentsColumn
        workspaceId={props.workspaceId}
        path={props.path}
        threads={props.threads}
        ownerOnly={ownerOnly}
        report={props.report}
        onOpenPath={props.onOpenPath}
        onOpen={panel.show}
        onClose={panel.hide}
      />
    </div>
  );
}

// The comment's own words: the engine took the quote from its first lines.
function commentWords(thread: ChatThreadRecord, body: string): string {
  return thread.quote ? body.replace(/^(?:>.*(?:\n|$))+/, "").trim() : body;
}

export function FileCommentsColumn(props: {
  workspaceId: string;
  path: string;
  threads: FileCommentThreads;
  ownerOnly: ReturnType<typeof useOwnerOnlyComments>;
  report: Report;
  onOpenPath: (path: string, heading?: HeadingTarget) => void;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { workspaceId, path, threads, report } = props;
  const places = useCommentPlaces(workspaceId, path);
  const [selected, setSelected] = useState<string | null>(null);
  const [draft, setDraft] = useState<{
    quote: string | null;
    text: string;
    threadId?: string;
  } | null>(null);
  const [posting, setPosting] = useState(false);
  const column = useRef<HTMLElement | null>(null);
  const [scrollTo, setScrollTo] = useState<{ threadId: string; messageId?: string } | null>(null);
  // Opens Resolved for the comment a Notice or highlight asked for, not for any selection.
  const [requested, setRequested] = useState<string | null>(null);
  // A card moves between the open list and Resolved, so its typed reply lives here.
  const [replies, setReplies] = useState<Record<string, string>>({});

  const draftBox = useRef<HTMLElement>(null);
  const startComment = useCallback((quote: string | null) => {
    // Return to an unfinished comment with its original selection and retry target.
    setDraft((current) => (current?.text || current?.threadId ? current : { quote, text: "" }));
    requestAnimationFrame(() => draftBox.current?.querySelector("textarea")?.focus());
  }, []);

  // The Page asks to open a highlighted comment or to start one on a selection.
  const request = useFileCommentRequest(workspaceId, path);
  const { onOpen } = props;
  useEffect(() => {
    if (!request) return;
    takeFileCommentRequest(workspaceId, path, request);
    onOpen();
    if (request.kind === "comment") startComment(request.quote);
    else {
      const threadId = request.threadIds[0] ?? null;
      setSelected(threadId);
      setScrollTo(
        threadId === null
          ? null
          : { threadId, ...(request.messageId ? { messageId: request.messageId } : {}) },
      );
      setRequested(threadId);
    }
  }, [onOpen, path, request, startComment, workspaceId]);
  // A Notice can open the window before its comments load, so scroll once the card is there.
  // A card can be taller than the column, so a reply's Notice scrolls to that reply.
  useEffect(() => {
    const card = [
      ...(column.current?.querySelectorAll<HTMLElement>("[data-thread-id]") ?? []),
    ].find((each) => each.dataset.threadId === scrollTo?.threadId);
    if (!card) return;
    const reply = [...card.querySelectorAll<HTMLElement>("[data-message-id]")].find(
      (each) => each.dataset.messageId === scrollTo?.messageId,
    );
    (reply ?? card).scrollIntoView({ block: "nearest" });
    setScrollTo(null);
  }, [scrollTo, threads.ready]);

  const comments = useMemo(() => {
    const listed = threads.ready?.comments ?? [];
    const order = (each: Comment) => places?.get(each.thread.id) ?? Number.POSITIVE_INFINITY;
    return [...listed].sort(
      (a, b) => order(a) - order(b) || a.thread.createdAtMs - b.thread.createdAtMs,
    );
  }, [places, threads.ready]);

  const post = useCallback(async () => {
    if (!draft || draft.text.trim() === "" || posting) return;
    setPosting(true);
    let threadId = draft.threadId;
    try {
      const sessionKey = await commentSession();
      if (!threadId) {
        threadId = (await bridge().createFileChat({ workspaceId, path })).thread.id;
        // Try again posts into the comment this press started; a draft begun since keeps its own.
        const started = threadId;
        setDraft((current) => (current === draft ? { ...current, threadId: started } : current));
      }
      const body = draft.quote
        ? quotedCommentBody(draft.quote, draft.text.trim())
        : draft.text.trim();
      await bridge().sendChatMessage({ workspaceId, threadId, body, sessionKey });
      setDraft((current) => (current === draft || current?.threadId === threadId ? null : current));
      setSelected(threadId);
      void threads.retry();
    } catch (error) {
      if (!isUnanswered(error)) refuse(draftBox.current);
      report("dohc could not post the comment.", error);
    } finally {
      setPosting(false);
    }
  }, [draft, path, posting, report, threads, workspaceId]);

  const canComment = threads.ready?.canComment === true;
  const blockedBy = threads.ready?.blockedBy;
  const card = (comment: Comment) => (
    <CommentCard
      key={comment.thread.id}
      comment={comment}
      canComment={canComment}
      ownerOnly={props.ownerOnly.ids.includes(comment.thread.id) && props.ownerOnly}
      lost={comment.thread.quote !== undefined && places?.get(comment.thread.id) === null}
      selected={selected === comment.thread.id}
      reply={replies[comment.thread.id] ?? ""}
      onReply={(text) => setReplies((current) => ({ ...current, [comment.thread.id]: text }))}
      workspaceId={workspaceId}
      report={report}
      onOpenPath={props.onOpenPath}
      onRead={() => {
        // Acting on the card answers the request, so resolving it leaves Resolved closed.
        setRequested(null);
        void threads.retry();
      }}
      onSelect={() => {
        setSelected(comment.thread.id);
        if (comment.thread.quote) revealFileComment(workspaceId, path, comment.thread.quote);
      }}
    />
  );
  const unresolved = unresolvedOf(comments);
  const resolved = comments.filter((each) => each.resolvedBy.length > 0);
  return (
    <aside
      ref={column}
      aria-label="Comments"
      data-testid="file-comments"
      className="flex w-[300px] shrink-0 flex-col overflow-hidden border-l border-line bg-bg max-[760px]:absolute max-[760px]:inset-y-0 max-[760px]:right-0 max-[760px]:z-10 max-[760px]:shadow-lg"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 px-3 py-2">
        <h3 className="m-0 text-[13px] font-semibold text-ink">Comments</h3>
        <div className="flex items-center gap-1">
          {canComment ? (
            <button
              type="button"
              data-testid="file-comment-new"
              onClick={() => startComment(null)}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-[12px] text-muted hover:bg-hover hover:text-ink"
            >
              <MessageSquarePlus size={13} aria-hidden />
              New comment
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Close comments"
            onClick={props.onClose}
            className="grid size-7 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
          >
            <X size={14} aria-hidden />
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 pb-3">
        {draft ? (
          // Escape drops the draft, not the whole file window.
          <section
            ref={draftBox}
            data-testid="file-comment-draft"
            data-edit-in-place
            className="rounded-lg border border-accent/50 bg-bg shadow-sm"
          >
            {draft.quote ? <Quote text={draft.quote} /> : null}
            <ChatComposer
              testIdPrefix="file-comment-draft"
              composerId="file-comment-draft"
              value={draft.text}
              sending={posting}
              placeholder={draft.quote ? "Comment on this text…" : "Comment on this file…"}
              sendLabel="Comment"
              onChange={(text) => setDraft((current) => (current ? { ...current, text } : current))}
              onSend={() => void post()}
              onEscape={() => setDraft(null)}
            />
            <div className="flex justify-end px-2 pb-2">
              <button
                type="button"
                onClick={() => setDraft(null)}
                className="inline-flex h-7 cursor-pointer items-center rounded-md px-2 text-[12px] text-muted hover:bg-hover hover:text-ink"
              >
                Cancel
              </button>
            </div>
          </section>
        ) : null}
        {blockedBy ? (
          <p
            role="status"
            data-testid="file-comments-blocked"
            className="m-0 py-2 text-[12px] leading-5 text-muted"
          >
            {BLOCKED_WORDS[blockedBy]}
          </p>
        ) : null}
        {threads.ready === null ? (
          threads.error ? (
            <div className="flex flex-col items-start gap-2 py-2 text-[12px] text-muted">
              <p role="status" className="m-0">
                Couldn’t load comments.
              </p>
              <button
                type="button"
                onClick={() => void threads.retry()}
                className="inline-flex h-7 cursor-pointer items-center rounded-md border border-line px-2 text-ink hover:bg-hover"
              >
                Try again
              </button>
            </div>
          ) : (
            <p role="status" className="m-0 py-2 text-[12px] text-muted">
              Loading comments…
            </p>
          )
        ) : comments.length === 0 && !draft && !blockedBy ? (
          <p
            data-testid="file-comments-empty"
            className="m-0 py-2 text-[12px] leading-5 text-muted"
          >
            {canComment
              ? "No comments yet. Select text in the page to comment on it, or comment on the whole file."
              : threads.ready.hasId
                ? "No comments."
                : "This file can’t have comments yet."}
          </p>
        ) : null}
        {comments.length > 0 && unresolved.length === 0 && !draft ? (
          <p className="m-0 py-2 text-[12px] text-muted">No open comments.</p>
        ) : null}
        {unresolved.map(card)}
        {resolved.length > 0 ? (
          <details
            data-testid="file-comments-resolved"
            open={resolved.some((each) => each.thread.id === requested) || undefined}
          >
            <summary className="cursor-pointer py-1 text-[12px] text-muted hover:text-ink">
              Resolved ({resolved.length})
            </summary>
            <div className="flex flex-col gap-2 pt-1">{resolved.map(card)}</div>
          </details>
        ) : null}
      </div>
    </aside>
  );
}

function Quote(props: { text: string }) {
  return (
    <p
      data-testid="file-comment-quote"
      className="mx-3 mb-0 mt-3 line-clamp-3 border-l-2 border-accent/60 pl-2 text-[12px] italic leading-5 text-muted"
    >
      {/* An agent may quote the Markdown; show the words as the Page does. */}
      {withoutMarkdownMarks(props.text) || props.text}
    </p>
  );
}

function CommentCard(props: {
  comment: Comment;
  // False where this viewer only reads: no reply, Resolve or Open again.
  canComment: boolean;
  ownerOnly: false | { sure: boolean };
  lost: boolean;
  selected: boolean;
  reply: string;
  onReply: (text: string) => void;
  workspaceId: string;
  report: Report;
  onOpenPath: (path: string, heading?: HeadingTarget) => void;
  onRead: () => void;
  onSelect: () => void;
}) {
  const { thread, messages } = props.comment;
  const { reply, onReply: setReply } = props;
  const [sending, setSending] = useState(false);
  const first = messages[0]!;
  const words = commentWords(thread, first.body);
  // A person's comment goes by its first line, spaces collapsed and cut with "…".
  const named = thread.title.replace(/…$/, "");
  const title = words.replace(/\s+/g, " ").startsWith(named) ? null : thread.title;
  const last = messages.at(-1)!;
  const resolved = props.comment.resolvedBy.length > 0;
  const card = useRef<HTMLElement>(null);
  const refused = (words: string, error: unknown) => {
    if (!isUnanswered(error)) refuse(card.current);
    props.report(words, error);
  };
  const mark = async (event: MouseEvent, state: "added" | "removed") => {
    // Resolving doesn't select the card, so the Page stays put.
    event.stopPropagation();
    try {
      await bridge().setChatReaction({
        workspaceId: props.workspaceId,
        threadId: thread.id,
        messageId: last.id,
        emoji: RESOLVED,
        state,
      });
      props.onRead();
    } catch (error) {
      refused("dohc could not change the comment.", error);
    }
  };
  // Taking back your ✅ opens the comment only when no one else's is there.
  // Otherwise a reply opens it for everyone, as any reply does.
  const openAgain = async (event: MouseEvent) => {
    if (!props.comment.resolvedByOthers) return mark(event, "removed");
    event.stopPropagation();
    // A second click while the reply posts would post it twice.
    if (sending) return;
    setSending(true);
    try {
      await bridge().sendChatMessage({
        workspaceId: props.workspaceId,
        threadId: thread.id,
        body: "Opened again",
        sessionKey: await commentSession(),
      });
      props.onRead();
    } catch (error) {
      refused("dohc could not open the comment again.", error);
    } finally {
      setSending(false);
    }
  };
  const send = async () => {
    const body = reply.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      await bridge().sendChatMessage({
        workspaceId: props.workspaceId,
        threadId: thread.id,
        body,
        sessionKey: await commentSession(),
      });
      setReply("");
      props.onRead();
    } catch (error) {
      refused("dohc could not post the reply.", error);
    } finally {
      setSending(false);
    }
  };
  return (
    <section
      ref={card}
      data-testid="file-comment"
      data-thread-id={thread.id}
      aria-current={props.selected ? "true" : undefined}
      onClick={props.onSelect}
      className={`cursor-default rounded-lg border bg-bg ${props.selected ? "border-accent/60 shadow-sm" : "border-line"}`}
    >
      {resolved ? (
        <div className="flex items-center justify-between gap-2 px-3 pt-2 text-[11px] text-subtle">
          <span data-testid="file-comment-resolved-by">
            Resolved by {props.comment.resolvedBy.join(", ")}
          </span>
          {props.comment.resolvedByMe && props.canComment ? (
            <button
              type="button"
              disabled={sending}
              onClick={(event) => void openAgain(event)}
              className="cursor-pointer rounded-md px-1.5 py-0.5 text-muted hover:bg-hover hover:text-ink"
            >
              Open again
            </button>
          ) : null}
        </div>
      ) : props.canComment ? (
        <button
          type="button"
          aria-label="Resolve"
          title="Resolve"
          data-testid="file-comment-resolve"
          onClick={(event) => void mark(event, "added")}
          className="float-right m-1.5 grid size-7 cursor-pointer place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
        >
          <Check size={14} aria-hidden />
        </button>
      ) : null}
      {props.ownerOnly ? (
        <p
          title="Nobody you share this file with can read this comment."
          className={`m-0 flex w-fit items-center gap-1 px-3 pt-2 text-[11px] text-subtle ${props.ownerOnly.sure ? "" : "invisible"}`}
        >
          <Lock size={11} aria-hidden />
          Only you
          <span className="sr-only">. Nobody you share this file with can read this comment.</span>
        </p>
      ) : null}
      {props.lost && !resolved ? (
        <p className="m-0 px-3 pt-2 text-[11px] text-subtle">Can’t find this text in the page.</p>
      ) : null}
      {thread.quote ? <Quote text={thread.quote} /> : null}
      {title ? (
        <p
          data-testid="file-comment-title"
          className="m-0 px-3 pt-2 text-[13px] font-medium text-ink"
        >
          {title}
        </p>
      ) : null}
      <ol className="m-0 flex list-none flex-col gap-2 p-3">
        {messages.map((message, index) => (
          <li
            key={message.id}
            data-testid="file-comment-message"
            data-message-id={message.id}
            data-author-kind={message.authorKind}
          >
            <div className="flex items-center gap-1.5 text-[12px]">
              <ChatAvatar
                name={chatAuthorLabel(message)}
                kind={message.authorKind}
                presentation={message.presentation}
                size="strip"
                {...(message.linkAgent ? { linkAgent: true } : {})}
              />
              <span className="truncate font-medium text-ink">
                <AgentName
                  kind={message.authorKind}
                  presentation={message.presentation}
                  {...(message.linkAgent ? { linkAgent: true } : {})}
                >
                  {chatAuthorLabel(message)}
                </AgentName>
              </span>
              <span className="shrink-0 text-subtle">{relativeTime(message.createdAtMs)}</span>
            </div>
            {message.deletedAtMs !== undefined ? (
              <DeletedMessageLine testId="file-comment-deleted" className="pl-6" />
            ) : (
              <div
                data-testid="file-comment-body"
                className="whitespace-pre-wrap break-words pl-6 text-[13px] leading-5 text-ink"
              >
                <MentionText
                  body={index === 0 ? words : message.body}
                  candidates={NO_CANDIDATES}
                  {...(message.attachments ? { attachments: message.attachments } : {})}
                  onOpenPath={(target, anchor) =>
                    props.onOpenPath(
                      target,
                      anchor ? { anchor, nonce: nextLinkNavigation() } : undefined,
                    )
                  }
                />
              </div>
            )}
          </li>
        ))}
      </ol>
      {/* Only the comment being read takes a reply, as in a document's comments. */}
      {props.canComment && (props.selected || reply !== "") ? (
        // Escape clears a typed reply first; the next Escape closes the window.
        <div {...(reply !== "" ? { "data-edit-in-place": true } : {})}>
          <ChatComposer
            testIdPrefix="file-comment-reply"
            composerId={`file-comment-reply-${thread.id}`}
            value={reply}
            sending={sending}
            placeholder={resolved ? "Reply to open it again…" : "Reply…"}
            sendLabel="Reply"
            onChange={setReply}
            onSend={() => void send()}
            onEscape={() => setReply("")}
          />
        </div>
      ) : null}
    </section>
  );
}
