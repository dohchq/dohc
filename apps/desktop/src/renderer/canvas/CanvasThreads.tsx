import { ArrowLeft, ArrowUp, ExternalLink, LockKeyhole, UserPlus } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type RefObject,
} from "react";
import type {
  CanvasThreadLink,
  CanvasThreadView,
  T3CodeModelChoice,
} from "../../ipc/bridgeContract";
import { isActionRefused, withErrorWords } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import {
  T3CodeChoice,
  T3CodeAllowAgain,
  useT3CodeAccess,
  type T3CodeThreadChoice,
} from "../settings/T3CodeThread";
import type { MenuEntry } from "../ui/Menu";
import { isComposingKey } from "../ui/keys";
import { animate, refuse } from "../reducedMotion";
import { playSound } from "../sound";
import { textHash } from "../textHash";
import { windowFocused, windowWasFocused } from "../windowFocus";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import {
  AgentThreadAnswerForm,
  type ThreadAnswerDrafts,
  type ThreadAnswerView,
} from "../workbench/AgentThreadAnswerDialog";
import type { NeedsYouStore } from "./needsYou/NeedsYou";
import { Ended } from "./needsYou/NeedsYouCards";
import { createNeedsYouSends } from "./needsYou/needsYouSends";
import { threadQuestionId } from "./needsYou/needsYouStack";
import { useSeenWidget, type Items } from "./seen";
import type { Bounds } from "./types";
import { WidgetMenuItems } from "./WidgetSettings";
import "./threads.css";

type Scope = { workspaceId: string; canvasId: string };
type LinkInput = Parameters<ReturnType<typeof bridge>["linkCanvasThread"]>[0];
type NewSource = Extract<LinkInput["source"], { kind: "new" }>;

export function CanvasThreadPicker(
  props: Scope & {
    busy: boolean;
    setBusy: (busy: boolean) => void;
    create: boolean;
    bounds: Bounds;
    placed: (link: CanvasThreadLink) => void;
  },
) {
  const { create, workspaceId, canvasId, bounds } = props;
  const searchId = useId();
  const [ready, setReady] = useState<string | null>(null);
  const [picked, pick] = useState<T3CodeThreadChoice | null>(null);
  const [projectId, project] = useState("");
  const [model, setModel] = useState<T3CodeModelChoice | null>(null);
  const [effort, setEffort] = useState<NewSource["effort"]>();
  const [message, setMessage] = useState("");
  const { busy, setBusy } = props;
  useEffect(() => () => setBusy(false), [setBusy]);
  const [error, setError] = useState("");
  const requests = useRequestSequence([useWorkspaceSession(), canvasId]);
  const go = useRef<HTMLButtonElement>(null);
  const last = useRef<{ key: string; id: string } | null>(null);
  async function submit() {
    if (busy || !ready) return;
    const key = JSON.stringify([projectId, model, effort, message]);
    if (key !== last.current?.key) last.current = { key, id: crypto.randomUUID() };
    const source: LinkInput["source"] | null = create
      ? {
          kind: "new",
          title: message.trim().split("\n")[0]!.slice(0, 80),
          message,
          projectId,
          model: model ?? undefined,
          effort,
          requestId: last.current.id,
        }
      : picked
        ? { kind: "existing", threadId: picked.id }
        : null;
    if (!source) return;
    const token = requests.next();
    setBusy(true);
    setError("");
    try {
      const link = await bridge().linkCanvasThread({ workspaceId, canvasId, source, bounds });
      if (requests.isCurrent(token)) props.placed(link);
    } catch (cause) {
      if (requests.isCurrent(token)) {
        if (isActionRefused(cause)) refuse(go.current);
        setError(
          withErrorWords(
            create
              ? "Check T3 Code before starting another thread."
              : "Could not link this thread.",
            cause,
          ),
        );
        setBusy(false);
      }
    }
  }
  return (
    <div className="cv-thread-picker">
      <p>
        <LockKeyhole size={14} /> This widget stays on this device, even when you share the canvas.
      </p>
      <fieldset disabled={busy}>
        <T3CodeChoice
          canvas
          searchId={searchId}
          onReady={setReady}
          picked={picked?.id ?? null}
          onPick={pick}
          newThread={
            create
              ? {
                  created: false,
                  picked: true,
                  title: "",
                  onPick: project,
                  model,
                  onModel: setModel,
                  canvas: {
                    effort: effort?.value ?? "",
                    onEffort: (value, id) =>
                      setEffort(
                        value && id
                          ? { id: id as NonNullable<NewSource["effort"]>["id"], value }
                          : undefined,
                      ),
                  },
                }
              : undefined
          }
        />
        {ready && create && (
          <label>
            First message
            <textarea
              rows={4}
              value={message}
              onChange={(e) => setMessage(e.currentTarget.value)}
            />
          </label>
        )}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {ready && (
        <button
          ref={go}
          className="cv-primary"
          disabled={busy || (create ? !projectId || !message.trim() : !picked)}
          onClick={() => void submit()}
        >
          {busy ? "Connecting…" : create ? "Start thread" : "Link thread"}
        </button>
      )}
    </div>
  );
}

