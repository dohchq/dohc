import { useDismiss } from "../ui/useDismiss";
import { AS_REPORTED, chatWords, reportedProduct } from "@dohc/interface-words/notices";
import { AgentBadge } from "./AgentBadge";
import { AutomationBadge } from "./AutomationBadge";
import {
  Bookmark,
  CircleCheck,
  CircleHelp,
  CircleMinus,
  FileText,
  MessageSquare,
  Reply,
  RotateCcw,
  Zap,
} from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { showMessage } from "./chatsOnScreen";
import type {
  ActorPresentation,
  ChatAttachmentRecord,
  ChatBookmarkRecord,
  ChatDecisionRecord,
  ChatDispatchFailedRun,
  ChatMessageRecord,
  ChatReactionRecord,
  ChatReportedAgentRecord,
  ChatRunRecord,
} from "../../ipc/bridgeContract";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import { bridge } from "../bridge";
import {
  COLLECTION_CHANGE_FILE,
  readCollectionChangeProposal,
} from "../collections/collectionChangeFlow";
import { basenameOf } from "../path";
import { Ref } from "../ui/Ref";
import { PendingState } from "../ui/PendingState";
import {
  EmptyState,
  FieldError,
  GhostButton,
  PrimaryButton,
  SecondaryButton,
} from "../ui/controls";
import { isComposingKey, isSendKey } from "../ui/keys";
import { EMPTY_ART } from "./EmptyArt";
import { formatChatTime, formatClockDigits, formatRunDuration, formatShortTime } from "../time";
import { CopyButton } from "../ui/CopyButton";
import { AgentName, ChatAvatar, isAgentAuthor, LinkHolderMark } from "./ChatAvatar";
import { AgentColorAvatar, AgentColorName, AgentColorScope } from "./AgentColorPicker";
import { ChatMarkdown } from "./ChatMarkdown";
import { retainChatParser } from "./chatMarkdownWorker";
import {
  DeletedMessageLine,
  MessageReactions,
  TOOLBAR_BUTTON,
  AgentPerson,
  chatAuthorLabel,
  continuesRun,
  usePersonalAgentNames,
  type ChatReactionControls,
} from "./chatMessages";
import { titleRepeatsFirstLine } from "@dohc/workspace-contracts/post-text";
import { SaveAsFileActions } from "./PostCard";
import { WorkLinkText } from "./workReferences";
import { threadHeading, type ChatsNav } from "../shell/chatsNav";
import { buildThreadCommentTree, type ThreadCommentNode } from "./threadCommentTree";
import { FailedRunLine, failedRunEnd, WaitingLine } from "./ChatThreadPanel";
import { CopyMessageLink } from "./messageLinks";
import { WorkStatus } from "./WorkCard";
import { popMark } from "../reducedMotion";

const NO_ATTACHMENTS: ChatAttachmentRecord[] = [];

// The automation whose message started a run, when one did. A person's
// request names nobody: their message sits right above the reply.
function automationAsking(
  run: ChatRunRecord,
  messagesById: ReadonlyMap<string, ChatMessageRecord>,
): ChatMessageRecord | undefined {
  const trigger = messagesById.get(run.triggerMessageId);
  return trigger?.authorKind === "automation" ? trigger : undefined;
}

// Under an agent's reply: how its run went, then Details, which holds the
// command, the run's id and its log.
function RunLine(props: {
  run: ChatRunRecord;
  askedBy?: ChatMessageRecord;
  reported?: ChatReportedAgentRecord;
}) {
  const { endedAtMs, exitCode } = props.run;
  const failed = endedAtMs !== undefined && exitCode !== 0;
  const label =
    endedAtMs === undefined
      ? "Running"
      : failed
        ? "Failed"
        : `Finished in ${formatRunDuration(endedAtMs - props.run.startedAtMs)}`;
  return (
    <div
      data-testid="chats-run-line"
      role="status"
      data-state={endedAtMs === undefined ? "running" : failed ? "failed" : "done"}
      className="mt-1 flex items-center gap-2 px-2 text-[12px] text-subtle"
    >
      <span
        aria-hidden
        className={`size-1.5 rounded-full ${
          endedAtMs === undefined ? "animate-pulse bg-agent" : failed ? "bg-warning" : "bg-success"
        }`}
      />
      <span className="text-muted">{label}</span>
      {props.askedBy ? <RunAskedBy message={props.askedBy} /> : null}
      <RunChip run={props.run} reported={props.reported} />
    </div>
  );
}

export function PollChoiceRow(props: {
  label: string;
  detail?: string;
  selected: boolean;
  disabled?: boolean;
  muted?: boolean;
  shortcut?: string;
  testId?: string;
  labelId?: string;
  detailId?: string;
  detailTestId?: string;
  className?: string;
  onClick?: () => void;
}) {
  const mark = useRef<HTMLSpanElement>(null);
  const chosen = useRef(props.selected);
  useLayoutEffect(() => {
    const picked = props.selected && !chosen.current;
    chosen.current = props.selected;
    if (picked && !props.disabled && mark.current) {
      const animation = popMark(mark.current);
      return () => animation?.cancel();
    }
  }, [props.selected, props.disabled]);
  return (
    <button
      type="button"
      data-testid={props.testId}
      data-chosen={props.selected ? "true" : "false"}
      disabled={props.disabled}
      aria-pressed={props.selected}
      aria-keyshortcuts={props.shortcut}
      aria-labelledby={props.detail ? props.labelId : undefined}
      aria-describedby={props.detail ? props.detailId : undefined}
      onClick={props.onClick}
      className={`dohc-focus-row flex w-full items-start gap-2 rounded-md px-2 py-1 text-left text-[13px] leading-5 transition-colors duration-75 ${
        props.selected
          ? "font-medium text-ink"
          : props.disabled
            ? "text-muted"
            : props.muted
              ? "cursor-pointer text-muted hover:bg-hover hover:text-ink"
              : "cursor-pointer text-ink hover:bg-hover"
      } ${props.className ?? ""}`}
    >
      <span aria-hidden className="flex h-5 shrink-0 items-center">
        <span
          ref={mark}
          className={`grid size-4 place-items-center rounded-full border ${
            props.selected ? "border-accent bg-accent" : "border-subtle bg-bg"
          }`}
        >
          {props.selected ? <span className="size-1.5 rounded-full bg-bg" /> : null}
        </span>
      </span>
      <span className="flex min-w-0 flex-1 flex-col [overflow-wrap:anywhere]">
        <span id={props.labelId}>{props.label}</span>
        {props.detail ? (
          <span
            id={props.detailId}
            data-testid={props.detailTestId}
            className="text-[12px] font-normal text-muted"
          >
            {props.detail}
          </span>
        ) : null}
      </span>
      {props.shortcut ? (
        <kbd
          aria-hidden
          data-key={props.shortcut}
          className="mt-0.5 shrink-0 rounded border border-line bg-bg px-1 font-sans text-[11px] leading-4 text-subtle tabular-nums before:content-[attr(data-key)]"
        />
      ) : null}
    </button>
  );
}

