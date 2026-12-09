import { hasPrimaryModifier, shortcutText } from "../shortcuts/shortcutRegistry";
import { COMMAND_ROWS } from "./commands/commandRows";
import {
  PENDING_SHARE,
  SAVED_HERE,
  SAVING,
  saveProblem,
  saveStateEqual,
  type SaveState,
} from "@dohc/workspace-contracts/save-state";
import { notifyPendingEditorDraftSettled, registerPendingEditorDraft } from "./pendingEditorDrafts";
import { RecordButtonsRow } from "./collections/RecordButtonsRow";
import type { RecordHistoryTarget } from "./collections/useRecordHistory";
import type { ReportButtonError } from "./collections/useAutomationButtons";
import {
  DocumentControls,
  EngineMayHoldDocumentNotice,
  OPENING_TITLE,
  LOSSY_NOTE_TITLE,
  OpeningState,
  ViewActions,
  OrphanedDraftNotices,
  DOCUMENT_NOT_SAVED_DRAFT_NOTICE,
  MarkdownSourceStrip,
  EngineRemovalInProgressNotice,
  LossyNoteNotice,
  OpenExternallyLink,
} from "./fileInspectorUi";
import {
  DELETED_WITHOUT_SET_ASIDE_EDIT_NOTICE,
  REPLACED_WITHOUT_SET_ASIDE_EDIT_NOTICE,
  SAVE_STATE,
  StateMark,
} from "./ui/StateMark";
import { LazySourceCodeEditor } from "./LazySourceCodeEditor";
import { prepareArtifactSource, projectArtifactSource } from "./editor/artifactSource";
import { canPreserveMarkdownSource } from "@dohc/ydoc-projection/artifact-markdown-guard";
import type { PendingTextUndo } from "./fileEditorUndo";
import { editingStopped, readOnlyReasons, transitionReason } from "./readOnlyReasons";
import {
  AUTOSAVE_DEBOUNCE_MS,
  publishOwnedUnmountDraft,
  type DraftFlush,
} from "./useAutosavedTextDraft";
import { resolveLinkNavigation } from "./wikilinkNavigation";
import { reportTextSave } from "./shell/useDocumentSaveNotices";
import {
  captureHeldLiveMessage,
  isPathTaken,
  outsideVersionWaitingMessage,
} from "../ipc/errorWords";
import { sameFrontmatterValue } from "@dohc/ydoc-projection/frontmatter";
import { frontmatterMapValues, setFrontmatterValue } from "@dohc/ydoc-projection/frontmatter-map";
import { PendingState } from "./ui/PendingState";
import { isComposingKey } from "./ui/keys";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { PreloadableFallback } from "./preloadableLazy";
import { LazyPropertiesPanel } from "./shell/lazyViews";
import { preloadSourceEditor } from "./viewPreloads";
import * as Y from "yjs";
import { bodySequenceReading, declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { rendererMarks } from "../performance/rendererMarks";
import { bridge } from "./bridge";
import type { DocumentGoneCause } from "./collab/engineDocLease";
import type { ExcalidrawPresenceFactory } from "./collab/excalidrawPresence";
import { NoteFaces } from "./collab/PresenceIndicators";
import type { UseEngineDoc } from "./collab/useEngineDoc";
import type { LossyNoteCheck } from "./editor/lossyNote";
import type { BlockChangeMark } from "./editor/changeMarksModel";
import {
  EMPTY_BLOCK_CHANGE_MARKS,
  MarkdownChangeMarksReader,
} from "./editor/useMarkdownChangeMarks";
import type { AboutNotices } from "./workbench/About";
import { useShownWorkspaceId } from "./workspace/workspaceSession";
import {
  applyFrontmatter,
  markdownEditorBody,
  mergeMarkdownEditorBody,
  orderFrontmatter,
  parseFrontmatter,
} from "./markdown/frontmatter";
import type { BlockNavigationTarget, MarkdownEditorHandle } from "./editor/MarkdownEditor";
import { scrollToPlace } from "./editor/scrollToPlace";
import {
  noteBlocks,
  readingPosition,
  showReadingPosition,
  type ReadingPosition,
} from "./readingPosition";
import {
  LazyMarkdownEditor,
  preloadMarkdownEditor,
  useLiveEditorSettled,
} from "./editor/LazyMarkdownEditor";
import type { WorkspaceLinkTarget } from "./linkActivation";
import { blockTargetForLine } from "./editor/intraBlock";
import type { HeadingNavigationTarget } from "./editor/OutlinePanel";
import { PageIdentity } from "./PageIdentity";
import { PROPERTIES_LINE, PROPERTIES_PANEL } from "./pageTopmatter";
import { captureOrphanedDraft, useOrphanedDrafts } from "./orphanedDrafts";
import type { WikilinkFile } from "./editor/wikilinkPlugin";
import { EditorErrorBoundary } from "./editor/EditorErrorBoundary";
import {
  extractWorkspaceHeadings,
  resolveWorkspaceHeadingAnchorTarget,
} from "../workspaces/workspaceHeadings";
import type { SharedLocalDocument } from "./sharedLocalDocument";
import { LazyMarkdownReadView } from "./markdown/LazyMarkdownReadView";
import { useAuthoritativeValueRevision } from "./useAuthoritativeValueRevision";
import { useCollectionFieldMarks } from "./collections/collectionFieldMarks";
import { dirnameOf } from "./path";
import {
  WORKSPACE_TEXT_EDITOR_MAX_BYTES,
  WYSIWYG_MARKDOWN_THRESHOLD_BYTES,
  exceedsUtf8Bytes,
} from "../workspaces/workspaceTextLimits";
import { isSharedWithMePath } from "@dohc/workspace-core/paths";
import { sharedWaitingLine } from "../ipc/sharedDocumentOpenState";
import type { LevelMark } from "./workbench/membershipWords";

const EMPTY_WIKILINK_FILES: ReadonlyArray<WikilinkFile> = [];

// The filename without its directory or extension — the Notion-style empty
// title placeholder ("2026-plan.md" -> "2026-plan").
export function filenameStem(path: string): string {
  const slash = path.lastIndexOf("/");
  const leaf = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = leaf.lastIndexOf(".");
  return dot > 0 ? leaf.slice(0, dot) : leaf;
}

// A search result landing in the editor. nonce distinguishes
// repeated jumps to the same path+line; the shell clears the target once a
// mounted view consumed it, so later plain opens of the same file never
// re-trigger the jump.
export interface ScrollTarget {
  path: string;
  line: number;
  nonce: number;
}

export type HeadingTarget = HeadingNavigationTarget;

// Source is a read-only projection of the live Y.Doc. Coalesce update bursts
// without starving a source view that stays visible during sustained edits.
const SOURCE_VIEW_UPDATE_DELAY_MS = 150;

const SOURCE_VIEW_UPDATE_MAX_WAIT_MS = 500;

function SourceCodeEditorCommitted({
  fallback,
  onRendered,
  ...props
}: ComponentProps<typeof LazySourceCodeEditor> & {
  fallback: ReactNode;
  onRendered: () => void;
}) {
  const Editor = LazySourceCodeEditor.useView();
  if (!Editor) return fallback;
  return (
    <>
      <Editor {...props} />
      <MarkdownRenderCommitted onRendered={onRendered} />
    </>
  );
}

// The source view needs editor/import-export only on demand. Cache the module
// after the first toggle so later toggles reuse it.
let importExportPromise: Promise<typeof import("./editor/import-export")> | null = null;

// How long Copy and Export wait for a note's source proof. After that they
// use dohc's own Markdown, so a slow or stuck proof cannot hold them up. The
// proof keeps running, and the next request reuses its answer.
export const SOURCE_PROOF_WAIT_MS = 2_000;

function sourceProofWithin(doc: Y.Doc): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The source proof took too long.")),
      SOURCE_PROOF_WAIT_MS,
    );
    projectArtifactSource(doc)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

function loadImportExport(): Promise<typeof import("./editor/import-export")> {
  importExportPromise ??= import("./editor/import-export");
  return importExportPromise;
}

/** Lines of frontmatter above the editor body. Search numbers its lines
 *  against the FILE; the editor and the block mapping both count from the
 *  body, and this is the offset between them. */
function frontmatterLineCount(markdown: string): number {
  const body = markdownEditorBody(markdown);
  return (markdown.slice(0, markdown.length - body.length).match(/\n/g) ?? []).length;
}

// The restore half of the cancel-and-restore: one row per set-aside
// draft, oldest first, because a second reopen must not cost the first draft
// its row. Self-contained on the module store, so every
// surface where the keyed document view dies — the editor branches and the
// not-in-version refusal — can show the same recovery.
const DELETED_WITH_SET_ASIDE_EDIT_NOTICE =
  "This file was deleted while you had it open. Copy your set-aside edit to keep it.";
const REPLACED_WITH_SET_ASIDE_EDIT_NOTICE =
  "Another file replaced this file while you had it open. Copy your set-aside edit to keep it.";

function goneNotice(cause: DocumentGoneCause | null, hasSetAsideEdit: boolean): string {
  if (cause === "object-changed") {
    return hasSetAsideEdit
      ? REPLACED_WITH_SET_ASIDE_EDIT_NOTICE
      : REPLACED_WITHOUT_SET_ASIDE_EDIT_NOTICE;
  }
  return hasSetAsideEdit
    ? DELETED_WITH_SET_ASIDE_EDIT_NOTICE
    : DELETED_WITHOUT_SET_ASIDE_EDIT_NOTICE;
}

export const CHANGED_OUTSIDE_NOTICE = "This file changed outside dohc.";

// How long the save chip says Reloaded after the document took in a change
// made outside dohc.
const RELOADED_SIGN_MS = 4_000;
// How long the editor's layout is still before it lets go of the block the
// person was reading.
const READING_POSITION_HOLD_MS = 1_500;

// A note's content, to tell a reload that took in a change from one that
// came back the same: its body, and its frontmatter values as the model
// holds them, bigints and negative zero included.
type NoteContent = { body: string; frontmatter: Record<string, unknown> };

function noteContent(doc: Y.Doc | null): NoteContent | null {
  return doc
    ? {
        body: bodySequenceReading(doc),
        frontmatter: frontmatterMapValues(doc.getMap("frontmatter")),
      }
    : null;
}

function sameNoteContent(left: NoteContent | null, right: NoteContent | null): boolean {
  if (left === null || right === null) return left === right;
  return left.body === right.body && sameFrontmatterValue(left.frontmatter, right.frontmatter);
}

function ChangedOutsideNotice(props: { onReload: () => void }) {
  return (
    <div
      data-testid="changed-outside-notice"
      className="flex items-center justify-between gap-2 border-b border-line bg-panel-2 px-4 py-1 text-[12px] text-warning"
    >
      <span>{CHANGED_OUTSIDE_NOTICE}</span>
      <button
        type="button"
        onClick={props.onReload}
        className="shrink-0 whitespace-nowrap text-muted hover:text-ink"
      >
        Reload
      </button>
    </div>
  );
}

function DeletedWhileEditingNotice(props: {
  cause: DocumentGoneCause | null;
  hasSetAsideEdit: boolean;
}) {
  return (
    <div
      data-testid="deleted-while-editing-notice"
      className="border-b border-line bg-panel px-4 py-1 text-[12px] text-danger"
    >
      {goneNotice(props.cause, props.hasSetAsideEdit)}
    </div>
  );
}

// One line in the 24px a line of pills takes, so the body below does not
// move when the panel arrives.
function PropertiesFallback() {
  return (
    <div className={PROPERTIES_PANEL}>
      <div className={PROPERTIES_LINE}>
        <div aria-hidden className="h-6 w-full" />
      </div>
    </div>
  );
}

// A document's editor, as a new page hands it what the person typed.
export type PageEditor = {
  editor: MarkdownEditorHandle;
  // Writes the title and icon into the document, skipping an empty one.
  setIdentity: (identity: { title: string; icon: string }) => void;
};

/**
 * The page's title, its record's buttons and its properties, above its text.
 * A record's body in the record panel draws none of them: the panel draws
 * the record's name, its buttons and its fields.
 */
function TopMatter(props: { hidden?: boolean; children: React.ReactNode }) {
  return props.hidden ? null : <div className="group/topmatter shrink-0">{props.children}</div>;
}

// The packaged benchmark's launch headline, marked once per process (see MarkdownView).
let editorEditableMarked = false;
function markEditorEditable(panes: Array<HTMLElement | null>, path: string) {
  if (editorEditableMarked) return;
  if (!panes.some((pane) => pane?.querySelector('.tiptap[contenteditable="true"]'))) return;
  editorEditableMarked = true;
  performance.mark("dohc:launch:editor-editable", { detail: { path } });
}
export function resetEditorEditableMarkForTests() {
  editorEditableMarked = false;
}

function MarkdownRenderCommitted(props: { onRendered: () => void }) {
  useEffect(() => props.onRendered(), [props.onRendered]);
  return null;
}

