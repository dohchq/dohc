import { Bot, LockKeyhole, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { PrivateAskSource } from "../../ipc/bridgeContract";
import { withErrorWords } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { dialogPanel, Overlay } from "../Overlay";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { CopyButton } from "../ui/CopyButton";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession, type WorkspaceSession } from "../workspace/workspaceSession";

// Only unsent text survives closing the panel in this visit. The desktop revision
// binds the selection, account, current access and available agents.
const questions = new WeakMap<WorkspaceSession, Map<string, string>>();

export type ReceivedQuestionCheck = {
  // Null holds the next selection read until the foreground refresh settles.
  revision: number | null;
  // Edit can be lost and restored while the selection read is on hold.
  hasEdit: boolean;
};

type Props = {
  hidden?: boolean;
  source: PrivateAskSource;
  close: () => void;
  addToDraft?: (answer: string) => void;
  roomShareId?: string;
  questionCheck?: ReceivedQuestionCheck;
  setup?: () => void;
};

export function PrivateAsk(props: Props) {
  return <Question key={JSON.stringify(props.source)} {...props} />;
}

function Question({ hidden, source, close, addToDraft, roomShareId, questionCheck, setup }: Props) {
  const { workspaceId } = source;
  const questionRevision = questionCheck?.revision;
  const session = useWorkspaceSession();
  const draft = useWorkspaceQuery(session, {
    key: JSON.stringify(source),
    manual: questionRevision === null,
    load: () => bridge().preparePrivateAsk(source),
  });
  const [choice, choose] = useState<string>();
  const [allowEdits, setAllowEdits] = useState(false);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState("");
  const canAdd = addToDraft && roomShareId === draft.value?.writableRoomShareId;
  const destination = useWorkspaceQuery(session, {
    manual: true,
    key: JSON.stringify([roomShareId, canAdd, draft.value?.revision]),
    load: () => bridge().preparePrivateAsk(source),
  });
  const verified =
    destination.value?.revision === draft.value?.revision &&
    destination.value?.writableRoomShareId === roomShareId;
  useLayoutEffect(() => {
    if (roomShareId && canAdd && verified) addToDraft(answer);
  }, [roomShareId, canAdd, verified, addToDraft, answer]);
  const active = useRef<{ requestId: string; stopping: boolean } | null>(null);
  const agents = draft.value?.agents ?? [];
  const work = draft.value?.work ?? [];
  const edits = allowEdits && draft.value?.canEdit;
  const prefix = source.canvasFolder + "/";
  const agent =
    choice === undefined
      ? (agents.find((item) => !item.reason) ?? agents[0])
      : agents.find((item) => item.id === choice);
  const editor = useRef<HTMLTextAreaElement>(null);

  // A run and its answer belong to the selection sent. Catch up if Stop or a
  // refusal returns to the question. A newer retry retires any older read.
  const checked = useRef(questionRevision);
  const refresh = draft.retry;
  useLayoutEffect(() => {
    if (running || answer || checked.current === questionRevision) return;
    checked.current = questionRevision;
    // A superseded check could have seen a downgrade even if Edit returns.
    if (draft.pending) setAllowEdits(false);
    if (questionRevision !== null) void refresh();
  }, [questionRevision, running, answer, draft.pending, refresh]);
  const receivedRoom = questionCheck !== undefined;
  useLayoutEffect(() => {
    // While running, the disabled checkbox describes the request already sent.
    if (receivedRoom && !running) setAllowEdits(false);
  }, [receivedRoom, running, questionCheck?.hasEdit, draft.value?.revision, draft.error]);

  const draftKey = draft.value?.draftKey;
  useLayoutEffect(() => {
    if (draftKey) setQuestion(questions.get(session)?.get(draftKey) ?? "");
  }, [session, draftKey]);
  const checking = draft.pending || (questionRevision === null && !running && !answer);
  // Only the person's own text stays editable when a received selection can't be confirmed.
  const editing = !answer && agents.length > 0 && (receivedRoom || (!checking && !draft.error));
  useLayoutEffect(() => {
    if (!hidden && editing) editor.current?.focus();
  }, [hidden, editing]);

  useLayoutEffect(
    () =>
      bridge().onCloudSessionChanged(() => {
        questions.delete(session);
        close();
      }),
    [session, close],
  );

  function editQuestion(value: string) {
    setQuestion(value);
    if (!draft.value) return;
    const held = questions.get(session) ?? new Map<string, string>();
    if (value) held.set(draft.value.draftKey, value);
    else held.delete(draft.value.draftKey);
    questions.set(session, held);
  }

  useLayoutEffect(
    () => () => {
      const requestId = active.current?.requestId;
      active.current = null;
      if (requestId)
        void bridge()
          .stopPrivateAsk({ workspaceId, requestId })
          .catch(() => {});
    },
    [workspaceId],
  );

  async function ask() {
    if (
      !agent ||
      agent.reason ||
      !draft.value ||
      checking ||
      draft.error ||
      !question.trim() ||
      active.current
    )
      return;
    const requestId = crypto.randomUUID();
    const run = { requestId, stopping: false };
    active.current = run;
    setRunning(true);
    setFailure("");
    try {
      const result = await bridge().askPrivately({
        ...source,
        agentId: agent.id,
        question: question.trim(),
        allowEdits: draft.value.canEdit && allowEdits,
        revision: draft.value.revision,
        requestId,
      });
      if (active.current === run && !run.stopping) {
        questions.get(session)?.delete(draft.value.draftKey);
        setAnswer(result.answer);
      }
    } catch (error) {
      if (active.current === run && !run.stopping)
        setFailure(withErrorWords("Your agent couldn't answer.", error));
    } finally {
      if (active.current === run && !run.stopping) {
        active.current = null;
        setAllowEdits(false);
        setRunning(false);
      }
    }
  }
  async function stop() {
    const run = active.current;
    if (!run || run.stopping) return;
    // The runner can answer while the desktop is acknowledging Stop.
    run.stopping = true;
    try {
      await bridge().stopPrivateAsk({ workspaceId, requestId: run.requestId });
    } catch (error) {
      if (active.current === run)
        setFailure(withErrorWords("Couldn’t confirm the request stopped.", error));
    } finally {
      if (active.current === run) {
        active.current = null;
        setAllowEdits(false);
        setRunning(false);
        editor.current?.focus();
      }
    }
  }
  const content = (
    <>
      <div className="flex items-center gap-2">
        <Bot size={18} aria-hidden />
        <h2 className="mr-auto text-base font-semibold">Ask my agent</h2>
        <button
          type="button"
          aria-label={running ? "Stop and close" : "Close private question"}
          onClick={close}
          className="rounded-md p-1 text-muted hover:bg-hover"
        >
          <X size={16} aria-hidden />
        </button>
      </div>
      <p className="mt-1 flex items-start gap-1.5 text-xs text-muted">
        <LockKeyhole size={14} className="shrink-0" aria-hidden />
        Your question and answer stay out of the Room.
      </p>
      {checking ? (
        <p role="status" className="mt-4">
          Loading context…
        </p>
      ) : (
        !draft.error &&
        draft.value && (
          <>
            <blockquote className="mt-3 max-h-24 overflow-auto whitespace-pre-wrap wrap-anywhere border-l-2 border-line px-3 text-sm select-text">
              {draft.value.preview}
            </blockquote>
            <details className="mt-1 mb-3 text-xs text-muted">
              <summary className="cursor-pointer">Review quoted details</summary>
              <p className="mt-2">Your agent receives this quote with your question.</p>
              <div className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap wrap-anywhere select-text">
                {draft.value.evidence}
              </div>
            </details>
            {work.length > 0 && !answer && (
              <details className="mb-3 text-xs text-muted">
                <summary className="cursor-pointer">
                  {edits ? "What your agent can read and edit" : "What your agent can read"} ·{" "}
                  {work.length} {work.length === 1 ? "item" : "items"}
                </summary>
                <ul className="mt-2 max-h-32 overflow-auto">
                  {work.map((item, index) => (
                    <li key={index} className="flex items-baseline justify-between gap-2 py-1">
                      <span className="wrap-anywhere">
                        {item.kind === "page" ? "Page" : "List"} ·{" "}
                        {item.kind === "page" && item.name.startsWith(prefix)
                          ? item.name.slice(prefix.length)
                          : item.name}
                      </span>
                      <span className="shrink-0">
                        {edits && item.canEdit ? "Can edit" : "Read only"}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )
      )}
      {editing && (
        <textarea
          aria-label="Question"
          data-unsaved={!!question || undefined}
          ref={editor}
          value={question}
          readOnly={running}
          rows={2}
          placeholder="What would you like to ask?"
          onChange={(event) => editQuestion(event.target.value)}
          className="w-full resize-y rounded-lg border border-line bg-bg p-3 text-sm"
        />
      )}
      {draft.error ? (
        <div className="mt-4">
          <p role="alert">{withErrorWords("Couldn’t load this selection.", draft.error)}</p>
          <SecondaryButton disabled={checking} onClick={draft.retry}>
            Try again
          </SecondaryButton>
        </div>
      ) : (
        (receivedRoom || !checking) &&
        draft.value && (
          <>
            {answer ? (
              <>
                <p className="mb-3 whitespace-pre-wrap break-words text-sm text-muted">
                  {question}
                </p>
                <h3 className="text-sm font-semibold">{agent?.name}</h3>
                <p
                  role="status"
                  className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words text-sm select-text"
                >
                  {answer}
                </p>
                {(destination.error !== null ||
                  (destination.value && !verified && !destination.pending)) && (
                  <p role="alert" className="text-sm text-danger">
                    Couldn’t add the answer to this Room. Your draft hasn’t changed. You can still
                    copy the answer.
                  </p>
                )}
                <footer className="mt-4 flex flex-wrap justify-end gap-2">
                  <CopyButton label="Copy answer" getText={() => answer} size="button" />
                  {canAdd && (
                    <PrimaryButton
                      disabled={destination.pending}
                      onClick={roomShareId ? destination.retry : () => addToDraft(answer)}
                    >
                      {destination.pending ? "Checking Room access…" : "Add to Room draft"}
                    </PrimaryButton>
                  )}
                </footer>
              </>
            ) : agents.length === 0 ? (
              <>
                <p className="text-sm">
                  {setup
                    ? "Set up an agent on this computer to ask a private question."
                    : "Open your own canvas and choose Settings → Agents to set up an agent on this computer."}
                </p>
                {setup && <SecondaryButton onClick={setup}>Set up an agent</SecondaryButton>}
              </>
            ) : (
              <>
                {draft.value.canEdit && !checking && (
                  <label className="mt-2 flex items-start gap-2 text-sm">
                    <input
                      className="mt-1"
                      type="checkbox"
                      checked={allowEdits}
                      disabled={running}
                      onChange={(event) => setAllowEdits(event.target.checked)}
                    />
                    <span>
                      Allow edits for this question
                      <span className="block text-xs text-muted">
                        Changes to shared pages and lists are visible to others.
                      </span>
                    </span>
                  </label>
                )}
                {agent?.reason && (
                  <p role="status" className="text-sm text-muted">
                    {agent.reason}
                  </p>
                )}
                {failure && (
                  <div role="alert" className="text-sm text-danger">
                    {failure}{" "}
                    <button
                      type="button"
                      className="underline"
                      disabled={checking}
                      onClick={() => {
                        setFailure("");
                        void draft.retry();
                      }}
                    >
                      Refresh context
                    </button>
                  </div>
                )}
                <footer className="mt-3 flex flex-wrap items-center justify-between gap-2">
                  <select
                    className="max-w-48 truncate rounded-md border border-line bg-bg px-2 py-1 text-sm"
                    aria-label="Your agent"
                    disabled={running}
                    value={agent?.id ?? ""}
                    onChange={(event) => {
                      setAllowEdits(false);
                      choose(event.target.value);
                    }}
                  >
                    {!agent && <option value="">Choose an agent</option>}
                    {agents.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                  {running ? (
                    <>
                      <span role="status" className="text-sm text-muted">
                        Working…
                      </span>
                      <SecondaryButton onClick={stop}>Stop</SecondaryButton>
                    </>
                  ) : (
                    <PrimaryButton
                      disabled={checking || !agent || !!agent.reason || !question.trim()}
                      onClick={ask}
                    >
                      Ask {agent?.name ?? "my agent"}
                    </PrimaryButton>
                  )}
                </footer>
              </>
            )}
          </>
        )
      )}
    </>
  );
  if (source.origin.kind === "message")
    return (
      <section
        hidden={hidden}
        aria-label="Ask my agent"
        className="mx-3 mb-3 max-h-[88%] shrink-0 overflow-y-auto overscroll-contain rounded-2xl border border-line bg-panel p-3 text-ink"
      >
        {content}
      </section>
    );
  return (
    <Overlay
      onClose={close}
      panelProps={{
        ...dialogPanel("Ask my agent"),
        className: "w-full max-w-lg rounded-2xl border border-line bg-panel p-5 text-ink shadow-xl",
      }}
    >
      {content}
    </Overlay>
  );
}