export function PollOptions(props: {
  decision: ChatDecisionRecord;
  selectedOption?: string;
  belowSelection?: ReactNode;
  disabled?: boolean;
  onChoose?: (option: string, byKey?: boolean) => void;
  testIdPrefix: string;
}) {
  const id = useId();
  const options = props.decision.options ?? [];
  if (options.length === 0) return null;
  const details = props.decision.optionDetails;
  const chosen = props.selectedOption ?? props.decision.chosenOption;
  const choose = props.onChoose;
  const disabled = props.disabled === true || !choose;
  return (
    <ol
      data-testid={`${props.testIdPrefix}-poll-options`}
      className="m-0 -mx-2 flex list-none flex-col p-0"
      onKeyDown={(event) => {
        if (
          disabled ||
          isComposingKey(event) ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.target instanceof HTMLTextAreaElement
        )
          return;
        const option = /^[1-9]$/.test(event.key) ? options[Number(event.key) - 1] : undefined;
        if (option === undefined) return;
        event.preventDefault();
        choose(option, true);
      }}
    >
      {options.map((option, index) => (
        <li key={option}>
          <PollChoiceRow
            label={option}
            detail={details?.[index] ?? undefined}
            selected={chosen === option}
            disabled={disabled}
            shortcut={!disabled && index < 9 ? String(index + 1) : undefined}
            testId={`${props.testIdPrefix}-poll-option`}
            labelId={`${id}-label-${index}`}
            detailId={`${id}-about-${index}`}
            detailTestId={`${props.testIdPrefix}-poll-option-detail`}
            onClick={disabled ? undefined : () => choose(option)}
          />
          {chosen === option && props.belowSelection}
        </li>
      ))}
    </ol>
  );
}

// The change to a Collection's rules a message asks a person to apply.
export const changeFileOf = (message: Pick<ChatMessageRecord, "attachments">) =>
  message.attachments?.find(
    (attachment) =>
      attachment.pathHint !== undefined && COLLECTION_CHANGE_FILE.test(attachment.pathHint),
  )?.pathHint;

const pollInputClass =
  "field-sizing-content max-h-28 min-h-8 w-full resize-none rounded-md border border-line bg-bg px-2.5 py-1.5 text-[13px] leading-5 text-ink placeholder:text-subtle";

type ChoiceNoteDraft = { text: string; onChange: (text: string) => void };

function ChoiceNote(
  props: ChoiceNoteDraft & {
    sending: boolean;
    testIdPrefix: string;
    onSend: () => void;
    onLeave: () => void;
  },
) {
  // Only a click opens the field with focus. A restored note is already visible.
  const [editing, setEditing] = useState(false);
  if (!editing && !props.text) {
    return (
      <GhostButton
        className="ml-6"
        data-testid={`${props.testIdPrefix}-poll-add-note`}
        disabled={props.sending}
        onClick={() => setEditing(true)}
      >
        {chatWords.addAnswerNote}
      </GhostButton>
    );
  }
  return (
    <div className="mr-2 mb-1 ml-8">
      <textarea
        autoFocus={editing}
        rows={1}
        disabled={props.sending}
        data-testid={`${props.testIdPrefix}-poll-note`}
        aria-label={chatWords.answerNote}
        placeholder={chatWords.answerNote}
        value={props.text}
        onFocus={() => setEditing(true)}
        onChange={(event) => props.onChange(event.target.value)}
        onKeyDown={(event) => {
          if (isComposingKey(event)) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setEditing(false);
            props.onLeave();
          } else if (isSendKey(event) && !event.repeat) {
            event.preventDefault();
            props.onSend();
          }
        }}
        className={pollInputClass}
      />
    </div>
  );
}

