import { fetchShareWeb } from "./apiVersion";
import {
  normalizeShareDiscussionBody,
  normalizeShareDiscussionDisplayName,
} from "@dohc/security-contract/share-discussion";
import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  mergeDiscussionMessages,
  mergeDiscussionWindowMessages,
  parseDiscussionAppendResult,
  parseDiscussionActivity,
  parseDiscussionPage,
  parseDiscussionWriteState,
  type PublicDiscussionMessage,
  type PublicDiscussionPage,
  type ShareAccess,
} from "./model";
import { RETRY_BUDGET_MS, RETRY_INITIAL_MS, RETRY_MAX_MS } from "./retry";
import { LINK_REFUSALS, parseLinkRefusal } from "@dohc/security-contract/link-refusal";
import { SESSION_HEADER, untilVisible, waitForRetry } from "./viewFiles";

class VerifiedLinkRefusal extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}
async function readLinkRefusal(response: Response): Promise<VerifiedLinkRefusal | null> {
  if (response.ok) return null;
  const code = parseLinkRefusal(
    await response
      .clone()
      .json()
      .catch(() => null),
    response.status,
  );
  return code
    ? new VerifiedLinkRefusal(
        LINK_REFUSALS[code].error,
        response.status === 429 || response.status === 503,
      )
    : null;
}
const refusalMessage = (error: unknown, fallback: string) =>
  error instanceof VerifiedLinkRefusal ? error.message : fallback;

const DISCUSSION_ACTIVITY_HOLD_MS = 30_000;
const DISCUSSION_ACTIVITY_LIMIT = 100;
const SUBMIT_STATUS_ID = "comment-submit-status";
const NAME_HELP_ID = "comment-name-help";

type ComposerState = "syncing" | "available" | "blocked" | "paused" | "limit-reached";
type InitialLoadState = "loading" | "failed" | "ready";
type FollowerPhase = "live" | "stopped" | "recovering";
type ActivityFollowerResult = "cancelled" | "stopped";

interface SubmitIntent {
  body: string;
  claimedName?: string;
  idempotencyKey: string;
}

async function boundedRequest(
  request: () => Promise<Response>,
  shouldRetry: (response: Response) => boolean,
  retryThrownFailures: boolean,
  signal: AbortSignal,
): Promise<Response> {
  let delayMs = RETRY_INITIAL_MS;
  let waitedMs = 0;
  let lastRefusal: VerifiedLinkRefusal | null = null;
  while (true) {
    if (signal.aborted) throw new Error("cancelled");
    try {
      const response = await request();
      const refusal = await readLinkRefusal(response);
      if (refusal && (!refusal.retryable || !shouldRetry(response))) throw refusal;
      lastRefusal = refusal;
      if (!shouldRetry(response)) return response;
      await response.body?.cancel().catch(() => undefined);
    } catch (error: unknown) {
      if (error instanceof VerifiedLinkRefusal || !retryThrownFailures || signal.aborted)
        throw error;
    }
    if (waitedMs + delayMs > RETRY_BUDGET_MS) throw lastRefusal ?? new Error("refused");
    await waitForRetry(delayMs, signal);
    waitedMs += delayMs;
    delayMs = Math.min(delayMs * 2, RETRY_MAX_MS);
  }
}

function discussionRequest(
  session: string,
  path: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  return fetchShareWeb(path, {
    ...init,
    credentials: "same-origin",
    headers: {
      [SESSION_HEADER]: session,
      ...Object.fromEntries(new Headers(init.headers)),
    },
    signal,
  });
}

async function loadDiscussionPage(
  session: string,
  cursor: string | null,
  signal: AbortSignal,
): Promise<PublicDiscussionPage> {
  const search = new URLSearchParams({ direction: "newest-first" });
  if (cursor !== null) search.set("cursor", cursor);
  const response = await boundedRequest(
    () => discussionRequest(session, `/api/view/discussion?${search}`, {}, signal),
    (candidate) => candidate.status === 429,
    false,
    signal,
  );
  if (signal.aborted) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("cancelled");
  }
  if (!response.ok) throw new Error("refused");
  const body: unknown = await response.json();
  if (signal.aborted) throw new Error("cancelled");
  const page = parseDiscussionPage(body);
  if (!page) throw new Error("refused");
  return page;
}

