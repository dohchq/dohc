import { createPortal } from "react-dom";
import { CopyButton } from "./ui/CopyButton";
import { restoreRecoveryDraftText } from "./collab/recoverySnapshot";
import { dismissOrphanedDraft, isOrphanedDraftStored, useOrphanedDrafts } from "./orphanedDrafts";
import { DismissDraftControls } from "./RecoveryList";
import { Code, FilePenLine, LoaderCircle, Lock, PenLine, Share2 } from "lucide-react";
import { useEffect, useId, useState, type ComponentProps, type ReactNode } from "react";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { bridge } from "./bridge";
import type { ReportButtonError } from "./collections/useAutomationButtons";
import type { EngineRemovalInProgress } from "./collab/useEngineDoc";
import { DocumentMenu } from "./DocumentMenu";
import { useInWidget, WidgetMenuItems } from "./canvas/WidgetSettings";
import { IconButton, SecondaryButton } from "./ui/controls";
import {
  NARROW_GROUP_HIDDEN,
  usePlainActionsRow,
  useShareIntent,
  useTabRowActionsSlot,
} from "./workbench/tabRowActions";
import { SegmentedControl } from "./ui/SegmentedControl";
import { useShownAfter } from "./ui/useShownAfter";
import { PROPERTIES_READ_ONLY_REASON } from "./markdown/frontmatter";
import { SAVE_STATE } from "./ui/StateMark";
import { TOPMATTER_READ_ONLY_FLAG } from "./pageTopmatter";
import { HeldChangeDialog } from "./heldChangeReview";
import { HeldNoteDrop } from "./HeldNoteDrop";
import { useRequestSequence } from "./useRequestSequence";

// A file view's actions, at the right end of its editor group's tab row: the
// tab already names the file, so no header repeats it above the page. They
// are final on the click frame, so loading, ready and failed views of one
// file draw the same actions. `actions` are the view's controls, right of
// Share; a view that has controls draws them, disabled, while it loads or
// when it cannot open (DocumentControls). Share and the controls never
// shrink. `status` (a save state that needs the person, a slow open's
// "Opening…") sits left of them and gives way first, before the tab names:
// its words can change width without moving a control, and in a narrow pane
// a state mark shows only its mark. A narrow group moves Share into its tab
// list (NARROW_GROUP_HIDDEN). A status with nothing visible, such as a calm save
// state or a quick open kept for screen readers, draws no box, so loading,
// ready and failed views take the same width. Outside an editor group, they
// draw in a row of their own. A widget has no row: its … menu holds the
// actions, and only a status worth reading floats over the file's corner.
export function ViewActions(props: {
  onShare?: () => void;
  status?: ReactNode;
  actions?: ReactNode;
}) {
  const slot = useTabRowActionsSlot();
  const plain = usePlainActionsRow();
  const onShareIntent = useShareIntent();
  const inWidget = useInWidget();
  const content = (
    <>
      {/* 28px: the widest mark (12px), its gap and an ellipsis. A grid of
          minmax(auto, max-content) columns, so its words set how wide it can
          grow and each item's own minimum how narrow: a label (min-w-0)
          shrinks, and the row shrinks it to 28px before any tab name gives
          way, while Try again keeps its natural width. */}
      {props.status ? (
        <div
          data-view-status=""
          className="contents [&:has(>:not(.sr-only))]:grid [&:has(>:not(.sr-only))]:min-w-[28px] auto-cols-[minmax(auto,max-content)] grid-flow-col items-center justify-end gap-2"
        >
          {props.status}
        </div>
      ) : null}
      {props.onShare && inWidget ? (
        <WidgetMenuItems
          order={2}
          entries={[
            {
              id: "share-file",
              label: "Share file",
              icon: <Share2 size={15} />,
              testId: "file-share",
              onSelect: props.onShare,
            },
          ]}
        />
      ) : props.onShare ? (
        <IconButton
          data-testid="file-share"
          aria-label="Share file"
          title="Share file"
          onPointerEnter={onShareIntent}
          onFocus={onShareIntent}
          onClick={props.onShare}
          className={`shrink-0 ${NARROW_GROUP_HIDDEN}`}
        >
          <Share2 size={14} aria-hidden />
        </IconButton>
      ) : null}
      {props.actions}
    </>
  );
  if (inWidget) return <div className="cv-status">{content}</div>;
  if (slot === undefined) {
    return (
      <div
        data-testid="view-actions"
        className={`flex items-center justify-end gap-1 pl-2 pr-1 ${plain ? "h-8 border-t border-line" : "h-9 border-b border-line bg-panel"}`}
      >
        {content}
      </div>
    );
  }
  return slot ? createPortal(content, slot) : null;
}