export function DecisionStatus(props: {
  decision: ChatDecisionRecord;
  selectedOption?: string;
  // Another view picked an option. Keep its drafts without staging an answer here.
  requireChoice?: boolean;
  onSelectOption?: (option: string | undefined) => void;
  declined?: boolean;
  sending?: boolean;
  otherDraft?: string;
  otherSelection?: { selected: boolean; toggle: () => void };
  onOtherDraftChange?: (text: string) => void;
  onResolve?: (option?: string) => void;
  note?: ChoiceNoteDraft;
  onAnswerOption?: (option: string, note?: string) => Promise<boolean> | void;
  // Keep custom answers and their shortcuts in the same poll as the image controls.
  withChoices?: (controls: ReactNode) => ReactNode;
  onFreeForm?: (body: string) => Promise<boolean> | void;
  onDecline?: () => Promise<boolean> | void;
  // The place it shows in already says the question is open.
  unlabelled?: boolean;
  testIdPrefix: string;
}) {
  const [ownSelectedOption, setOwnSelectedOption] = useState<string | undefined>(undefined);
  const [ownOtherOpen, setOtherOpen] = useState(() =>
    Boolean(props.otherDraft && !props.selectedOption),
  );
  const otherOpen = !props.requireChoice && (props.otherSelection?.selected ?? ownOtherOpen);
  const [ownOtherText, setOwnOtherText] = useState("");
  const [otherError, setOtherError] = useState<string | null>(null);
  const otherInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sendRef = useRef<HTMLButtonElement | null>(null);
  const chosenByKey = useRef(false);
  const otherErrorId = useId();
  const otherText = props.otherDraft ?? ownOtherText;
  const setOtherText = props.onOtherDraftChange ?? setOwnOtherText;
  const sending = props.sending === true;
  const options = props.decision.options ?? [];
  const hasOptions = options.length > 0;
  const inlinePoll =
    hasOptions &&
    props.decision.state === "open" &&
    Boolean(props.onAnswerOption || props.onFreeForm || props.onDecline);
  const stagedOption = props.onSelectOption ? props.selectedOption : ownSelectedOption;
  const setStagedOption = props.onSelectOption ?? setOwnSelectedOption;
  const frame = hasOptions ? "flex w-full max-w-md flex-col gap-1" : "flex min-w-0 flex-1 flex-col";
  // After posting, the sender owns a controlled draft's
  // cleanup and may need the saved reply ID to finish answering the question.
  const resetLocalAnswer = useCallback(() => {
    setOtherOpen(false);
    setOwnSelectedOption(undefined);
    setOwnOtherText("");
    setOtherError(null);
  }, []);
  useEffect(() => {
    if (!inlinePoll) resetLocalAnswer();
  }, [inlinePoll, resetLocalAnswer]);
  useEffect(() => {
    if (inlinePoll && props.selectedOption !== undefined) {
      setOtherOpen(false);
      setOtherError(null);
    }
  }, [inlinePoll, props.selectedOption]);
  // Opening the box goes to it. One that comes back open, with words in it, takes no focus from elsewhere.
  const otherWasOpen = useRef(otherOpen);
  useEffect(() => {
    if (otherOpen && !otherWasOpen.current) otherInputRef.current?.focus();
    otherWasOpen.current = otherOpen;
  }, [otherOpen]);
  // A number goes on to Send answer. Left on another option, Enter would change the choice.
  useLayoutEffect(() => {
    if (!chosenByKey.current) return;
    chosenByKey.current = false;
    sendRef.current?.focus();
  });
  if (props.decision.state === "resolved") {
    return (
      <div className={frame}>
        <span
          data-testid={`${props.testIdPrefix}-decision-resolved`}
          className={`inline-flex items-center gap-1 text-[12px] ${
            props.declined ? "text-subtle" : "text-success"
          }`}
        >
          {props.declined ? (
            <>
              <CircleMinus size={12} strokeWidth={2} aria-hidden />
              {chatWords.declined}
            </>
          ) : (
            <>
              <CircleCheck size={12} strokeWidth={2} aria-hidden />
              {chatWords.answered}
            </>
          )}
        </span>
        <PollOptions decision={props.decision} testIdPrefix={props.testIdPrefix} />
      </div>
    );
  }
  if (!inlinePoll) {
    return (
      <div className={frame}>
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span
            data-testid={`${props.testIdPrefix}-decision-open`}
            className="inline-flex items-center gap-1 text-[12px] text-warning"
          >
            <CircleHelp size={12} strokeWidth={2} aria-hidden />
            {chatWords.unanswered}
          </span>
          {props.onResolve && !hasOptions ? (
            <SecondaryButton
              size="compact"
              data-testid={`${props.testIdPrefix}-decision-resolve`}
              onClick={() => props.onResolve?.()}
            >
              {chatWords.answer}
            </SecondaryButton>
          ) : null}
        </span>
        <PollOptions
          decision={props.decision}
          selectedOption={props.selectedOption}
          disabled={sending}
          testIdPrefix={props.testIdPrefix}
          {...(props.onResolve ? { onChoose: props.onResolve } : {})}
        />
      </div>
    );
  }
  const activeOption =
    props.onAnswerOption &&
    !props.requireChoice &&
    !otherOpen &&
    stagedOption !== undefined &&
    options.includes(stagedOption)
      ? stagedOption
      : undefined;
  const hasSelection = otherOpen || activeOption !== undefined;
  const otherKey = !sending && options.length < 9 ? String(options.length + 1) : undefined;
  const pickPreset = (option: string, byKey = false) => {
    if (sending) return;
    // The same number again changes nothing, so nothing would come to move focus.
    if (byKey && activeOption === option) return sendRef.current?.focus();
    chosenByKey.current = byKey;
    setOtherOpen(false);
    setOtherError(null);
    setStagedOption(activeOption === option && !byKey ? undefined : option);
  };
  const toggleOther = () => {
    if (sending) return;
    setOtherError(null);
    if (props.otherSelection) return props.otherSelection.toggle();
    if (otherOpen && otherText.trim().length === 0) {
      setOtherOpen(false);
      return;
    }
    setStagedOption(undefined);
    setOtherOpen(true);
  };
  const cancelSelection = () => {
    if (sending) return;
    if (otherOpen || !props.otherSelection) setOtherText("");
    setStagedOption(undefined);
    setOtherOpen(false);
    setOtherError(null);
  };
  const submitAnswer = async () => {
    if (sending) return;
    if (otherOpen && props.onFreeForm) {
      const trimmed = otherText.trim();
      if (!trimmed) {
        setOtherError(chatWords.writeAnswerFirst);
        otherInputRef.current?.focus();
        return;
      }
      setOtherError(null);
      const sent = await props.onFreeForm(trimmed);
      if (sent !== false) resetLocalAnswer();
      return;
    }
    if (activeOption !== undefined && props.onAnswerOption) {
      const sent = await props.onAnswerOption(activeOption, props.note?.text);
      if (sent !== false) resetLocalAnswer();
    }
  };
  const controls = (
    <>
      {props.unlabelled ? null : (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span
            data-testid={`${props.testIdPrefix}-decision-open`}
            className="inline-flex items-center gap-1 text-[12px] text-warning"
          >
            <CircleHelp size={12} strokeWidth={2} aria-hidden />
            {chatWords.unanswered}
          </span>
        </span>
      )}
      <div className="flex flex-col">
        {props.onAnswerOption && (
          <PollOptions
            decision={props.decision}
            selectedOption={activeOption}
            belowSelection={
              activeOption !== undefined &&
              props.note && (
                <ChoiceNote
                  {...props.note}
                  sending={sending}
                  testIdPrefix={props.testIdPrefix}
                  onSend={() => void submitAnswer()}
                  onLeave={() => sendRef.current?.focus()}
                />
              )
            }
            disabled={sending}
            testIdPrefix={props.testIdPrefix}
            onChoose={pickPreset}
          />
        )}
        {props.onFreeForm ? (
          <div className="-mx-2">
            <PollChoiceRow
              label={chatWords.yourOwnAnswer}
              selected={otherOpen}
              disabled={sending}
              muted
              shortcut={otherKey}
              testId={`${props.testIdPrefix}-poll-other`}
              onClick={toggleOther}
            />
          </div>
        ) : null}
      </div>
      {otherOpen && props.onFreeForm ? (
        <div className="flex flex-col gap-2 pt-1">
          <textarea
            ref={otherInputRef}
            rows={1}
            disabled={sending}
            data-testid={`${props.testIdPrefix}-poll-other-input`}
            aria-label={chatWords.yourOwnAnswer}
            aria-invalid={otherError !== null || undefined}
            aria-describedby={otherError ? otherErrorId : undefined}
            placeholder={chatWords.writeYourOwnAnswer}
            value={otherText}
            onChange={(event) => {
              setOtherText(event.target.value);
              if (otherError) setOtherError(null);
            }}
            onKeyDown={(event) => {
              if (isComposingKey(event)) return;
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                if (props.otherSelection) setStagedOption(undefined);
                setOtherOpen(false);
                setOtherError(null);
                return;
              }
              if (isSendKey(event) && !event.repeat) {
                event.preventDefault();
                void submitAnswer();
              }
            }}
            className={pollInputClass}
          />
          {otherError ? (
            <FieldError id={otherErrorId} testId={`${props.testIdPrefix}-poll-other-error`}>
              {otherError}
            </FieldError>
          ) : null}
        </div>
      ) : null}
      <div className="mt-1 flex items-center justify-between gap-2">
        <div className="-ml-2">
          {props.onDecline ? (
            <GhostButton
              disabled={sending}
              data-testid={`${props.testIdPrefix}-poll-decline`}
              onClick={async () => {
                const sent = await props.onDecline?.();
                if (sent !== false) resetLocalAnswer();
              }}
            >
              {chatWords.decline}
            </GhostButton>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {hasSelection ? (
            <GhostButton
              disabled={sending}
              data-testid={`${props.testIdPrefix}-poll-cancel`}
              onClick={cancelSelection}
            >
              {chatWords.cancel}
            </GhostButton>
          ) : null}
          {(props.onAnswerOption || otherOpen) && (
            <PrimaryButton
              ref={sendRef}
              size="compact"
              disabled={sending || !hasSelection}
              data-testid={`${props.testIdPrefix}-poll-send`}
              onClick={() => void submitAnswer()}
            >
              {sending ? "Sending…" : chatWords.sendAnswer}
            </PrimaryButton>
          )}
        </div>
      </div>
    </>
  );
  return (
    <div
      className={props.withChoices ? "flex flex-none flex-col gap-3" : frame}
      data-chat-escape-local={hasSelection ? "true" : undefined}
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          isComposingKey(event) ||
          !event.currentTarget.contains(event.target as Node)
        )
          return;
        if (event.key === "Escape" && hasSelection) {
          event.preventDefault();
          event.stopPropagation();
          setOtherOpen(false);
          setStagedOption(undefined);
          setOtherError(null);
          return;
        }
        if ((event.metaKey || event.ctrlKey) && isSendKey(event) && !event.repeat && hasSelection) {
          event.preventDefault();
          void submitAnswer();
          return;
        }
        const tag = (event.target as HTMLElement | null)?.tagName;
        if (
          tag === "TEXTAREA" ||
          tag === "INPUT" ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.repeat ||
          sending
        ) {
          return;
        }
        if (props.onFreeForm && otherKey && event.key === otherKey) {
          event.preventDefault();
          toggleOther();
          return;
        }
        const option = /^[1-9]$/.test(event.key) ? options[Number(event.key) - 1] : undefined;
        if (option === undefined || !props.onAnswerOption) return;
        event.preventDefault();
        pickPreset(option, true);
      }}
    >
      {props.withChoices ? props.withChoices(<div className={frame}>{controls}</div>) : controls}
    </div>
  );
}