async function followDiscussionActivity(
  session: string,
  baselineRevision: number,
  signal: AbortSignal,
  apply: (activity: NonNullable<ReturnType<typeof parseDiscussionActivity>>) => boolean,
  refused: (message: string | null) => void,
): Promise<ActivityFollowerResult> {
  let since = baselineRevision;
  let holdMs = 0;
  let retryDelayMs = RETRY_INITIAL_MS;
  while (!signal.aborted) {
    if (document.visibilityState === "hidden") {
      await untilVisible(signal);
      // Reads what was missed at once, then waits for more.
      holdMs = 0;
      retryDelayMs = RETRY_INITIAL_MS;
      continue;
    }
    const search = new URLSearchParams({
      since: String(since),
      hold: String(holdMs),
      limit: String(DISCUSSION_ACTIVITY_LIMIT),
    });
    let response: Response;
    try {
      response = await discussionRequest(
        session,
        `/api/view/discussion/activity?${search}`,
        {},
        signal,
      );
    } catch {
      if (signal.aborted) return "cancelled";
      await waitForRetry(retryDelayMs, signal).catch(() => undefined);
      retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
      continue;
    }
    if (signal.aborted) {
      await response.body?.cancel().catch(() => undefined);
      return "cancelled";
    }
    const refusal = await readLinkRefusal(response);
    if (signal.aborted) return "cancelled";
    if (refusal) {
      refused(refusal.message);
      if (!refusal.retryable) return "stopped";
    }
    if (response.status === 409 || response.status === 429 || response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      await waitForRetry(retryDelayMs, signal).catch(() => undefined);
      retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      refused(null);
      return "stopped";
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error: unknown) {
      if (signal.aborted) return "cancelled";
      if (error instanceof SyntaxError) {
        refused(null);
        return "stopped";
      }
      await waitForRetry(retryDelayMs, signal).catch(() => undefined);
      retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
      continue;
    }
    if (signal.aborted) return "cancelled";
    const activity = parseDiscussionActivity(body);
    if (
      !activity ||
      activity.cursorRevision < since ||
      (activity.hasMore && activity.cursorRevision === since) ||
      !apply(activity)
    ) {
      refused(null);
      return "stopped";
    }
    since = activity.cursorRevision;
    holdMs = activity.hasMore ? 0 : DISCUSSION_ACTIVITY_HOLD_MS;
    retryDelayMs = RETRY_INITIAL_MS;
    refused(null);
  }
  return "cancelled";
}

function newIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function exactIntent(
  previous: SubmitIntent | null,
  body: string,
  claimedName: string,
): SubmitIntent {
  const nextClaimedName = claimedName.length === 0 ? undefined : claimedName;
  if (previous && previous.body === body && previous.claimedName === nextClaimedName) {
    return previous;
  }
  return {
    body,
    ...(nextClaimedName === undefined ? {} : { claimedName: nextClaimedName }),
    idempotencyKey: newIdempotencyKey(),
  };
}