export const LOSSY_NOTE_TITLE = "This note has parts dohc cannot save without rewriting.";

// Only a Markdown page shows it, so it says page.
export const OPENING_TITLE = "You can edit this page when it finishes opening.";

// The wait before a slow open says so, the same wait as the loading lines'
// (styles.css, dohc-reveal-if-slow).
export const OPENING_WORDS_DELAY_MS = 150;

export function OpeningState() {
  const slow = useShownAfter(true, OPENING_WORDS_DELAY_MS);
  return (
    <span
      data-testid="markdown-open-state"
      data-state="opening"
      role="status"
      title={OPENING_TITLE}
      className={slow ? "min-w-0 truncate text-[12px] leading-4 text-subtle" : "sr-only"}
    >
      Opening…
    </span>
  );
}

// A document's controls, the same pair in every phase of an open: the mode
// toggle and the document menu. The toggle's box holds "Edit", "Source" and
// "Editor", so the words never move the menu or Share. A truncated read never
// has the whole document to copy, so it has no menu, and the menu's place
// stays empty instead of closing up. A level that allows no editing has no
// toggle at all.
// In a widget the toggle is a row of its … menu, except an Edit that nothing
// but it can start, which stays in sight.
// `mark` stands in the toggle's place when the level allows no editing, in the
// recipe of StateMark's held "Read-only" chip.
export function DocumentControls(props: {
  mark?: { label: string; title: string } | null;
  toggle: {
    label: string;
    // What it says as a row of a widget's … menu.
    rowLabel?: string;
    testId?: string;
    pressed?: boolean;
    disabled?: boolean;
    title?: string;
    // Without a press here, nothing in the page takes an edit.
    startsEditing?: boolean;
    onIntent?: () => void;
    onClick?: () => void;
  } | null;
  menu: ComponentProps<typeof DocumentMenu> | null;
}) {
  const { mark } = props;
  const inWidget = useInWidget();
  const row = inWidget && !props.toggle?.startsEditing;
  // A widget shows no control that can't be used yet.
  const toggle = inWidget && props.toggle?.disabled ? null : props.toggle;
  return (
    <>
      {mark && (
        <span
          data-testid="level-mark"
          title={mark.title}
          className="inline-flex shrink-0 items-center gap-1.5 text-[11px] leading-4 text-muted"
        >
          <Lock size={12} aria-hidden className="shrink-0" />
          {mark.label}
        </span>
      )}
      {toggle && row && (
        <WidgetMenuItems
          entries={[
            {
              id: "toggle-source",
              label: toggle.rowLabel ?? toggle.label,
              icon: toggle.label === "Editor" ? <PenLine size={15} /> : <Code size={15} />,
              testId: toggle.testId,
              onSelect: () => toggle.onClick?.(),
            },
          ]}
        />
      )}
      {toggle && !row && (
        <button
          type="button"
          data-testid={toggle.testId}
          aria-pressed={toggle.pressed}
          disabled={toggle.disabled && !toggle.title}
          aria-disabled={(toggle.disabled && !!toggle.title) || undefined}
          title={toggle.title}
          onPointerEnter={toggle.disabled ? undefined : toggle.onIntent}
          onFocus={toggle.disabled ? undefined : toggle.onIntent}
          onClick={() => {
            if (toggle.disabled) return;
            toggle.onClick?.();
          }}
          className="min-w-16 shrink-0 rounded-md border border-line px-2 py-0.5 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-50 aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted"
        >
          {toggle.label}
        </button>
      )}
      {props.menu ? (
        <DocumentMenu {...props.menu} />
      ) : inWidget ? null : (
        <span aria-hidden className="size-6 shrink-0" />
      )}
    </>
  );
}