// How a chip names a Collection change file: "Collection change" while it
// loads, then "Change to <the Collection's current name>". Null for any other
// file, and for a change file dohc can't read.
function useCollectionChangeLabel(workspaceId: string, path: string | undefined): string | null {
  const key =
    path !== undefined && COLLECTION_CHANGE_FILE.test(path) ? `${workspaceId}\n${path}` : null;
  const [named, setNamed] = useState<{ key: string; name: string | null } | null>(null);
  useEffect(() => {
    if (key === null || path === undefined) return;
    let current = true;
    const api = bridge();
    void (async () => {
      const proposal = await readCollectionChangeProposal(api, workspaceId, path);
      if (!proposal) {
        if (current) setNamed({ key, name: null });
        return;
      }
      const described = await api
        .dataset({
          workspaceId,
          datasetPath: proposal.datasetPath,
          expectedDatasetId: proposal.datasetId,
          action: "describe",
        })
        .catch(() => null);
      if (current)
        setNamed({
          key,
          name: described?.kind === "description" ? described.dataset.name : proposal.name,
        });
    })();
    return () => {
      current = false;
    };
  }, [key, workspaceId, path]);
  if (key === null) return null;
  if (named?.key !== key) return "Collection change";
  return named.name === null ? null : `Change to ${named.name}`;
}

function AttachmentChip(props: {
  workspaceId: string;
  attachment: ChatAttachmentRecord;
  onOpenPath?: (path: string, headingAnchor?: string) => void;
}) {
  const { pathHint, headingAnchor, headingText } = props.attachment;
  const onOpenPath = props.onOpenPath;
  const changeLabel = useCollectionChangeLabel(props.workspaceId, pathHint);
  // A shared view can hold an attachment whose path it may not read: the
  // chip names it only as an attachment and opens nothing.
  if (!pathHint) return <Ref path="" title="Attachment" testId="chats-attachment-chip" />;
  // An attachment is named by what it shows: the file and its heading, or
  // the Collection a change file changes, with the Collection's glyph. The
  // tooltip keeps the path.
  const label =
    changeLabel ??
    `${basenameOf(pathHint.replace(/\\/g, "/").replace(/\/+$/, "")) || "Attachment"}${headingText ? `#${headingText}` : ""}`;
  return (
    <Ref
      path={pathHint}
      title={changeLabel !== null ? label : undefined}
      objectKind={changeLabel !== null ? "collection" : undefined}
      heading={headingText}
      label={label}
      testId="chats-attachment-chip"
      onOpen={
        onOpenPath
          ? () => (headingAnchor ? onOpenPath(pathHint, headingAnchor) : onOpenPath(pathHint))
          : undefined
      }
    />
  );
}

// The automation that asked for a run, with the automation's mark and the
// person it ran for in its tooltip.
function RunAskedBy(props: { message: ChatMessageRecord }) {
  const person = props.message.authorOwnerDisplayName;
  return (
    <span
      data-testid="chats-run-asked-by"
      title={person ? `for ${person}` : undefined}
      className="inline-flex min-w-0 items-center gap-1 text-[12px] text-subtle"
    >
      <Zap size={12} strokeWidth={1.9} aria-hidden className="shrink-0" />
      <span className="truncate text-muted">Asked by {props.message.authorDisplayName}</span>
      {person ? <span className="sr-only"> for {person}</span> : null}
    </span>
  );
}

function RunChip(props: { run: ChatRunRecord; reported?: ChatReportedAgentRecord }) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useDismiss({ open, container: containerRef, trigger: triggerRef, onClose: () => setOpen(false) });

  return (
    <span ref={containerRef} data-chat-escape-local="true" className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        data-testid="chats-run-chip"
        aria-label="Run details"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={(event) => {
          // A pointer click need not focus the button. Keep Escape inside the popover owner.
          event.currentTarget.focus({ preventScroll: true });
          setOpen((current) => !current);
        }}
        className="rounded px-1 text-[12px] text-muted underline decoration-line underline-offset-2 hover:text-ink hover:decoration-ink"
      >
        Details
      </button>
      {open ? (
        <span
          role="dialog"
          aria-label="Run details"
          tabIndex={-1}
          data-testid="chats-run-popover"
          className="dohc-popover dohc-pop-in absolute left-0 top-full z-30 mt-1 grid w-72 max-w-[calc(100vw-2rem)] gap-2 rounded-lg border border-line bg-panel p-3 text-left"
        >
          <RunDetails run={props.run} reported={props.reported} />
        </span>
      ) : null}
    </span>
  );
}