function formatCommentTime(createdAtMs: number, nowMs: number): string {
  const diffMs = nowMs - createdAtMs;
  if (diffMs >= 0 && diffMs < 60_000) return "just now";
  if (diffMs >= 0 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
  if (diffMs >= 0 && diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}h ago`;
  if (diffMs >= 0 && diffMs < 7 * 86_400_000) return `${Math.floor(diffMs / 86_400_000)}d ago`;
  const date = new Date(createdAtMs);
  const sameYear = date.getFullYear() === new Date(nowMs).getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(date);
}

function CommentRow({ message, nowMs }: { message: PublicDiscussionMessage; nowMs: number }) {
  if (message.deleted) {
    return <li className="comment-row comment-deleted">Comment deleted by the owner</li>;
  }
  const timestamp = new Date(message.createdAtMs);
  return (
    <li className="comment-row">
      <div className="comment-header">
        <p className="comment-author">
          <span>{message.author.displayName}</span>
          {message.author.kind === "link" ? <span className="unverified">Unverified</span> : null}
        </p>
        <time
          className="comment-time"
          dateTime={timestamp.toISOString()}
          title={timestamp.toLocaleString()}
        >
          {formatCommentTime(message.createdAtMs, nowMs)}
        </time>
      </div>
      <p className="comment-body">{message.body}</p>
    </li>
  );
}

interface CommentsPanelProps {
  access: ShareAccess;
  session: string;
  onAccessChange?: (session: string, access: ShareAccess) => void;
  /** Hears how many comments are loaded, and whether earlier ones remain. */
  onCount?: (count: number, more: boolean) => void;
}

export function CommentsPanel(props: CommentsPanelProps) {
  return <SessionComments key={props.session} {...props} />;
}

function SessionComments(props: CommentsPanelProps) {
  const [messages, setMessages] = useState<PublicDiscussionMessage[] | null>(null);
  const [loadState, setLoadState] = useState<InitialLoadState>("loading");
  const [loadError, setLoadError] = useState("Comments didn't load.");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [earlierCursor, setEarlierCursor] = useState<string | null>(null);
  const [earlierPending, setEarlierPending] = useState(false);
  const [earlierError, setEarlierError] = useState<string | null>(null);
  const [body, setBody] = useState("");
  const [claimedName, setClaimedName] = useState("");
  const [nameLocked, setNameLocked] = useState(false);
  const [pending, setPending] = useState(false);
  const [composerState, setComposerState] = useState<ComposerState>("syncing");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [followerError, setFollowerError] = useState<string | null>(null);
  const [followerPhase, setFollowerPhase] = useState<FollowerPhase>("live");
  const messagesRef = useRef<PublicDiscussionMessage[] | null>(null);
  const pageControllerRef = useRef<AbortController | null>(null);
  const earlierPendingRef = useRef(false);
  const hasEarlierHistoryRef = useRef(false);
  const seenEarlierCursorsRef = useRef(new Set<string>());
  const withheldTombstonesRef = useRef(new Map<string, PublicDiscussionMessage>());
  const submitControllerRef = useRef<AbortController | null>(null);
  const pendingRef = useRef(false);
  const intentRef = useRef<SubmitIntent | null>(null);
  const composerRevisionRef = useRef(0);
  const followerPhaseRef = useRef<FollowerPhase>("live");
  const onAccessChangeRef = useRef(props.onAccessChange);
  const normalizedBody = normalizeShareDiscussionBody(body);
  const bodyInvalid = body.length > 0 && normalizedBody === null;
  const normalizedName =
    claimedName.length === 0 ? null : normalizeShareDiscussionDisplayName(claimedName);
  const nameInvalid = normalizedName?.ok === false ? normalizedName.reason : null;
  onAccessChangeRef.current = props.onAccessChange;

  const adoptProfileName = (profileName: string | null) => {
    if (profileName === null) return;
    setClaimedName(profileName);
    setNameLocked(true);
  };

  const enterFollowerPhase = (phase: FollowerPhase) => {
    followerPhaseRef.current = phase;
    setFollowerPhase(phase);
  };

  const applyActivity = (
    session: string,
    activity: NonNullable<ReturnType<typeof parseDiscussionActivity>>,
    recovering: boolean,
  ): boolean => {
    if (!messagesRef.current) return false;
    let merged: PublicDiscussionMessage[] | null;
    if (hasEarlierHistoryRef.current) {
      const windowMerge = mergeDiscussionWindowMessages(messagesRef.current, activity.messages);
      if (!windowMerge) return false;
      const retained = mergeDiscussionMessages(
        [...withheldTombstonesRef.current.values()],
        windowMerge.withheldTombstones,
      );
      if (!retained) return false;
      withheldTombstonesRef.current = new Map(
        retained.map((message) => [message.messageId, message]),
      );
      merged = windowMerge.messages;
    } else {
      merged = mergeDiscussionMessages(messagesRef.current, activity.messages);
    }
    if (!merged) return false;
    onAccessChangeRef.current?.(session, activity.access);
    messagesRef.current = merged;
    setMessages(merged);
    const priorComposerRevision = composerRevisionRef.current;
    composerRevisionRef.current = Math.max(priorComposerRevision, activity.latestRevision);
    adoptProfileName(activity.profileName);
    setComposerState((current) => {
      if (current === "limit-reached") return current;
      if (activity.latestRevision < priorComposerRevision) return current;
      return activity.composerState;
    });
    if (recovering) enterFollowerPhase("live");
    return true;
  };

  const startFollower = (
    session: string,
    baselineRevision: number,
    controller: AbortController,
    recovering: boolean,
  ) => {
    void followDiscussionActivity(
      session,
      baselineRevision,
      controller.signal,
      (activity) => applyActivity(session, activity, recovering),
      setFollowerError,
    ).then((result) => {
      if (result === "stopped" && !controller.signal.aborted) enterFollowerPhase("stopped");
    });
  };

  useEffect(() => {
    const controller = new AbortController();
    pageControllerRef.current?.abort();
    pageControllerRef.current = controller;
    setLoadState("loading");
    void loadDiscussionPage(props.session, null, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        messagesRef.current = loaded.messages;
        hasEarlierHistoryRef.current = loaded.nextCursor !== null;
        setMessages(loaded.messages);
        setEarlierCursor(loaded.nextCursor);
        if (loaded.nextCursor !== null) {
          seenEarlierCursorsRef.current.add(loaded.nextCursor);
        }
        composerRevisionRef.current = loaded.activityRevision;
        setClaimedName(loaded.profileName ?? "");
        setNameLocked(loaded.profileName !== null);
        setLoadState("ready");
        startFollower(props.session, loaded.activityRevision, controller, false);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setLoadError(refusalMessage(error, "Comments didn't load."));
          setLoadState("failed");
        }
      });
    return () => {
      pageControllerRef.current?.abort();
      pageControllerRef.current = null;
      earlierPendingRef.current = false;
      submitControllerRef.current?.abort();
      submitControllerRef.current = null;
      pendingRef.current = false;
    };
  }, [loadAttempt, props.session]);

  const loadEarlierComments = async () => {
    const cursor = earlierCursor;
    const controller = pageControllerRef.current;
    const session = props.session;
    if (
      cursor === null ||
      controller === null ||
      followerPhaseRef.current !== "live" ||
      earlierPendingRef.current
    ) {
      return;
    }
    earlierPendingRef.current = true;
    setEarlierPending(true);
    setEarlierError(null);
    try {
      const page = await loadDiscussionPage(session, cursor, controller.signal);
      if (
        controller.signal.aborted ||
        followerPhaseRef.current !== "live" ||
        !messagesRef.current
      ) {
        return;
      }
      if (page.nextCursor !== null && seenEarlierCursorsRef.current.has(page.nextCursor)) {
        throw new Error("refused");
      }
      const pageIds = new Set(page.messages.map((message) => message.messageId));
      const retained = [...withheldTombstonesRef.current.values()].filter((message) =>
        pageIds.has(message.messageId),
      );
      const merged = mergeDiscussionMessages(page.messages, [...messagesRef.current, ...retained]);
      if (!merged) throw new Error("refused");
      if (page.nextCursor !== null) {
        seenEarlierCursorsRef.current.add(page.nextCursor);
      }
      messagesRef.current = merged;
      for (const message of retained) {
        withheldTombstonesRef.current.delete(message.messageId);
      }
      hasEarlierHistoryRef.current = page.nextCursor !== null;
      setMessages(merged);
      setEarlierCursor(page.nextCursor);
    } catch (error: unknown) {
      if (!controller.signal.aborted && followerPhaseRef.current === "live") {
        setEarlierError(refusalMessage(error, "Earlier comments didn't load."));
      }
    } finally {
      if (!controller.signal.aborted) {
        earlierPendingRef.current = false;
        setEarlierPending(false);
      }
    }
  };

  const recoverDiscussion = () => {
    if (followerPhaseRef.current !== "stopped") return;
    const session = props.session;
    const controller = new AbortController();
    pageControllerRef.current?.abort();
    pageControllerRef.current = controller;
    enterFollowerPhase("recovering");
    setFollowerError(null);
    void loadDiscussionPage(session, null, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        messagesRef.current = loaded.messages;
        hasEarlierHistoryRef.current = loaded.nextCursor !== null;
        seenEarlierCursorsRef.current = new Set(
          loaded.nextCursor === null ? [] : [loaded.nextCursor],
        );
        withheldTombstonesRef.current = new Map();
        earlierPendingRef.current = false;
        setMessages(loaded.messages);
        setEarlierCursor(loaded.nextCursor);
        setEarlierPending(false);
        setEarlierError(null);
        composerRevisionRef.current = Math.max(
          composerRevisionRef.current,
          loaded.activityRevision,
        );
        adoptProfileName(loaded.profileName);
        startFollower(session, loaded.activityRevision, controller, true);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setFollowerError(refusalMessage(error, "Comments stopped updating."));
          enterFollowerPhase("stopped");
        }
      });
  };

  const editDraft = (field: "body" | "name", value: string) => {
    intentRef.current = null;
    setSubmitError(null);
    if (field === "body") setBody(value);
    else setClaimedName(value);
  };

  const submitComment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      props.access === "view" ||
      followerPhaseRef.current !== "live" ||
      composerState !== "available" ||
      normalizedBody === null ||
      nameInvalid !== null ||
      pendingRef.current
    ) {
      return;
    }
    const intent = exactIntent(
      intentRef.current,
      normalizedBody,
      normalizedName?.ok === true ? normalizedName.value : "",
    );
    intentRef.current = intent;
    const session = props.session;
    const controller = new AbortController();
    submitControllerRef.current?.abort();
    submitControllerRef.current = controller;
    pendingRef.current = true;
    setPending(true);

    try {
      const serialized = JSON.stringify({
        body: intent.body,
        idempotencyKey: intent.idempotencyKey,
        ...(intent.claimedName === undefined ? {} : { claimedName: intent.claimedName }),
      });
      const response = await boundedRequest(
        () =>
          discussionRequest(
            session,
            "/api/view/discussion",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: serialized,
            },
            controller.signal,
          ),
        (candidate) => candidate.status === 429 || candidate.status >= 500,
        true,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (response.status === 403 || response.status === 413) {
        const result = await response.json();
        if (controller.signal.aborted) return;
        const resultState = parseDiscussionWriteState(result);
        const recognizedState =
          (response.status === 403 &&
            resultState !== null &&
            (resultState.state === "blocked" || resultState.state === "paused")) ||
          (response.status === 413 && resultState?.state === "limit-reached");
        if (recognizedState && resultState) {
          if (resultState.state === "limit-reached") {
            intentRef.current = null;
            setSubmitError(null);
            setComposerState("limit-reached");
            return;
          }
          if (resultState.activityRevision >= composerRevisionRef.current) {
            composerRevisionRef.current = resultState.activityRevision;
            intentRef.current = null;
            setSubmitError(null);
            setComposerState((current) => {
              if (current === "limit-reached") return current;
              return resultState.state;
            });
          } else {
            setSubmitError("The comment didn't post. Try again.");
          }
          return;
        }
      } else if (response.ok) {
        const result = await response.json();
        if (controller.signal.aborted) return;
        const acknowledgement = parseDiscussionAppendResult(result);
        const merged =
          acknowledgement && messagesRef.current
            ? mergeDiscussionMessages(messagesRef.current, [acknowledgement.message])
            : null;
        if (acknowledgement && merged) {
          messagesRef.current = merged;
          setMessages(merged);
          if (intent.claimedName !== undefined && acknowledgement.kind === "live") {
            setClaimedName(acknowledgement.message.author.displayName);
            setNameLocked(true);
          }
          intentRef.current = null;
          setBody("");
          setSubmitError(null);
          return;
        }
      }
      setSubmitError("The comment didn't post. Try again.");
    } catch (error: unknown) {
      if (!controller.signal.aborted)
        setSubmitError(refusalMessage(error, "The comment didn't post. Try again."));
    } finally {
      if (!controller.signal.aborted) {
        submitControllerRef.current = null;
        pendingRef.current = false;
        setPending(false);
      }
    }
  };

  const { onCount } = props;
  useEffect(() => {
    onCount?.(messages?.length ?? 0, earlierCursor !== null);
  }, [onCount, messages, earlierCursor]);

  const disabled = pending || composerState !== "available" || followerPhase !== "live";
  const stateCopy =
    composerState === "blocked"
      ? "The owner turned off comments for this browser."
      : composerState === "paused"
        ? "The owner paused comments. You can still read everything."
        : composerState === "limit-reached"
          ? "You can't post more comments here. You can still read everything."
          : bodyInvalid
            ? "This comment is too long. Shorten it before posting."
            : nameInvalid === "too-long"
              ? "This name is too long. Use 40 characters or fewer."
              : nameInvalid === "empty"
                ? "This name has no visible characters. Type a name or clear the field."
                : submitError
                  ? submitError
                  : "";
  return (
    <aside className="comments-panel" aria-labelledby="comments-title">
      <div className="comments-header">
        <h2 id="comments-title">Comments</h2>
        <p className="comments-helper">
          {props.access !== "view"
            ? "Anyone with the link can also comment. Names they give are not verified."
            : "Anyone with the link can read what you selected."}
        </p>
      </div>
      <div className="comments-scroll">
        {loadState === "ready" && earlierCursor !== null ? (
          <div>
            {earlierError ? (
              <p className="comments-empty" role="status">
                {earlierError}
              </p>
            ) : null}
            <div className="comment-submit-row">
              <button
                type="button"
                disabled={earlierPending || followerPhase !== "live"}
                onClick={() => void loadEarlierComments()}
              >
                Load earlier comments
              </button>
            </div>
          </div>
        ) : null}
        {loadState === "loading" ? (
          <p className="comments-empty">Loading comments…</p>
        ) : loadState === "failed" ? (
          <div>
            <p className="comments-empty">{loadError}</p>
            <div className="comment-submit-row">
              <button type="button" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>
                Try again
              </button>
            </div>
          </div>
        ) : messages?.length === 0 ? (
          <p className="comments-empty">No comments yet.</p>
        ) : (
          <ol className="comment-list">
            {messages?.map((message) => (
              <CommentRow key={message.messageId} message={message} nowMs={Date.now()} />
            ))}
          </ol>
        )}
        {loadState === "ready" && followerPhase === "live" && followerError ? (
          <p className="comment-submit-status" role="status">
            {followerError}
          </p>
        ) : null}
        {loadState === "ready" && followerPhase !== "live" ? (
          <div>
            <p className="comment-submit-status" role="status">
              {followerError ?? "Comments stopped updating."}
            </p>
            <div className="comment-submit-row">
              <button
                type="button"
                disabled={followerPhase === "recovering"}
                onClick={recoverDiscussion}
              >
                Try again
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {loadState === "ready" && props.access !== "view" ? (
        <form
          className="comment-composer"
          aria-describedby={`${NAME_HELP_ID} ${SUBMIT_STATUS_ID}`}
          onSubmit={(event) => void submitComment(event)}
        >
          <label htmlFor="comment-name">Name (optional)</label>
          <input
            id="comment-name"
            name="claimedName"
            value={claimedName}
            disabled={disabled || nameLocked}
            aria-describedby={`${NAME_HELP_ID} ${SUBMIT_STATUS_ID}`}
            onChange={(event) => editDraft("name", event.currentTarget.value)}
          />
          <p id={NAME_HELP_ID} className="comments-field-help">
            Shown with your comments, marked unverified. It can't be changed later.
          </p>
          <label htmlFor="comment-body">Comment</label>
          <textarea
            id="comment-body"
            name="body"
            placeholder="Add a comment"
            value={body}
            disabled={disabled}
            aria-describedby={SUBMIT_STATUS_ID}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            onChange={(event) =>
              editDraft("body", event.currentTarget.value.replaceAll("\u0000", ""))
            }
          />
          <div className="comment-submit-row">
            <button
              type="submit"
              disabled={disabled || normalizedBody === null || nameInvalid !== null}
            >
              Post comment
            </button>
          </div>
          <p
            id={SUBMIT_STATUS_ID}
            className="comment-submit-status"
            role="status"
            aria-atomic="true"
          >
            {stateCopy}
          </p>
        </form>
      ) : null}
    </aside>
  );
}