export function MarkdownView(props: {
  body: string;
  contentHash: string | null;
  contentRequestId: number;
  contentReadTicket: number;
  latestContentRequestId: number;
  refreshAfterConflict: () => void;
  workspaceId: string;
  path: string;
  documentKey: string;
  fileOpenStartMark: string;
  truncated?: boolean;
  truncatedNotice?: React.ReactNode;
  // The page's latest change, access and comments, above its text.
  provenanceStrip?: React.ReactNode;
  historyEnabled?: boolean;
  receivedShare?: boolean;
  changeMarksRefreshKey?: number;
  provenanceNotices?: AboutNotices | undefined;
  onOpenMomentDiff?: (momentId: string, path: string) => void;
  // A pending search-result jump for this path.
  scrollTarget?: ScrollTarget;
  headingTarget?: HeadingTarget;
  iconRequest?: number | undefined;
  onIconRequestConsumed?: ((nonce: number) => void) | undefined;
  onOpenPath?: (path: string, headingTarget?: HeadingTarget) => void;
  onSharePath?: (path: string) => void;
  onSaveStateChange?: (state: SaveState) => void;
  onLiveReadOnly?: () => void;
  registerDraftFlush?: (flush: DraftFlush | null) => void;
  knownFiles?: ReadonlyArray<WikilinkFile>;
  pendingUndo?: PendingTextUndo;
  onPendingUndoConsumed?: (token: number) => void;
  // Read-only shared views: editing is disabled regardless of size,
  // and live collab never activates.
  forceReadOnly?: boolean;
  readOnlyRefreshPending?: boolean;
  // The level allows no editing here, so the page shows this mark in place of its Edit toggle.
  levelMark?: LevelMark | null;
  // Main takes no live edits to this note from this computer until Try again
  // sends its queue or a Stop releases the note. The session stays bound, so
  // remote edits still show.
  liveEditingPaused?: "refused" | "full";
  // A share shows this new note, and its first file reaches the server only
  // once its editor is left. Saved here then reads as pending share.
  pendingShare?: boolean;
  // Opens Live documents at this note's row, the way out of a refused pause.
  onOpenLiveDocuments?: (path: string) => void;
  // Version-switch re-bind token (the shell's versionEpoch), forwarded
  // to useEngineDoc so switching the active version reopens the engine session
  // against the new version's lineage.
  reopenKey?: number;
  switchReadPending: boolean;
  switchUnresyncedRef: { current: boolean };
  // Registers the mounted document's "view source" toggle with the shell so
  // the command palette can flip it (registerDraftFlush precedent). Engine
  // docs toggle the read-only source projection; the legacy autosave editor
  // switches its existing (editable) source mode.
  registerSourceToggle?: (toggle: (() => void) | null) => void;
  // Only the active editor group may claim focus when its source editor
  // mounts. Omitted preserves the single-editor behavior for existing callers.
  autoFocus?: boolean;
  // The engine refused the open because the path is not in this workspace's
  // version. `discardedEdit` is true when the user had typed and that
  // draft was thrown away rather than written — the inspector owes them that
  // fact, because nothing else will tell them.
  // Whether an unsaved draft is pending, reported on every render. The
  // inspector needs this AT refusal time, and by then this component is gone:
  // the commit that learns of the refusal is the one that replaces it, so a
  // callback fired from here at that moment would never run. Reporting
  // continuously means the inspector already holds the answer. The setter bails
  // out when the value is unchanged, so this costs a comparison per render.
  onPendingDraftChange?: (pending: boolean) => void;
  // A record's Button fields report here: a failed run with Try again, and a
  // finished one as a fading notice. The shell opens the record's History
  // through onOpenRecordHistory. Absent, the record view shows neither.
  onButtonError?: ReportButtonError;
  onButtonNotice?: (message: string, undo?: () => void) => void;
  onOpenRecordHistory?: (record: RecordHistoryTarget) => void;
  // The engine open, opened by the inspector and passed down. It deliberately
  // does not live here: this component is unmounted by the inspector's own
  // loading/error branch, and a version switch that removes the file makes the
  // reread fail before the queued open answers — so an open owned here would be
  // cancelled by the very race its refusal exists to name.
  engine: UseEngineDoc;
  presenceFactory?: ExcalidrawPresenceFactory | null;
  lossyNote: LossyNoteCheck;
  // The engine holds a change to this note, which Edit anyway saves.
  changeHeld?: boolean;
  // Absent where saving can't take the consent, as in a received share.
  onEditAnyway?: () => void;
  // Set while capture holds the note. A held lossy note shows the hold, which
  // Edit anyway would reach only after its warning.
  onRetryHeldCapture?: () => void;
  // Reopen the engine session after `engine.engineMayHoldDocument`.
  // Owned by the inspector, like the open itself. Required: the notice must
  // never render without its retry, and the one caller always passes it.
  onRetryEngineOpen: () => void;
  // Opens account settings, for a joined page opened with another account.
  onSwitchAccount?: (() => void) | undefined;
  // Reopen the note after a change outside dohc. Unlike a retry, it opens the
  // new bytes as a new note: the inspector reads and checks them again.
  onReloadChangedOutside: () => void;
  // Set by the inspector during every render for its live write refusal,
  // including a pending switch reread. Read by every write guard beside
  // `readOnlyRef`, because an engine refusal can arrive in the commit that
  // unmounts this component, with no child render to fold into `readOnly`.
  writesRefusedRef: { current: boolean };
  localBuffer: SharedLocalDocument;
  // A new page waits here for the editor to take the keystrokes it held.
  // Called each time an editable editor mounts, and with null once the
  // document opens with none.
  onEditorReady?: (editor: PageEditor | null) => void;
  // The view is a record's body in the record panel, which draws the
  // record's name, buttons and fields itself. The view draws no title, no
  // buttons row and no properties, and is not timed as a file opening.
  recordBody?: boolean;
}) {
  const [mode, setMode] = useState<"read" | "wysiwyg" | "source">(() =>
    props.truncated || exceedsUtf8Bytes(props.body, WYSIWYG_MARKDOWN_THRESHOLD_BYTES)
      ? "read"
      : "wysiwyg",
  );
  const [draft, setDraft] = useState(props.body);
  const [savedBody, setSavedBody] = useState(props.body);
  const [awaitingReadOnlySync, setAwaitingReadOnlySync] = useState(false);
  if (props.readOnlyRefreshPending && !awaitingReadOnlySync) {
    setAwaitingReadOnlySync(true);
  } else if (!props.forceReadOnly && awaitingReadOnlySync) {
    setAwaitingReadOnlySync(false);
  }
  const [wysiwygResyncEpoch, setWysiwygResyncEpoch] = useState(0);
  const knownFiles = props.knownFiles ?? EMPTY_WIKILINK_FILES;
  const [saveState, setSaveStateValue] = useState<SaveState>(SAVED_HERE);
  const setSaveState = (state: SaveState) => {
    setSaveStateValue((current) => (saveStateEqual(current, state) ? current : state));
  };
  const [writerSettledEpoch, setWriterSettledEpoch] = useState(0);
  const localSource = useRef<object>({});
  const activeLocalBuffer = useRef(props.localBuffer);
  activeLocalBuffer.current = props.localBuffer;
  const sharedSnapshot = useSyncExternalStore(
    props.localBuffer.subscribe,
    props.localBuffer.getSnapshot,
    props.localBuffer.getSnapshot,
  );
  const pendingMarkdownOwner = useSyncExternalStore(
    props.localBuffer.subscribe,
    props.localBuffer.getPendingDraftSource,
    props.localBuffer.getPendingDraftSource,
  );
  const sharedRevision = useRef<{
    buffer: SharedLocalDocument;
    revision: number;
  } | null>(null);

  const engine = props.engine;
  useEffect(() => {
    if (!engine.available && pendingMarkdownOwner !== null) {
      setSaveState(SAVING);
    }
  }, [engine.available, pendingMarkdownOwner]);
  // The engine open runs on the capture chain, so a document opened
  // while that chain is busy (startup reconciliation of a 1,000-file
  // workspace, a version switch) waits before dohc knows whether it is
  // engine-backed. `available: false` alone cannot tell that wait apart from
  // "not engine-backed". The plain editor is writable and autosaves straight
  // to disk, while the session about to bind seeds from the engine head, so
  // keystrokes in that window would take a path that session never sees.
  // Nothing here is writable until the open answers.
  // The read view's text stays until the live editor can replace it in one
  // frame, never with loading rows between them.
  const editorSettled = useLiveEditorSettled(engine.doc !== null);
  const awaitingEditor = engine.doc !== null && !editorSettled;
  const opening = engine.opening || props.lossyNote === "checking" || awaitingEditor;
  // What the user sees, as against `mode`, which is what the user CHOSE. An
  // opening document reads; its chosen mode is kept and restored, so a
  // document that would have opened straight into the editor still does.
  const unfit = props.lossyNote === "unfit";
  if (unfit && mode === "wysiwyg") setMode("source");
  const surfaceMode = opening ? "read" : mode;
  const focusUnclaimed = (active = document.activeElement) =>
    !active ||
    active === document.body ||
    (active.hasAttribute("data-focus-surface") && active.contains(viewRef.current));
  const freshTyped = () =>
    opening && !props.recordBody && !props.onEditorReady
      ? { text: "", workspaceId: props.workspaceId, path: props.path }
      : null;
  const typed = useRef(freshTyped());
  const autoFocusRef = useRef(props.autoFocus);
  autoFocusRef.current = props.autoFocus;
  const [typedDraftId, setTypedDraftId] = useState<number | null>(null);
  const settleTyped = (handle: MarkdownEditorHandle | null) => {
    const pending = typed.current;
    typed.current = null;
    if (!pending?.text) return;
    if (!handle?.insertTypedText(pending.text, pending.text.length, "end"))
      setTypedDraftId(captureOrphanedDraft(pending.workspaceId, pending.path, pending.text));
    else if (autoFocusRef.current !== false && focusUnclaimed()) handle.focus();
  };
  const editorPendingUndo = useMemo(
    () =>
      props.pendingUndo
        ? {
            token: props.pendingUndo.token,
            restoredText: markdownEditorBody(props.pendingUndo.restoredText),
            undoText: markdownEditorBody(props.pendingUndo.undoText),
          }
        : undefined,
    [props.pendingUndo],
  );
  // Search lands HERE. One jump at a time, in one of two states: the LINE the
  // result named, and — once the engine editor has something to map it
  // against — the BLOCK holding that line. Whichever surface owns the
  // document consumes it: the source editor selects the line, the
  // engine editor reveals the block. Consuming it retires it, so a later
  // commit cannot replay the jump.
  const [jump, setJump] = useState<
    | { kind: "line"; line: number }
    | ({ kind: "block" } & BlockNavigationTarget)
    // A frontmatter hit, whose landing is the top of the pane rather than any
    // block. In the union so the three retire sites cover it too.
    | { kind: "top" }
    | null
  >(null);
  const jumpNonce = useRef(0);
  // The editor reports the jump it landed, and it goes away. Keyed by nonce so
  // a report for a jump this view has already replaced is ignored.
  const retireJump = useCallback((nonce: number) => {
    setJump((current) => (current?.kind === "block" && current.nonce === nonce ? null : current));
  }, []);
  // A version switch retires a jump that has not landed yet. Reporting back
  // covers the applied one; this covers everything before that, where the
  // reopen unbinds the Y.Doc and the editor that remounts on the new version
  // would land a line the reader numbered against the version they left. It
  // covers the unmapped line too — a document still opening has nothing to map
  // against yet — because both states live here.
  const jumpReopenKey = useRef(props.reopenKey);
  if (props.reopenKey !== jumpReopenKey.current) {
    jumpReopenKey.current = props.reopenKey;
    if (jump) setJump(null);
    settleTyped(null);
    typed.current = freshTyped();
  }
  const scrollTargetNonce = props.scrollTarget?.nonce;
  useEffect(() => {
    if (!props.scrollTarget || props.scrollTarget.path !== props.path) return;
    setMode("source");
    setJump({ kind: "line", line: props.scrollTarget.line });
    // Applied once per jump: nonce is the identity of one click.
  }, [scrollTargetNonce]);
  const wysiwygRef = useRef<MarkdownEditorHandle | null>(null);
  const latestDraft = useRef(props.body);
  const baseContentHash = useRef(props.contentHash);
  const baseContentRequestId = useRef(props.contentRequestId);
  const latestSnapshot = useRef({
    body: props.body,
    contentHash: props.contentHash,
    requestId: props.contentRequestId,
    readTicket: props.contentReadTicket,
  });
  latestSnapshot.current = {
    body: props.body,
    contentHash: props.contentHash,
    requestId: props.contentRequestId,
    readTicket: props.contentReadTicket,
  };
  const latestContentRequestId = useRef(props.latestContentRequestId);
  latestContentRequestId.current = props.latestContentRequestId;
  const acceptedRequestFloor = useRef(0);
  const staleBaseline = useRef(false);
  const flushConflict = useRef(false);
  const conflictContentHash = useRef<string | null>(null);
  const conflictRequestId = useRef(0);
  const conflictRefreshRequestId = useRef<number | null>(null);
  const verifyAfterRequestId = useRef<number | null>(null);
  const blockedDraftRevision = useRef(-1);
  const capturedConflictDraft = useRef<string | null>(null);
  const conflictDraftId = useRef<number | null>(null);
  const draftRevision = useRef(0);
  // CodeMirror owns local keystrokes. Advance only when an accepted external
  // value must replace its document and local undo history.
  const [sourceValueRevision, bumpSourceValueRevision] = useAuthoritativeValueRevision();
  const unmounted = useRef(false);
  const serializeDraftRef = useRef<() => string>(() => props.body);
  const editing = surfaceMode !== "read";
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // True from the keystroke until a write for that draft has been ISSUED.
  // The unmount flush keys off this — never off the timer handle, which stays
  // set (already fired) after a completed autosave and would double-write.
  const unsavedDraft = useRef(false);
  // One queue, joined at ENTRY. The earlier design tracked
  // the write that held the slot, so a writer PARKED behind it was invisible:
  // the flush could see an empty slot while a waiter was still queued, and
  // that waiter then landed the previous version's text after the switch.
  // Three rounds each closed one interleaving and exposed the next, which is
  // what polling a slot always does. Membership now starts when the writer
  // arrives, so "everything ahead of me" is one await of this tail.
  //
  // Never rejects: a failed write is its own caller's business, not a poison
  // pill for every writer behind it.
  const writeChain = useRef<Promise<void>>(Promise.resolve());
  // Writers that have entered and not yet finished. Zero means the queue is
  // idle and the next writer can run without deferring (see writeDraftNow).
  const writersLive = useRef(0);
  // Armed while the flush drains. New edits stay on this side of the barrier
  // and are written before the shell can move or close the current path.
  const flushBarrier = useRef(false);
  const flushInFlight = useRef<Promise<void> | null>(null);

  useEffect(() => {
    if (
      engine.available ||
      !sharedSnapshot.initialized ||
      (sharedRevision.current?.buffer === props.localBuffer &&
        sharedRevision.current.revision === sharedSnapshot.revision)
    ) {
      return;
    }
    sharedRevision.current = {
      buffer: props.localBuffer,
      revision: sharedSnapshot.revision,
    };
    const bodyChanged = latestDraft.current !== sharedSnapshot.body;
    const baselineChanged = baseContentHash.current !== sharedSnapshot.contentHash;
    baseContentHash.current = sharedSnapshot.contentHash;
    latestDraft.current = sharedSnapshot.body;
    setSaveState(sharedSnapshot.saveState);
    const newerInitialization = sharedSnapshot.source === null && baselineChanged;
    if (sharedSnapshot.saveState.kind === "saved-here" && !sharedSnapshot.dirty && !bodyChanged) {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      unsavedDraft.current = false;
    }
    if (
      (sharedSnapshot.source === null && !newerInitialization) ||
      sharedSnapshot.source === localSource.current ||
      !bodyChanged
    ) {
      return;
    }
    draftRevision.current += 1;
    bumpSourceValueRevision();
    setDraft(sharedSnapshot.body);
    setSavedBody(sharedSnapshot.body);
    if (mode === "wysiwyg") {
      wysiwygRef.current?.replaceMarkdown(markdownEditorBody(sharedSnapshot.body));
    }
  }, [bumpSourceValueRevision, engine.available, mode, sharedSnapshot]);

  function captureLatestConflictDraft(text?: string) {
    const capturedText =
      text ??
      (unmounted.current
        ? latestDraft.current
        : (props.localBuffer.takePendingDraft(localSource.current) ?? latestDraft.current));
    if (capturedConflictDraft.current === capturedText) return;
    conflictDraftId.current = captureOrphanedDraft(props.workspaceId, props.path, capturedText);
    capturedConflictDraft.current = capturedText;
  }

  function captureFailedFlush() {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    unsavedDraft.current = false;
    blockedDraftRevision.current = Math.max(blockedDraftRevision.current, draftRevision.current);
    captureLatestConflictDraft();
    if (!unmounted.current)
      setSaveState(saveProblem("error", "dohc could not confirm the file was saved."));
  }

  function acceptSnapshot(
    snapshot: {
      body: string;
      contentHash: string | null;
      requestId: number;
      readTicket: number;
    },
    state: SaveState,
  ): boolean {
    if (
      !props.localBuffer.acceptRead(
        snapshot.body,
        snapshot.contentHash,
        localSource.current,
        state.kind === "error",
        snapshot.readTicket,
      )
    ) {
      return false;
    }
    sharedRevision.current = {
      buffer: props.localBuffer,
      revision: props.localBuffer.getSnapshot().revision,
    };
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (staleBaseline.current && unsavedDraft.current) {
      captureLatestConflictDraft();
    }
    unsavedDraft.current = false;
    draftRevision.current += 1;
    bumpSourceValueRevision();
    blockedDraftRevision.current = Math.max(blockedDraftRevision.current, draftRevision.current);
    staleBaseline.current = false;
    baseContentHash.current = snapshot.contentHash;
    baseContentRequestId.current = snapshot.requestId;
    if (
      verifyAfterRequestId.current !== null &&
      snapshot.requestId > verifyAfterRequestId.current
    ) {
      verifyAfterRequestId.current = null;
    }
    acceptedRequestFloor.current = Math.max(acceptedRequestFloor.current, snapshot.requestId);
    setDraft(snapshot.body);
    setSavedBody(snapshot.body);
    latestDraft.current = snapshot.body;
    if (mode === "wysiwyg") setWysiwygResyncEpoch((epoch) => epoch + 1);
    setSaveState(state);
    return true;
  }

  function acceptConflictSnapshotIfCurrent(): boolean {
    const snapshot = latestSnapshot.current;
    const shared = props.localBuffer.getSnapshot();
    if (
      (snapshot.contentHash !== conflictContentHash.current &&
        snapshot.requestId <= conflictRequestId.current) ||
      (shared.initialized && !shared.dirty && shared.contentHash !== snapshot.contentHash)
    ) {
      return false;
    }
    return acceptSnapshot(
      snapshot,
      saveProblem("error", "dohc could not confirm the file was saved."),
    );
  }

  function reconcileConflictSnapshot() {
    if (acceptConflictSnapshotIfCurrent()) return;
    const shared = props.localBuffer.getSnapshot();
    if (shared.dirty && (shared.source !== localSource.current || writersLive.current > 0)) {
      return;
    }
    const requestId = latestSnapshot.current.requestId;
    if (conflictRefreshRequestId.current === requestId) return;
    conflictRefreshRequestId.current = requestId;
    props.refreshAfterConflict();
  }

  // Cancel-and-restore: the moment `opening` flips true, the pending
  // draft leaves the save pipeline. Writing it would land the previous
  // version's text on the tree the reopen is binding; dropping it would lose
  // keystrokes silently. So the armed autosave is cancelled, the draft is set
  // aside, and the notice below surfaces it for the user to copy.
  //
  // The drafts live in a module store keyed by workspace + path, not in this
  // component's state: the notice promises the text stays recoverable, and
  // this view unmounts on every tab switch. The hook
  // subscribes; the capture appends.
  //
  // The capture runs during render, not in an effect, for two reasons. The
  // armed 800ms timer can fire between this commit and a passive effect — by
  // then it has written. And `serializeDraftRef` still holds the previous
  // render's closure here, which reads the live editor this very commit is
  // about to unmount — an effect would serialize the pre-edit body (the trap
  // writeDraftNow documents). The transition guard keeps it idempotent under
  // replayed renders (`readOnlyRef` precedent below).
  const orphanedDrafts = useOrphanedDrafts(props.workspaceId, props.path);
  const typedDraft = orphanedDrafts.some(({ id }) => id === typedDraftId) ? typedDraftId : null;
  const lastLiveDoc = useRef<{ key: string; doc: Y.Doc } | null>(null);
  const [endedCopy, setEndedCopy] = useState<{ key: string; doc: Y.Doc } | null>(null);
  if (engine.doc) lastLiveDoc.current = { key: props.documentKey, doc: engine.doc };
  const showEndedCopy =
    !engine.doc &&
    !opening &&
    engine.readOnlyCause === "access-ended" &&
    orphanedDrafts.length === 0;
  const endedSnapshot = useMemo(() => {
    const live = lastLiveDoc.current;
    return showEndedCopy && live?.key === props.documentKey
      ? { key: live.key, update: Y.encodeStateAsUpdate(live.doc) }
      : null;
  }, [showEndedCopy, props.documentKey, engine.doc]);
  useLayoutEffect(() => {
    if (!endedSnapshot) {
      setEndedCopy(null);
      return;
    }
    // Commit owns the display copy. Discarded renders keep only bytes.
    const doc = new Y.Doc();
    declareBodySequence(doc);
    Y.applyUpdate(doc, endedSnapshot.update);
    lastLiveDoc.current = null;
    setEndedCopy({ key: endedSnapshot.key, doc });
    return () => doc.destroy();
  }, [endedSnapshot]);
  const readOnlyCopy = showEndedCopy && endedCopy?.key === props.documentKey ? endedCopy.doc : null;
  // A large note's session can bind before its check answers, or before its
  // editor's code has loaded. Until both, it stays in read mode, as it opened,
  // and its editor mounts once, editable.
  const displayDoc =
    props.lossyNote === "checking" || awaitingEditor ? null : (engine.doc ?? readOnlyCopy);

  const openingRef = useRef(opening);
  if (opening && !openingRef.current) {
    settleTyped(null);
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (unsavedDraft.current) {
      unsavedDraft.current = false;
      props.localBuffer.clearPendingDraft(localSource.current);
      captureOrphanedDraft(props.workspaceId, props.path, serializeDraftRef.current());
      // The armed save will never issue, so "saving" must not stand. The
      // set-aside edit's own signal is derived from the store below — that
      // way Dismiss retires it instead of stranding an
      // error chip on a draft that no longer exists.
      setSaveState(SAVED_HERE);
      // The surface goes back to the document. Clearing the flag lets the
      // props.body sync effect take over when a dependency fires — but in
      // read mode `editing` never flips and the reopened body can be
      // byte-identical, so that effect has nothing to fire on and the
      // set-aside title/property edit would keep painting the view and ride
      // into the next property save. Reset here.
      draftRevision.current += 1;
      bumpSourceValueRevision();
      setDraft(props.body);
      setSavedBody(props.body);
      latestDraft.current = props.body;
      baseContentHash.current = props.contentHash;
      baseContentRequestId.current = props.contentRequestId;
      acceptedRequestFloor.current = Math.max(acceptedRequestFloor.current, props.contentRequestId);
    }
  }
  openingRef.current = opening;
  useEffect(() => {
    const id = conflictDraftId.current;
    if (!flushConflict.current || staleBaseline.current || id === null) return;
    if (orphanedDrafts.some((draft) => draft.id === id)) return;
    conflictDraftId.current = null;
    capturedConflictDraft.current = null;
    flushConflict.current = false;
    setSaveState(SAVED_HERE);
  }, [orphanedDrafts, saveState, props.contentRequestId]);
  // What the header chip shows: a real pending/failed save wins; otherwise an
  // unresolved set-aside draft gets its own state. The
  // set-aside edit is not in the file, but it is not savable-dirty either —
  // only the real save state is lifted to the shell, so the version-switch
  // save-first prompt never promises to save a draft the pipeline cannot
  // write. The shell reads the store itself for the tab dot.
  const chipState =
    saveState.kind !== "saved-here"
      ? saveState
      : orphanedDrafts.length > 0
        ? ("recovery" as const)
        : engine.readOnlyCause === "access-ended"
          ? "read-only"
          : engine.readOnlyCause
            ? "read-only-unavailable"
            : "saved";
  // The file changed outside dohc. Reopening closes this session first, and
  // main lets the disk version stand. Reload can wait for capture to record it.
  // A document with nothing unsaved reopens by itself, never over edits main
  // has not confirmed; otherwise the notice asks the person.
  const { onReloadChangedOutside, onButtonError } = props;
  const [reloading, setReloading] = useState(false);
  const [reloadedItself, setReloadedItself] = useState(false);
  // The content a reload replaced. A reopened note with other content took
  // in the change, so it may reload by itself again. One with the same
  // content did not, and reloading it again would only repeat that. A Try
  // again after a refused open keeps the earlier snapshot.
  const engineDocRef = useRef(engine.doc);
  engineDocRef.current = engine.doc;
  const replacedText = useRef<NoteContent | null>(null);
  const reloadChangedOutside = useCallback(() => {
    replacedText.current = noteContent(engineDocRef.current) ?? replacedText.current;
    setReloading(true);
    onReloadChangedOutside();
  }, [onReloadChangedOutside]);
  const reloadsItself = engine.changedOutside === "saved" && !reloadedItself;
  useEffect(() => {
    if (!reloadsItself) return;
    setReloadedItself(true);
    if (!engine.unsavedEditsPending()) reloadChangedOutside();
  }, [reloadsItself, reloadChangedOutside]);
  const changedOutsideNotice =
    engine.outsideWriteWaiting ||
    engine.changedOutside === "unsaved" ||
    (engine.changedOutside === "saved" && reloadedItself && !reloading);
  // The Reloaded sign starts when the reopened document binds.
  const [reloadedSign, setReloadedSign] = useState(0);
  const reloadedBound = reloading && engine.available;
  useEffect(() => {
    if (!reloadedBound) return;
    setReloading(false);
    setReloadedSign((count) => count + 1);
    if (!sameNoteContent(noteContent(engine.doc), replacedText.current)) setReloadedItself(false);
  }, [reloadedBound]);
  const [reloadedShown, setReloadedShown] = useState(false);
  useEffect(() => {
    if (reloadedSign === 0) return;
    setReloadedShown(true);
    const timer = setTimeout(() => setReloadedShown(false), RELOADED_SIGN_MS);
    return () => clearTimeout(timer);
  }, [reloadedSign]);
  // Capture has not recorded the version changed outside dohc, so the note
  // did not open again. The notice stays, and Try again reloads.
  useEffect(() => {
    if (!engine.outsideWriteWaiting) return;
    setReloading(false);
    const message = outsideVersionWaitingMessage(props.path);
    onButtonError?.(
      message,
      new Error(message),
      () => {
        if (!unmounted.current) reloadChangedOutside();
      },
      `outside-write-waiting:${props.workspaceId}:${props.path}`,
    );
  }, [engine.outsideWriteWaiting]);
  // The engine branch has its own authoritative save state; the set-aside
  // draft still is not in the document it shows, so a settled engine must
  // not read "Saved" over an unresolved notice.
  const engineChipState =
    engine.saveState.kind === "saved-here" && orphanedDrafts.length > 0
      ? ("recovery" as const)
      : (engine.goneCause ??
        (reloadedShown && engine.saveState.kind === "saved-here" && engine.changedOutside === null
          ? ("reloaded" as const)
          : props.pendingShare && engine.saveState.kind === "saved-here"
            ? PENDING_SHARE
            : engine.saveState));

  serializeDraftRef.current = () => {
    // WYSIWYG mode: the Tiptap editor owns the body while inline PageIdentity /
    // PropertiesPanel own the frontmatter (both write frontmatter through
    // latestDraft.current). Merge the live editor body over that frontmatter so
    // a save never emits the stale mount-time body. Source mode edits the full
    // markdown directly in CodeMirror, so latestDraft.current is canonical.
    if (surfaceMode === "wysiwyg") {
      const body = wysiwygRef.current?.getMarkdown() ?? markdownEditorBody(draft);
      return mergeMarkdownEditorBody(latestDraft.current, body);
    }
    return latestDraft.current;
  };

  // Read the live Y.Doc at the action, while retaining the mounted-editor guard.
  const serializeEngineDraft = async (): Promise<string | null> => {
    if (displayDoc) {
      if (wysiwygRef.current === null || displayDoc.isDestroyed) return null;
      if (canPreserveMarkdownSource(displayDoc.getMap("meta").get("dohcMarkdownSource"))) {
        try {
          return await sourceProofWithin(displayDoc);
        } catch {
          /* Canonical output needs no witness proof. */
        }
      }
      const { yDocToMarkdown } = await loadImportExport();
      return displayDoc.isDestroyed ? null : yDocToMarkdown(displayDoc);
    }
    const editorBody = wysiwygRef.current?.getMarkdown();
    return mergeMarkdownEditorBody(
      latestDraft.current,
      editorBody ?? markdownEditorBody(props.body),
    );
  };

  const hasSetAsideEdit =
    engine.deletedDraftId !== null &&
    orphanedDrafts.some((draft) => draft.id === engine.deletedDraftId);
  // Why editing is off. The source strip and the chip's tooltip both say it,
  // and with no sentence the chip has no tooltip.
  const readOnlyWords = readOnlyReasons({
    gone: engine.deletedWhileEditing,
    accessEnded: readOnlyCopy !== null || engine.readOnlyCause === "access-ended",
    shared: !!props.forceReadOnly,
    transition: transitionReason(engine),
    notSaved:
      engine.permanentFailureWhileEditing &&
      !orphanedDrafts.some((draft) => draft.id === engine.permanentFailureDraftId),
    livePaused: props.liveEditingPaused,
  }).join(" ");

  useEffect(() => {
    if (surfaceMode === "read") preloadMarkdownEditor();
  }, [surfaceMode, props.path]);

  const { onSaveStateChange } = props;
  const onLiveReadOnly = useRef(props.onLiveReadOnly);
  onLiveReadOnly.current = props.onLiveReadOnly;
  // Once each time the live document turns read-only, with or without an
  // edit waiting: the shell asks whether the share behind it ended.
  useEffect(() => {
    if (engine.readOnlyWhileEditing) onLiveReadOnly.current?.();
  }, [engine.readOnlyWhileEditing]);

  const linkNavigationNonce = useRef(0);
  const openWikilinkRef = useRef<(target: string) => void>(() => undefined);
  const openWorkspaceLinkRef = useRef<(target: WorkspaceLinkTarget) => void>(() => undefined);
  const navigationIdentity = useRef({
    workspaceId: props.workspaceId,
    path: props.path,
    reopenKey: props.reopenKey,
  });
  if (
    navigationIdentity.current.workspaceId !== props.workspaceId ||
    navigationIdentity.current.path !== props.path ||
    navigationIdentity.current.reopenKey !== props.reopenKey
  ) {
    navigationIdentity.current = {
      workspaceId: props.workspaceId,
      path: props.path,
      reopenKey: props.reopenKey,
    };
  }
  useEffect(
    () => () => {
      navigationIdentity.current = { workspaceId: "", path: "", reopenKey: undefined };
    },
    [],
  );
  const navigate = (literal: string, kind: "wikilink" | "markdown") => {
    const identity = navigationIdentity.current;
    const nonce = ++linkNavigationNonce.current;
    const current = () =>
      navigationIdentity.current === identity && linkNavigationNonce.current === nonce;
    void resolveLinkNavigation(props.workspaceId, props.path, literal, kind, nonce)
      .then(async (navigation) => {
        if (!current() || !navigation) return;
        let targetPath = navigation.path;
        if (navigation.create) {
          if (props.forceReadOnly) {
            props.onButtonNotice?.("This linked page does not exist yet.");
            return;
          }
          try {
            const created = await bridge().createWorkspaceFile({
              workspaceId: props.workspaceId,
              relativePath: navigation.path,
              initialText: "",
              exclusive: true,
            });
            targetPath = created.path;
          } catch (error) {
            if (!isPathTaken(error)) throw error;
          }
          if (!current()) return;
        }
        props.onOpenPath?.(targetPath, navigation.headingTarget);
      })
      .catch((error) => {
        if (current())
          props.onButtonError?.("dohc could not open this link.", error, () =>
            navigate(literal, kind),
          );
      });
  };
  openWikilinkRef.current = (target) => navigate(target, "wikilink");
  openWorkspaceLinkRef.current = (target) => {
    // The activation parser has decoded the path. Encode delimiters before the
    // engine splits the literal's query and fragment, then decodes its path.
    const path = target.path.split("/").map(encodeURIComponent).join("/");
    navigate(path + (target.rawFragment !== undefined ? "#" + target.rawFragment : ""), "markdown");
  };
  const markdownOpenMarkedRef = useRef(false);
  // Complete the open from the first real Markdown surface that commits. The
  // read view reports after its lazy chunk parses the visible window; small
  // files report from the editor after its own lazy chunk resolves.
  const onMarkdownRendered = useCallback(() => {
    if (markdownOpenMarkedRef.current || props.recordBody) return;
    markdownOpenMarkedRef.current = true;
    rendererMarks.measureSince("markdown-open", props.fileOpenStartMark);
    // Last-wins: readers poll this epoch to know the measure above belongs to
    // the open they triggered (never a stale value from the previous file).
    rendererMarks.mark("markdown-opened");
  }, [props.fileOpenStartMark, props.path, props.recordBody]);
  const renderedDocument = useMemo(
    () => (
      <LazyMarkdownReadView
        body={markdownEditorBody(savedBody)}
        resetKey={`${props.workspaceId}:${props.path}:${props.reopenKey}`}
        imageContext={{ workspaceId: props.workspaceId, docPath: props.path }}
        onOpenWorkspaceLink={(target) => openWorkspaceLinkRef.current(target)}
        onRendered={onMarkdownRendered}
      />
    ),
    [onMarkdownRendered, props.path, props.reopenKey, props.workspaceId, savedBody],
  );
  const openThisNote = props.onOpenPath ? () => props.onOpenPath?.(props.path) : undefined;
  const onShareCurrentPath = props.onSharePath ? () => props.onSharePath?.(props.path) : undefined;

  // The engine refused because the path is not in the version this workspace is
  // on. The plain editor is writable too, so falling back to it would
  // autosave the file the version switch removed back into the version as a
  // phantom. Hand the refusal up; the caller replaces the document.
  //
  // A pending draft can reach disk by two routes: the armed 800ms autosave
  // (see writeDraftNow) and the unmount flush below. Both read `readOnlyRef`,
  // never a captured `readOnly`. With `readOnly` in its deps, the unmount
  // flush would run its previous cleanup on the false->true transition with
  // `readOnly === false` captured, so making the document read-only would
  // itself be the write.
  //
  // A reopen cancels the armed autosave and sets the draft aside (the
  // render-phase capture above), and every write path refuses while `opening`
  // holds, via `openingRef`, assigned during render for the same reason as
  // `readOnlyRef`.
  //
  // The draft is reported, not written: the user typed into a file this
  // version does not have, and nothing else would tell them it went nowhere.
  const { onPendingDraftChange } = props;
  // The record this file is, as the record row hears from main. The engine
  // gave it its `id`, so the properties count that line as shown.
  const [record, setRecord] = useState<{ workspaceId: string; path: string; id: string } | null>(
    null,
  );
  const recordId =
    record?.workspaceId === props.workspaceId && record.path === props.path ? record.id : undefined;
  const recordButtons =
    props.onButtonError && props.onButtonNotice && props.onOpenRecordHistory ? (
      <RecordButtonsRow
        workspaceId={props.workspaceId}
        path={props.path}
        onError={props.onButtonError}
        onNotice={props.onButtonNotice}
        onOpenHistory={props.onOpenRecordHistory}
        onRecord={setRecord}
      />
    ) : null;
  const noteFile = {
    workspaceId: props.workspaceId,
    path: props.path,
    onError: props.onButtonError,
  };
  useEffect(() => {
    // Set-aside drafts deliberately do not count: they are not
    // discarded — the store outlives this view and the refusal screen renders
    // their notice itself, Copy included.
    onPendingDraftChange?.(unsavedDraft.current);
  });
  const readOnly =
    readOnlyCopy !== null ||
    !!props.forceReadOnly ||
    !!props.liveEditingPaused ||
    engine.notInVersion ||
    engine.documentUnavailable ||
    engine.liveHostUnavailable ||
    engine.deletedWhileEditing ||
    engine.readOnlyWhileEditing ||
    engine.permanentFailureWhileEditing ||
    engine.removalInProgress !== null ||
    engine.outsideWriteWaiting ||
    // The engine open hit its retry deadline. The plain editor stays
    // read-only — its autosave would race the session the engine may still
    // bind — and the notice below states the reason and offers the retry.
    engine.engineMayHoldDocument ||
    props.lossyNote === "lossy" ||
    (props.truncated && !engine.available);
  // Invalid bytes read as U+FFFD can take a note's text past the live limit
  // while its file stays under it, and the check counts that text as lossy.
  const lossy = props.lossyNote === "lossy";
  const largeForRichEditor = useMemo(
    () => exceedsUtf8Bytes(props.body, WYSIWYG_MARKDOWN_THRESHOLD_BYTES),
    [props.body],
  );
  const tooLarge = useMemo(
    () => lossy && exceedsUtf8Bytes(props.body, WORKSPACE_TEXT_EDITOR_MAX_BYTES),
    [lossy, props.body],
  );
  const hasWorkspaceSession = useShownWorkspaceId() !== null;
  const changeMarksEnabled = Boolean(
    hasWorkspaceSession &&
    props.historyEnabled &&
    !props.recordBody &&
    !props.truncated &&
    !largeForRichEditor &&
    props.lossyNote === "clear" &&
    engine.objectId !== null,
  );
  const [inlineChangeMarks, setInlineChangeMarks] = useState<{
    marks: readonly BlockChangeMark[];
    dismiss: () => void;
  }>(() => ({ marks: EMPTY_BLOCK_CHANGE_MARKS, dismiss: () => undefined }));
  const changeMarksReader =
    changeMarksEnabled && engine.objectId !== null ? (
      <MarkdownChangeMarksReader
        workspaceId={props.workspaceId}
        path={props.path}
        engineObjectId={engine.objectId}
        receivedShare={props.receivedShare}
        refreshKey={props.changeMarksRefreshKey}
        notices={props.provenanceNotices}
        onUpdate={setInlineChangeMarks}
      />
    ) : null;
  const activeChangeMarks = changeMarksEnabled ? inlineChangeMarks.marks : EMPTY_BLOCK_CHANGE_MARKS;
  // A disabled Edit says why: the chip's words, or else the restriction its
  // notice states. Never the chip's save state: a set-aside edit doesn't stop
  // editing.
  const editReason =
    readOnlyWords ||
    (lossy && !tooLarge
      ? LOSSY_NOTE_TITLE
      : props.truncated || tooLarge
        ? SAVE_STATE["too-large"].title
        : undefined);
  // Every write guard reads this, never the captured `readOnly`. Assigned
  // during render so a cleanup or an armed timer that runs after the flip sees
  // the flip. See writeDraftNow and the unmount flush.
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  // The rich editor's handle is kept as state only while a new page waits
  // for it, so no other document renders again when its editor mounts.
  const { onEditorReady } = props;
  const onEditorReadyRef = useRef(onEditorReady);
  onEditorReadyRef.current = onEditorReady;
  const [pageEditor, setPageEditor] = useState<MarkdownEditorHandle | null>(null);
  // The launch headline: the first time in this process a rich editor's own DOM is writable, since
  // "restored surface ready" can fire while loading rows still show. Whichever comes last marks it:
  // the handle attaching, or this view becoming editable. MarkdownEditor applies a change of
  // `editable` in a passive effect, which runs before this view's own.
  const marksEditable = !opening && !readOnly && !props.recordBody;
  const markIfEditorEditable = useRef(() => {});
  markIfEditorEditable.current = () => {
    if (marksEditable)
      markEditorEditable([engineDocPaneRef.current, localDocPaneRef.current], props.path);
  };
  // A replaced document mounts a new editor. If the old one had the caret and
  // focus went nowhere else since, the new one gets it back. Focus left on the
  // page or on the surface holding this note (focusReturn.ts moves it there
  // when the old editor goes) went nowhere else.
  const documentKeyRef = useRef(props.documentKey);
  documentKeyRef.current = props.documentKey;
  const refocus = useRef<{ key: string; at: number } | null>(null);
  const attachEditor = useCallback((handle: MarkdownEditorHandle | null) => {
    const previous = wysiwygRef.current;
    wysiwygRef.current = handle;
    if (handle) markIfEditorEditable.current();
    if (onEditorReadyRef.current) setPageEditor(handle);
    if (handle === null) {
      const at = previous?.caret() ?? null;
      if (at !== null) refocus.current = { key: documentKeyRef.current, at };
      return;
    }
    if (!openingRef.current && !readOnlyRef.current) settleTyped(handle);
    const pending = refocus.current;
    if (!pending) return;
    if (pending.key !== documentKeyRef.current || !focusUnclaimed()) {
      refocus.current = null;
      return;
    }
    handle.focus(pending.at);
    if (handle.caret() !== null) refocus.current = null;
  }, []);
  useEffect(() => {
    // A click while the editor rebuilds puts focus where the user chose.
    const drop = () => {
      refocus.current = null;
    };
    document.addEventListener("pointerdown", drop, true);
    return () => document.removeEventListener("pointerdown", drop, true);
  }, []);
  useLayoutEffect(() => markIfEditorEditable.current(), [marksEditable]);
  useEffect(() => markIfEditorEditable.current(), [marksEditable]);
  useEffect(() => {
    if (!onEditorReady || opening) return;
    if (readOnly || (!displayDoc && surfaceMode !== "wysiwyg")) {
      onEditorReady(null);
      return;
    }
    if (!pageEditor) return;
    onEditorReady({
      editor: pageEditor,
      setIdentity: (identity) => {
        const values = Object.entries(identity).filter(([, value]) => value !== "");
        if (displayDoc) {
          for (const [key, value] of values) setFrontmatterValue(displayDoc, key, value);
        } else if (values.length > 0) {
          // Without a live session the title field writes the draft, so the
          // page's title does too.
          const { meta } = parseFrontmatter(latestDraft.current);
          onPropertiesDraft(
            applyFrontmatter(
              latestDraft.current,
              orderFrontmatter({ ...meta, ...Object.fromEntries(values) }),
            ),
          );
        }
      },
    });
    // onPropertiesDraft reads refs and this render's readOnly, checked above.
  }, [displayDoc, onEditorReady, opening, pageEditor, readOnly, surfaceMode]);
  useEffect(() => {
    if (opening || !typed.current) return;
    if (readOnly || (!displayDoc && surfaceMode !== "wysiwyg")) settleTyped(null);
    else if (wysiwygRef.current) settleTyped(wysiwygRef.current);
  }, [displayDoc, opening, readOnly, surfaceMode]);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const pending = typed.current;
      if (!pending || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey)
        return;
      if (isComposingKey(event) || autoFocusRef.current === false || !focusUnclaimed()) return;
      if (readOnlyRef.current || viewRef.current?.closest("[inert]")) return;
      const key = event.key === "Enter" ? "\n" : event.key;
      if (key === "Backspace" && pending.text) pending.text = pending.text.slice(0, -1);
      else if (key.length === 1 && (pending.text || key.trim())) pending.text += key;
      else return;
      event.preventDefault();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (typed.current?.text) settleTyped(null);
    };
  }, []);
  // A record's properties show the ⚡ of the automations that set them. An
  // editable file in a folder asks; main answers none for a folder that is
  // not a document Collection. A shared file's automations run on its
  // owner's computer.
  const parentFolder = dirnameOf(props.path);
  const fieldMarks = useCollectionFieldMarks(
    readOnly || parentFolder === "" || isSharedWithMePath(props.path) ? null : parentFolder,
  );
  const switchReadPendingRef = useRef(props.switchReadPending);
  switchReadPendingRef.current = props.switchReadPending;
  // The single question all three write paths ask. Both refs, because they
  // close different gaps: `readOnlyRef` a flip this component rendered,
  // `writesRefusedRef` an engine refusal or unapplied switch resync (already
  // folded into its OR-chain by the parent — reading `switchUnresyncedRef`
  // here too would shadow it) that a long-lived closure may never get to
  // render.
  const { writesRefusedRef } = props;
  const writesBlocked = () =>
    readOnlyRef.current || writesRefusedRef.current || staleBaseline.current;
  // What a plain write did to the file it wrote, for the shell's save
  // notices. Their Try again saves the newest draft only while this view
  // still shows that file and can write it.
  const saveNowRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const reportSave = (failure: { cause?: unknown } | null, writtenText?: string) => {
    const written = props.localBuffer;
    reportTextSave(
      props.workspaceId,
      props.path,
      failure && {
        ...failure,
        retry: () => {
          if (
            unmounted.current ||
            activeLocalBuffer.current !== written ||
            writesBlocked() ||
            openingRef.current
          ) {
            return false;
          }
          void saveNowRef.current();
          return true;
        },
      },
      writtenText,
    );
  };
  const engineMode = displayDoc !== null;
  const engineModeRef = useRef(engineMode);
  engineModeRef.current = engineMode;
  const flushEngineUpdatesRef = useRef(engine.flushPendingLocalUpdates);
  flushEngineUpdatesRef.current = engine.flushPendingLocalUpdates;

  // "View markdown as source" (engine mode): a READ-ONLY projection of the
  // canonical Y.Doc with its verified source, as settlement writes the .md.
  // The source view shows exactly what lands on disk. Deliberately
  // not editable: `atoms.body` markdown is a derived cache of the Y.Doc, and
  // an editable raw surface would have to round-trip through full-body
  // markdown patching (the invariant this must never become).
  useEffect(() => {
    if (displayDoc) return prepareArtifactSource(displayDoc);
  }, [displayDoc]);
  const [showSource, setShowSource] = useState(false);
  const [sourceProjection, setSourceProjection] = useState<{
    documentKey: string;
    doc: Y.Doc;
    markdown: string;
  } | null>(null);
  // Derive currentness during render, before passive-effect cleanup can run.
  // The key is FileInspector's existing workspace/path/version generation;
  // doc identity also covers a same-version engine retry.
  const sourceMarkdown =
    sourceProjection?.documentKey === props.documentKey && sourceProjection.doc === displayDoc
      ? sourceProjection.markdown
      : null;
  const readDocumentRef = useRef<HTMLDivElement | null>(null);
  const localDocPaneRef = useRef<HTMLDivElement | null>(null);
  // The engine branch's scroller. It holds the top-matter (title, properties)
  // above the editor, which is where a frontmatter search hit actually lives.
  const engineDocPaneRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<HTMLDivElement | null>(null);
  // Where the person is in the read view. The editor that replaces it opens at
  // the same place. `at` names the block at the top of the pane. `top`, the
  // pane's offset at its last scroll, stands in where no block has a place.
  const readScroll = useRef<{
    key: string | undefined;
    top: number;
    at: ReadingPosition | null;
  } | null>(null);
  const engineShown = displayDoc !== null;
  // The block is read from the read view in the render that brings the editor
  // in, the last time it is drawn. Its last scroll is too early: the blocks a
  // scroll brings near the viewport take their real heights in the frames
  // after it, and move the note under a pane that does not scroll again.
  const engineWasShown = useRef(engineShown);
  if (engineShown && !engineWasShown.current && readScroll.current && localDocPaneRef.current) {
    readScroll.current.at = readingPosition(
      localDocPaneRef.current,
      noteBlocks(readDocumentRef.current),
    );
  }
  engineWasShown.current = engineShown;
  useLayoutEffect(() => {
    const handover = readScroll.current;
    readScroll.current = null;
    const pane = engineDocPaneRef.current;
    if (!engineShown || !pane || !handover || handover.key !== props.documentKey) return;
    const { at } = handover;
    const land = () => {
      if (at) return showReadingPosition(pane, noteBlocks(pane.querySelector(".ProseMirror")), at);
      if (pane.scrollHeight - pane.clientHeight < handover.top) return false;
      pane.scrollTop = handover.top;
      return true;
    };
    if (land() && !at) return;
    // The editor's content can grow after its first frame, as its nodes and
    // images render. The position waits for it, unless the person moves first.
    // Editor controls stop their own presses from bubbling, so presses and
    // keys are caught on their way in.
    const moves = ["wheel", "keydown", "pointerdown"] as const;
    let release: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(release);
      observer.disconnect();
      pane.removeEventListener("scroll", stop);
      for (const move of moves) pane.removeEventListener(move, stop, true);
    };
    const observer = new ResizeObserver(() => {
      if (!land()) return;
      if (!at) return stop();
      // A block that is reached is held in place while the blocks drawn
      // around it take their real heights and move it, until the layout has
      // been still for a while. A count from the first landing would run out
      // while the editor is still drawing a long note.
      clearTimeout(release);
      release = setTimeout(stop, READING_POSITION_HOLD_MS);
    });
    // The editor's wrapper fills the pane, so its document, which grows with
    // the note, is watched as well.
    for (const content of [...Array.from(pane.children), pane.querySelector(".ProseMirror")]) {
      if (content) observer.observe(content);
    }
    // Holding a block scrolls the pane, so only a position in pixels takes a
    // scroll as the person moving.
    if (!at) pane.addEventListener("scroll", stop);
    for (const move of moves) pane.addEventListener(move, stop, true);
    return stop;
  }, [engineShown, props.documentKey]);
  const [pendingRenderedHeadingIndex, setPendingRenderedHeadingIndex] = useState<number | null>(
    null,
  );
  const headingTargetNonce = props.headingTarget?.nonce;
  function applyHeadingTarget(
    targetMode: "read" | "wysiwyg" | "source" = surfaceMode,
    replaySource?: string,
  ): boolean {
    if (!props.headingTarget || props.truncated) return false;
    // Search-line jumps intentionally keep their established source-mode
    // behavior when both targets are present.
    if (props.scrollTarget?.path === props.path) return false;
    if (engineMode) {
      // The engine editor owns canonical live content (which may be newer than
      // the markdown cache below). Reveal it and let OutlinePanel resolve the
      // target against that live Y.Doc.
      setShowSource(false);
      // The heading is the reader's newest destination, so a search jump that
      // has not landed yet is over. Left pending it lands the moment the lazy
      // editor arrives and pulls them off the heading they just chose.
      setJump(props.headingTarget.anchor === "" ? { kind: "top" } : null);
      return true;
    }
    if (props.headingTarget.anchor === "") {
      if (targetMode === "source") {
        setJump({ kind: "line", line: 1 });
        return true;
      }
      const pane = localDocPaneRef.current;
      if (!pane) return false;
      pane.scrollTo({ top: 0 });
      return true;
    }
    const source = replaySource ?? (targetMode === "source" ? latestDraft.current : savedBody);
    const markdown = markdownEditorBody(source);
    const headings = extractWorkspaceHeadings(markdown);
    const heading = resolveWorkspaceHeadingAnchorTarget(headings, props.headingTarget);
    if (!heading) return false;
    if (targetMode === "source") {
      // Local source is an intentional editing/viewing mode. Keep it visible
      // and select the heading's real markdown line instead of replacing it
      // with the rich editor merely to navigate.
      setJump({ kind: "line", line: heading.line + frontmatterLineCount(source) });
      return true;
    }
    if (readOnly || unfit || targetMode === "read") {
      // Read-only documents do not mount Tiptap, so navigate the rendered
      // heading with the same document-order identity used by the parser.
      setPendingRenderedHeadingIndex(headings.indexOf(heading));
      return true;
    }
    setMode("wysiwyg");
    return true;
  }
  const appliedHeadingNonce = useRef<number | undefined>(undefined);
  const headingReopenKey = useRef(props.reopenKey);
  const armedHeadingReplayMode = useRef<"read" | "source" | null>(null);
  // A version switch refuses every write until its reread succeeds, and any
  // local editable mode active during that window resyncs after success,
  // preserving a pending edit as an orphaned draft first. A standing heading
  // target is an optional replay layered on that resync, never its gate.
  const armedLocalResyncMode = useRef<"read" | "source" | "wysiwyg" | null>(null);
  // External changes (agent edits, sync pulls) flow into the open document
  // only while not editing and with no unsaved draft — mid-edit, the user's
  // draft wins until saved. Read mode now edits frontmatter inline (title/icon
  // via PageIdentity, properties via PropertiesPanel) without switching to an
  // "editing" mode, so a pending property save must be guarded here too or an
  // external refresh mid-edit would clobber the unsaved change.
  //
  // This runs before the switch fire effect. A read-mode resync therefore
  // applies before that effect lifts the shared write refusal.
  useEffect(() => {
    if (staleBaseline.current) {
      reconcileConflictSnapshot();
      return;
    }
    const verificationFloor = verifyAfterRequestId.current;
    if (verificationFloor !== null) {
      const snapshot = latestSnapshot.current;
      if (snapshot.requestId <= verificationFloor) return;
      if (unsavedDraft.current || writersLive.current > 0) return;
      if (editing) {
        if (snapshot.contentHash === baseContentHash.current) {
          verifyAfterRequestId.current = null;
          baseContentRequestId.current = snapshot.requestId;
          acceptedRequestFloor.current = Math.max(acceptedRequestFloor.current, snapshot.requestId);
          setSaveState(SAVED_HERE);
          return;
        }
        flushConflict.current = true;
        conflictContentHash.current = snapshot.contentHash;
        conflictRequestId.current = snapshot.requestId;
        captureLatestConflictDraft();
        acceptSnapshot(
          snapshot,
          saveProblem("error", "dohc could not confirm the file was saved."),
        );
        return;
      }
    }
    if (
      (!editing || readOnly) &&
      !unsavedDraft.current &&
      writersLive.current === 0 &&
      props.contentRequestId > acceptedRequestFloor.current
    ) {
      acceptSnapshot(latestSnapshot.current, SAVED_HERE);
    }
    if (awaitingReadOnlySync && !props.readOnlyRefreshPending && (!editing || readOnly)) {
      setAwaitingReadOnlySync(false);
    }
    // The helpers read mutable writer state and the atomic snapshot above.
  }, [
    props.body,
    props.contentHash,
    props.contentRequestId,
    props.readOnlyRefreshPending,
    awaitingReadOnlySync,
    editing,
    readOnly,
    sharedSnapshot,
    writerSettledEpoch,
  ]);
  useEffect(() => {
    if (props.reopenKey === headingReopenKey.current) return;
    headingReopenKey.current = props.reopenKey;
    if (
      headingTargetNonce === appliedHeadingNonce.current &&
      !engineMode &&
      (mode === "source" || readOnly || mode === "read")
    ) {
      // A fresh arm retires whatever the last one was still waiting on — a
      // read-mode replay's MutationObserver, still watching for a heading the
      // new document may not even have, must not land on an unrelated ordinal
      // as the new doc backfills. Unconditional: a wait carried from an
      // earlier read-mode visit survives a later switch to source and back,
      // so the mode AT arm time does not prove none is pending.
      setPendingRenderedHeadingIndex(null);
      armedHeadingReplayMode.current = mode === "source" ? "source" : "read";
    }
  }, [props.reopenKey]);
  useEffect(() => {
    if (!engineMode && props.switchReadPending) {
      armedLocalResyncMode.current = mode;
    }
  }, [mode, props.switchReadPending, engineMode]);
  useEffect(() => {
    if (props.switchReadPending) return;
    const resyncMode = armedLocalResyncMode.current;
    if (resyncMode) {
      armedLocalResyncMode.current = null;
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      if (unsavedDraft.current) {
        unsavedDraft.current = false;
        // The same retirement the `opening` capture performs. A LAZY WYSIWYG
        // draft survives the reset below untouched, and its `materialize`
        // closes over the editor this resync is about to replace — the next
        // caller to materialize (the shell's flush, a mode switch, a property
        // edit) would merge the previous version's body over the new baseline
        // and write it. The text itself is not lost: the capture below takes
        // it from the live editor.
        props.localBuffer.clearPendingDraft(localSource.current);
        captureOrphanedDraft(props.workspaceId, props.path, serializeDraftRef.current());
        setSaveState(SAVED_HERE);
      }
      const sharedBeforeResync = props.localBuffer.getSnapshot();
      const peerDraftPending =
        sharedBeforeResync.dirty && sharedBeforeResync.source !== localSource.current;
      if (!peerDraftPending) {
        props.localBuffer.reset(props.body, props.contentHash, localSource.current);
      }
      const resyncBody = peerDraftPending ? sharedBeforeResync.body : props.body;
      const resyncContentHash = peerDraftPending
        ? sharedBeforeResync.contentHash
        : props.contentHash;
      draftRevision.current += 1;
      bumpSourceValueRevision();
      setDraft(resyncBody);
      setSavedBody(resyncBody);
      latestDraft.current = resyncBody;
      baseContentHash.current = resyncContentHash;
      baseContentRequestId.current = props.contentRequestId;
      if (peerDraftPending) setSaveState(sharedBeforeResync.saveState);
      acceptedRequestFloor.current = Math.max(acceptedRequestFloor.current, props.contentRequestId);
      if (resyncMode === "wysiwyg") {
        setWysiwygResyncEpoch((epoch) => epoch + 1);
      }
    }
    const replayMode = armedHeadingReplayMode.current;
    if (replayMode) {
      armedHeadingReplayMode.current = null;
      applyHeadingTarget(replayMode, props.body);
    }
    props.switchUnresyncedRef.current = false;
  }, [props.switchReadPending]);
  useEffect(() => {
    const applied = applyHeadingTarget();
    // Only a target that actually landed counts as "standing" for a later
    // switch to replay. One suppressed by an active scrollTarget, or one that
    // resolved to no heading, must not be replayed later as if the reader had
    // visited it.
    if (applied) appliedHeadingNonce.current = headingTargetNonce;
  }, [headingTargetNonce]);
  useEffect(() => {
    if (pendingRenderedHeadingIndex === null || surfaceMode !== "read") return;
    const container = readDocumentRef.current;
    if (!container) return;
    const applyTarget = () => {
      const target =
        container.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")[
          pendingRenderedHeadingIndex
        ];
      if (!target) return false;
      scrollToPlace(target, true);
      setPendingRenderedHeadingIndex(null);
      return true;
    };
    if (applyTarget()) return;
    // Large documents backfill rendered chunks during idle time. Observe that
    // bounded subtree until the requested heading is committed rather than
    // silently dropping an otherwise valid jump.
    const observer = new MutationObserver(() => {
      if (applyTarget()) observer.disconnect();
    });
    observer.observe(container, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [surfaceMode, pendingRenderedHeadingIndex]);
  // The engine editor's line-jump seam. Engine mode renders no editable
  // source editor, so before this every engine-backed search result opened at the
  // top of the document. The jump is retired here, once, for every engine-
  // backed open — including the recovery path, whose `props.body` is empty
  // (the failed read) and therefore resolves to the first block.
  //
  // `props.body` is the on-disk Markdown, which is what search numbered its
  // lines against, so it is the right text to map — even though the canonical
  // Y.Doc may have moved on since. The block index absorbs small drift.
  useEffect(() => {
    if (jump?.kind !== "line" || !engineMode) return;
    // Show the document, not the source projection. A reader who clicked a
    // search result wants the match, and the editor pane is `hidden` while
    // source is up — the reveal would land where nobody can see it. Same move
    // the heading jump makes above.
    setShowSource(false);
    const body = markdownEditorBody(props.body);
    const bodyLine = jump.line - frontmatterLineCount(props.body);
    if (bodyLine < 1) {
      // The hit is in the frontmatter. The title and properties it names are
      // rendered by PageIdentity/PropertiesPanel above the editor, so there is
      // no body block to reveal — and revealing the first one would scroll the
      // real match off the top. Show the top of the document instead — after
      // the pane is visible, because `setShowSource` above only schedules the
      // unhide and a hidden element cannot be scrolled.
      setJump({ kind: "top" });
    } else {
      // The line becomes the block, which is what retires it: a jump still
      // waiting on the lazy editor names the result before this one, and
      // would land the moment that editor arrives.
      //
      // The target carries the block's own source with it, so the editor can
      // land the matched line inside a long list or fence rather than at its
      // top — one target, retired once, either way.
      setJump({
        kind: "block",
        ...blockTargetForLine(body, bodyLine),
        nonce: ++jumpNonce.current,
      });
    }
  }, [jump, engineMode, props.body]);
  // The frontmatter jump's landing, once the pane it moves is on screen.
  useEffect(() => {
    if (jump?.kind !== "top" || showSource) return;
    engineDocPaneRef.current?.scrollTo({ top: 0 });
    setJump(null);
  }, [jump, showSource]);
  useEffect(() => {
    if (!showSource || !displayDoc) {
      setSourceProjection(null);
      return;
    }
    const doc = displayDoc;
    const documentKey = props.documentKey;
    let cancelled = false;
    let serialize: ((doc: Y.Doc) => string | Promise<string>) | null = null;
    let inFlight = false;
    let trailing = false;
    let updateTimer: ReturnType<typeof setTimeout> | null = null;
    let updateDeadline: number | null = null;
    const recompute = async () => {
      if (cancelled || !serialize) return;
      if (inFlight) {
        trailing = true;
        return;
      }
      inFlight = true;
      try {
        const markdown = await serialize(doc);
        if (cancelled) return;
        setSourceProjection({ documentKey, doc, markdown });
      } catch (error) {
        if (!cancelled)
          props.onButtonError?.("dohc could not open the Markdown source.", error, () => {
            void recompute();
          });
      } finally {
        inFlight = false;
        if (trailing && !cancelled) {
          trailing = false;
          void recompute();
        }
      }
    };
    const runScheduledRecompute = () => {
      updateTimer = null;
      updateDeadline = null;
      void recompute();
    };
    void loadImportExport().then((mod) => {
      // A failed witness proof shows canonical Markdown, as Copy does.
      serialize = (current) =>
        canPreserveMarkdownSource(current.getMap("meta").get("dohcMarkdownSource"))
          ? projectArtifactSource(current).catch(() => mod.yDocToMarkdown(current))
          : mod.yDocToMarkdown(current);
      if (updateTimer !== null) {
        clearTimeout(updateTimer);
        updateTimer = null;
        updateDeadline = null;
      }
      void recompute();
    });
    // Live: agent edits / co-editors keep flowing into the mirror doc while
    // the source view is up. A co-editor's keystroke burst forwards one delta
    // per keystroke, so wait for a short trailing edge while the maximum wait
    // keeps a sustained burst repainting twice per second.
    const scheduleRecompute = () => {
      const now = Date.now();
      updateDeadline ??= now + SOURCE_VIEW_UPDATE_MAX_WAIT_MS;
      if (updateTimer !== null) clearTimeout(updateTimer);
      updateTimer = setTimeout(
        runScheduledRecompute,
        Math.max(0, Math.min(SOURCE_VIEW_UPDATE_DELAY_MS, updateDeadline - now)),
      );
    };
    doc.on("update", scheduleRecompute);
    return () => {
      cancelled = true;
      if (updateTimer !== null) clearTimeout(updateTimer);
      doc.off("update", scheduleRecompute);
    };
  }, [showSource, displayDoc, props.documentKey, props.onButtonError]);

  // One toggle for both branches (the shell's palette command and Ctrl/Cmd+/
  // route through it): engine mode flips the read-only source projection; the
  // legacy autosave editor switches its existing source mode — editable where
  // the .md on disk IS the source of truth, and read-only on shared or truncated
  // docs (shared views / truncated reads), so "view source" works everywhere
  // a markdown document renders.
  function toggleSourceView() {
    if (engineMode) {
      setShowSource((current) => !current);
      return;
    }
    if (surfaceMode === "source") {
      leaveEditableSource(readOnly || unfit ? "read" : "wysiwyg");
      return;
    }
    switchMode("source");
  }
  function leaveEditableSource(next: "read" | "wysiwyg") {
    // Leaving editable source with an autosave still pending: flush the raw
    // draft first (header-toggle parity). Switching mode re-points
    // serializeDraftRef at the Tiptap parse, which is lossy for constructs
    // the editor doesn't model (e.g. HTML comments) — the late timer would
    // otherwise overwrite the file with that parse instead of the typed
    // source.
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      void saveNow();
    }
    switchMode(next);
  }
  const toggleSourceViewRef = useRef(toggleSourceView);
  toggleSourceViewRef.current = toggleSourceView;
  const leaveEditableSourceRef = useRef(leaveEditableSource);
  leaveEditableSourceRef.current = leaveEditableSource;
  const sourceShown = engineMode ? showSource : surfaceMode === "source";
  const iconRequest = sourceShown ? undefined : props.iconRequest;
  const sourceShownRef = useRef(sourceShown);
  sourceShownRef.current = sourceShown;
  const unfitRef = useRef(unfit);
  unfitRef.current = unfit;
  useEffect(() => {
    if (props.iconRequest === undefined || !sourceShownRef.current) return;
    if (engineModeRef.current) {
      setShowSource(false);
      return;
    }
    const large = exceedsUtf8Bytes(latestDraft.current, WYSIWYG_MARKDOWN_THRESHOLD_BYTES);
    leaveEditableSourceRef.current(
      readOnlyRef.current || large || unfitRef.current ? "read" : "wysiwyg",
    );
  }, [props.iconRequest]);
  const { registerSourceToggle } = props;
  useEffect(() => {
    if (!registerSourceToggle) return;
    registerSourceToggle(() => toggleSourceViewRef.current());
    return () => registerSourceToggle(null);
  }, [registerSourceToggle]);

  useEffect(() => {
    if (!engine.available) {
      // The real save state only — a set-aside draft is deliberately not
      // lifted here. Lifting it as "error" made the shell's
      // save-first machinery promise a save the flush cannot deliver; the
      // shell reads the store itself for the tab dot instead.
      onSaveStateChange?.(saveState);
      return;
    }
    // Deletion is terminal: recovery owns any text worth keeping, and the
    // shell must not promise a flush to a path that no longer exists.
    onSaveStateChange?.(engine.saveState);
  }, [saveState, engine.available, engine.saveState, onSaveStateChange]);

  useEffect(() => {
    if (!readOnly) return;
    setMode("read");
  }, [readOnly]);

  async function writeDraftNow(
    options: {
      rejectOnError?: boolean;
      fromFlush?: boolean;
      textSnapshot?: string;
      captureOnFailure?: boolean;
      releaseUnusedDraft?: boolean;
    } = {},
  ): Promise<void> {
    if (flushBarrier.current && !options.fromFlush) {
      if (options.captureOnFailure && options.textSnapshot !== undefined) {
        captureLatestConflictDraft(options.textSnapshot);
        if (options.releaseUnusedDraft) props.localBuffer.releaseUnusedDraft();
      }
      return;
    }
    const enteredRevision = draftRevision.current;
    const run = async (): Promise<void> => {
      props.localBuffer.materializePendingDraft();
      if (
        enteredRevision <= blockedDraftRevision.current &&
        !props.localBuffer.getSnapshot().dirty
      ) {
        return;
      }
      const current = props.localBuffer.getSnapshot();
      if (
        activeLocalBuffer.current === props.localBuffer &&
        props.switchUnresyncedRef.current &&
        !switchReadPendingRef.current &&
        current.initialized &&
        current.contentHash === latestSnapshot.current.contentHash
      ) {
        props.switchUnresyncedRef.current = false;
      }
      // The refs, not captured values. The 800ms autosave timer holds the
      // closure from the render that armed it, where readOnly was false — so
      // a document that turned read-only after the keystroke still wrote.
      // And this runs after everything ahead of it in the queue, so
      // `readOnly`/`opening` may have flipped meanwhile; the refs carry the
      // current answer. Writes are blocked (a read-only view, or the version
      // refusal). The edit does not reach disk — and the indicator must stop
      // saying it is going to. Leaving it on "saving" is the same lie as a
      // doc reading "Saved" over a zero-byte file.
      //
      // The draft itself is still lost when the view is torn down in this
      // state: preserving the TEXT needs eager serialization, because
      // `serializeDraftRef` reads the live editor and a read-only window
      // unmounts it — a naive rearm here writes the PRE-EDIT body. The
      // `opening` window is different: its render-phase capture serialized
      // the draft eagerly and surfaced it, so this gate only refuses.
      if (writesBlocked() || openingRef.current) {
        if (props.localBuffer.getSnapshot().dirty) {
          props.localBuffer.markError();
        }
        if (options.captureOnFailure && options.textSnapshot !== undefined) {
          captureLatestConflictDraft(options.textSnapshot);
          if (options.releaseUnusedDraft) props.localBuffer.releaseUnusedDraft();
        }
        if (!unmounted.current)
          setSaveState(saveProblem("error", "dohc could not confirm the file was saved."));
        return;
      }
      // Mounted edits publish when they happen. Re-reading this pane's editor
      // after waiting in its local queue can be stale relative to a peer pane
      // that has since published a newer shared draft. Only an explicit
      // unmount snapshot is allowed to publish here because its editor is gone
      // and it has no earlier publish seam.
      if (options.textSnapshot !== undefined) {
        publishOwnedUnmountDraft(props.localBuffer, options.textSnapshot, localSource.current);
      }
      const issuedBaseRequestId = baseContentRequestId.current;
      // Serialized here, not at enqueue: a writer that waited reads the
      // newest text, so an older queued write can never land over a newer one.
      const issuedRevision = draftRevision.current;
      unsavedDraft.current = false;
      if (!unmounted.current) setSaveState(SAVING);
      let issuedText: string | null = null;
      let answered = false;
      try {
        const writing = props.localBuffer.write(
          localSource.current,
          (text, expectedContentHash) => {
            issuedText = text;
            return bridge().writeWorkspaceText({
              workspaceId: props.workspaceId,
              relativePath: props.path,
              text,
              expectedContentHash,
            });
          },
        );
        if (options.releaseUnusedDraft) props.localBuffer.releaseUnusedDraft();
        const result = await writing;
        answered = true;
        reportSave(
          result.status === "no-baseline" ? {} : null,
          result.status === "written" ? result.body : undefined,
        );
        if (activeLocalBuffer.current !== props.localBuffer) {
          if (result.status === "conflict" || result.status === "no-baseline") {
            captureOrphanedDraft(props.workspaceId, props.path, result.body);
          }
          return;
        }
        const text = result.body;
        latestDraft.current = props.localBuffer.getSnapshot().body;
        if (result.status === "skipped") {
          baseContentHash.current = result.contentHash;
          if (!unmounted.current) setSaveState(SAVED_HERE);
          return;
        }
        if (result.status === "no-baseline") {
          unsavedDraft.current = true;
          if (options.captureOnFailure && options.textSnapshot !== undefined) {
            captureLatestConflictDraft(options.textSnapshot);
          }
          if (!unmounted.current)
            setSaveState(saveProblem("error", "dohc could not confirm the file was saved."));
          if (options.rejectOnError) {
            throw new Error("dohc cannot save this draft without the current file version.");
          }
          return;
        }
        if (result.status === "conflict") {
          if (saveTimer.current) {
            clearTimeout(saveTimer.current);
            saveTimer.current = null;
          }
          staleBaseline.current = true;
          flushConflict.current = true;
          conflictContentHash.current = result.currentContentHash;
          conflictRequestId.current = latestSnapshot.current.requestId;
          blockedDraftRevision.current = Math.max(
            blockedDraftRevision.current,
            draftRevision.current,
          );
          unsavedDraft.current = false;
          captureLatestConflictDraft();
          if (!unmounted.current) {
            setSaveState(saveProblem("error", "The file changed on disk."));
            reconcileConflictSnapshot();
          }
          if (options.rejectOnError) {
            throw new Error("The file changed on disk while dohc saved it.");
          }
          return;
        }
        baseContentHash.current = result.contentHash;
        acceptedRequestFloor.current = Math.max(acceptedRequestFloor.current, issuedBaseRequestId);
        if (latestContentRequestId.current > issuedBaseRequestId) {
          verifyAfterRequestId.current = latestContentRequestId.current;
          if (!unmounted.current) {
            setSaveState(SAVING);
            props.refreshAfterConflict();
          }
          return;
        }
        if (!unmounted.current && draftRevision.current === issuedRevision) {
          setDraft(text);
          setSavedBody(text);
          setSaveState(SAVED_HERE);
        } else if (!unmounted.current && !unsavedDraft.current) {
          // The write queue cannot start a newer writer until this run returns.
          // A queued or pending local edit therefore keeps this flag set.
          setSaveState(SAVED_HERE);
        }
      } catch (error) {
        // A write that rejected is a failed save. A throw after the write
        // answered comes from handling that answer, which is reported above.
        if (!answered) reportSave({ cause: error });
        if (activeLocalBuffer.current !== props.localBuffer) {
          if (issuedText !== null) {
            captureOrphanedDraft(props.workspaceId, props.path, issuedText);
          }
          if (options.rejectOnError) throw error;
          return;
        }
        // The write failed: the draft is still unsaved, so the unmount flush
        // gets another shot at landing it.
        unsavedDraft.current = true;
        if (options.captureOnFailure && options.textSnapshot !== undefined) {
          captureLatestConflictDraft(options.textSnapshot);
        }
        if (!unmounted.current)
          setSaveState(saveProblem("error", "dohc could not confirm the file was saved."));
        if (options.rejectOnError) throw error;
      }
    };
    // Synchronous when the queue is idle. Callers like the source-mode toggle
    // serialize-then-switch-mode in one tick, and switching re-points
    // serializeDraftRef at the Tiptap parse — deferring the serialize by even
    // a microtask would write that lossy parse instead of the typed source.
    // Only a writer that must actually wait is deferred.
    const runsNow = writersLive.current === 0;
    writersLive.current += 1;
    const queued = (runsNow ? run() : writeChain.current.then(run)).finally(() => {
      writersLive.current -= 1;
      if (writersLive.current === 0 && !unsavedDraft.current) notifyPendingEditorDraftSettled();
      if (!unmounted.current) setWriterSettledEpoch((epoch) => epoch + 1);
    });
    writeChain.current = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  async function saveNow(): Promise<void> {
    await writeDraftNow();
  }
  saveNowRef.current = saveNow;

  function onDraft(next: string) {
    if (readOnly) return;
    setDraft(next);
    latestDraft.current = next;
    scheduleSave("complete");
  }

  function onPropertiesDraft(next: string) {
    if (readOnly) return;
    const pending = props.localBuffer.materializePendingDraft();
    const combined =
      pending !== null ? mergeMarkdownEditorBody(next, markdownEditorBody(pending)) : next;
    setDraft(combined);
    latestDraft.current = combined;
    if (mode === "read") setSavedBody(combined);
    scheduleSave("complete");
  }

  function scheduleSave(kind: "complete" | "wysiwyg", materializeWysiwyg?: () => string) {
    if (readOnly) return;
    if (kind === "wysiwyg") {
      const pending = {
        source: localSource.current,
        materialize: () => {
          const serialized = materializeWysiwyg
            ? mergeMarkdownEditorBody(latestDraft.current, materializeWysiwyg())
            : serializeDraftRef.current();
          latestDraft.current = serialized;
          return serialized;
        },
      };
      props.localBuffer.setPendingDraft(pending);
    } else {
      props.localBuffer.clearPendingDraft(localSource.current);
      props.localBuffer.publishDraft(latestDraft.current, localSource.current);
    }
    draftRevision.current += 1;
    unsavedDraft.current = true;
    setSaveState(SAVING);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void saveNow(), AUTOSAVE_DEBOUNCE_MS);
  }

  function onLocalEditorFocus() {
    const pendingOwner = props.localBuffer.getPendingDraftSource();
    if (pendingOwner !== null && pendingOwner !== localSource.current) {
      props.localBuffer.materializePendingDraft();
    }
    const shared = props.localBuffer.getSnapshot();
    if (
      !shared.initialized ||
      shared.source === null ||
      shared.source === localSource.current ||
      shared.body === latestDraft.current
    ) {
      return;
    }
    const text = shared.body;
    latestDraft.current = text;
    bumpSourceValueRevision();
    setDraft(text);
    wysiwygRef.current?.replaceMarkdown(markdownEditorBody(text));
  }

  function switchMode(next: "read" | "wysiwyg" | "source") {
    // Read-only docs (shared views, truncated reads) still allow SOURCE — the
    // source editor is read-only, so it is a view, not an
    // edit surface (search jumps already force source mode this way). Only
    // the editable WYSIWYG mode is off-limits.
    if ((readOnly || unfit) && next === "wysiwyg") return;
    const pending = props.localBuffer.materializePendingDraft();
    const current =
      pending ??
      (mode === "wysiwyg" && !unsavedDraft.current
        ? latestDraft.current
        : serializeDraftRef.current());
    latestDraft.current = current;
    setDraft(current);
    setMode(next);
  }

  function toggleEditorMode() {
    // `opening` too, so Ctrl+/ answers the same as the disabled button.
    if (readOnly || opening) return;
    if (mode === "read") {
      // Large documents open in read mode because mounting the rich editor is
      // expensive. Keep that performance boundary when editing starts: source
      // mode handles the full draft without building a ProseMirror document.
      switchMode(
        unfit || exceedsUtf8Bytes(props.body, WYSIWYG_MARKDOWN_THRESHOLD_BYTES)
          ? "source"
          : "wysiwyg",
      );
      return;
    }
    if (mode === "wysiwyg") {
      switchMode("source");
      return;
    }
    switchMode("wysiwyg");
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!hasPrimaryModifier(event, window.dohcDesktop?.platform) || event.key !== "/") return;
      // A file's view takes the shortcut in the active editor group. A record's body never takes focus by
      // itself, so it takes the shortcut only while focus is in it.
      if (
        props.recordBody
          ? !(event.target instanceof Node && viewRef.current?.contains(event.target))
          : props.autoFocus === false
      )
        return;
      event.preventDefault();
      // Engine mode: the same keystroke drives the source-view toggle (the
      // legacy mode cycle is meaningless there — the CRDT editor is the only
      // editing surface). Read-only legacy docs get the source toggle too —
      // the edit-mode cycle is off-limits, viewing raw source is not.
      if (engineMode || readOnly) {
        toggleSourceView();
        return;
      }
      toggleEditorMode();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  function openWikilink(target: string) {
    openWikilinkRef.current(target);
  }

  function openWorkspaceLink(target: WorkspaceLinkTarget) {
    openWorkspaceLinkRef.current(target);
  }

  // Unmount flush — silent loss is never acceptable. Closing/switching the
  // tab (the inspector is keyed by the active tab) unmounts mid-autosave;
  // clearing the timer alone would drop the draft. Fire the pending draft
  // write-through here: the component is gone, but the write (same bounded
  // IPC as saveNow) still lands and the watcher records it like any save.
  // props are stable for a mount (keyed remount per path), so the captured
  // workspaceId/path always belong to the draft being flushed.
  //
  // `readOnly` is READ FROM A REF and is deliberately not a dependency. As a
  // dependency it made every read-only transition run this cleanup with the
  // previous render's value captured, so turning the document read-only was
  // itself a write. The ref carries the current value to a real unmount.
  const { workspaceId, path, localBuffer } = props;
  useEffect(() => {
    unmounted.current = false;
    const retireAfterSettlement = () => {
      localBuffer.retireCapturedDraft(localSource.current);
      localBuffer.releaseUnusedDraft();
      void localBuffer.settled().then(() => {
        localBuffer.retireCapturedDraft(localSource.current);
        localBuffer.releaseUnusedDraft();
      });
    };
    return () => {
      unmounted.current = true;
      draftRevision.current += 1;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      // `opening` too: unmounting mid-reopen must not land the
      // previous version's draft on the tree the reopen is binding.
      if (!unsavedDraft.current) {
        if (writersLive.current > 0) {
          void writeChain.current.then(() => {
            // A buffer-key replacement reuses this component and its refs.
            // Never consume the replacement version's draft from an older
            // cleanup callback; retire only the buffer captured above.
            if (activeLocalBuffer.current !== localBuffer) {
              retireAfterSettlement();
              return;
            }
            if (unsavedDraft.current) {
              unsavedDraft.current = false;
              captureOrphanedDraft(workspaceId, path, latestDraft.current);
            }
            retireAfterSettlement();
          });
        } else {
          // A reopen can capture and clear the local pending flag during
          // render. Finish that same captured buffer's retirement here; never
          // reach through to the replacement version's shared document.
          retireAfterSettlement();
        }
        return;
      }
      unsavedDraft.current = false;
      const text = localBuffer.materializePendingDraft() ?? serializeDraftRef.current();
      // Same invariant as the plain-text hook:
      // a draft this unmount may not write is set aside rather than dropped.
      // The render-phase capture normally runs first, but it cannot when the
      // branch above replaces this view in the very commit that flips
      // `opening` — and this cleanup is already willing to write this exact
      // value, so keeping it can only be safer than losing it.
      //
      // Declared unpinned. No test enters this branch with a draft the
      // render-phase capture did not already take: reaching it needs the
      // engine open and the file read to land in the same batch. Both
      // conditions are conservative on purpose: `openingRef` holds the last
      // rendered value and `writesBlocked` reads the parent's ref, so neither
      // depends on this view living long enough to observe the refusal. Kept
      // as a backstop, not as covered code.
      const current = localBuffer.getSnapshot();
      if (
        activeLocalBuffer.current === localBuffer &&
        props.switchUnresyncedRef.current &&
        !switchReadPendingRef.current &&
        current.initialized &&
        current.contentHash === latestSnapshot.current.contentHash
      ) {
        props.switchUnresyncedRef.current = false;
      }
      if (writesBlocked() || openingRef.current) {
        captureOrphanedDraft(workspaceId, path, text);
        retireAfterSettlement();
        return;
      }
      // Join the same queue as every mounted save. The hash is read when this
      // task reaches the head, after any in-flight write has advanced it.
      // Capture the text now because the editor is gone before the task runs.
      latestDraft.current = text;
      const operationSettlement = flushInFlight.current;
      void writeDraftNow({
        textSnapshot: text,
        captureOnFailure: true,
        releaseUnusedDraft: true,
      }).then(() => {
        if (operationSettlement) {
          void operationSettlement.then(retireAfterSettlement, retireAfterSettlement);
        } else {
          retireAfterSettlement();
        }
      });
    };
  }, [workspaceId, path, localBuffer]);

  // Imperative flush seam: the shell awaits this before an explorer op that
  // moves/deletes paths. A rename of the open file remounts the keyed
  // inspector after the disk rename — by then the unmount flush above writes
  // to the renamed-away old path (ENOENT, swallowed) and the draft is lost.
  // Flushing through here lands the keystrokes while the path still exists.
  const { registerDraftFlush } = props;
  const exitFlush = useRef<DraftFlush>(() => Promise.resolve());
  const exitCapturedDraft = useRef<{ revision: number; text: string } | null>(null);
  const captureStalledExit = useRef(() => {});
  captureStalledExit.current = () => {
    props.localBuffer.materializePendingDraft();
    capturedConflictDraft.current = null;
    captureFailedFlush();
    exitCapturedDraft.current = { revision: draftRevision.current, text: latestDraft.current };
  };
  useEffect(() => {
    const flushDraft: DraftFlush = (options) => {
      if (engineModeRef.current) {
        return flushEngineUpdatesRef.current();
      }
      if (flushInFlight.current) {
        const inFlight = flushInFlight.current;
        if (!options?.captureOnFailure) return inFlight;
        return inFlight.catch((error) => {
          captureFailedFlush();
          throw error;
        });
      }
      // A write already past the guards is the same obligation as an armed
      // timer: the caller is about to move paths or switch
      // versions, and must not proceed while the previous state's text is
      // still landing. If that write fails, `unsavedDraft` is true again by
      // the time this resumes, and the seam's own write below lands it before
      // the move.
      //
      // A BARRIER in the write queue, not a poll of it.
      // Arming and reading the tail are one synchronous step, so no writer
      // can slip between them.
      flushBarrier.current = true;
      const startedAfterUnmount = unmounted.current;
      props.localBuffer.materializePendingDraft();
      const localWritePending = writersLive.current > 0;
      const flush = (async () => {
        try {
          // Everything already enqueued — in flight OR parked behind it — runs
          // to completion ahead of this point, and nothing can join behind.
          await writeChain.current;
          if (!localWritePending) await props.localBuffer.settled();
          if (flushConflict.current) {
            throw new Error("The file changed on disk while dohc saved it.");
          }
          while (
            (unsavedDraft.current || props.localBuffer.getSnapshot().dirty) &&
            !startedAfterUnmount &&
            !writesBlocked() &&
            !openingRef.current
          ) {
            if (saveTimer.current) {
              clearTimeout(saveTimer.current);
              saveTimer.current = null;
            }
            await writeDraftNow({ rejectOnError: true, fromFlush: true });
          }
          if (options?.captureOnFailure && unsavedDraft.current) captureFailedFlush();
          if (flushConflict.current) {
            throw new Error("The file changed on disk while dohc saved it.");
          }
        } catch (error) {
          if (options?.captureOnFailure) captureFailedFlush();
          throw error;
        } finally {
          flushBarrier.current = false;
          flushInFlight.current = null;
        }
      })();
      flushInFlight.current = flush;
      return flush;
    };
    registerDraftFlush?.(flushDraft);
    exitFlush.current = flushDraft;
    return () => registerDraftFlush?.(null);
    // writeDraftNow and this flush read mutable state through refs plus
    // per-mount-stable props, so the first closure stays correct for the mount.
  }, [registerDraftFlush]);

  const pendingDraftTargetRef = useRef({ workspaceId, path });
  pendingDraftTargetRef.current = { workspaceId, path };

  useEffect(
    () =>
      registerPendingEditorDraft(
        () =>
          !engineModeRef.current &&
          (unsavedDraft.current || writersLive.current > 0) &&
          (exitCapturedDraft.current?.revision !== draftRevision.current ||
            exitCapturedDraft.current.text !== latestDraft.current),
        (options) => exitFlush.current(options),
        () => captureStalledExit.current(),
        () => pendingDraftTargetRef.current,
      ),
    [],
  );

  // Each set-aside draft stays copyable until the user takes it or dismisses
  // it. Rendered in both branches below, because the reopen can resolve into
  // either editor.
  // The read-only view that follows an ended share closes the live session,
  // so the draft that turn set aside is remembered here to keep its words.
  const readOnlyDraftId = useRef<number | null>(null);
  if (engine.readOnlyDraftId !== null) readOnlyDraftId.current = engine.readOnlyDraftId;
  const documentNotices = (
    <>
      {changedOutsideNotice && !engine.deletedWhileEditing ? (
        <ChangedOutsideNotice onReload={reloadChangedOutside} />
      ) : null}
      {engine.deletedWhileEditing ? (
        <DeletedWhileEditingNotice cause={engine.goneCause} hasSetAsideEdit={hasSetAsideEdit} />
      ) : null}
      <OrphanedDraftNotices
        workspaceId={props.workspaceId}
        path={props.path}
        message={
          typedDraft !== null
            ? "You typed this while the page opened, and the page could not take it. Copy it to keep it."
            : engine.permanentFailureWhileEditing
              ? DOCUMENT_NOT_SAVED_DRAFT_NOTICE
              : "This file became read-only before your edits saved. Copy your edits to keep them."
        }
        messageDraftId={
          typedDraft ??
          (engine.permanentFailureWhileEditing
            ? engine.permanentFailureDraftId
            : readOnlyDraftId.current)
        }
        replacedDraftIds={engine.replacedDraftIds}
      />
    </>
  );

  // Engine mode: the engine-native rich Y.Doc drives Tiptap (recordUpdate +
  // debounced settle in main; engine.db + the .md are the durable artifact).
  // There is no read/source/Edit gate here — the CRDT is canonical the whole
  // time the doc is open — but a settle indicator keeps the editing feel
  // unchanged, and undo/redo stays intact through the note's shared history.
  // "Source" flips to a read-only projection of the Y.Doc's markdown — a VIEW,
  // never a second editing surface (see the showSource comment above).
  if (displayDoc) {
    return (
      <div ref={viewRef} className="flex min-h-0 flex-1 flex-col">
        {changeMarksReader}
        <ViewActions
          onShare={onShareCurrentPath}
          status={
            <>
              <StateMark
                testId="markdown-save-state"
                truncate
                quietWhenCalm
                slow={engine.saveSlow}
                state={
                  engine.readOnlyWhileEditing || readOnlyCopy || props.liveEditingPaused
                    ? "read-only"
                    : engineChipState
                }
                shown={
                  engine.readOnlyWhileEditing || readOnlyCopy || props.liveEditingPaused
                    ? engine.readOnlyWhileEditing && engine.readOnlyCause === "reconnecting"
                      ? "connection-lost"
                      : orphanedDrafts.length > 0
                        ? "read-only-transition"
                        : engine.readOnlyCause === "access-ended"
                          ? "read-only"
                          : "read-only-unavailable"
                    : engineChipState
                }
                title={
                  readOnly
                    ? readOnlyWords
                    : engine.changedOutside === "unsaved" &&
                        engineChipState === engine.saveState &&
                        engine.saveState.kind === "changed-on-disk"
                      ? CHANGED_OUTSIDE_NOTICE
                      : undefined
                }
                action={
                  engine.retryReplacement
                    ? { label: "Try again", run: engine.retryReplacement }
                    : // Waiting edits end by themselves; a refused pause ends in Live documents.
                      props.liveEditingPaused === "refused" && props.onOpenLiveDocuments
                      ? {
                          label: "Open Live documents",
                          run: () => props.onOpenLiveDocuments?.(props.path),
                        }
                      : editingStopped(engine)
                        ? { label: "Reopen", run: props.onRetryEngineOpen }
                        : undefined
                }
              />
              {props.presenceFactory && engine.doc && engine.objectId && engine.versionId ? (
                <NoteFaces
                  doc={engine.doc}
                  factory={props.presenceFactory}
                  workspaceId={props.workspaceId}
                  versionId={engine.versionId}
                  objectId={engine.objectId}
                  enabled={!readOnly}
                />
              ) : null}
            </>
          }
          actions={
            <DocumentControls
              toggle={{
                label: showSource ? "Editor" : "Source",
                testId: "markdown-source-toggle",
                pressed: showSource,
                title: `${COMMAND_ROWS["toggle-markdown-source"].label} (${shortcutText("toggle-markdown-source", window.dohcDesktop?.platform)})`,
                onIntent: showSource ? undefined : preloadSourceEditor,
                onClick: toggleSourceView,
              }}
              menu={{
                workspaceId: props.workspaceId,
                onOpen: openThisNote,
                path: props.path,
                suggestedName: filenameStem(props.path),
                // Read the live Y.Doc at the action. The hidden mounted editor
                // supplies the readiness guard while source view is shown.
                getMarkdown: () => serializeEngineDraft(),
                documentKey: props.documentKey,
              }}
            />
          }
        />
        {props.provenanceStrip}
        {props.truncatedNotice}
        {largeForRichEditor && !props.truncated && !props.recordBody ? (
          <div
            data-testid="large-note-notice"
            role="status"
            className="border-b border-line bg-panel-2 px-4 py-1 text-[12px] text-muted"
          >
            This note is over 256 KB.
          </div>
        ) : null}
        {documentNotices}
        {showSource ? (
          // Raw markdown, monospaced and read-only — frontmatter included, so
          // the top-matter zone (which renders the same metadata as chrome)
          // steps aside, like the legacy editor's source mode.
          <div data-testid="view-markdown-source" className="flex min-h-0 flex-1 flex-col">
            <MarkdownSourceStrip
              words={
                readOnly
                  ? readOnlyWords
                  : "Read-only Markdown source. Switch back to Editor to make changes."
              }
              getText={() => sourceMarkdown}
            />
            {sourceMarkdown === null ? (
              <PendingState layout="panel" label="Loading source…" />
            ) : (
              <PreloadableFallback
                fallback={<PendingState layout="panel" label="Loading source…" />}
              >
                <LazySourceCodeEditor
                  testId="markdown-source-view"
                  value={sourceMarkdown}
                  valueRevision={sourceMarkdown}
                  language="markdown"
                  path={props.path}
                  readOnly
                  onChange={() => undefined}
                  onSave={() => undefined}
                />
              </PreloadableFallback>
            )}
          </div>
        ) : null}
        {/* Every document pane keeps its scrollbar's room, so a short and a
            long document share one column, and the loading lines line up
            with both (FileInspector).

            data-dohc-doc-pane: the whole pane is the editor's image drop zone,
            top-matter included — MarkdownEditor finds it with closest(). See
            the drop-zone comment in imagePaste.ts.

            Hidden (not unmounted) while source is shown: unmounting Tiptap
            loses the cursor/selection, and would leave the DocumentMenu serializing a
            stale mount-time body. The hidden editor stays bound to the Y.Doc,
            so toggling back restores the exact editing state. */}
        <div
          ref={engineDocPaneRef}
          data-testid="view-markdown"
          data-dohc-doc-pane=""
          hidden={showSource}
          className={`min-h-0 flex-1 overflow-auto bg-bg text-[length:var(--dohc-editor-font-size)] [scrollbar-gutter:stable] ${
            showSource ? "hidden" : "flex flex-col"
          }`}
        >
          {/* Title + inline properties are one top-matter zone (hovering it
              reveals the quiet "Add a property" + on empty docs). */}
          <TopMatter hidden={props.recordBody}>
            <PageIdentity
              ydoc={displayDoc}
              filenameStem={filenameStem(props.path)}
              iconRequest={iconRequest}
              onIconRequestConsumed={props.onIconRequestConsumed}
              readOnly={readOnly}
              file={noteFile}
              onEnterBody={() => wysiwygRef.current?.focus("start")}
            />
            {recordButtons}
            <PreloadableFallback fallback={readOnly ? null : <PropertiesFallback />}>
              <LazyPropertiesPanel
                ydoc={displayDoc}
                fieldMarks={fieldMarks}
                readOnly={readOnly}
                recordId={recordId}
                file={noteFile}
                onShowSource={toggleSourceView}
              />
            </PreloadableFallback>
          </TopMatter>
          <EditorErrorBoundary
            resetKey={`${props.workspaceId}:${props.path}:${props.reopenKey}:engine`}
          >
            <LazyMarkdownEditor
              ref={attachEditor}
              value={props.body}
              onDirty={() => undefined}
              workspaceId={props.workspaceId}
              path={props.path}
              comments={!props.recordBody}
              knownFiles={knownFiles}
              onOpenWikilink={openWikilink}
              onOpenWorkspaceLink={openWorkspaceLink}
              headingTarget={props.headingTarget}
              blockTarget={jump?.kind === "block" ? jump : undefined}
              onBlockTargetConsumed={retireJump}
              pendingUndo={editorPendingUndo}
              onPendingUndoConsumed={props.onPendingUndoConsumed}
              changeMarks={activeChangeMarks}
              onOpenMomentDiff={props.onOpenMomentDiff}
              onDismissChangeMarks={inlineChangeMarks.dismiss}
              readOnly={readOnly}
              collab={{
                ydoc: displayDoc,
                status: "disabled",
                peerCount: 0,
                synced: true,
              }}
            >
              <MarkdownRenderCommitted onRendered={onMarkdownRendered} />
            </LazyMarkdownEditor>
          </EditorErrorBoundary>
        </div>
      </div>
    );
  }

  return (
    <div ref={viewRef} className="flex min-h-0 flex-1 flex-col">
      {changeMarksReader}
      <ViewActions
        onShare={onShareCurrentPath}
        status={
          <>
            {/* The wait has its own word, shown once the open is slow
                (OpeningState): an opening document is not a saved one, and
                dohc has not decided about it yet. Read mode hides the
                "Saved" chip, but PageIdentity stays editable there and
                autosaves title/icon edits — so a pending or failed save
                (saveState.kind !== "saved-here") must surface even when not
                `editing`, or a failed title/icon save is invisible while the
                optimistic value keeps showing. */}
            {opening ? <OpeningState /> : null}
            {/* Independent of "Opening…", not its else-branch: a save
                that fails inside the opening window must still surface. While
                opening, `editing` is always false, so the chip appears there
                only when the state is not "saved". */}
            {editing || chipState !== "saved" ? (
              <StateMark
                testId="markdown-save-state"
                truncate
                quietWhenCalm
                state={chipState}
                shown={chipState}
                title={readOnly ? readOnlyWords : undefined}
              />
            ) : null}
          </>
        }
        actions={
          <DocumentControls
            mark={props.levelMark}
            toggle={
              props.levelMark || (unfit && surfaceMode === "source")
                ? null
                : {
                    label:
                      surfaceMode === "read"
                        ? "Edit"
                        : surfaceMode === "wysiwyg"
                          ? "Source"
                          : "Editor",
                    testId: "markdown-edit-toggle",
                    disabled: readOnly || opening,
                    title: opening ? OPENING_TITLE : readOnly ? editReason : undefined,
                    onIntent:
                      surfaceMode === "wysiwyg" || (surfaceMode === "read" && largeForRichEditor)
                        ? preloadSourceEditor
                        : undefined,
                    onClick: () => {
                      if (readOnly || opening) return;
                      if (mode === "source" && saveTimer.current) {
                        clearTimeout(saveTimer.current);
                        void saveNow();
                      }
                      toggleEditorMode();
                    },
                  }
            }
            // A truncated doc only loaded a bounded prefix into
            // serializeDraftRef — copying/exporting it would silently emit a
            // partial document. No menu until the full file is loaded (same
            // gate as the inline properties below).
            menu={
              props.truncated
                ? null
                : {
                    workspaceId: props.workspaceId,
                    path: props.path,
                    onOpen: openThisNote,
                    suggestedName: filenameStem(props.path),
                    // The same rule the engine branch answers to: emit the
                    // document, or refuse. This branch shows the disk, and until
                    // the engine open answers there is no telling whether the
                    // disk is the document — a session that binds a moment later
                    // may hold replicated updates the file has never seen.
                    // Refuse for the whole unresolved window, which the editor
                    // beside this menu already spends read-only or opening. The
                    // refusal reads "Document not open", and the notice below
                    // offers the retry that resolves it.
                    //
                    // `opening` is the wait and `engineMayHoldDocument` is the
                    // wait giving up; both mean the same thing to an export. Once
                    // the open answers "not engine-backed", the file IS the
                    // document and this lifts.
                    getMarkdown: () =>
                      opening || engine.engineMayHoldDocument ? null : serializeDraftRef.current(),
                  }
            }
          />
        }
      />
      {props.provenanceStrip}
      {props.truncatedNotice}
      {unfit && !opening ? (
        <div
          data-testid="unfit-note-notice"
          role="status"
          className="border-b border-line bg-panel-2 px-4 py-1 text-[12px] text-muted"
        >
          dohc can't show this note as a page, so you edit its Markdown. Changes save to the file
          and aren't shared live.
        </div>
      ) : largeForRichEditor && !opening && !props.truncated && !lossy ? (
        <div
          data-testid="large-note-notice"
          role="status"
          className="border-b border-line bg-panel-2 px-4 py-1 text-[12px] text-muted"
        >
          This note is over 256 KB. Edits open in Markdown source.
        </div>
      ) : null}
      {/* "Try again" after a timed-out open. It retries and nothing
          else: the retry changes the request key, so `opening` flips true in
          that same render and the capture above sets a draft typed before the
          timeout aside — where the user can copy it — instead of letting it
          reach disk over the artifact the engine is binding. */}
      {props.lossyNote === "lossy" && props.onRetryHeldCapture ? (
        <EngineMayHoldDocumentNotice
          onRetry={props.onRetryHeldCapture}
          contentShown
          noun="page"
          message={captureHeldLiveMessage(props.path)}
        >
          <OpenExternallyLink
            workspaceId={props.workspaceId}
            path={props.path}
            onError={props.onButtonError}
          />
        </EngineMayHoldDocumentNotice>
      ) : props.lossyNote === "lossy" ? (
        <LossyNoteNotice
          workspaceId={props.workspaceId}
          path={props.path}
          contentHash={props.contentHash}
          held={props.changeHeld}
          tooLarge={tooLarge}
          onError={props.onButtonError}
          onNotice={props.onButtonNotice}
          onEditAnyway={props.onEditAnyway}
        />
      ) : null}
      {engine.engineMayHoldDocument || engine.liveHostUnavailable ? (
        <EngineMayHoldDocumentNotice
          onRetry={props.onRetryEngineOpen}
          contentShown
          noun="page"
          message={engine.openRefusal ?? sharedWaitingLine(engine.sharedWaiting)}
          waiting={!engine.openRefusal && engine.sharedWaiting?.awaitsHost === true}
          action={
            !engine.openRefusal &&
            engine.sharedWaiting?.state === "other-account" &&
            props.onSwitchAccount
              ? { label: "Switch account", run: props.onSwitchAccount }
              : undefined
          }
          details={engine.openRefusalDetail}
        />
      ) : null}
      {engine.removalInProgress ? (
        <EngineRemovalInProgressNotice
          removal={engine.removalInProgress}
          onRetry={props.onRetryEngineOpen}
        />
      ) : null}
      {documentNotices}
      {props.readOnlyRefreshPending || awaitingReadOnlySync ? (
        <div
          ref={localDocPaneRef}
          data-testid="view-markdown"
          className="flex min-h-0 flex-1 flex-col overflow-auto bg-bg text-[length:var(--dohc-editor-font-size)] [scrollbar-gutter:stable]"
        >
          <TopMatter hidden={props.recordBody}>
            <PageIdentity
              body={draft}
              onChange={onPropertiesDraft}
              filenameStem={filenameStem(props.path)}
              iconRequest={iconRequest}
              onIconRequestConsumed={props.onIconRequestConsumed}
              readOnly
              opening={opening}
              file={noteFile}
            />
            {recordButtons}
          </TopMatter>
          <PendingState layout="document" label="Loading…" className="pt-12" />
        </div>
      ) : surfaceMode === "source" ? (
        <SourceCodeEditorCommitted
          fallback={<PendingState layout="panel" label="Loading editor…" />}
          onRendered={onMarkdownRendered}
          testId="markdown-editor"
          value={draft}
          valueRevision={sourceValueRevision}
          language="markdown"
          path={props.path}
          readOnly={readOnly}
          autoFocus={props.autoFocus ?? true}
          scrollLine={jump?.kind === "line" ? jump.line : undefined}
          pendingUndo={props.pendingUndo}
          onPendingUndoConsumed={props.onPendingUndoConsumed}
          onFocus={onLocalEditorFocus}
          onScrollLineApplied={() => setJump(null)}
          onChange={onDraft}
          onSave={() => {
            if (saveTimer.current) clearTimeout(saveTimer.current);
            void saveNow();
          }}
        />
      ) : surfaceMode === "wysiwyg" ? (
        // data-dohc-doc-pane: see the note on the engine pane above.
        <div
          ref={localDocPaneRef}
          data-testid="view-markdown"
          data-dohc-doc-pane=""
          className="flex min-h-0 flex-1 flex-col overflow-auto bg-bg text-[length:var(--dohc-editor-font-size)] [scrollbar-gutter:stable]"
        >
          <TopMatter hidden={props.recordBody}>
            <PageIdentity
              body={draft}
              onChange={onPropertiesDraft}
              filenameStem={filenameStem(props.path)}
              iconRequest={iconRequest}
              onIconRequestConsumed={props.onIconRequestConsumed}
              readOnly={readOnly}
              file={noteFile}
              onEnterBody={() => wysiwygRef.current?.focus("start")}
            />
            {recordButtons}
            <PreloadableFallback fallback={readOnly ? null : <PropertiesFallback />}>
              <LazyPropertiesPanel
                body={draft}
                onChange={onPropertiesDraft}
                fieldMarks={fieldMarks}
                readOnly={readOnly}
                recordId={recordId}
                file={noteFile}
                onShowSource={toggleSourceView}
              />
            </PreloadableFallback>
          </TopMatter>
          <EditorErrorBoundary
            resetKey={`${props.workspaceId}:${props.path}:${props.reopenKey}:local`}
          >
            <LazyMarkdownEditor
              key={wysiwygResyncEpoch}
              ref={attachEditor}
              value={markdownEditorBody(draft)}
              onDirty={(materialize) => scheduleSave("wysiwyg", materialize)}
              onFocus={onLocalEditorFocus}
              workspaceId={props.workspaceId}
              path={props.path}
              comments={!props.recordBody}
              knownFiles={knownFiles}
              onOpenWikilink={openWikilink}
              onOpenWorkspaceLink={openWorkspaceLink}
              headingTarget={props.headingTarget}
              pendingUndo={editorPendingUndo}
              onPendingUndoConsumed={props.onPendingUndoConsumed}
              changeMarks={activeChangeMarks}
              onOpenMomentDiff={props.onOpenMomentDiff}
              onDismissChangeMarks={inlineChangeMarks.dismiss}
              readOnly={readOnly}
              collab={null}
            >
              <MarkdownRenderCommitted onRendered={onMarkdownRendered} />
            </LazyMarkdownEditor>
          </EditorErrorBoundary>
        </div>
      ) : props.truncated ? (
        // A truncated read is already a bounded prefix and is permanently
        // read-only. Rendering that prefix as rich Markdown would schedule
        // every remaining block for idle backfill and grow a 3 MiB document
        // past 136,000 DOM nodes after the first window paints. CodeMirror
        // keeps the source readable with a viewport-bounded DOM and makes the
        // partial-file boundary explicit instead of presenting it as a whole
        // rich document. Keep view-markdown: callers use it as the mounted
        // document surface regardless of which read representation owns it.
        <div data-testid="view-markdown" className="flex min-h-0 flex-1 flex-col">
          <SourceCodeEditorCommitted
            fallback={<PendingState layout="panel" label="Loading source…" />}
            onRendered={onMarkdownRendered}
            testId="markdown-source-view"
            value={props.body}
            valueRevision={props.contentReadTicket}
            language="markdown"
            path={props.path}
            readOnly
            onChange={() => undefined}
            onSave={() => undefined}
          />
        </div>
      ) : (
        <div
          ref={localDocPaneRef}
          data-testid="view-markdown"
          className="flex min-h-0 flex-1 flex-col overflow-auto bg-bg text-[length:var(--dohc-editor-font-size)] [scrollbar-gutter:stable]"
          onScroll={(event) => {
            readScroll.current = {
              key: props.documentKey,
              top: event.currentTarget.scrollTop,
              at: null,
            };
          }}
        >
          <TopMatter hidden={props.recordBody}>
            {/* Title, icon and properties autosave through the same disk write
                as the body, so the opening refusal covers them too. */}
            <PageIdentity
              body={draft}
              onChange={onPropertiesDraft}
              filenameStem={filenameStem(props.path)}
              iconRequest={iconRequest}
              onIconRequestConsumed={props.onIconRequestConsumed}
              readOnly={readOnly}
              opening={opening}
              file={noteFile}
            />
            {recordButtons}
            {/* Opening, the panel draws its pills where they will be, so the
                ready document draws in the same place. */}
            <PreloadableFallback fallback={readOnly ? null : <PropertiesFallback />}>
              <LazyPropertiesPanel
                body={draft}
                onChange={onPropertiesDraft}
                fieldMarks={fieldMarks}
                opening={opening}
                readOnly={readOnly}
                recordId={recordId}
                file={noteFile}
                onShowSource={toggleSourceView}
              />
            </PreloadableFallback>
          </TopMatter>
          {/* The editor's own rules draw the body, so it replaces it in place. */}
          <div ref={readDocumentRef} className="dohc-readable-text dohc-notion-editor">
            {renderedDocument}
          </div>
        </div>
      )}
    </div>
  );
}