// What ran for an agent's reply: its command and id, the product and model
// the agent reported, when it started, how it ended, and its log. Once the run
// has ended, `onUndoRun` offers to put back the files it changed.
export function RunDetails(props: {
  run: ChatRunRecord;
  reported?: ChatReportedAgentRecord;
  onUndoRun?: () => void;
}) {
  const started = formatChatTime(props.run.startedAtMs);
  const product = reportedProduct(props.reported);
  const model = props.reported?.model;
  return (
    <>
      <span className="grid gap-1">
        <span className="text-[12px] text-muted">Command</span>
        <code data-testid="chats-run-command" className="wrap-anywhere text-[12px] text-ink">
          {props.run.command}
        </code>
      </span>
      <span className="grid gap-1">
        <span className="text-[12px] text-muted">Run</span>
        <span className="flex min-w-0 items-center gap-1.5">
          <code
            data-testid="chats-run-id"
            className="min-w-0 flex-1 break-all text-[12px] text-ink"
          >
            {props.run.runId}
          </code>
          <CopyButton
            iconOnly
            testId="chats-run-copy-id"
            label="Copy run ID"
            pinName
            getText={() => props.run.runId}
          />
        </span>
      </span>
      {product ? (
        <span className="grid gap-1">
          <span className="text-[12px] text-muted">Product</span>
          <span data-testid="chats-run-product" className="wrap-anywhere text-[12px] text-ink">
            {product} <span className="text-muted">{AS_REPORTED}</span>
          </span>
        </span>
      ) : null}
      {model ? (
        <span className="grid gap-1">
          <span className="text-[12px] text-muted">Model</span>
          <span data-testid="chats-run-model" className="wrap-anywhere text-[12px] text-ink">
            {model} <span className="text-muted">{AS_REPORTED}</span>
          </span>
        </span>
      ) : null}
      <span className="grid grid-cols-2 gap-2">
        <span className="grid gap-1">
          <span className="text-[12px] text-muted">Started</span>
          <time
            data-testid="chats-run-started"
            dateTime={started.iso}
            className="text-[12px] tabular-nums text-ink"
          >
            {started.label}
          </time>
        </span>
        <span className="grid gap-1">
          <span className="text-[12px] text-muted">Exit code</span>
          <span data-testid="chats-run-exit-code" className="text-[12px] tabular-nums text-ink">
            {props.run.exitCode ?? "-"}
          </span>
        </span>
      </span>
      <span className="grid gap-1">
        <span className="text-[12px] text-muted">Log</span>
        {props.run.logRemoved ? (
          // dohc removed it after the time the settings file keeps run logs.
          <span data-testid="chats-run-log-removed" className="text-[12px] text-ink">
            Removed
          </span>
        ) : (
          <span className="flex min-w-0 items-center gap-1.5">
            <code
              data-testid="chats-run-log-path"
              className="min-w-0 flex-1 break-all text-[12px] text-ink"
            >
              {props.run.logPath ?? "No log path"}
            </code>
            {props.run.logPath ? (
              <CopyButton
                iconOnly
                testId="chats-run-copy-log"
                label="Copy log path"
                pinName
                getText={() => props.run.logPath ?? null}
              />
            ) : null}
          </span>
        )}
      </span>
      {props.onUndoRun && props.run.endedAtMs !== undefined ? (
        <span>
          <SecondaryButton size="row" data-testid="chats-run-undo" onClick={props.onUndoRun}>
            <RotateCcw size={12} strokeWidth={1.9} aria-hidden />
            Undo run…
          </SecondaryButton>
        </span>
      ) : null}
    </>
  );
}

export function BookmarkAction(props: {
  active: boolean;
  busy?: boolean;
  destinationPath?: string;
  onToggle?: (mode: "live" | "snapshot") => void;
  onOpen?: () => void;
  testId: string;
}) {
  return (
    <span className="inline-flex items-center gap-1">
      {props.active && props.onOpen ? (
        <button
          type="button"
          data-testid={`${props.testId}-open`}
          aria-label="Open bookmarked chat file"
          title={props.destinationPath ?? "Open bookmarked chat file"}
          onClick={(event) => {
            event.stopPropagation();
            props.onOpen?.();
          }}
          className="grid size-6 place-items-center rounded text-subtle hover:bg-hover hover:text-ink"
        >
          <FileText size={12} aria-hidden />
        </button>
      ) : null}
      {props.onToggle ? (
        <>
          <button
            type="button"
            data-testid={props.testId}
            aria-pressed={props.active}
            aria-label={props.active ? "Remove chat bookmark" : "Bookmark chat as live file"}
            title={
              props.active
                ? "Remove bookmark. The Markdown file moves to Archived."
                : "Bookmark as a live Markdown file"
            }
            disabled={props.busy}
            onClick={(event) => {
              event.stopPropagation();
              props.onToggle?.("live");
            }}
            className={`grid size-6 place-items-center rounded disabled:opacity-50 ${
              props.active
                ? "text-accent hover:bg-hover"
                : "text-subtle hover:bg-hover hover:text-ink"
            }`}
          >
            <Bookmark size={12} fill={props.active ? "currentColor" : "none"} aria-hidden />
          </button>
        </>
      ) : null}
    </span>
  );
}

