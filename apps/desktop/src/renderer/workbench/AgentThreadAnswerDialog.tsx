import { ExternalLink, TriangleAlert } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type {
  AgentThreadAnswers,
  AgentThreadQuestion,
  AgentThreadQuestionBox,
} from "../../ipc/bridgeContract";
import { noticesWords } from "@dohc/interface-words/notices";
import { withErrorWords } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { Overlay } from "../Overlay";
import { popMark } from "../reducedMotion";
import { FieldError, PrimaryButton, SecondaryButton } from "../ui/controls";
import { PendingState } from "../ui/PendingState";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

const FIELD =
  "w-full rounded-md border border-line bg-bg px-2.5 py-1.5 text-[13px] text-ink placeholder:text-subtle aria-invalid:border-danger aria-invalid:focus:border-danger! aria-invalid:focus:shadow-[inset_0_-1px_0_var(--dohc-danger)]!";
const OPTION_ROW = "flex items-start gap-2 rounded-md px-2 py-1 text-[13px] text-ink";
// The contract's limits: an answer that is the person's own text, and their
// own text as one entry among a multi-select question's options.
const OWN_TEXT_MAX = 20_000;
const OWN_ENTRY_MAX = 2_000;

// What the person marked and typed for one question. `picked` holds the
// positions of the options they marked, and `own` says their own answer is
// marked too.
type Draft = { picked: readonly number[]; own: boolean; text: string };
const BLANK: Draft = { picked: [], own: false, text: "" };
// By the question's place in its box. A tool may use a question's own words as
// its id, and a host may save these drafts, which must never hold the question.
export type ThreadAnswerDrafts = ReadonlyMap<number, Draft>;

// The marked options and the person's own text are the answer. A question
// with nothing marked has none.
function answerOf(question: AgentThreadQuestion, draft: Draft): string | string[] | undefined {
  const text = draft.text.trim();
  if (question.options.length === 0) return text || undefined;
  const own = question.allowCustomAnswer && draft.own && text ? [text] : [];
  if (!question.multiSelect) return own[0] ?? question.options[draft.picked[0] ?? -1]?.value;
  const values = [
    ...question.options
      .filter((_, index) => draft.picked.includes(index))
      .map(({ value }) => value),
    ...own,
  ];
  return values.length > 0 ? values : undefined;
}

// The answer as the person reads it: each option by its label.
function answerWords(question: AgentThreadQuestion, draft: Draft): string {
  const answer = [answerOf(question, draft) ?? []].flat();
  return answer
    .map((each) => question.options.find(({ value }) => value === each)?.label ?? each)
    .join(", ");
}

function missingWords(question: AgentThreadQuestion, draft: Draft): string {
  if (question.options.length === 0) return "Enter an answer.";
  if (!question.allowCustomAnswer) return "Choose an option.";
  return draft.own ? "Enter your own answer." : "Choose an option, or enter your own answer.";
}

export type ThreadAnswerView = "loading" | "form" | "unread" | "already-answered" | "closed";

const ENDED: Record<"already-answered" | "closed", string> = {
  // dohc does not know who answered, so this names nobody.
  "already-answered": "This question was already answered.",
  // An approval beside a question hides it for a while, and T3 Code says the same as when it is over.
  closed: "This question isn’t taking an answer now.",
};

type AnswerProps = (
  | { agentId: string; canvasTarget?: never }
  | { agentId?: never; canvasTarget: { canvasId: string; linkId: string; childId?: string } }
) & {
  workspaceId: string;
  agentName: string;
  tool: string;
  requestId: string;
  // False once no line carries this question, as when someone answered it in the tool.
  asked: boolean;
  onOpenInTool: () => void;
  // An answer is on its way, in the words the person sees. What this returns is told whether it was taken, or
  // what went wrong when nobody can say.
  onAnswering?: (words: string) => (answered: boolean, failure?: string) => void;
};

