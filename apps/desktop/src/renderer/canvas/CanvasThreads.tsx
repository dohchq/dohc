import { ArrowUp, ExternalLink, GitBranch, LockKeyhole, RefreshCw, UserPlus } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CanvasThreadLink, T3CodeModelChoice } from "../../ipc/bridgeContract";
import { withErrorWords } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import {
  T3CodeChoice,
  T3CodeAllowAgain,
  useT3CodeAccess,
  type T3CodeThreadChoice,
} from "../settings/T3CodeThread";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { AgentThreadAnswerDialog } from "../workbench/AgentThreadAnswerDialog";
import type { Bounds } from "./types";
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
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const { busy, setBusy } = props;
  useEffect(() => () => setBusy(false), [setBusy]);
  const [error, setError] = useState("");
  const requests = useRequestSequence([useWorkspaceSession(), canvasId]);
  const last = useRef<{ key: string; id: string } | null>(null);
  async function submit() {
    if (busy || !ready) return;
    const key = JSON.stringify([projectId, model, effort, title, message]);
    if (key !== last.current?.key) last.current = { key, id: crypto.randomUUID() };
    const source: LinkInput["source"] | null = create
      ? {
          kind: "new",
          title: title.trim() || message.trim().split("\n")[0]!.slice(0, 80),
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
        <LockKeyhole size={14} /> This widget stays on this device. Sharing the canvas leaves it
        out.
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
                  title,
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
          <>
            <label>
              Thread name
              <input
                value={title}
                maxLength={200}
                placeholder="Use the first line"
                onChange={(e) => setTitle(e.currentTarget.value)}
              />
            </label>
            <label>
              First message
              <textarea
                rows={4}
                value={message}
                placeholder="What should this thread work on?"
                onChange={(e) => setMessage(e.currentTarget.value)}
              />
            </label>
          </>
        )}
      </fieldset>
      {ready && (
        <p>
          T3 Code works in its project with its own permissions. Only the text you send goes to the
          thread.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {ready && (
        <button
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

// Session-only drafts survive a canvas switch. Never put thread text in the layout.
export type ThreadDrafts = Map<string, { message: string; requestId: string }>;
export function CanvasThread(props: Scope & { link: CanvasThreadLink; drafts: ThreadDrafts }) {
  const { workspaceId, canvasId, link } = props;
  const [childId, select] = useState<string>();
  const target = { workspaceId, canvasId, linkId: link.id, childId };
  const session = useWorkspaceSession();
  const read = useWorkspaceQuery(session, {
    key: JSON.stringify(target),
    load: () => bridge().readCanvasThread(target),
  });
  const { retry, pending, value } = read;
  const view = value && "messages" in value ? value : undefined;
  const accessProblem = value && "accessProblem" in value ? value.accessProblem : undefined;
  const failed = read.error !== null || !!accessProblem;
  const [guest, share] = useState(false);
  const [question, answer] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sends = useRequestSequence([session, link.id, childId]);
  const opens = useRequestSequence([session, link.id, childId]);
  const draftKey = JSON.stringify([link.id, childId]);
  const [, setDraftVersion] = useState(0);
  const draft = props.drafts.get(draftKey);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight;
  }, [view?.messages]);
  useEffect(() => {
    if (pending || failed) return;
    const timer = window.setInterval(
      () => {
        if (!document.hidden) void retry();
      },
      view?.status === "running" ? 5000 : 15000,
    );
    return () => window.clearInterval(timer);
  }, [retry, pending, failed, view?.status]);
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
    try {
      await bridge().sendCanvasThread({ ...target, ...draft });
      if (props.drafts.get(draftKey) === draft) props.drafts.delete(draftKey);
      if (!sends.isCurrent(token)) return;
      setDraftVersion((v) => v + 1);
      follow.current = true;
      void retry();
    } catch (cause) {
      if (sends.isCurrent(token))
        setError(withErrorWords("Check T3 Code before retrying this message.", cause));
    } finally {
      if (sends.isCurrent(token)) setBusy(false);
    }
  }
  const children = view?.children ?? [];
  const waiting = children.filter((c) => c.waiting).length;
  return (
    <div className="cv-thread">
      <div className="cv-thread-tools">
        <span title="Only you see this widget on the canvas. Guest access is separate.">
          <LockKeyhole size={13} /> Your thread
        </span>
        <button
          className="cv-icon"
          aria-label="Refresh thread"
          title="Refresh thread"
          disabled={pending}
          onClick={() => void retry()}
        >
          <RefreshCw size={14} />
        </button>
        <button
          className="cv-icon"
          aria-label="Share with guest"
          title="Share with guest"
          aria-expanded={guest}
          onClick={() => share(!guest)}
        >
          <UserPlus size={15} />
        </button>
        <button className="cv-btn" onClick={() => void open()}>
          Open in T3 Code <ExternalLink size={13} />
        </button>
      </div>
      {guest && (
        <section className="cv-thread-guest">
          <strong>Share with a guest in T3 Code</strong>
          <p>
            Open this thread in T3 Code and choose Share with guest. This needs T3 Connect and guest
            links in Labs.
          </p>
          <p>
            One guest in one browser can see messages, files and output for 24 hours. You choose
            Send or Dismiss in T3 Code for each suggestion.
          </p>
          <button className="cv-btn" onClick={() => share(false)}>
            Got it
          </button>
        </section>
      )}
      {(childId || children.length > 0) && (
        <label className="cv-thread-children">
          <GitBranch size={14} />
          <select
            aria-label="Thread and children"
            disabled={busy}
            value={childId ?? ""}
            onChange={(e) => {
              select(e.currentTarget.value || undefined);
              setError("");
              share(false);
              follow.current = true;
            }}
          >
            <option value="">Main thread{waiting ? " · " + waiting + " need you" : ""}</option>
            {childId && !children.some((c) => c.id === childId) && (
              <option value={childId}>Child thread</option>
            )}
            {children.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title} · {c.waiting ? "Needs you" : c.status}
              </option>
            ))}
          </select>
          <small>
            {children.length}
            {view?.more ? "+" : ""} related
          </small>
        </label>
      )}
      {failed && (
        <div className="cv-thread-notice" role="alert">
          {accessProblem ?? withErrorWords("Could not refresh this thread.", read.error)}
          {accessProblem ? (
            <Reconnect retry={retry} />
          ) : (
            <button className="cv-btn" onClick={() => void retry()}>
              Retry
            </button>
          )}
        </div>
      )}
      {!view && !failed && <div className="cv-empty">Reading thread…</div>}
      {view && (
        <>
          <div className="cv-thread-status">
            <strong>
              {view.waiting ? "Needs you" : view.readOnly ? "Read only" : view.status}
            </strong>
            <span>{view.model}</span>
          </div>
          <div
            className="cv-thread-log"
            ref={log}
            onScroll={(e) => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
            }}
          >
            {view.messages.length === 0 && <div className="cv-empty">No messages yet</div>}
            {view.messages.map((m) => (
              <div key={m.id} data-author={m.author}>
                <b>{m.author === "user" ? "You" : "Agent"}</b>
                <p>
                  {m.text}
                  {m.truncated ? "…" : ""}
                </p>
              </div>
            ))}
          </div>
          {view.waiting ? (
            <div className="cv-thread-notice">
              {view.questionId ? (
                <button className="cv-primary" onClick={() => answer(view.questionId ?? undefined)}>
                  Answer question
                </button>
              ) : (
                <button className="cv-btn" onClick={() => void open()}>
                  Continue in T3 Code <ExternalLink size={14} />
                </button>
              )}
            </div>
          ) : view.readOnly ? (
            <p className="cv-thread-notice">Open in T3 Code to continue.</p>
          ) : (
            <div className="cv-thread-send">
              <textarea
                rows={2}
                aria-label={"Message " + view.title}
                placeholder={"Message " + view.title + "…"}
                disabled={busy}
                value={draft?.message ?? ""}
                onChange={(e) => {
                  const message = e.currentTarget.value;
                  if (message)
                    props.drafts.set(draftKey, { message, requestId: crypto.randomUUID() });
                  else props.drafts.delete(draftKey);
                  setDraftVersion((v) => v + 1);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <button
                className="cv-primary"
                aria-label="Send to thread"
                disabled={failed || busy || !draft?.message.trim()}
                onClick={() => void send()}
              >
                <ArrowUp size={16} />
              </button>
            </div>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {question && (
        <AgentThreadAnswerDialog
          workspaceId={workspaceId}
          canvasTarget={{ canvasId, linkId: link.id, childId }}
          agentName={view?.title ?? link.title}
          tool="T3 Code"
          requestId={question}
          asked={question === view?.questionId}
          onOpenInTool={() => void open()}
          onClose={() => {
            answer(undefined);
            void retry();
          }}
        />
      )}
    </div>
  );
}