// The thread transcript: opening post plus the recursive comment tree.
// Memoized because ChatsView keeps composer drafts as its own state, so
// without this boundary every keystroke re-rendered — and re-ran the
// mention/file-token scans for — every message in the conversation. ChatsView
// keeps each prop referentially stable across draft and typing renders; the
// transcript re-renders only when the conversation data itself changes.
export const ThreadMessages = memo(function ThreadMessages(props: {
  workspaceId: string;
  nav: Extract<ChatsNav, { level: "thread" }>;
  // The thread's chat as its header names it: an agent's name, or #group.
  channelLabel: string;
  messages: ChatMessageRecord[];
  messagesLoading: boolean;
  failed?: ReactNode;
  threadLocked: boolean;
  flashMessageId: string | null;
  runRecords: Record<string, ChatRunRecord>;
  // The conversation's run that didn't reply, and Try again for it.
  failedRun: ChatDispatchFailedRun | null;
  retryBusy: boolean;
  onRetryFailedRun?: () => void;
  onOpenAgentSettings?: () => void;
  onAskAgain?: (agentId: string, mention: boolean) => void;
  // The messages that wait for an agent to end its run, by its name and colors.
  waiting: {
    agentName: string;
    presentation: ActorPresentation;
    messageIds: ReadonlySet<string>;
  } | null;
  reactionsByMessage: Map<string, ChatReactionRecord[]>;
  decisionsByMessage: Map<string, ChatDecisionRecord>;
  attachmentsByMessage: Map<string, ChatAttachmentRecord[]>;
  reactionControls: ChatReactionControls;
  mentionCandidates: readonly MentionCandidate[];
  bookmarkFor: (
    targetKind: "message" | "thread",
    targetId: string,
  ) => ChatBookmarkRecord | undefined;
  bookmarkBusy: Set<string>;
  toggleBookmark: (input: {
    target:
      | { kind: "thread"; threadId: string }
      | { kind: "message"; threadId: string; messageId: string };
    mode: "live" | "snapshot";
  }) => Promise<void>;
  beginReply: (message: ChatMessageRecord) => void;
  beginResolve: (message: ChatMessageRecord) => void;
  pollActions?: {
    sending: boolean;
    selectedOptionFor: (messageId: string) => string | undefined;
    onSelectOption: (messageId: string, option: string | undefined) => void;
    otherDraftFor: (messageId: string) => string;
    onOtherDraftChange: (messageId: string, text: string) => void;
    onAnswerOption: (message: ChatMessageRecord, option: string) => Promise<boolean>;
    onFreeForm: (message: ChatMessageRecord, body: string) => Promise<boolean>;
    onDecline: (message: ChatMessageRecord) => Promise<boolean>;
  };
  scrollToMessage: (messageId: string) => void;
  onOpenPath?: (path: string, headingAnchor?: string) => void;
  onNavCommand?: (nav: ChatsNav) => void;
  setMessageNode: (messageId: string, element: HTMLElement | null) => void;
  // Delete on a message the reader may delete, last on its hover bar.
  deleteAction?: (message: ChatMessageRecord, testId: string) => ReactNode;
}) {
  // Long messages parse in the chat's worker; start it before they need it.
  useEffect(retainChatParser, []);
  // Personal agents' names come from the roster, so a rename repaints the thread.
  usePersonalAgentNames();
  const {
    nav,
    channelLabel,
    messages,
    messagesLoading,
    threadLocked,
    flashMessageId,
    runRecords,
    failedRun,
    retryBusy,
    onRetryFailedRun,
    onOpenAgentSettings,
    onAskAgain,
    waiting,
    reactionsByMessage,
    decisionsByMessage,
    attachmentsByMessage,
    reactionControls,
    mentionCandidates,
    bookmarkFor,
    bookmarkBusy,
    toggleBookmark,
    beginReply,
    beginResolve,
    pollActions,
    scrollToMessage,
    setMessageNode,
  } = props;
  // Each message row is a jump target and shows its message.
  const messageRef = (messageId: string) => (element: HTMLElement | null) => {
    if (!element) return;
    setMessageNode(messageId, element);
    const hide = showMessage(messageId, element);
    return () => {
      setMessageNode(messageId, null);
      hide();
    };
  };
  if (messagesLoading) {
    return <PendingState label="Loading…" className="pt-4" />;
  }
  const openingMessage = messages[0] ?? null;
  if (openingMessage === null) {
    return (
      <div className="flex py-12">
        {props.failed ? (
          <div className="flex flex-1 justify-center">{props.failed}</div>
        ) : (
          <EmptyState picture={EMPTY_ART.posts} title="No messages yet." />
        )}
      </div>
    );
  }
  const commentTree = buildThreadCommentTree(openingMessage.id, messages.slice(1));
  const messagesById = new Map(messages.map((message) => [message.id, message]));
  const renderDecision = (
    message: ChatMessageRecord,
    decision: ChatDecisionRecord,
    testIdPrefix: string,
  ) => {
    const resolvedBy =
      decision.state === "resolved" && decision.resolvedByMessageId
        ? messagesById.get(decision.resolvedByMessageId)
        : undefined;
    const hasOptions = (decision.options?.length ?? 0) > 0;
    const declined =
      decision.state === "resolved" &&
      hasOptions &&
      !decision.chosenOption &&
      resolvedBy?.body.trim() === chatWords.declineBody;
    const interactivePoll = !threadLocked && decision.state === "open" && hasOptions && pollActions;
    return (
      <DecisionStatus
        decision={decision}
        declined={declined}
        testIdPrefix={testIdPrefix}
        {...(interactivePoll
          ? {
              sending: pollActions.sending,
              selectedOption: pollActions.selectedOptionFor(message.id),
              onSelectOption: (option) => pollActions.onSelectOption(message.id, option),
              otherDraft: pollActions.otherDraftFor(message.id),
              onOtherDraftChange: (text) => pollActions.onOtherDraftChange(message.id, text),
              onAnswerOption: (option) => pollActions.onAnswerOption(message, option),
              onFreeForm: (body) => pollActions.onFreeForm(message, body),
              onDecline: () => pollActions.onDecline(message),
            }
          : !threadLocked && decision.state === "open" && !hasOptions
            ? { onResolve: () => beginResolve(message) }
            : {})}
      />
    );
  };
  const openingTime = formatChatTime(openingMessage.createdAtMs);
  // A deleted message keeps its author and time, and shows nothing it held.
  const openingDeleted = openingMessage.deletedAtMs !== undefined;
  const openingAttachments = openingDeleted
    ? NO_ATTACHMENTS
    : (attachmentsByMessage.get(openingMessage.id) ?? NO_ATTACHMENTS);
  const openingDecision = openingDeleted ? undefined : decisionsByMessage.get(openingMessage.id);
  const openingStatus = openingDecision
    ? renderDecision(openingMessage, openingDecision, "chats-message")
    : null;
  const openingPoll = (openingDecision?.options?.length ?? 0) > 0;
  const openingRun = runRecords[openingMessage.id];
  const openingAskedBy = openingRun && automationAsking(openingRun, messagesById);
  const openingBookmark = bookmarkFor("message", openingMessage.id);
  const openingIsAgent = isAgentAuthor(openingMessage);
  // A live post shows no heading, so a deleted one shows none either; its
  // fallback title stays in the header bar.
  const hasExplicitTitle =
    !openingDeleted &&
    !titleRepeatsFirstLine(nav.thread.title, openingMessage.body.split("\n", 1)[0] ?? "");
  const commentCount = messages.length - 1;
  const failedEnd = failedRun ? failedRunEnd(failedRun, runRecords, messages) : null;
  // Under the failed run's last post, its line takes the run's chip in. The
  // opening post shows its chip in its own row, so its line leaves it out.
  const failedLine = (messageId: string, className: string, showRun: boolean) => {
    if (!failedRun || messageId !== failedEnd) return null;
    const run =
      showRun && runRecords[messageId]?.runId === failedRun.runId
        ? runRecords[messageId]
        : undefined;
    const askedBy = run ? automationAsking(run, messagesById) : undefined;
    return (
      <FailedRunLine
        testIdPrefix="chats"
        failed={failedRun}
        busy={retryBusy}
        onRetry={failedRun.retryable ? onRetryFailedRun : undefined}
        onOpenAgentSettings={onOpenAgentSettings}
        onAskAgain={onAskAgain}
        chatAgentId={nav.channel.kind === "agent" ? nav.channel.agentId : undefined}
        className={className}
      >
        {askedBy ? <RunAskedBy message={askedBy} /> : null}
        {run ? <RunChip run={run} reported={messagesById.get(messageId)?.authorReported} /> : null}
      </FailedRunLine>
    );
  };
  const waitingLine = (messageId: string, className: string) =>
    waiting && waiting.messageIds.has(messageId) ? (
      <WaitingLine
        testIdPrefix="chats"
        agentName={waiting.agentName}
        presentation={waiting.presentation}
        className={className}
      />
    ) : null;

  // A comment: a row that holds the avatar, the name and body, and a hover
  // toolbar, then any replies as a nested list. Comments from one author
  // within five minutes read as one run: the avatar and name once, then bare
  // lines whose time shows in the avatar's place on hover. The DOM shape is
  // what the e2e helpers walk: the row (chats-comment-bubble) is the item's
  // direct child and holds the body and every action; replies are a sibling ol.
  const renderThreadComment = (
    node: ThreadCommentNode,
    depth: number,
    parent: ChatMessageRecord | null,
    previous: ThreadCommentNode | undefined,
  ): ReactNode => {
    const comment = node.message;
    const commentTime = formatChatTime(comment.createdAtMs);
    const commentDeleted = comment.deletedAtMs !== undefined;
    const commentDecision = commentDeleted ? undefined : decisionsByMessage.get(comment.id);
    const commentAttachments = commentDeleted
      ? NO_ATTACHMENTS
      : (attachmentsByMessage.get(comment.id) ?? NO_ATTACHMENTS);
    const isAgent = isAgentAuthor(comment);
    const continues =
      previous !== undefined &&
      previous.replies.length === 0 &&
      continuesRun(previous.message, comment);
    const replyCount = node.replies.length;
    const commentBookmark = bookmarkFor("message", comment.id);
    const commentBookmarkKey = `message:${comment.id}`;
    return (
      <li
        key={comment.id}
        ref={messageRef(comment.id)}
        data-testid="chats-message"
        data-message-id={comment.id}
        data-parent-message-id={comment.parentMessageId}
        data-thread-depth={depth}
        data-author-kind={comment.authorKind}
        data-continues={continues ? "true" : "false"}
        className={`relative flex min-w-0 flex-col pl-[38px] transition-shadow ${
          continues ? "" : "mt-4 first:mt-0"
        } ${flashMessageId === comment.id ? "dohc-target-flash" : ""}`}
      >
        {parent && !continues ? (
          <button
            type="button"
            data-testid="chats-reply-context"
            // The jump writes no navigation, so nothing else here cancels
            // the pending cross-surface DM lookup — and a jump is still the
            // user commanding this conversation. Report it as one, before
            // the scroll, or the DM answers late and replaces the message
            // they just jumped to.
            onClick={() => {
              props.onNavCommand?.(nav);
              scrollToMessage(parent.id);
            }}
            className="mb-1 w-fit rounded px-1 text-left text-[12px] text-subtle hover:text-ink"
          >
            ↳ Replying to {chatAuthorLabel(parent)}
          </button>
        ) : null}
        <AgentColorScope
          name={chatAuthorLabel(comment)}
          kind={comment.authorKind}
          presentation={comment.presentation}
        >
          <div
            data-testid="chats-comment-bubble"
            className="group relative -ml-[46px] -mr-2 rounded-lg py-1 pl-[46px] pr-2 transition-colors duration-75 hover:bg-hover"
          >
            {/* A continued comment's slot runs from the row's edge to the
              avatar's right edge, so "12:45" fits at every hour. The full
              time is its tooltip, and the sr-only name line reads it. */}
            <span
              data-testid={continues ? "chats-comment-run-time" : undefined}
              className={`absolute top-1 flex ${continues ? "left-0 w-9 justify-end" : "left-2 w-7 justify-center"}`}
            >
              {continues ? (
                <time
                  aria-hidden
                  dateTime={commentTime.iso}
                  title={commentTime.label}
                  className="whitespace-nowrap text-[10px] tabular-nums leading-[22px] text-subtle opacity-0 group-hover:opacity-100"
                >
                  {formatClockDigits(comment.createdAtMs)}
                </time>
              ) : (
                <AgentColorAvatar>
                  <ChatAvatar
                    presentation={comment.presentation}
                    name={chatAuthorLabel(comment)}
                    kind={comment.authorKind}
                    linkAgent={comment.linkAgent === true}
                    size="comment"
                  />
                </AgentColorAvatar>
              )}
            </span>
            {/* A continued comment keeps its author and time for screen
              readers; the run already shows them. */}
            <div
              className={
                continues ? "sr-only" : "flex flex-wrap items-baseline gap-1.5 leading-[18px]"
              }
            >
              <span
                data-testid="chats-message-author"
                data-author-kind={comment.authorKind}
                className="text-[13px] font-semibold text-ink"
              >
                <AgentName
                  kind={comment.authorKind}
                  presentation={comment.presentation}
                  linkAgent={comment.linkAgent === true}
                >
                  <AgentColorName>{chatAuthorLabel(comment)}</AgentColorName>
                </AgentName>
              </span>
              <AgentPerson author={comment} testId="chats-comment-person" />
              {isAgent && !continues ? (
                <AgentBadge
                  testIdPrefix="chats-comment"
                  author={comment}
                  presentation={comment.presentation}
                />
              ) : null}
              {/* A continued comment has no badge, so a link agent's hidden line still says agent before the link mark. */}
              {isAgent && continues && comment.authorKind === "link" ? (
                <span data-testid="chats-comment-link-agent" className="sr-only">
                  {" "}
                  agent{" "}
                </span>
              ) : null}
              {comment.authorKind === "link" ? (
                <LinkHolderMark testId="chats-comment-link-holder" />
              ) : null}
              {comment.authorKind === "automation" && !continues ? (
                <AutomationBadge
                  testIdPrefix="chats-comment"
                  author={comment}
                  viewerAuthorId={reactionControls.viewerAuthorId}
                  onOpenPath={props.onOpenPath}
                />
              ) : null}
              <time
                data-testid="chats-message-time"
                dateTime={commentTime.iso}
                title={commentTime.label}
                className="text-[12px] tabular-nums text-subtle"
              >
                {formatShortTime(comment.createdAtMs)}
              </time>
            </div>
            {commentDeleted ? (
              <DeletedMessageLine testId="chats-comment-deleted" className="mt-px" />
            ) : (
              <ChatMarkdown
                body={comment.body}
                candidates={mentionCandidates}
                attachments={commentAttachments}
                testId="chats-message-body"
                onOpenPath={props.onOpenPath}
                className="mt-px"
              />
            )}
            {commentAttachments.length > 0 ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {commentAttachments.map((attachment) => (
                  <AttachmentChip
                    key={attachment.attachmentId}
                    workspaceId={props.workspaceId}
                    attachment={attachment}
                    onOpenPath={props.onOpenPath}
                  />
                ))}
              </div>
            ) : null}
            {comment.work && !commentDeleted ? (
              <div className="mt-2">
                <WorkStatus testIdPrefix="chats-comment" work={comment.work} className="mt-0" />
              </div>
            ) : null}
            {commentDecision ? (
              <div className="mt-2">
                {renderDecision(comment, commentDecision, "chats-comment")}
              </div>
            ) : null}
            {replyCount > 0 ? (
              <span
                data-testid="chats-reply-count"
                className="mt-1 block text-[12px] tabular-nums text-subtle"
              >
                {replyCount} {replyCount === 1 ? "reply" : "replies"}
              </span>
            ) : null}
            {commentDeleted ? null : (
              <MessageReactions
                testIdPrefix="chats"
                messageId={comment.id}
                records={reactionsByMessage.get(comment.id) ?? []}
                controls={reactionControls}
                toolbarActions={
                  <>
                    {!threadLocked ? (
                      <button
                        type="button"
                        data-testid="chats-comment-reply"
                        aria-label="Reply"
                        title="Reply"
                        onClick={() => beginReply(comment)}
                        className={TOOLBAR_BUTTON}
                      >
                        <Reply size={14} strokeWidth={1.9} aria-hidden />
                      </button>
                    ) : null}
                    <CopyMessageLink messageId={comment.id} testId="chats-comment-copy-link" />
                    <BookmarkAction
                      active={Boolean(commentBookmark)}
                      busy={bookmarkBusy.has(commentBookmarkKey)}
                      destinationPath={commentBookmark?.destinationPath}
                      onToggle={
                        threadLocked
                          ? undefined
                          : (mode) =>
                              void toggleBookmark({
                                target: {
                                  kind: "message",
                                  threadId: nav.thread.id,
                                  messageId: comment.id,
                                },
                                mode,
                              })
                      }
                      onOpen={
                        commentBookmark && props.onOpenPath
                          ? () => props.onOpenPath?.(commentBookmark.destinationPath)
                          : undefined
                      }
                      testId="chats-message-bookmark"
                    />
                    {/* Last, so a reach for Bookmark can't land on Delete. */}
                    {props.deleteAction?.(comment, "chats-comment-delete")}
                  </>
                }
              />
            )}
          </div>
        </AgentColorScope>
        {runRecords[comment.id] && comment.id !== failedEnd ? (
          <RunLine
            run={runRecords[comment.id]}
            askedBy={automationAsking(runRecords[comment.id], messagesById)}
            reported={comment.authorReported}
          />
        ) : null}
        {failedLine(comment.id, "mt-1 px-2", true)}
        {waitingLine(comment.id, "mt-1 px-2")}
        {replyCount > 0 ? (
          <ol
            data-testid="chats-replies"
            aria-label={`Replies to ${chatAuthorLabel(comment)}`}
            className={`relative mt-3 list-none p-0 ${
              depth < 3 ? "-ml-6 border-l border-line pl-6" : "-ml-[38px]"
            }`}
          >
            {node.replies.map((reply, index) =>
              renderThreadComment(reply, depth + 1, comment, node.replies[index - 1]),
            )}
          </ol>
        ) : null}
      </li>
    );
  };
  return (
    <>
      <AgentColorScope
        name={chatAuthorLabel(openingMessage)}
        kind={openingMessage.authorKind}
        presentation={openingMessage.presentation}
      >
        <article
          ref={messageRef(openingMessage.id)}
          data-testid="chats-message"
          data-message-id={openingMessage.id}
          data-author-kind={openingMessage.authorKind}
          className={`group relative flex items-start gap-2.5 px-2 transition-shadow ${
            flashMessageId === openingMessage.id ? "dohc-target-flash" : ""
          }`}
        >
          <p data-testid="chats-thread-eyebrow" className="sr-only">
            {`${channelLabel} · Thread`}
          </p>
          <AgentColorAvatar>
            <ChatAvatar
              presentation={openingMessage.presentation}
              name={chatAuthorLabel(openingMessage)}
              kind={openingMessage.authorKind}
              linkAgent={openingMessage.linkAgent === true}
              size="row"
            />
          </AgentColorAvatar>
          <div className="min-w-0 flex-1">
            <span className="flex items-baseline gap-1.5 leading-[18px]">
              <span
                data-testid="chats-message-author"
                data-author-kind={openingMessage.authorKind}
                className="truncate text-[13px] font-semibold text-ink"
              >
                <AgentName
                  kind={openingMessage.authorKind}
                  presentation={openingMessage.presentation}
                  linkAgent={openingMessage.linkAgent === true}
                >
                  <AgentColorName>{chatAuthorLabel(openingMessage)}</AgentColorName>
                </AgentName>
              </span>
              <AgentPerson author={openingMessage} testId="chats-message-person" />
              {openingIsAgent ? (
                <AgentBadge
                  testIdPrefix="chats-message"
                  author={openingMessage}
                  presentation={openingMessage.presentation}
                />
              ) : null}
              {openingMessage.authorKind === "link" ? (
                <LinkHolderMark testId="chats-message-link-holder" />
              ) : null}
              {openingMessage.authorKind === "automation" ? (
                <AutomationBadge
                  testIdPrefix="chats-message"
                  author={openingMessage}
                  viewerAuthorId={reactionControls.viewerAuthorId}
                  onOpenPath={props.onOpenPath}
                />
              ) : null}
              <span className="truncate text-[12px] tabular-nums text-subtle">{channelLabel}</span>
              <time
                data-testid="chats-message-time"
                dateTime={openingTime.iso}
                title={openingTime.label}
                className="shrink-0 text-[12px] tabular-nums text-subtle"
              >
                {formatShortTime(openingMessage.createdAtMs)}
              </time>
            </span>
            <h1
              data-testid="chats-thread-post-title"
              className={
                hasExplicitTitle
                  ? "mb-0 mt-1 text-[16px] font-semibold leading-[22px] text-ink"
                  : "sr-only"
              }
            >
              <WorkLinkText text={threadHeading(nav)} interactive={hasExplicitTitle} />
            </h1>
            {/* A plain post is its body; the title above repeats it for the
              heading only. */}
            {openingDeleted ? (
              <DeletedMessageLine testId="chats-message-deleted" className="mt-1" />
            ) : (
              <ChatMarkdown
                body={openingMessage.body}
                candidates={mentionCandidates}
                attachments={openingAttachments}
                testId="chats-message-body"
                onOpenPath={props.onOpenPath}
                className="mt-1"
              />
            )}
            {openingAttachments.length > 0 ? (
              <div
                data-testid="chats-message-attachments"
                className="mt-3 flex flex-wrap items-center gap-1.5"
              >
                {openingAttachments.map((attachment) => (
                  <AttachmentChip
                    key={attachment.attachmentId}
                    workspaceId={props.workspaceId}
                    attachment={attachment}
                    onOpenPath={props.onOpenPath}
                  />
                ))}
              </div>
            ) : null}
            {openingPoll ? <div className="mt-2 flex">{openingStatus}</div> : null}
            {!openingDeleted &&
            (openingMessage.work ||
              (openingDecision && !openingPoll) ||
              runRecords[openingMessage.id]) ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {openingMessage.work ? (
                  <WorkStatus
                    testIdPrefix="chats-message"
                    work={openingMessage.work}
                    className="mt-0"
                  />
                ) : null}
                {openingPoll ? null : openingStatus}
                {openingAskedBy ? <RunAskedBy message={openingAskedBy} /> : null}
                {openingRun ? (
                  <RunChip run={openingRun} reported={openingMessage.authorReported} />
                ) : null}
              </div>
            ) : null}
            {failedLine(openingMessage.id, "mt-2", false)}
            {waitingLine(openingMessage.id, "mt-2")}
            {openingDeleted ? null : (
              <MessageReactions
                testIdPrefix="chats"
                messageId={openingMessage.id}
                records={reactionsByMessage.get(openingMessage.id) ?? []}
                controls={reactionControls}
                toolbarActions={
                  <>
                    <CopyMessageLink
                      messageId={openingMessage.id}
                      testId="chats-message-copy-link"
                    />
                    <SaveAsFileActions
                      testIdPrefix="chats-message-bookmark"
                      bookmark={openingBookmark}
                      busy={bookmarkBusy.has(`message:${openingMessage.id}`)}
                      onToggle={
                        threadLocked
                          ? undefined
                          : (mode) =>
                              void toggleBookmark({
                                target: {
                                  kind: "message",
                                  threadId: nav.thread.id,
                                  messageId: openingMessage.id,
                                },
                                mode,
                              })
                      }
                      onOpen={
                        openingBookmark && props.onOpenPath
                          ? () => props.onOpenPath?.(openingBookmark.destinationPath)
                          : undefined
                      }
                    />
                    {props.deleteAction?.(openingMessage, "chats-message-delete")}
                  </>
                }
              />
            )}
          </div>
        </article>
      </AgentColorScope>

      {commentCount > 0 ? (
        <div
          data-testid="chats-comments-divider"
          className="mb-3.5 mt-[18px] flex items-center gap-2 px-2 text-[12px] tabular-nums text-subtle before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line"
        >
          <span className="inline-flex items-center gap-1">
            <MessageSquare size={12} strokeWidth={1.9} aria-hidden />
            <span aria-hidden>{commentCount}</span>
            <span className="sr-only">{`${commentCount} ${commentCount === 1 ? "comment" : "comments"}`}</span>
          </span>
        </div>
      ) : null}

      <ol data-testid="chats-comments" className="m-0 list-none px-2 py-0">
        {commentTree.map((node, index) =>
          renderThreadComment(node, 0, null, commentTree[index - 1]),
        )}
      </ol>
      {props.failed}
    </>
  );
});