function Reconnect({ retry }: { retry: () => Promise<void> }) {
  const access = useT3CodeAccess();
  if (!access.state?.canKeep) return null;
  return (
    <T3CodeAllowAgain
      access={{
        ...access,
        allow: async (mode) => {
          const allowed = await access.allow(mode);
          if (allowed) void retry();
          return allowed;
        },
      }}
    />
  );
}

// What a thread's status tells the person. One at rest says nothing.
const statusOf = (thread: { status: string; waiting: boolean; readOnly?: boolean }) =>
  thread.waiting
    ? "Needs you"
    : thread.readOnly
      ? "Read only"
      : thread.status === "idle" || thread.status === "completed"
        ? undefined
        : thread.status;

const WORKING = new Set(["queued", "starting", "running", "waiting"]);
// A fingerprint of each thing a thread shows. A finished thread is compared, and so is one that needs
// this person. While it runs it changes all the time, which is its agent's work.
function itemsOf(view: CanvasThreadView): Items | undefined {
  if (!view.waiting && WORKING.has(view.status)) return undefined;
  // A question stands for itself, so the next one is news and the last one's answer is not.
  const items: Record<string, string> = { status: view.questionId ? "" : (statusOf(view) ?? "") };
  if (view.questionId) items["question/" + view.questionId] = "";
  for (const { id, text } of view.messages) items[id] = print(text);
  return items;
}
const print = (text: string) => textHash(text.trim()).toString(36);

// Session-only drafts survive a canvas switch. Never put thread text in the layout.
export type ThreadDrafts = Map<string, { message: string; requestId: string }>;
type QuestionFocus = { id?: string; childId?: string; title: string; requestId: string | null };
const childOf = (focus?: QuestionFocus | null) =>
  focus?.childId ? { id: focus.childId, title: focus.title } : undefined;