// Answers the question an agent's thread waits on, without leaving the chat.
// The question and what the person types live in this dialog alone: its read
// is its own, and closing it drops both.
export function AgentThreadAnswerDialog(props: AnswerProps & { onClose: () => void }) {
  const [drafts, setDrafts] = useState<ThreadAnswerDrafts>(new Map());
  const panel = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const id = useId();
  return (
    <Overlay
      panelRef={panel}
      onClose={() => {
        if (!busy.current) props.onClose();
      }}
    >
      <AgentThreadAnswerForm
        {...props}
        drafts={drafts}
        onDraftsChange={setDrafts}
        onAnswered={props.onClose}
        onLeave={props.onClose}
        dialog={{ panel, busy, titleId: `${id}-title` }}
      />
    </Overlay>
  );
}

// The question's fields and what sends them. In a dialog it names itself and
// takes focus. Elsewhere, such as a list of questions, its host does both, and
// leaving it keeps the question for later.
export function AgentThreadAnswerForm(
  props: AnswerProps & {
    drafts: ThreadAnswerDrafts;
    onDraftsChange: (change: (current: ThreadAnswerDrafts) => ThreadAnswerDrafts) => void;
    onAnswered?: () => void;
    // Closes the dialog, or leaves a question that ended.
    onLeave: () => void;
    leaveLabel?: string;
    // Tells a host what shows, so it can place focus and offer to skip.
    onView?: (view: ThreadAnswerView) => void;
    // An answer sent before this form showed is still on its way.
    sending?: boolean;
    // What went wrong with one that ended before this form showed.
    failure?: string | null;
    // Whether focus is the form's to move. A dialog's always is.
    holdsFocus?: () => boolean;
    dialog?: {
      panel: RefObject<HTMLDivElement | null>;
      busy: RefObject<boolean>;
      titleId: string;
    };
  },
) {
  const { workspaceId, agentId, requestId, asked, drafts, dialog } = props;
  const read = useWorkspaceQuery<{ box: AgentThreadQuestionBox }>(useWorkspaceSession(), {
    key: JSON.stringify(["agent-thread-question", agentId, props.canvasTarget, requestId]),
    load: async () => ({
      box: await (props.canvasTarget
        ? bridge().readCanvasThreadQuestion({ workspaceId, ...props.canvasTarget, requestId })
        : bridge().readAgentThreadQuestion({ workspaceId, agentId: props.agentId, requestId })),
    }),
  });
  // The required questions the last send found unanswered.
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  const [ownFailure, setFailure] = useState<string | null>(null);
  const failure = ownFailure ?? props.failure ?? null;
  // What the send learned when the question took no answer.
  const [refused, setRefused] = useState<"already-answered" | "closed" | null>(null);
  const [ownSend, setBusy] = useState(false);
  const busy = ownSend || props.sending === true;
  const ownBusy = useRef(false);
  const busyRef = dialog?.busy ?? ownBusy;
  // An answer that comes after the form closed changes nothing.
  const sends = useRequestSequence();
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const submit = useRef<HTMLButtonElement>(null);

  // What was read before the question came back. It says nothing of how the question stands now.
  const [stale, setStale] = useState<{ box: AgentThreadQuestionBox }>();
  const box = read.value === stale ? undefined : read.value?.box;
  const ended = refused ?? (box && box.status !== "open" ? box.status : null);
  const view: ThreadAnswerView =
    ended ?? (read.error !== null ? "unread" : box === undefined ? "loading" : "form");

  // The person's own words, which nothing took.
  const unsent = [...drafts.values()].map(({ text }) => text.trim()).filter(Boolean);

  // The line dropped the question: read once what became of it. A send that
  // is on its way says so itself.
  const reread = useRef(false);
  const wasAsked = useRef(asked);
  const { retry, value: latest } = read;
  useEffect(() => {
    const returned = asked && !wasAsked.current;
    wasAsked.current = asked;
    if (asked) {
      // Asked again, as when an approval that hid it is done: what ended it no longer holds, nor does a read
      // that left before.
      if (returned && (ended !== null || reread.current)) {
        setRefused(null);
        setStale(latest);
        void retry();
      }
      reread.current = false;
      return;
    }
    if (busy || ended !== null || reread.current) return;
    reread.current = true;
    void retry();
  }, [asked, busy, ended, latest, retry]);

  // Each view starts on its first control: the form's first field, or the one
  // button that acts. While the question loads, the dialog itself holds focus.
  const panel = dialog?.panel;
  useLayoutEffect(() => {
    if (!panel) return;
    const first = panel.current?.querySelector<HTMLElement>(
      view === "form" ? "input, textarea" : "[data-first-focus]",
    );
    (first ?? panel.current)?.focus();
  }, [panel, view]);
  const { onView } = props;
  useLayoutEffect(() => onView?.(view), [onView, view]);
  // A failed send leaves focus on the button that sends again.
  const { holdsFocus } = props;
  useLayoutEffect(() => {
    if (ownFailure && holdsFocus?.() !== false) submit.current?.focus();
  }, [ownFailure, holdsFocus]);

  async function send() {
    // A read that is out may find the question closed: nothing is sent until it is back.
    if (busyRef.current || busy || read.pending || box?.status !== "open") return;
    const given: Array<[string, string | string[]]> = [];
    const unanswered: number[] = [];
    box.questions.forEach((question, index) => {
      const answer = answerOf(question, drafts.get(index) ?? BLANK);
      if (answer !== undefined) given.push([question.id, answer]);
      else if (question.required) unanswered.push(index);
    });
    const answers: AgentThreadAnswers = Object.fromEntries(given);
    if (unanswered.length > 0) {
      setMissing(new Set(unanswered.map((index) => box.questions[index]!.id)));
      form.current
        ?.querySelector(`[data-question-index="${unanswered[0]}"]`)
        ?.querySelector<HTMLElement>("input, textarea")
        ?.focus();
      return;
    }
    const token = sends.next();
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    const done = props.onAnswering?.(
      box.questions
        .map((question, index) => answerWords(question, drafts.get(index) ?? BLANK))
        .filter(Boolean)
        .join(", "),
    );
    let answered = false;
    let wrong: string | undefined;
    try {
      const { status } = props.canvasTarget
        ? await bridge().answerCanvasThreadQuestion({
            workspaceId,
            ...props.canvasTarget,
            requestId: box.requestId,
            answers,
          })
        : await bridge().answerAgentThreadQuestion({
            workspaceId,
            agentId: props.agentId,
            requestId: box.requestId,
            answers,
          });
      answered = status === "answered";
      // An earlier send that nobody could vouch for may be what answered it.
      if (!answered) wrong = failure ?? undefined;
      if (!sends.isCurrent(token)) return;
      // The line changes when main next looks at the thread.
      if (status === "answered") return props.onAnswered?.();
      setFailure(wrong ?? null);
      setRefused(status);
    } catch (cause) {
      wrong = withErrorWords("dohc could not send your answer.", cause);
      if (!sends.isCurrent(token)) return;
      setFailure(wrong);
    } finally {
      done?.(answered, wrong);
    }
    busyRef.current = false;
    setBusy(false);
  }

  return (
    <form
      ref={form}
      {...(dialog
        ? { role: "dialog", "aria-modal": true, "aria-labelledby": dialog.titleId }
        : { "aria-label": `Answer ${props.agentName}` })}
      aria-describedby={ended ? `${id}-ended` : undefined}
      data-testid="agent-thread-answer-dialog"
      data-view={view}
      // Escape belongs to the dialog, never to the chat behind it.
      data-chat-escape-local="true"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      // A held Enter may be the key that opened the dialog, repeating. It sends nothing.
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}
      className={
        dialog
          ? "dohc-elevated flex w-[480px] max-w-[calc(100vw-2rem)] flex-col gap-6 rounded-xl border border-line bg-panel p-6"
          : "flex flex-col gap-4"
      }
    >
      {dialog ? (
        <h2 id={dialog.titleId} className="m-0 text-base font-semibold text-ink wrap-anywhere">
          Answer {props.agentName}
        </h2>
      ) : null}
      {ended ? (
        <>
          <p
            id={`${id}-ended`}
            role="status"
            data-testid="agent-thread-answer-ended"
            className="m-0 text-[13px] text-muted"
          >
            {ENDED[ended]}
          </p>
          {unsent.length > 0 ? (
            <div className="flex flex-col gap-2 text-[13px]">
              <p className="m-0 text-muted">
                {failure ? noticesWords.answerMaybeNotSent : noticesWords.answerNotSent}
              </p>
              {unsent.map((text, index) => (
                <blockquote
                  key={index}
                  className="m-0 whitespace-pre-wrap wrap-anywhere select-text"
                >
                  {text}
                </blockquote>
              ))}
            </div>
          ) : null}
          <div className="flex justify-end">
            <SecondaryButton
              data-first-focus
              data-testid="agent-thread-answer-close"
              onClick={props.onLeave}
            >
              {props.leaveLabel ?? (dialog ? "Close" : "Next")}
            </SecondaryButton>
          </div>
        </>
      ) : view === "unread" ? (
        <>
          <div className="flex flex-col items-start gap-3">
            <p
              role="alert"
              data-testid="agent-thread-answer-unread"
              className="m-0 flex items-start gap-2 text-[13px] text-ink"
            >
              <span aria-hidden className="flex h-lh shrink-0 items-center text-danger">
                <TriangleAlert size={14} />
              </span>
              {withErrorWords("dohc could not read the question.", read.error)}
            </p>
            <SecondaryButton
              size="row"
              data-testid="agent-thread-answer-open"
              onClick={props.onOpenInTool}
            >
              <ExternalLink size={12} aria-hidden />
              {`Open in ${props.tool}`}
            </SecondaryButton>
          </div>
          <div className="flex justify-end gap-2">
            {dialog ? (
              <SecondaryButton data-testid="agent-thread-answer-cancel" onClick={props.onLeave}>
                Cancel
              </SecondaryButton>
            ) : null}
            <PrimaryButton
              data-first-focus
              data-testid="agent-thread-answer-retry"
              onClick={() => void retry()}
            >
              Try again
            </PrimaryButton>
          </div>
        </>
      ) : (
        <>
          {box?.status === "open" ? (
            <fieldset disabled={busy} className="m-0 flex min-w-0 flex-col gap-5 border-0 p-0">
              {box.questions.map((question, index) => (
                <Question
                  key={question.id}
                  id={`${id}-q${index}`}
                  index={index}
                  question={question}
                  draft={drafts.get(index) ?? BLANK}
                  missing={missing.has(question.id)}
                  onChange={(draft) => {
                    props.onDraftsChange((current) => new Map(current).set(index, draft));
                    setMissing((current) => {
                      if (!current.has(question.id)) return current;
                      const left = new Set(current);
                      left.delete(question.id);
                      return left;
                    });
                  }}
                />
              ))}
            </fieldset>
          ) : (
            // About the height of one question, so the dialog moves little when it comes.
            <div className="min-h-32">
              <PendingState testId="agent-thread-answer-loading" label="Loading the question…" />
            </div>
          )}
          <div className="flex flex-col gap-3">
            {failure ? (
              <p
                role="alert"
                data-testid="agent-thread-answer-failure"
                className="m-0 flex items-start gap-2 text-[12px] text-danger"
              >
                <span aria-hidden className="flex h-lh shrink-0 items-center">
                  <TriangleAlert size={14} />
                </span>
                {failure}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              {dialog ? (
                <SecondaryButton
                  data-testid="agent-thread-answer-cancel"
                  disabled={busy}
                  onClick={props.onLeave}
                >
                  Cancel
                </SecondaryButton>
              ) : null}
              <PrimaryButton
                ref={submit}
                type="submit"
                data-testid="agent-thread-answer-submit"
                disabled={busy || read.pending}
              >
                {busy ? "Answering…" : "Answer"}
              </PrimaryButton>
            </div>
          </div>
        </>
      )}
    </form>
  );
}

// One question: its words as plain text, its options as radios or checkboxes,
// and a field for the person's own answer. Among the marks, the marked ones
// are the answer, so a single choice shows which of an option and the
// person's own text it sends. Typing an own answer marks it.
function Question(props: {
  id: string;
  index: number;
  question: AgentThreadQuestion;
  draft: Draft;
  missing: boolean;
  onChange: (draft: Draft) => void;
}) {
  const { id, question, draft, missing } = props;
  const multi = question.multiSelect;
  const mark = multi ? "checkbox" : "radio";
  const errorId = missing ? `${id}-error` : undefined;
  const hasOptions = question.options.length > 0;
  const ownMissing = missing && (!hasOptions || draft.own);
  return (
    <div
      data-testid="agent-thread-answer-question"
      data-question-index={props.index}
      className="flex flex-col gap-2"
    >
      <div className="flex flex-col gap-1">
        {question.header ? <span className="dohc-section-label">{question.header}</span> : null}
        <p className="m-0 text-[13px] text-ink">
          <span id={`${id}-label`} className="whitespace-pre-wrap wrap-anywhere">
            {question.question}
          </span>
          {question.required ? null : <span className="ml-2 text-[12px] text-muted">Optional</span>}
        </p>
      </div>
      {hasOptions ? (
        // The rows' fills hang outside the dialog's edge, so their marks start on it.
        <div
          role={multi ? "group" : "radiogroup"}
          onChange={(event) => {
            const input = event.target;
            if (input instanceof HTMLInputElement && input.checked) popMark(input);
          }}
          aria-labelledby={`${id}-label`}
          aria-describedby={errorId}
          {...(multi ? {} : { "aria-required": question.required, "aria-invalid": missing })}
          className="-mx-2 flex flex-col"
        >
          {question.options.map((option, index) => (
            <label key={index} className={`${OPTION_ROW} cursor-pointer hover:bg-hover`}>
              <span className="flex h-lh shrink-0 items-center">
                <input
                  type={mark}
                  name={id}
                  checked={draft.picked.includes(index)}
                  aria-labelledby={`${id}-option-${index}`}
                  aria-describedby={option.description ? `${id}-about-${index}` : undefined}
                  onChange={() =>
                    props.onChange(
                      multi
                        ? {
                            ...draft,
                            picked: draft.picked.includes(index)
                              ? draft.picked.filter((picked) => picked !== index)
                              : [...draft.picked, index],
                          }
                        : { ...draft, picked: [index], own: false },
                    )
                  }
                />
              </span>
              <span className="flex min-w-0 flex-col">
                <span id={`${id}-option-${index}`} className="wrap-anywhere">
                  {option.label}
                </span>
                {option.description ? (
                  <span
                    id={`${id}-about-${index}`}
                    className="text-[12px] text-muted wrap-anywhere"
                  >
                    {option.description}
                  </span>
                ) : null}
              </span>
            </label>
          ))}
          {question.allowCustomAnswer ? (
            <div className={OPTION_ROW}>
              <span className="flex h-lh shrink-0 items-center">
                <input
                  id={`${id}-own-mark`}
                  type={mark}
                  name={id}
                  checked={draft.own}
                  aria-labelledby={`${id}-own`}
                  onChange={() =>
                    props.onChange(
                      multi ? { ...draft, own: !draft.own } : { ...draft, picked: [], own: true },
                    )
                  }
                />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <label id={`${id}-own`} htmlFor={`${id}-own-mark`} className="cursor-pointer">
                  Your own answer
                </label>
                <input
                  data-testid="agent-thread-answer-own"
                  value={draft.text}
                  maxLength={multi ? OWN_ENTRY_MAX : OWN_TEXT_MAX}
                  autoComplete="off"
                  aria-labelledby={`${id}-own`}
                  aria-invalid={ownMissing || undefined}
                  aria-describedby={ownMissing ? errorId : undefined}
                  onChange={(event) =>
                    props.onChange({
                      picked: multi ? draft.picked : [],
                      own: true,
                      text: event.target.value,
                    })
                  }
                  className={FIELD}
                />
              </span>
            </div>
          ) : null}
        </div>
      ) : (
        <textarea
          data-testid="agent-thread-answer-own"
          value={draft.text}
          rows={3}
          maxLength={OWN_TEXT_MAX}
          aria-labelledby={`${id}-label`}
          aria-required={question.required}
          aria-invalid={ownMissing || undefined}
          aria-describedby={ownMissing ? errorId : undefined}
          onChange={(event) => props.onChange({ ...draft, text: event.target.value })}
          className={`${FIELD} resize-y`}
        />
      )}
      {errorId ? (
        <FieldError id={errorId} testId="agent-thread-answer-missing">
          {missingWords(question, draft)}
        </FieldError>
      ) : null}
    </div>
  );
}