// Which way a file shows, such as Table or CSV text. In a widget its … menu holds the choices.
export function ViewModes<T extends string>(props: ComponentProps<typeof SegmentedControl<T>>) {
  if (!useInWidget()) return <SegmentedControl {...props} />;
  return (
    <WidgetMenuItems
      entries={
        props.disabled
          ? []
          : props.options.map((option) => ({
              id: `view-${option.value}`,
              label: option.label,
              checked: option.value === props.value,
              onSelect: () => props.onChange(option.value),
            }))
      }
    />
  );
}

// What each save state says and how it is marked lives in ui/StateMark.tsx,
// one map over every union a chip can show.

// The engine open hit its retry deadline. The document stays read-only
// — never the writable plain editor — with the reason stated and the retry
// offered where the user is looking.
export function EngineMayHoldDocumentNotice(props: {
  onRetry: () => void;
  // What the file is to the person: a Markdown note is a page.
  noun?: "page" | "document";
  // Is the document's content on screen? When the read failed too, it is
  // not — and "You can still read it" would promise read access to
  // content the user cannot see.
  contentShown: boolean;
  message?: string;
  // dohc is still opening it by itself, so a ring shows beside the message
  // and no Try again.
  waiting?: boolean;
  details?: string;
  children?: ReactNode;
  // The step that can fix the cause, in place of Try again, which would only fail again.
  action?: { label: string; run: () => void } | undefined;
}) {
  const { details } = props;
  return (
    <div
      data-testid="engine-may-hold-document-notice"
      className="flex items-center justify-between gap-2 border-b border-line bg-panel-2 px-4 py-1 text-[12px] text-warning"
    >
      {/* A Markdown note is a "page", the noun the editing controls beside
          this already use ("You can edit this page when it finishes opening.").

          No "in time": this notice answers every refusal `main` maps to
          `engineMayHoldDocument`, and only one of them is a timeout. A session
          the daemon would not release refuses immediately, and naming a cause
          the user did not hit sends them looking for a slow machine (#564,
          codex r20). What is true of all of them is the sentence below, and
          the retry is the same either way. */}
      <span className="flex items-center gap-1.5">
        {props.waiting ? (
          <LoaderCircle
            data-testid="engine-may-hold-document-ring"
            size={12}
            aria-hidden
            className="shrink-0 animate-spin"
          />
        ) : null}
        {props.message ?? `dohc could not open this ${props.noun ?? "document"} for editing.`}
        {!props.message && props.contentShown ? " You can still read it." : ""}
      </span>
      <span className="flex shrink-0 items-center gap-3">
        {props.children}
        {details ? (
          <CopyButton label="Copy details" pinName iconOnly getText={() => details} />
        ) : null}
        {props.waiting ? null : (
          <button
            type="button"
            onClick={props.action?.run ?? props.onRetry}
            className="whitespace-nowrap text-subtle hover:text-ink"
          >
            {props.action?.label ?? "Try again"}
          </button>
        )}
      </span>
    </div>
  );
}

export function EditCopyNotice(props: { onOpenToEdit: () => void }) {
  return (
    <div
      data-testid="edit-copy-notice"
      className="flex items-center gap-3 border-b border-line bg-panel-2 px-4 py-1 text-[12px] text-muted"
    >
      <span>This copy is read-only.</span>
      <SecondaryButton size="row" onClick={props.onOpenToEdit}>
        Open to edit
      </SecondaryButton>
    </div>
  );
}