export function CanvasThread(
  props: Scope & {
    link: CanvasThreadLink;
    drafts: ThreadDrafts;
    questionStore?: NeedsYouStore;
    questionFocus?: QuestionFocus | null;
  },
) {
  const { workspaceId, canvasId, link, questionFocus } = props;
  const [child, setChild] = useState(() => childOf(questionFocus));
  const childId = child?.id;
  const target = { workspaceId, canvasId, linkId: link.id, childId };
  const session = useWorkspaceSession();
  const read = useWorkspaceQuery(session, {
    key: JSON.stringify(target),
    load: () => bridge().readCanvasThread(target),
  });
  const { retry, pending, value } = read;
  const view = value && "messages" in value ? value : undefined;
  // This and its way back stay on show until a read answers, as an ask for access may be waiting.
  const accessProblem = value && "accessProblem" in value ? value.accessProblem : undefined;
  // A new read forgets the last failure. It stays on show until that read has an answer.
  const failure = useRef<unknown>(null);
  if (!pending) failure.current = read.error;
  const failed = failure.current !== null || !!accessProblem;
  const widget = useSeenWidget();
  useEffect(() => {
    if (!view || !widget) return;
    const part = "thread:" + (childId ?? "");
    const needs = view.children.filter((c) => c.waiting && c.id !== childId);
    widget.items(part + ":needs", Object.fromEntries(needs.map((c) => ["needs/" + c.id, ""])));
    const items = itemsOf(view);
    // T3 Code gives the newest messages only.
    if (items) widget.items(part, items, true);
    else widget.begin(part);
  }, [widget, view, childId]);
  const [guest, share] = useState(false);
  const [question, answer] = useState<QuestionFocus>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sends = useRequestSequence([session, link.id, childId]);
  const opens = useRequestSequence([session, link.id, childId]);
  const draftKey = JSON.stringify([link.id, childId]);
  const [, setDraftVersion] = useState(0);
  const draft = props.drafts.get(draftKey);
  const root = useRef<HTMLDivElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const approval = useRef<HTMLButtonElement>(null);
  const approvalButton = useCallback((button: HTMLButtonElement | null) => {
    // Hand focus back to the thread when its approval gives way to the answer form.
    if (!button && approval.current === document.activeElement)
      root.current?.focus({ preventScroll: true });
    approval.current = button;
  }, []);
  const follow = useRef(true);
  useLayoutEffect(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight;
  }, [view?.messages]);
  // Only a run seen at work here settles, so opening a thread or coming back to it never replays one.
  // Another thread always draws once without a view, which forgets the last one.
  const seenRunning = useRef(false);
  useLayoutEffect(() => {
    const ran = seenRunning.current;
    seenRunning.current = view?.status === "running" && !document.hidden;
    if (!view || !ran || view.waiting || (view.status !== "idle" && view.status !== "completed"))
      return;
    const last = log.current?.querySelector(":scope > [data-author=agent]:last-child");
    if (last) animate(last, [{ transform: "translateY(6px)" }, { transform: "none" }], "move");
  }, [view]);
  // The sound can't wait for a run seen at work, as a short one ends between two reads. It goes by
  // when each run finished: after this thread was opened here, and with dohc in focus. A read while
  // dohc is away changes nothing, so what finished just before someone left sounds when they are back.
  const heard = useRef({ main: Infinity, child: Infinity });
  useEffect(() => {
    heard.current.main = Date.now();
  }, []);
  useEffect(() => {
    heard.current.child = Date.now();
  }, [childId]);
  useEffect(() => {
    if (!view || !windowFocused()) return;
    let finished = false;
    for (const who of ["main", "child"] as const) {
      const news = view.finishedAtMs[who].filter((at) => at > heard.current[who]);
      heard.current[who] = Math.max(heard.current[who], ...news);
      finished ||= news.some(windowWasFocused);
    }
    if (finished) playSound("done");
  }, [view]);
  useEffect(() => {
    const hide = () => {
      if (document.hidden) seenRunning.current = false;
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, []);
  useEffect(() => {
    // Also after a failure. It can pass on its own, and access can be given again elsewhere in dohc.
    if (pending) return;
    const timer = window.setInterval(
      () => {
        if (!document.hidden) void retry();
      },
      view?.status === "running" ? 5000 : 15000,
    );
    return () => window.clearInterval(timer);
  }, [retry, pending, view?.status]);
  // Someone coming back from T3 Code sees what they changed there at once. This also reads a
  // thread again after a failure, such as access that has since been given.
  useEffect(() => {
    const refresh = () => void retry();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [retry]);
  // A question asked or answered, here or elsewhere, shows at once.
  useEffect(
    () =>
      bridge().onWaitingAgentQuestions((event) => {
        if (event.workspaceId === workspaceId) void retry();
      }),
    [workspaceId, retry],
  );
  async function open() {
    const token = opens.next();
    try {
      await bridge().openCanvasThread(target);
    } catch (cause) {
      if (opens.isCurrent(token)) setError(withErrorWords("Could not open T3 Code.", cause));
    }
  }
  async function send() {
    if (busy || !draft?.message.trim() || !view || view.waiting || view.readOnly || failed) return;
    const token = sends.next();
    setBusy(true);
    setError("");
    const end = widget?.writing();
    try {
      await bridge().sendCanvasThread({ ...target, ...draft });
      widget?.mine(print(draft.message));
      if (props.drafts.get(draftKey) === draft) props.drafts.delete(draftKey);
      if (!sends.isCurrent(token)) return;
      setDraftVersion((v) => v + 1);
      follow.current = true;
      void retry();
    } catch (cause) {
      if (sends.isCurrent(token)) {
        setError(withErrorWords("Check T3 Code before retrying this message.", cause));
        if (isActionRefused(cause)) refuse(box.current);
      }
    } finally {
      end?.([]);
      if (sends.isCurrent(token)) setBusy(false);
    }
  }
  function show(next?: { id: string; title: string }, focus?: QuestionFocus) {
    if (childId !== next?.id) setBusy(false);
    setChild(next);
    answer(focus);
    setError("");
    share(false);
    follow.current = true;
    // The button that switched can go away with the thread it was on.
    root.current?.focus({ preventScroll: true });
  }
  const latest = useRef({ open, show });
  latest.current = { open, show };
  // Each visit is a new object, even when the person returns to the same question.
  // Polling the thread or closing its form must never repeat that visit.
  useLayoutEffect(() => {
    if (!questionFocus) return;
    show(childOf(questionFocus), questionFocus);
    if (
      childId === questionFocus.childId &&
      value &&
      (failed || !view?.waiting || view.questionId !== questionFocus.requestId)
    )
      void retry();
  }, [questionFocus]);
  // A deeper descendant may need T3 Code while its linked parent is idle.
  const toolId = question?.requestId === null ? question.id : undefined;
  const toolWaiting = useSyncExternalStore(
    props.questionStore?.stack.subscribe ?? never,
    () => !toolId || props.questionStore?.stack.view().pending.some((q) => q.id === toolId),
  );
  useLayoutEffect(() => {
    if (question?.requestId !== null) return;
    if (!toolWaiting) {
      answer(undefined);
    } else if (view && document.activeElement === root.current) approval.current?.focus();
  }, [question, toolWaiting, view]);
  const askedId = view?.waiting ? view.questionId : null;
  const needsTool = !!view?.waiting && !askedId;
  const formId = question?.requestId ?? askedId;
  const menu = useMemo<MenuEntry[]>(() => {
    const children = view?.children ?? [];
    return [
      ...(childId || children.length
        ? [
            {
              id: "thread-main",
              label: "Main thread",
              checked: !childId,
              disabled: busy,
              onSelect: () => latest.current.show(),
            },
            ...children.map((c) => ({
              id: "thread-child:" + c.id,
              label: c.title,
              title: c.title,
              description: statusOf(c),
              checked: c.id === childId,
              disabled: busy,
              onSelect: () => latest.current.show(c),
            })),
            "separator" as const,
          ]
        : []),
      {
        id: "thread-open",
        label: "Open in T3 Code",
        description: view?.model,
        icon: <ExternalLink size={15} />,
        onSelect: () => void latest.current.open(),
      },
      {
        id: "thread-guest",
        label: "How to share",
        icon: <UserPlus size={15} />,
        onSelect: () => share(true),
      },
    ];
  }, [view, childId, busy]);
  const status = view && statusOf(view);
  const waiting = view?.children.filter((c) => c.waiting && c.id !== childId) ?? [];
  // A question never takes the message box from someone writing in it. Their next keys would go to the
  // canvas, where a letter can be a shortcut.
  const inBox = () => !!box.current && box.current === document.activeElement;
  const writing = !!draft || inBox();
  // An empty box goes once it loses focus, which would move a button between the press and its click.
  // The click then takes the focus the box can't keep.
  const holdBox = (event: MouseEvent) => inBox() && event.preventDefault();
  const leaveBox = (event: MouseEvent<HTMLElement>) => !draft && event.currentTarget.focus();
  return (
    <div
      className="cv-thread"
      ref={root}
      role="group"
      aria-label={view?.title ?? child?.title ?? link.title}
      onKeyDown={(event) => {
        if (
          (event.target !== root.current && event.target !== approval.current) ||
          !question ||
          event.key !== "Escape" ||
          event.defaultPrevented ||
          isComposingKey(event)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        root.current?.focus({ preventScroll: true });
        answer(undefined);
      }}
      tabIndex={-1}
    >
      <WidgetMenuItems entries={menu} />
      {guest && (
        <section className="cv-thread-guest" aria-label="How to share">
          <p>
            In T3 Code, open this thread and choose <strong>Share with guest</strong>. You need T3
            Connect and guest links enabled in Labs.
          </p>
          <p>
            For 24 hours, one guest in one browser can see messages, files and output. Each
            suggestion waits for you to choose <strong>Send</strong> or <strong>Dismiss</strong> in
            T3 Code.
          </p>
          <button className="cv-btn" autoFocus onClick={() => share(false)}>
            Close
          </button>
        </section>
      )}
      {waiting.length > 0 && (
        <div className="cv-thread-needs">
          {waiting.map((c) => (
            <button
              key={c.id}
              className="cv-btn"
              title={c.title}
              disabled={busy}
              onClick={() => show(c)}
            >
              <span>{c.title}</span> · Needs you
            </button>
          ))}
        </div>
      )}
      {failed && (
        <div className="cv-thread-notice" role="alert">
          {accessProblem ?? withErrorWords("Could not refresh this thread.", failure.current)}
          {accessProblem ? (
            <Reconnect retry={retry} />
          ) : (
            <button className="cv-btn" onClick={() => void retry()}>
              Retry
            </button>
          )}
        </div>
      )}
      {!view && !failed && <div className="cv-empty">Loading…</div>}
      {view && (
        <>
          {status && <div className="cv-thread-status">{status}</div>}
          <div
            className="cv-thread-log"
            ref={log}
            onScroll={(e) => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
            }}
          >
            {view.earlierMessages ? (
              <button
                className="cv-btn"
                onMouseDown={holdBox}
                onClick={(event) => {
                  leaveBox(event);
                  void open();
                }}
              >
                Earlier messages in T3 Code <ExternalLink size={14} />
              </button>
            ) : view.messages.length === 0 ? (
              <div className="cv-empty">No messages yet</div>
            ) : null}
            {view.messages.map((m) => (
              <div
                key={m.id}
                role="group"
                aria-label={m.author === "user" ? "You" : "Agent"}
                data-author={m.author}
              >
                <p>
                  {m.text}
                  {m.truncated ? "…" : ""}
                </p>
              </div>
            ))}
          </div>
        </>
      )}
      {child && (
        <div className="cv-thread-child">
          <button className="cv-btn" disabled={busy} onMouseDown={holdBox} onClick={() => show()}>
            <ArrowLeft size={14} /> Main thread
          </button>
          <strong title={view?.title ?? child.title}>{view?.title ?? child.title}</strong>
        </div>
      )}
      {view && (
        <>
          {formId && (
            <ThreadQuestion
              key={JSON.stringify([draftKey, formId])}
              asked={formId === askedId}
              needsTool={needsTool}
              loading={pending}
              target={target}
              title={view.title}
              requestId={formId}
              store={props.questionStore}
              focus={question?.requestId === formId ? question : undefined}
              root={root}
              composer={box}
              holdBox={holdBox}
              answer={answer}
              open={open}
              retry={retry}
              failed={failed}
            />
          )}
          {(needsTool || (!formId && view.readOnly) || question?.requestId === null) && (
            <div className="cv-thread-notice">
              {question?.requestId === null && <span>{question.title} needs you in T3 Code.</span>}
              <button
                ref={approvalButton}
                className="cv-btn"
                onMouseDown={holdBox}
                onClick={(event) => {
                  leaveBox(event);
                  void open();
                }}
              >
                Open in T3 Code <ExternalLink size={14} />
              </button>
            </div>
          )}
          {!view.readOnly && (!view.waiting || writing) && (
            <div className="cv-thread-send">
              <textarea
                ref={box}
                rows={2}
                aria-label={"Message " + view.title}
                placeholder="Message…"
                disabled={busy}
                value={draft?.message ?? ""}
                onChange={(e) => {
                  const message = e.currentTarget.value;
                  if (message)
                    props.drafts.set(draftKey, { message, requestId: crypto.randomUUID() });
                  else props.drafts.delete(draftKey);
                  setDraftVersion((v) => v + 1);
                }}
                onBlur={() => setDraftVersion((v) => v + 1)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    // The thread waits for an answer first, so this can't go.
                    if (view.waiting && draft?.message.trim() && !e.repeat) refuse(box.current);
                    void send();
                  }
                }}
              />
              <button
                className="cv-primary"
                aria-label="Send to thread"
                disabled={failed || busy || view.waiting || !draft?.message.trim()}
                onClick={() => void send()}
              >
                <ArrowUp size={16} />
              </button>
            </div>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

const never = () => () => {};

function ThreadQuestion(props: {
  target: Scope & { linkId: string; childId?: string };
  title: string;
  requestId: string;
  asked: boolean;
  needsTool: boolean;
  loading: boolean;
  store?: NeedsYouStore;
  focus?: QuestionFocus;
  root: RefObject<HTMLDivElement | null>;
  composer: RefObject<HTMLTextAreaElement | null>;
  holdBox: (event: MouseEvent) => void;
  answer: (focus?: QuestionFocus) => void;
  open: () => Promise<void>;
  retry: () => Promise<void>;
  failed: boolean;
}) {
  const { title, requestId, store, focus, retry, root } = props;
  const { workspaceId, canvasId, linkId, childId } = props.target;
  const widget = useSeenWidget();
  const id = threadQuestionId(requestId);
  const [local, setLocal] = useState<ThreadAnswerDrafts>(new Map());
  const drafts = useSyncExternalStore(
    store?.drafts.subscribe ?? never,
    () => store?.drafts.thread(id) ?? local,
  );
  const [localSends] = useState(createNeedsYouSends);
  const sends = store?.sends ?? localSends;
  const send = useSyncExternalStore(sends.subscribe, () => sends.of(id));
  // The widget can hear a question before the home's list. Once both know it, an
  // answer in quick review retires this form even if the next thread read is late.
  const waits = () => store?.stack.view().pending.some((question) => question.id === id);
  const listed = useSyncExternalStore(store?.stack.subscribe ?? never, waits);
  const known = useRef(store?.stack.holds(id));
  const answers = useRequestSequence();
  const [taken, setTaken] = useState(false);
  const endedInWidget = useRef(false);
  useLayoutEffect(() => {
    if (props.asked) endedInWidget.current = false;
    else if (!props.failed && !props.loading) endedInWidget.current = true;
  }, [props.asked, props.failed, props.loading]);
  const over =
    taken ||
    (known.current && !listed) ||
    (!props.asked && (endedInWidget.current || (!props.failed && !props.loading)));
  const words = [...drafts.values()].map((a) => a.text.trim()).filter(Boolean);
  const recover = over && !taken && focus && words.length > 0 && !send.sending;
  const retire = over && !recover && !send.sending;
  const leave = (dismiss = false) => {
    root.current?.focus({ preventScroll: true });
    if (dismiss && store) {
      // An approval can hide this question. Let the next complete list
      // decide whether it still needs the draft unless T3 confirmed an answer.
      store.drafts.releaseThread(id);
      if (store.stack.holds(id)) {
        store.stack.ended(id, view === "already-answered");
        store.stack.leave(id);
      } else if (view === "already-answered") store.drafts.clear(id);
    }
    props.answer();
    void retry();
  };
  useLayoutEffect(() => {
    // An approval replaces the question in the home list. On return the
    // thread can show it again before the home has refreshed.
    if (props.needsTool) known.current = false;
    else if (listed) known.current = true;
    if (
      recover &&
      (document.activeElement === root.current || document.activeElement === document.body)
    )
      panel.current?.querySelector<HTMLElement>("[data-first-focus]")?.focus();
    if (retire) {
      if (focus && document.activeElement === document.body)
        root.current?.focus({ preventScroll: true });
      props.answer();
      if (props.asked) void retry();
    }
  }, [listed, retire, recover, retry, props.answer, props.asked, props.needsTool, root, focus]);

  const panel = useRef<HTMLDivElement>(null);
  const recoveryPanel = useCallback(
    (node: HTMLDivElement | null) => {
      // The approval may finish in T3 while Close still has keyboard focus.
      if (!node && panel.current?.contains(document.activeElement))
        root.current?.focus({ preventScroll: true });
      panel.current = node;
    },
    [root],
  );
  const toggle = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState<ThreadAnswerView>("loading");
  const holdsFocus = useCallback(
    () =>
      document.activeElement === root.current || !!panel.current?.contains(document.activeElement),
    [root],
  );
  useLayoutEffect(() => {
    const thread = root.current;
    if (!focus || !panel.current || !thread || document.activeElement !== thread) return;
    // Scroll only the widget. Leave the canvas where the person put it.
    const { offsetTop, offsetHeight } = panel.current;
    thread.scrollTop = Math.min(offsetTop, offsetTop + offsetHeight - thread.clientHeight);
    if (view === "loading" || send.sending) return;
    panel.current.querySelector<HTMLElement>("input, textarea, [data-first-focus]")?.focus();
  }, [focus, view, root, send.sending]);
  function close() {
    props.answer();
    setView("loading");
    (props.composer.current ?? toggle.current)?.focus();
  }
  if (retire || (!props.asked && !over && !send.sending)) return null;
  if (recover)
    return (
      <div
        key="recovery"
        className="cv-thread-answer"
        ref={recoveryPanel}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !isComposingKey(event)) {
            event.stopPropagation();
            event.preventDefault();
            leave();
          }
        }}
      >
        <Ended
          label="Close"
          written={words}
          unsure={send.failure !== null}
          next={() => leave(true)}
        >
          {props.needsTool ? "Continue in T3 Code." : "This no longer waits for you."}
        </Ended>
      </div>
    );
  return (
    <div
      ref={panel}
      className={focus ? "cv-thread-answer" : "cv-thread-notice"}
      onKeyDown={(event) => {
        if (!focus || event.key !== "Escape" || event.defaultPrevented || isComposingKey(event))
          return;
        event.stopPropagation();
        event.preventDefault();
        close();
      }}
      onSubmitCapture={(event) => {
        if (props.failed || sends.of(id).sending || (known.current && !waits())) {
          event.preventDefault();
          event.stopPropagation();
          if (props.failed) void retry();
        }
      }}
    >
      <button
        ref={toggle}
        className={focus ? "cv-btn" : "cv-primary"}
        aria-expanded={!!focus}
        onMouseDown={props.holdBox}
        onClick={() => {
          if (focus) return close();
          root.current?.focus({ preventScroll: true });
          props.answer({ childId, title, requestId });
        }}
      >
        {focus ? "Hide question" : "Answer question"}
      </button>
      {focus && (
        <AgentThreadAnswerForm
          workspaceId={workspaceId}
          canvasTarget={{ canvasId, linkId, childId }}
          agentName={title}
          tool="T3 Code"
          requestId={requestId}
          asked={props.asked}
          leaveLabel="Close"
          drafts={drafts}
          onDraftsChange={(change) => {
            if (store) store.drafts.setThread(id, change);
            else setLocal(change);
          }}
          onOpenInTool={() => void props.open()}
          sending={send.sending}
          failure={send.failure}
          holdsFocus={holdsFocus}
          onView={setView}
          onLeave={() => leave(view === "already-answered" || view === "closed")}
          onAnswering={(words) => {
            if (holdsFocus()) root.current?.focus({ preventScroll: true });
            const token = answers.next();
            const end = sends.begin(id);
            const written = widget?.writing();
            return (answered, failure) => {
              if (answered) {
                // A send outlives Hide question, but can't close a different question.
                if (answers.isCurrent(token)) setTaken(true);
                widget?.mine("question/" + requestId, ...(childId ? ["needs/" + childId] : []));
                const sent = words ? `Sent to ${title}: ${words}` : `Sent to ${title}`;
                store?.stack.answered(id, sent);
                // The widget may have answered before the list first saw the question.
                if (store?.drafts.thread(id).size) store.drafts.clear(id);
              }
              end?.(failure);
              written?.([]);
            };
          }}
        />
      )}
    </div>
  );
}