// An Open externally control, then a lock and "Read-only copy" when the file
// is from someone else. Main answers by the open's own rule. Until it answers
// for this file, or when it can't, no words show, and the open decides alone.
export function OpenExternallyControl(props: {
  workspaceId: string;
  path: string;
  className?: string;
  children: (describedBy: string | undefined) => ReactNode;
}) {
  const id = useId();
  const asked = `${props.workspaceId}\u0000${props.path}`;
  const [answer, setAnswer] = useState<{ asked: string; readOnlyCopy: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.resolve()
      .then(() =>
        bridge().readExternalOpen({ workspaceId: props.workspaceId, relativePath: props.path }),
      )
      .then(
        ({ readOnlyCopy }) => {
          if (live) setAnswer({ asked, readOnlyCopy });
        },
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [asked, props.workspaceId, props.path]);
  const readOnlyCopy = answer?.asked === asked && answer.readOnlyCopy;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-2 whitespace-nowrap ${props.className ?? ""}`}
    >
      {props.children(readOnlyCopy ? id : undefined)}
      {readOnlyCopy ? (
        <span className="inline-flex items-center gap-1 text-subtle">
          <Lock aria-hidden size={12} className="shrink-0" />
          <span id={id}>Read-only copy</span>
        </span>
      ) : null}
    </span>
  );
}

export type OpenExternallyTarget = {
  workspaceId: string;
  path: string;
  onError?: ReportButtonError;
};

// Opens a read-only note in the system's app for the file. A surface that can
// show beside a lossy note's notice gives the link its own test ID.
export function OpenExternallyLink(props: OpenExternallyTarget & { testId?: string }) {
  const openExternally = () => {
    void bridge()
      .openFileExternally({ workspaceId: props.workspaceId, relativePath: props.path })
      .catch((error: unknown) =>
        props.onError?.(
          "dohc could not open this note externally.",
          error,
          openExternally,
          `lossy-note-open:${props.path}`,
        ),
      );
  };
  return (
    <OpenExternallyControl workspaceId={props.workspaceId} path={props.path}>
      {(describedBy) => (
        <button
          type="button"
          data-testid={props.testId ?? "lossy-note-open-externally"}
          aria-describedby={describedBy}
          onClick={openExternally}
          className="whitespace-nowrap text-muted hover:text-ink"
        >
          Open externally
        </button>
      )}
    </OpenExternallyControl>
  );
}

// Properties above a note that dohc can show but not save one at a time,
// with the lossy note's way forward: the system's app for the file.
export function ReadOnlyPropertiesFlag(props: {
  label: string;
  file?: OpenExternallyTarget;
  testId?: string;
  role?: "status";
  className?: string;
}) {
  return (
    <span
      data-testid={props.testId}
      role={props.role}
      className={`flex min-w-0 max-w-full items-center gap-2 text-[12px] ${props.className ?? ""}`}
    >
      <span className="flex min-w-0 items-center gap-1">
        <Lock aria-hidden size={12} className="shrink-0 text-warning" />
        <span className={TOPMATTER_READ_ONLY_FLAG} title={PROPERTIES_READ_ONLY_REASON}>
          {props.label}
        </span>
      </span>
      {props.file ? <OpenExternallyLink {...props.file} /> : null}
    </span>
  );
}

export function LossyNoteNoticeView(props: {
  held?: boolean;
  tooLarge?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-testid="lossy-note-notice"
      role="status"
      className={`flex items-center justify-between gap-2 border-b border-line bg-panel-2 px-4 py-1 text-[12px] ${props.held ? "text-warning" : "text-muted"}`}
    >
      <span className="flex min-w-0 items-center gap-1">
        <Lock aria-hidden size={12} className="shrink-0" />
        {props.tooLarge
          ? SAVE_STATE["too-large"].title
          : props.held
            ? "dohc held a change because saving it would rewrite parts of this note."
            : LOSSY_NOTE_TITLE}
      </span>
      <span className="flex shrink-0 items-center gap-3">{props.children}</span>
    </div>
  );
}

// A lossy note (CONTEXT.md) opens read-only. The way forward is the system's
// app for the file, which edits it without dohc's editor.
export function LossyNoteNotice(props: {
  workspaceId: string;
  path: string;
  // The hash of the bytes the note was read from, which saving would rewrite.
  contentHash: string | null;
  // A change to the note waits for Edit anyway.
  held?: boolean;
  // Its text is past the live limit, which no editor in dohc opens, so it
  // has no Edit anyway.
  tooLarge?: boolean;
  onError?: ReportButtonError;
  onNotice?: (message: string, undo?: () => void) => void;
  onEditAnyway?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const onEditAnyway = props.tooLarge ? undefined : props.onEditAnyway;
  // Each opening of the warning asks History again: capture can record an
  // outside edit after the note opened.
  const [opened, setOpened] = useState(0);
  const check = useRequestSequence([props.workspaceId, props.path, props.contentHash]);
  // History keeps the original only when its latest moment for the file
  // recorded these exact bytes. A path files.toml leaves out has none to
  // restore. Neither has a file capture has not recorded yet, or an outside
  // edit capture holds. History's own list for the file answers, as About's
  // does, with its rules applied. Until it answers, the warning says nothing
  // about History.
  const asked = `${props.workspaceId}\u0000${props.path}\u0000${props.contentHash}\u0000${opened}`;
  const [history, setHistory] = useState<{ asked: string; keeps: HistoryKeeps } | null>(null);
  // A held change asks in the open dialog. Otherwise the click already asked.
  useEffect(() => {
    if (!confirming || !props.held) return;
    let live = true;
    void historyKeeps(props.workspaceId, props.path, props.contentHash).then(
      (keeps) => {
        if (live && keeps !== null) setHistory({ asked, keeps });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [confirming, props.held, asked, props.workspaceId, props.path, props.contentHash]);
  // When History keeps the original, Edit anyway needs no warning.
  async function editAnyway(edit: () => void) {
    if (props.held) setOpened((count) => count + 1);
    else {
      // A later click asks again, and only its answer counts.
      const token = check.next();
      const keeps = await historyKeeps(props.workspaceId, props.path, props.contentHash).catch(
        () => null,
      );
      if (!check.isCurrent(token)) return;
      if (keeps === "kept") {
        edit();
        props.onNotice?.("Editing. History keeps the original.");
        return;
      }
      setHistory(keeps === null ? null : { asked, keeps });
    }
    setConfirming(true);
  }
  const historyLine =
    history?.asked !== asked
      ? null
      : history.keeps === "kept"
        ? "History keeps the original."
        : history.keeps === "untracked"
          ? "History does not track this file, so dohc cannot restore the original."
          : "dohc could not confirm that History can restore the original.";
  return (
    <>
      <LossyNoteNoticeView held={props.held} tooLarge={props.tooLarge}>
        <OpenExternallyLink
          workspaceId={props.workspaceId}
          path={props.path}
          onError={props.onError}
        />
        {props.held ? (
          <button
            type="button"
            data-testid="lossy-note-show-change"
            onClick={() => setReviewing(true)}
            className="whitespace-nowrap text-muted hover:text-ink"
          >
            Show change
          </button>
        ) : null}
        {props.held && onEditAnyway ? (
          <HeldNoteDrop
            workspaceId={props.workspaceId}
            path={props.path}
            onError={props.onError}
            onNotice={props.onNotice}
          />
        ) : null}
        {onEditAnyway ? (
          <button
            type="button"
            data-testid="lossy-note-edit-anyway"
            onClick={() => void editAnyway(onEditAnyway)}
            className="whitespace-nowrap text-muted hover:text-ink"
          >
            Edit anyway
          </button>
        ) : null}
      </LossyNoteNoticeView>
      {reviewing && props.held ? (
        <HeldChangeDialog
          workspaceId={props.workspaceId}
          path={props.path}
          onClose={() => setReviewing(false)}
        />
      ) : null}
      {confirming && onEditAnyway ? (
        <ConfirmDialog
          icon={FilePenLine}
          title="Edit this note anyway?"
          intent="danger"
          confirmLabel="Edit anyway"
          testId="lossy-note-edit-anyway-dialog"
          cancelTestId="lossy-note-edit-anyway-cancel"
          confirmTestId="lossy-note-edit-anyway-confirm"
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            onEditAnyway();
          }}
        >
          <p>
            Saving rewrites the parts dohc cannot keep as written.
            {historyLine ? ` ${historyLine}` : null}
          </p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}

type HistoryKeeps = "kept" | "untracked" | "not-recorded";

// Whether History's latest moment for the note holds the bytes `contentHash`
// names; null when History can't say.
async function historyKeeps(
  workspaceId: string,
  path: string,
  contentHash: string | null,
): Promise<HistoryKeeps | null> {
  const chats = await bridge().listFileChats({ workspaceId, path });
  if (!("fileObjectId" in chats)) return null;
  if (chats.fileObjectId === null) return "untracked";
  const moments = await bridge().listEngineMoments({
    workspaceId,
    objectId: chats.fileObjectId,
    limit: 1,
  });
  if (!("moments" in moments)) return null;
  const latest = moments.moments[0];
  if (latest === undefined || contentHash === null) return "not-recorded";
  const read = await bridge().readEngineMoment({ workspaceId, momentId: latest.id });
  if ("status" in read) return read.status === "untracked" ? "untracked" : null;
  const text = read.moment?.afterText;
  if (typeof text !== "string") return "not-recorded";
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return hex === contentHash ? "kept" : "not-recorded";
}

// Opens a file in the system's app for it. A failure goes to the shell's
// toasts and Notices, with Try again.
export function openExternally(props: {
  workspaceId: string;
  path: string;
  onError?: ReportButtonError;
}): void {
  void bridge()
    .openFileExternally({ workspaceId: props.workspaceId, relativePath: props.path })
    .catch((error: unknown) =>
      props.onError?.(
        "dohc could not open this file externally.",
        error,
        () => openExternally(props),
        `open-externally:${props.path}`,
      ),
    );
}

export function EngineArtifactAssetsInvalidNotice(props: {
  workspaceId: string;
  path: string;
  onError?: ReportButtonError;
}) {
  return (
    <div
      data-testid="engine-artifact-assets-invalid-notice"
      className="flex items-center justify-between gap-2 border-b border-line bg-panel-2 px-4 py-1 text-[12px] text-warning"
    >
      <span>dohc could not verify this sketch's images. The sketch is read-only.</span>
      <OpenExternallyControl workspaceId={props.workspaceId} path={props.path}>
        {(describedBy) => (
          <button
            type="button"
            aria-describedby={describedBy}
            onClick={() => openExternally(props)}
            className="text-subtle hover:text-ink"
          >
            Open externally
          </button>
        )}
      </OpenExternallyControl>
    </div>
  );
}

// The next step in a file view that cannot show its file: the system's app
// for it.
export function OpenExternallyButton(props: {
  workspaceId: string;
  path: string;
  onError?: ReportButtonError;
}) {
  return (
    <OpenExternallyControl
      workspaceId={props.workspaceId}
      path={props.path}
      className="max-w-full flex-wrap justify-center text-xs"
    >
      {(describedBy) => (
        <SecondaryButton aria-describedby={describedBy} onClick={() => openExternally(props)}>
          Open externally
        </SecondaryButton>
      )}
    </OpenExternallyControl>
  );
}

// The toast for a finished history replacement says the same first sentence.
export const REPLACED_HISTORY_DRAFT_NOTICE =
  "This document changed while you were editing. Your earlier edits are set aside here.";
// So does the notice for a save refused because the file is gone.
export const DELETED_FILE_DRAFT_NOTICE =
  "The file was moved or deleted outside dohc. Copy your edits to keep them.";
// The row for an edit dohc refused to save for good, in either editor.
export const DOCUMENT_NOT_SAVED_DRAFT_NOTICE =
  "dohc could not save this page. Copy your edits to keep them.";

export function OrphanedDraftNotices(props: {
  workspaceId: string;
  path: string;
  message?: string;
  // When set, the message explains only this draft; older drafts keep theirs.
  messageDraftId?: number | null;
  // Drafts a finished history replacement set aside, where `message` does not
  // explain them.
  replacedDraftIds?: readonly number[];
}) {
  const drafts = useOrphanedDrafts(props.workspaceId, props.path);
  if (drafts.length === 0) return null;
  return (
    <div>
      {drafts.map((draft) => (
        <SetAsideEditRow
          key={draft.id}
          message={
            (props.messageDraftId === undefined || props.messageDraftId === draft.id
              ? props.message
              : undefined) ??
            (draft.recovery?.reason === "deleted"
              ? DELETED_FILE_DRAFT_NOTICE
              : // Until storage keeps the draft, a copy is still the way to keep it.
                props.replacedDraftIds?.includes(draft.id) && isOrphanedDraftStored(draft.id)
                ? REPLACED_HISTORY_DRAFT_NOTICE
                : "This document reopened before your last edit saved. Copy your edits to keep them.")
          }
          // Same rule as the recovery list's Copy: a draft the projection
          // never refined carries the document inside an encoded comment,
          // and the decode runs at the click.
          getText={() => restoreRecoveryDraftText(draft.text)}
          onDismiss={() => dismissOrphanedDraft(props.workspaceId, props.path, draft.id)}
        />
      ))}
    </div>
  );
}

export function SetAsideEditRow(props: {
  message: string;
  getText: ComponentProps<typeof CopyButton>["getText"];
  onDismiss: ComponentProps<typeof DismissDraftControls>["onDismiss"];
}) {
  return (
    <div
      data-testid="orphaned-draft-notice"
      className="flex items-center justify-between gap-2 border-b border-line bg-panel px-4 py-1 text-[12px]"
    >
      <span className="text-danger">{props.message}</span>
      <div className="flex items-center gap-2">
        <CopyButton testId="orphaned-draft-copy" label="Copy edits" getText={props.getText} />
        {/* Deleting the only copy needs the explicit confirm step, the same
            control the recovery list uses. */}
        <DismissDraftControls onDismiss={props.onDismiss} />
      </div>
    </div>
  );
}

export function MarkdownSourceStrip(props: {
  words: string;
  getText: ComponentProps<typeof CopyButton>["getText"];
}) {
  return (
    <div className="flex items-center justify-between gap-2 border-b border-line bg-panel px-4 py-1 text-[12px] text-muted">
      <span>{props.words}</span>
      <CopyButton testId="markdown-source-copy" getText={props.getText} />
    </div>
  );
}

export function EngineRemovalInProgressNotice(props: {
  removal: EngineRemovalInProgress;
  onRetry: () => void;
}) {
  return (
    <div
      data-testid="engine-removal-in-progress-notice"
      data-operation={props.removal.operation}
      className="flex items-center justify-between gap-2 border-b border-line bg-panel-2 px-4 py-1 text-[12px] text-warning"
    >
      <span>{props.removal.message} Wait for it to finish.</span>
      <button type="button" onClick={props.onRetry} className="text-subtle hover:text-ink">
        Try again
      </button>
    </div>
  );
}
